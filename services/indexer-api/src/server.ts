import type { Server, ServerWebSocket } from "bun";
import { Keypair, PublicKey } from "./solana_lite";
import { ONE_Q64, SvmArena, type ArenaInstruction } from "./ffi";
import {
  DISC_GLOBAL_CONFIG,
  COMPACT_SLAB_SIZE,
  DISC_COMPACT_SLAB,
  DISC_HYPER_SIMPLEX_MARKET,
  DISC_HYPER_SIMPLEX_POSITION,
  DISC_LIQUIDITY_VAULT,
  DISC_LP_POSITION,
  DISC_MARGIN_ACCOUNT,
  DISC_MARKET_STATE,
  DISC_ORDERBOOK_SLAB,
  EQ_OP_FUNDING_RATE_EMA,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_PRODUCT,
  EQ_OP_RATIO,
  EQ_OP_SPREAD,
  GLOBAL_CONFIG_SIZE,
  HYPER_SIMPLEX_MARKET_SIZE,
  HYPER_SIMPLEX_POSITION_SIZE,
  INSTRUMENT_BINARY_OUTCOME,
  LIQUIDITY_VAULT_SIZE,
  LP_POSITION_SIZE,
  MARGIN_ACCOUNT_SIZE,
  MARKET_STATE_SIZE,
  ORDERBOOK_SLAB_SIZE,
  SLAB_MAX_TICKS,
  decodeFairGenesisAuction,
  decodeGlobalConfig,
  decodeHyperSimplexMarket,
  decodeHyperSimplexPosition,
  decodeLiquidityVault,
  decodeLpPosition,
  decodeMarginAccount,
  decodeMarketState,
  decodeSlabHeaderGate5,
  decodeSlabL2Book,
  decodeStructuredNoteSeries,
  readQ64,
  MakerPrefixIndex,
} from "./decoders";
import {
  CommunityMetadataStore,
  MAX_METADATA_REQUEST_BYTES,
  computeCommunityMetadataHashHex,
  sanitizeMetadataInput,
  validateCommunityMetadataShape,
  type PersistedCommunityMarketRecord,
} from "./metadata_store";
import {
  VERDICT_PROMPT_TEMPLATE_HASH_HEX,
  buildVerdictEvidenceBundle,
  evaluateVerdictPanelDecision,
  lintResolutionRules,
  verdictSha256Hex,
  type VerdictEvidenceBundleInput,
  type VerdictModelVoteInput,
} from "../../../packages/sdk/src/verdict";
import {
  MEDIA_ROUTE_FILE_REGEX,
  MarketMediaStore,
  buildMediaResponseHeaders,
  readStreamWithByteCap,
  type MediaStoreOptions,
} from "./media_store";
import {
  buildEd25519IxData,
  buildOfficialLazerMessage,
  runDeterministicGenesis,
  SELF_INSTRUCTION_INDEX,
  signEd25519WithSeed,
  type GenesisContext,
  type GenesisMarketMeta,
  type ResolutionSpecV1,
} from "./genesis";
import {
  ED25519_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID_BYTES,
  PYTH_LAZER_STORAGE_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_ID,
  deriveAssociatedTokenAddress,
  deriveAuctionAuthPda,
  deriveFairGenesisPda,
  deriveGenesisTokenVaultPda,
  deriveGenesisUsdcVaultPda,
  deriveGlobalConfigPda,
  deriveJitoRatePda,
  deriveJitoSolVaultPda,
  deriveLazerStoragePda,
  deriveLiquidityVaultPda,
  deriveLpPositionPda,
  deriveMarginPda,
  deriveMarketPda,
  deriveMarketVaultPda,
  deriveSeriesAuthPda,
  deriveSeriesMarginPda,
  deriveSeriesUsdcVaultPda,
  deriveSlabPda,
  deriveSolVaultPda,
  deriveStructuredSeriesPda,
  deriveUserTokenPda,
  loadDevnetManifest,
  parsePubkeyBytes,
  pubkeyPrefixU64,
  pubkeyToBase58,
  resolveActiveProgramId,
  resolveActiveStructuredProgramId,
  type DevnetManifest,
} from "./pda";
import {
  buildDcrExplorer,
  buildMarketDto,
  buildProbabilityCone,
  buildSpanTelemetry,
  buildUnifiedBookSnapshot,
  buildVaultsSummary,
  formatEquationFormula,
  getOrCreateMarketSessionTracker,
  refreshMakerIndexFromArena,
  resolveLiveMarketMarkMicro,
  type ActivityEventDto,
  type ActivitySignerRole,
  type CandleSource,
  type CandleTickDto,
  type MarketSummaryExtendedDto,
  type OracleSourceKind,
  type TradeFillDto,
} from "./projector";
import { SolanaProgramSync, type DevnetVaultBalances } from "./rpc_sync";
import { CHAOS_SCENARIOS, runAllChaosScenarios, runChaosScenario } from "./chaos-runner";
import {
  executeDevnetFaucetMint,
  resolveDevnetMintAuthorityKeypair,
  verifyDevnetProofs,
  type DevnetProofsReport,
} from "./devnet-proofs";
import { createHash, createPublicKey, type KeyObject, verify as cryptoVerify } from "node:crypto";
import { formatPythFeedLabel, getPythFeedById } from "../../../packages/sdk/src/constants";
import { MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES } from "./pda";
import { ReferenceMakerRfqQuoter, type RfqQuoteRequest } from "./rfq-quoter";
import {
  autoProvisionStage2And3Accounts,
  buildDefiNavFeeds,
  buildFairGenesisDetail,
  buildFairGenesisSnapshot,
  buildProtocolScaleAndBamAceConfig,
  buildStructuredSeriesDetail,
  buildStructuredSeriesSnapshot,
  buildTrancheDetail,
  buildTranchesSnapshot,
  buildWatcherReadiness,
  classifyStage2Or3Opcode,
  copyStage2And3KeysToSim,
} from "./stage3-projector";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_KEYOBJ_CACHE = new Map<string, KeyObject>();

function getCachedEd25519PublicKey(cacheKey: string, pkBytes: Uint8Array): KeyObject {
  let cached = ED25519_KEYOBJ_CACHE.get(cacheKey);
  if (!cached) {
    if (ED25519_KEYOBJ_CACHE.size >= 512) {
      ED25519_KEYOBJ_CACHE.clear();
    }
    cached = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pkBytes)]),
      format: "der",
      type: "spki",
    });
    ED25519_KEYOBJ_CACHE.set(cacheKey, cached);
  }
  return cached;
}

function verifyEd25519PrecompileIx(data: Uint8Array): { ok: true } | { ok: false; error: string } {
  if (data.length < 2) {
    return { ok: false, error: "Ed25519SigVerify instruction too short" };
  }
  const numSigs = data[0];
  const padding = data[1];
  if (numSigs === 0 || padding !== 0) {
    return { ok: false, error: "Invalid Ed25519SigVerify header" };
  }
  const minPayloadOffset = 2 + numSigs * 14;
  if (data.length < minPayloadOffset) {
    return { ok: false, error: "Truncated Ed25519SigVerify offsets table" };
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < numSigs; i++) {
    const h = 2 + i * 14;
    const sigOff = view.getUint16(h, true);
    const sigIx = view.getUint16(h + 2, true);
    const pkOff = view.getUint16(h + 4, true);
    const pkIx = view.getUint16(h + 6, true);
    const msgOff = view.getUint16(h + 8, true);
    const msgSize = view.getUint16(h + 10, true);
    const msgIx = view.getUint16(h + 12, true);
    if (sigIx !== 0xffff || pkIx !== 0xffff || msgIx !== 0xffff) {
      return { ok: false, error: "Ed25519SigVerify instruction_index must be 0xFFFF" };
    }
    if (
      sigOff < minPayloadOffset ||
      pkOff < minPayloadOffset ||
      msgOff < minPayloadOffset ||
      sigOff + 64 > data.length ||
      pkOff + 32 > data.length ||
      msgOff + msgSize > data.length
    ) {
      return { ok: false, error: "Ed25519SigVerify payload offset out of bounds" };
    }
    const sig = data.subarray(sigOff, sigOff + 64);
    const pk = data.subarray(pkOff, pkOff + 32);
    const msg = data.subarray(msgOff, msgOff + msgSize);
    try {
      const keyObj = getCachedEd25519PublicKey(Buffer.from(pk).toString("hex"), pk);
      if (!cryptoVerify(null, Buffer.from(msg), keyObj, Buffer.from(sig))) {
        return { ok: false, error: `Curve25519 Ed25519 signature #${i} verification failed` };
      }
    } catch {
      return { ok: false, error: `Malformed Ed25519 public key or signature #${i}` };
    }
  }
  return { ok: true };
}

export const PROGRAM_ID_DISPLAY_STR = "Merd1anPerpPred1ct1onCLoB111111111111111111";

export interface IndexerRuntime {
  arena: SvmArena;
  genesis: GenesisContext;
  makerIndex: MakerPrefixIndex;
  mediaStore: MarketMediaStore;
  server: Server<WsClientData>;
  rpcSync: SolanaProgramSync | null;
  programId: PublicKey;
  isDevnet: boolean;
  ready?: Promise<void>;
  stop: () => void;
}

interface WsClientData {
  id: number;
  topics: Set<string>;
}

interface GatewayTxRequestBody {
  instructions: Array<{
    programId: string;
    accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
    dataHex?: string;
    dataBase64?: string;
  }>;
  signers?: Array<string | { pubkey: string; signature?: string; signatureHex?: string }>;
  signatures?: Array<{ pubkey: string; signatureHex?: string; signature?: string }>;
  aceOrdered?: boolean;
  nonce?: string;
  demoSignAs?: "demoTrader";
}

interface SimulateTxRequestBody {
  instructions?: GatewayTxRequestBody["instructions"];
  marginPubkey?: string;
  owner?: string;
  subaccountId?: number;
  spotShockBpsByGroup?: Record<string, number>;
  demoSignAs?: "demoTrader";
  nowTsS?: number;
}

/**
 * Exact verified byte offset of `GlobalConfig.group_spot_price_q64: [AlignedI128; 3]`
 * (`crates/meridian-core/src/state.rs:130`, `packages/sdk/src/codecs.ts:320`, `services/indexer-api/src/decoders.ts:152`).
 * Group 0 (SOL) = 0x0d8, Group 1 (BTC) = 0x0e8, Group 2 (ETH) = 0x0f8 (16 bytes each).
 */
const GLOBAL_CONFIG_GROUP_SPOT_PRICE_OFFSET = 0x0d8;

/**
 * Computes the canonical domain-separated SHA-256 digest over `GatewayTxRequestBody["instructions"]`,
 * binding `aceOrdered` and `nonce` (`[P1-6]`). Matches `@meridian/sdk::computeGatewayTxDigest` 1-to-1.
 */
export function computeGatewayTxDigest(
  instructions: GatewayTxRequestBody["instructions"],
  opts?: { aceOrdered?: boolean; nonce?: string }
): Buffer {
  const aceFlag = opts?.aceOrdered ? "1" : "0";
  const nonce = opts?.nonce ?? "";
  const lines = [`MERIDIAN_GATEWAY_TX_V2|ace=${aceFlag}|nonce=${nonce}`];
  for (const ix of instructions) {
    const rawData = decodeIxData(ix);
    const accts = ix.accounts
      .map((a) => `${a.pubkey}:${a.isSigner ? 1 : 0}:${a.isWritable ? 1 : 0}`)
      .join(",");
    lines.push(`${ix.programId}|${accts}|${Buffer.from(rawData).toString("hex")}`);
  }
  return createHash("sha256").update(lines.join("\n")).digest();
}

function verifyGatewayTxSignatures(
  body: GatewayTxRequestBody
): { ok: true; digestHex: string | null } | { ok: false; error: string } {
  const requiredSigners = new Set<string>();
  for (const ix of body.instructions) {
    for (const a of ix.accounts) {
      if (a.isSigner) {
        requiredSigners.add(a.pubkey);
      }
    }
  }
  if (requiredSigners.size === 0) {
    return { ok: true, digestHex: null };
  }
  const sigMap = new Map<string, string>();
  if (Array.isArray(body.signatures)) {
    for (const entry of body.signatures) {
      const sigVal = entry?.signatureHex ?? entry?.signature;
      if (entry && typeof entry.pubkey === "string" && typeof sigVal === "string" && sigVal.length > 0) {
        sigMap.set(entry.pubkey, sigVal);
      }
    }
  }
  if (Array.isArray(body.signers)) {
    for (const entry of body.signers) {
      if (entry && typeof entry === "object" && typeof entry.pubkey === "string") {
        const sigVal = entry.signature ?? entry.signatureHex;
        if (typeof sigVal === "string" && sigVal.length > 0 && !sigMap.has(entry.pubkey)) {
          sigMap.set(entry.pubkey, sigVal);
        }
      }
    }
  }
  if (sigMap.size === 0) {
    return {
      ok: false,
      error: `Missing Ed25519 transaction signatures for required signers: ${Array.from(requiredSigners).join(", ")}`,
    };
  }
  const digest = computeGatewayTxDigest(body.instructions, {
    aceOrdered: Boolean(body.aceOrdered),
    nonce: body.nonce,
  });
  for (const signerB58 of requiredSigners) {
    const sigStr = sigMap.get(signerB58);
    if (!sigStr) {
      return { ok: false, error: `Missing Ed25519 signature for signer ${signerB58}` };
    }
    try {
      const pkBytes = parsePubkeyBytes(signerB58);
      const clean = sigStr.startsWith("0x") ? sigStr.slice(2) : sigStr;
      const isHex128 = clean.length === 128 && /^[0-9a-fA-F]+$/.test(clean);
      const sigBytes = isHex128 ? Buffer.from(clean, "hex") : Buffer.from(sigStr, "base64");
      if (sigBytes.length !== 64) {
        return { ok: false, error: `Invalid Ed25519 signature length for signer ${signerB58}` };
      }
      const keyObj = getCachedEd25519PublicKey(signerB58, pkBytes);
      if (!cryptoVerify(null, digest, keyObj, sigBytes)) {
        return { ok: false, error: `Invalid Ed25519 transaction signature for signer ${signerB58}` };
      }
    } catch {
      return { ok: false, error: `Malformed signer pubkey or signature for ${signerB58}` };
    }
  }
  return { ok: true, digestHex: digest.toString("hex") };
}

function corsHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    "content-type": "application/json; charset=utf-8",
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders(extraHeaders),
  });
}

interface PythLazerDirectoryEntry {
  readonly feedId: number;
  readonly symbol: string;
  readonly baseAsset: string;
  readonly name: string;
  readonly assetType: string;
  readonly exponent: number;
  readonly description: string;
  readonly hermesId: string;
}

interface PythLazerDirectoryCache {
  readonly fetchedAtMs: number;
  readonly totalCount: number;
  readonly countsByType: Record<string, number>;
  readonly entries: readonly PythLazerDirectoryEntry[];
}

const PYTH_LAZER_CACHE_TTL_MS = 15 * 60 * 1_000;
let pythLazerDirectoryCache: PythLazerDirectoryCache | null = null;

const LIVE_PRICE_TTL_MS = 60_000;
let gateSpotPriceCache: { fetchedAtMs: number; prices: Map<string, number> } | null = null;
let fxRateCache: { fetchedAtMs: number; usdToCurrency: Record<string, number> } | null = null;
const yahooPriceCache = new Map<string, { fetchedAtMs: number; price: number | null }>();

async function getGateSpotPriceMap(): Promise<Map<string, number>> {
  const now = Date.now();
  if (gateSpotPriceCache && now - gateSpotPriceCache.fetchedAtMs < LIVE_PRICE_TTL_MS) {
    return gateSpotPriceCache.prices;
  }
  const map = new Map<string, number>(gateSpotPriceCache?.prices ?? []);
  try {
    const resp = await fetch("https://api.gateio.ws/api/v4/spot/tickers", {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(4_000),
    });
    if (resp.ok) {
      const rows = (await resp.json()) as Array<{ currency_pair?: string; last?: string }>;
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (!r?.currency_pair || !r.last) continue;
          if (!r.currency_pair.endsWith("_USDT")) continue;
          const base = r.currency_pair.slice(0, -5).toUpperCase();
          const px = Number(r.last);
          if (Number.isFinite(px) && px > 0) {
            map.set(base, px);
          }
        }
      }
      gateSpotPriceCache = { fetchedAtMs: now, prices: map };
    }
  } catch {
    // Keep previous cached prices if Gate is unreachable
  }
  return map;
}

async function getFrankfurterFxRates(): Promise<Record<string, number>> {
  const now = Date.now();
  if (fxRateCache && now - fxRateCache.fetchedAtMs < 5 * 60_000) {
    return fxRateCache.usdToCurrency;
  }
  try {
    const resp = await fetch("https://api.frankfurter.app/latest?from=USD", {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(3_500),
    });
    if (resp.ok) {
      const json = (await resp.json()) as { rates?: Record<string, number> };
      if (json?.rates && typeof json.rates === "object") {
        const rates = { USD: 1, ...json.rates };
        fxRateCache = { fetchedAtMs: now, usdToCurrency: rates };
        return rates;
      }
    }
  } catch {
    // Keep stale rates if offline
  }
  return fxRateCache?.usdToCurrency ?? {};
}

function mapPythEntryToYahooSymbol(entry: PythLazerDirectoryEntry): string | null {
  const sym = entry.symbol.toUpperCase();
  const base = entry.baseAsset.toUpperCase();
  if (entry.assetType === "equity") {
    const eqMatch = sym.match(/^EQUITY\.([A-Z]{2})\.([A-Z0-9.-]+)\//);
    if (eqMatch) {
      const region = eqMatch[1];
      const ticker = eqMatch[2]!.replace(/\./g, "-");
      if (region === "US") return ticker;
      if (region === "GB") return `${ticker}.L`;
      if (region === "DE") return `${ticker}.DE`;
      if (region === "FR") return `${ticker}.PA`;
      if (region === "JP") return `${ticker}.T`;
      if (region === "HK") return `${ticker}.HK`;
      if (region === "CA") return `${ticker}.TO`;
      return ticker;
    }
    if (/^[A-Z]{1,6}$/.test(base)) return base;
    return null;
  }
  if (entry.assetType === "metal" || entry.assetType === "commodity") {
    if (base.startsWith("XAU") || sym.includes("XAU") || sym.includes("GOLD")) return "GC=F";
    if (base.startsWith("XAG") || sym.includes("XAG") || sym.includes("SILVER")) return "SI=F";
    if (base.startsWith("XPT") || sym.includes("XPT") || sym.includes("PLATINUM")) return "PL=F";
    if (base.startsWith("XPD") || sym.includes("XPD") || sym.includes("PALLADIUM")) return "PA=F";
    if (base.startsWith("XCU") || sym.includes("XCU") || sym.includes("COPPER") || base === "HG") return "HG=F";
    if (sym.includes("WTI") || sym.includes("USOIL") || sym.includes("CRUDE")) return "CL=F";
    if (sym.includes("BRENT") || sym.includes("UKOIL")) return "BZ=F";
    if (sym.includes("NATGAS") || sym.includes("NATURALGAS") || base === "NG") return "NG=F";
    if (sym.includes("RBOB") || sym.includes("GASOLINE")) return "RB=F";
    if (sym.includes("HEATING") || base === "HO") return "HO=F";
    if (sym.includes("WHEAT") || base === "ZW") return "ZW=F";
    if (sym.includes("CORN") || base === "ZC") return "ZC=F";
    if (sym.includes("SOY") || base === "ZS") return "ZS=F";
    if (sym.includes("COFFEE") || base === "KC") return "KC=F";
    if (sym.includes("COCOA") || base === "CC") return "CC=F";
    if (sym.includes("SUGAR") || base === "SB") return "SB=F";
    if (sym.includes("COTTON") || base === "CT") return "CT=F";
    if (sym.includes("CATTLE") || base === "LE") return "LE=F";
    if (sym.includes("HOG") || base === "HE") return "HE=F";
    if (sym.includes("LUMBER")) return "LBR=F";
    if (sym.includes("OAT")) return "ZO=F";
    if (sym.includes("ORANGE")) return "OJ=F";
    return null;
  }
  if (entry.assetType === "interest-rate" || entry.assetType === "macro") {
    if (base.includes("US10Y") || sym.includes("US10Y")) return "^TNX";
    if (base.includes("US30Y") || sym.includes("US30Y")) return "^TYX";
    if (base.includes("US5Y") || sym.includes("US5Y")) return "^FVX";
    if (base.includes("US3M") || base.includes("US1M") || base.includes("US6M") || sym.includes("US3M")) return "^IRX";
    return null;
  }
  if (entry.assetType === "crypto-redemption-rate" || entry.assetType === "nav") {
    const token = base.split("/")[0]!.replace(/[^A-Z0-9]/g, "");
    if (["MSOL", "JITOSOL", "STETH", "WSTETH", "RETH", "CBETH", "PAXG", "XAUT", "SOL", "ETH", "BTC"].includes(token)) {
      return `${token}-USD`;
    }
    return null;
  }
  if (entry.assetType === "fx") {
    const fxMatch = sym.match(/([A-Z]{3})\/([A-Z]{3})/);
    if (fxMatch) return `${fxMatch[1]}${fxMatch[2]}=X`;
  }
  return null;
}

async function fetchYahooSinglePrice(yahooSym: string): Promise<number | null> {
  const now = Date.now();
  const cached = yahooPriceCache.get(yahooSym);
  if (cached && now - cached.fetchedAtMs < LIVE_PRICE_TTL_MS) {
    return cached.price;
  }
  try {
    const resp = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?range=1d&interval=1d`,
      {
        headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
        signal: AbortSignal.timeout(2_600),
      }
    );
    if (!resp.ok) {
      yahooPriceCache.set(yahooSym, { fetchedAtMs: now, price: null });
      return null;
    }
    const json = (await resp.json()) as {
      chart?: { result?: Array<{ meta?: { regularMarketPrice?: number; previousClose?: number } }> };
    };
    const meta = json?.chart?.result?.[0]?.meta;
    const px =
      typeof meta?.regularMarketPrice === "number" && meta.regularMarketPrice > 0
        ? meta.regularMarketPrice
        : typeof meta?.previousClose === "number" && meta.previousClose > 0
          ? meta.previousClose
          : null;
    yahooPriceCache.set(yahooSym, { fetchedAtMs: now, price: px });
    return px;
  } catch {
    yahooPriceCache.set(yahooSym, { fetchedAtMs: now, price: null });
    return null;
  }
}

const YAHOO_TF_PARAMS: Readonly<Record<CandleTimeframeKey, { interval: string; range: string }>> = {
  "1m": { interval: "1m", range: "1d" },
  "5m": { interval: "5m", range: "5d" },
  "15m": { interval: "15m", range: "5d" },
  "1h": { interval: "60m", range: "1mo" },
  "4h": { interval: "60m", range: "3mo" },
  "1d": { interval: "1d", range: "1y" },
  "1w": { interval: "1wk", range: "2y" },
};

async function fetchYahooHistoricalCandles(
  yahooSym: string,
  tf: CandleTimeframeKey
): Promise<CandleTickDto[]> {
  const params = YAHOO_TF_PARAMS[tf];
  try {
    const resp = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?interval=${encodeURIComponent(params.interval)}&range=${encodeURIComponent(params.range)}`,
      {
        headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
        signal: AbortSignal.timeout(4_500),
      }
    );
    if (!resp.ok) return [];
    const json = (await resp.json()) as {
      chart?: {
        result?: Array<{
          timestamp?: number[];
          indicators?: {
            quote?: Array<{
              open?: Array<number | null>;
              high?: Array<number | null>;
              low?: Array<number | null>;
              close?: Array<number | null>;
              volume?: Array<number | null>;
            }>;
          };
        }>;
      };
    };
    const r0 = json?.chart?.result?.[0];
    const tsList = r0?.timestamp;
    const q0 = r0?.indicators?.quote?.[0];
    if (!Array.isArray(tsList) || !q0) return [];
    const opens = q0.open ?? [];
    const highs = q0.high ?? [];
    const lows = q0.low ?? [];
    const closes = q0.close ?? [];
    const vols = q0.volume ?? [];
    const bars: CandleTickDto[] = [];
    for (let i = 0; i < tsList.length; i += 1) {
      const tsSec = tsList[i];
      const o = opens[i];
      const h = highs[i];
      const l = lows[i];
      const c = closes[i];
      if (
        typeof tsSec !== "number" ||
        typeof o !== "number" ||
        typeof h !== "number" ||
        typeof l !== "number" ||
        typeof c !== "number" ||
        !(o > 0 && h > 0 && l > 0 && c > 0)
      ) {
        continue;
      }
      const v = vols[i];
      bars.push({
        tsMs: tsSec * 1_000,
        slot: 0,
        open: o,
        high: Math.max(o, h, l, c),
        low: Math.min(o, h, l, c),
        close: c,
        volumeLots: typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0,
        source: "pyth-benchmarks",
      });
    }
    const clean = sanitizeCandlesStrict(bars);
    if (clean.length < 2) return [];
    if (tf === "4h") {
      return aggregateCandleTicksToTimeframe(clean, "4h");
    }
    return clean;
  } catch {
    return [];
  }
}

interface DynamicFeedCandleSources {
  readonly gatePair?: string;
  readonly coingeckoId?: string;
  readonly benchmarksSymbol?: string;
  readonly yahooSymbol?: string;
}

async function resolveDynamicFeedCandleSources(feedId: number): Promise<DynamicFeedCandleSources> {
  const staticEntry = getPythFeedById(feedId);
  let dynamicEntry: PythLazerDirectoryEntry | undefined;
  const cachedDir = pythLazerDirectoryCache ?? (await getCachedPythLazerDirectory());
  if (cachedDir) {
    dynamicEntry = cachedDir.entries.find((e) => e.feedId === feedId);
  }
  const benchmarksSymbol =
    PYTH_BENCHMARKS_SYMBOL_BY_FEED[feedId] ??
    staticEntry?.benchmarksSymbol ??
    dynamicEntry?.symbol;
  let gatePair = staticEntry?.gatePair;
  if (
    !gatePair &&
    dynamicEntry &&
    (dynamicEntry.assetType === "crypto" ||
      dynamicEntry.assetType === "crypto-index" ||
      dynamicEntry.assetType === "funding-rate")
  ) {
    const cleanBase = dynamicEntry.baseAsset
      .split("/")[0]!
      .replace(/[^A-Z0-9]/gi, "")
      .toUpperCase();
    if (cleanBase.length >= 2 && cleanBase.length <= 10 && cleanBase !== "USDT") {
      gatePair = `${cleanBase}_USDT`;
    }
  }
  const yahooSymbol = dynamicEntry ? (mapPythEntryToYahooSymbol(dynamicEntry) ?? undefined) : undefined;
  return {
    gatePair,
    coingeckoId: staticEntry?.coingeckoId,
    benchmarksSymbol,
    yahooSymbol,
  };
}

interface LiveNewsArticleDto {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly publisher: string;
  readonly publishedAtMs: number;
  readonly thumbnailUrl?: string;
  readonly source: "yahoo" | "google-news";
}

const LIVE_NEWS_CACHE_TTL_MS = 5 * 60_000;
const liveNewsCache = new Map<string, { fetchedAtMs: number; items: readonly LiveNewsArticleDto[] }>();

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .trim();
}

function buildSmartNewsQueries(
  rawSymbol: string,
  rawTitle: string,
  category: string
): { yahooQuery: string | null; rssQuery: string } {
  const symClean = rawSymbol
    .toUpperCase()
    .replace(/-PERP$/i, "")
    .replace(/-CLOSE-24H$/i, "")
    .replace(/-RANGE$/i, "")
    .replace(/-\d+-\d+H$/i, "")
    .replace(/\/USD$/i, "")
    .replace(/[^A-Z0-9/.-]/g, "")
    .trim();

  const knownCryptoNames: Readonly<Record<string, string>> = {
    SOL: "Solana SOL crypto",
    BTC: "Bitcoin BTC crypto",
    ETH: "Ethereum ETH crypto",
    JUP: "Jupiter JUP Solana crypto",
    WIF: "dogwifhat WIF Solana crypto",
    BONK: "BONK Solana crypto",
    PYTH: "Pyth Network oracle crypto",
    JTO: "Jito Solana MEV crypto",
    JITOSOL: "JitoSOL Solana staking",
    RAY: "Raydium Solana DEX",
    DRIFT: "Drift Protocol Solana",
    HYPE: "Hyperliquid HYPE crypto",
    SUI: "Sui crypto token",
    DOGE: "Dogecoin DOGE crypto",
    AVAX: "Avalanche AVAX crypto",
    LINK: "Chainlink LINK crypto",
    ARB: "Arbitrum ARB crypto",
    ONDO: "Ondo Finance RWA crypto",
    PENGU: "Pudgy Penguins PENGU crypto",
    SHIB: "Shiba Inu SHIB crypto",
    PEPE: "PEPE coin crypto",
  };

  const baseToken = symClean.split("/")[0] ?? symClean;
  if (symClean.includes("FOMC") || rawTitle.toLowerCase().includes("federal reserve") || rawTitle.toLowerCase().includes("fed ")) {
    return { yahooQuery: "SPY", rssQuery: "Federal Reserve FOMC interest rate decision" };
  }
  if (symClean.includes("CPI") || rawTitle.toLowerCase().includes("inflation") || rawTitle.toLowerCase().includes("cpi")) {
    return { yahooQuery: "SPY", rssQuery: "US CPI inflation report Federal Reserve" };
  }
  if (knownCryptoNames[baseToken]) {
    const yahooCryptoTerm: Readonly<Record<string, string>> = {
      SOL: "Solana",
      BTC: "Bitcoin",
      ETH: "Ethereum",
      JUP: "Solana",
      WIF: "Solana",
      BONK: "Solana",
      PYTH: "Solana",
      JTO: "Solana",
      JITOSOL: "Solana",
      RAY: "Solana",
      DRIFT: "Solana",
      HYPE: "Crypto",
      SUI: "Crypto",
      DOGE: "Dogecoin",
      AVAX: "Crypto",
      LINK: "Chainlink",
      ARB: "Ethereum",
      ONDO: "Crypto",
      PENGU: "Solana",
      SHIB: "Crypto",
      PEPE: "Crypto",
    };
    return {
      yahooQuery: yahooCryptoTerm[baseToken] ?? "Solana",
      rssQuery: knownCryptoNames[baseToken]!,
    };
  }
  if (category === "commodities" || symClean.includes("XAU") || symClean.includes("GOLD")) {
    if (symClean.includes("XAU") || symClean.includes("GOLD")) return { yahooQuery: "Gold", rssQuery: "Gold price XAU market news" };
    if (symClean.includes("XAG") || symClean.includes("SILVER")) return { yahooQuery: "Silver", rssQuery: "Silver price XAG market news" };
    if (symClean.includes("BRENT")) return { yahooQuery: "Crude Oil", rssQuery: "Brent crude oil price OPEC news" };
    if (symClean.includes("WTI") || symClean.includes("OIL")) return { yahooQuery: "Crude Oil", rssQuery: "WTI crude oil price energy news" };
    if (symClean.includes("NATGAS") || symClean.includes("GAS")) return { yahooQuery: "Natural Gas", rssQuery: "Natural gas price futures news" };
    if (symClean.includes("XCU") || symClean.includes("COPPER")) return { yahooQuery: "Copper", rssQuery: "Copper price futures metals news" };
  }
  if (category === "forex" || /^[A-Z]{3}\/[A-Z]{3}$/.test(symClean)) {
    return { yahooQuery: symClean, rssQuery: `${symClean} forex exchange rate central bank` };
  }
  if (category === "stocks" || /^[A-Z]{1,5}$/.test(baseToken)) {
    return {
      yahooQuery: baseToken,
      rssQuery: rawTitle && rawTitle.length > 4 ? `${baseToken} ${rawTitle.slice(0, 40)} market` : `${baseToken} stock price news`,
    };
  }
  const fallbackTopic = rawTitle.trim().replace(/[?]/g, "").slice(0, 72) || symClean || "Solana DeFi markets";
  return { yahooQuery: "Solana", rssQuery: fallbackTopic };
}

let cryptoRssNewsCache: { fetchedAtMs: number; items: readonly LiveNewsArticleDto[] } | null = null;

async function getCryptoEditorialRssNews(): Promise<readonly LiveNewsArticleDto[]> {
  const now = Date.now();
  if (cryptoRssNewsCache && now - cryptoRssNewsCache.fetchedAtMs < LIVE_NEWS_CACHE_TTL_MS) {
    return cryptoRssNewsCache.items;
  }
  const feeds: ReadonlyArray<readonly [string, string]> = [
    ["Cointelegraph", "https://cointelegraph.com/rss"],
    ["Decrypt", "https://decrypt.co/feed"],
  ];
  const out: LiveNewsArticleDto[] = [];
  await Promise.all(
    feeds.map(async ([pubName, feedUrl]) => {
      try {
        const resp = await fetch(feedUrl, {
          headers: { "user-agent": "Mozilla/5.0", accept: "application/rss+xml, application/xml, text/xml" },
          signal: AbortSignal.timeout(3_500),
        });
        if (!resp.ok) return;
        const xml = await resp.text();
        const items = xml.matchAll(/<item>([\s\S]*?)<\/item>/g);
        let count = 0;
        for (const m of items) {
          if (count >= 18) break;
          const block = m[1] ?? "";
          const titleRaw = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? "";
          const linkRaw = block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? "";
          const pubRaw = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] ?? "";
          const imgRaw = block.match(/<(?:media:content|media:thumbnail|enclosure)[^>]+url="(https:\/\/[^"]+)"/i)?.[1];
          const cleanTitle = decodeXmlEntities(titleRaw);
          const cleanLink = decodeXmlEntities(linkRaw);
          if (!cleanTitle || !cleanLink.startsWith("https://")) continue;
          const parsedTs = Date.parse(decodeXmlEntities(pubRaw));
          out.push({
            id: `ed-${pubName.toLowerCase()}-${count}-${parsedTs || now}`,
            title: cleanTitle,
            url: cleanLink,
            publisher: pubName,
            publishedAtMs: Number.isFinite(parsedTs) ? parsedTs : now,
            thumbnailUrl: imgRaw ? decodeXmlEntities(imgRaw) : undefined,
            source: "yahoo",
          });
          count += 1;
        }
      } catch {
        // Non-fatal RSS miss
      }
    })
  );
  out.sort((a, b) => b.publishedAtMs - a.publishedAtMs);
  if (out.length > 0) {
    cryptoRssNewsCache = { fetchedAtMs: now, items: out };
  }
  return out;
}

async function fetchLiveNewsForAsset(
  rawSymbol: string,
  rawTitle: string,
  category: string,
  limit = 8
): Promise<{ query: string; items: readonly LiveNewsArticleDto[] }> {
  const { yahooQuery, rssQuery } = buildSmartNewsQueries(rawSymbol, rawTitle, category);
  const cacheKey = `${yahooQuery ?? ""}|${rssQuery.toLowerCase()}`;
  const now = Date.now();
  const cached = liveNewsCache.get(cacheKey);
  if (cached && now - cached.fetchedAtMs < LIVE_NEWS_CACHE_TTL_MS) {
    return { query: rssQuery, items: cached.items.slice(0, limit) };
  }

  const collected: LiveNewsArticleDto[] = [];
  const seenTitles = new Set<string>();
  const addItem = (item: LiveNewsArticleDto) => {
    const norm = item.title.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 48);
    if (!norm || seenTitles.has(norm)) return;
    seenTitles.add(norm);
    collected.push(item);
  };

  const tasks: Promise<void>[] = [];

  if (yahooQuery) {
    tasks.push(
      (async () => {
        try {
          const resp = await fetch(
            `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(yahooQuery)}&newsCount=8&quotesCount=0`,
            {
              headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
              signal: AbortSignal.timeout(3_200),
            }
          );
          if (!resp.ok) return;
          const json = (await resp.json()) as {
            news?: Array<{
              uuid?: string;
              title?: string;
              link?: string;
              publisher?: string;
              providerPublishTime?: number;
              thumbnail?: { resolutions?: Array<{ url?: string; width?: number }> };
            }>;
          };
          for (const n of json?.news ?? []) {
            if (!n?.title || !n?.link || !n.link.startsWith("https://")) continue;
            const thumbs = n.thumbnail?.resolutions ?? [];
            const bestThumb =
              thumbs.find((r) => (r.width ?? 0) >= 140 && r.url?.startsWith("https://"))?.url ??
              thumbs.find((r) => r.url?.startsWith("https://"))?.url;
            addItem({
              id: `yh-${n.uuid ?? collected.length}`,
              title: n.title.trim(),
              url: n.link,
              publisher: (n.publisher ?? "Yahoo Finance").trim(),
              publishedAtMs:
                typeof n.providerPublishTime === "number" && n.providerPublishTime > 0
                  ? n.providerPublishTime * 1_000
                  : now,
              thumbnailUrl: bestThumb,
              source: "yahoo",
            });
          }
        } catch {
          // Non-fatal Yahoo news miss
        }
      })()
    );
  }

  tasks.push(
    (async () => {
      try {
        const resp = await fetch(
          `https://news.google.com/rss/search?q=${encodeURIComponent(rssQuery)}&hl=en-US&gl=US&ceid=US:en`,
          {
            headers: { "user-agent": "Mozilla/5.0", accept: "application/rss+xml, application/xml, text/xml" },
            signal: AbortSignal.timeout(3_500),
          }
        );
        if (!resp.ok) return;
        const xml = await resp.text();
        const matches = xml.matchAll(
          /<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<link>([\s\S]*?)<\/link>[\s\S]*?<pubDate>([\s\S]*?)<\/pubDate>(?:[\s\S]*?<source[^>]*>([\s\S]*?)<\/source>)?[\s\S]*?<\/item>/g
        );
        let idx = 0;
        for (const m of matches) {
          if (idx >= 12) break;
          const rawT = decodeXmlEntities(m[1] ?? "");
          const link = decodeXmlEntities(m[2] ?? "");
          const pubRaw = decodeXmlEntities(m[3] ?? "");
          const srcTag = decodeXmlEntities(m[4] ?? "");
          if (!rawT || !link.startsWith("https://")) continue;
          const dashParts = rawT.split(" - ");
          const publisher =
            srcTag || (dashParts.length > 1 ? dashParts[dashParts.length - 1]!.trim() : "News");
          const cleanTitle =
            dashParts.length > 1 ? dashParts.slice(0, -1).join(" - ").trim() : rawT;
          const parsedTs = Date.parse(pubRaw);
          addItem({
            id: `gn-${idx}-${parsedTs || now}`,
            title: cleanTitle,
            url: link,
            publisher,
            publishedAtMs: Number.isFinite(parsedTs) ? parsedTs : now,
            source: "google-news",
          });
          idx += 1;
        }
      } catch {
        // Non-fatal Google News RSS miss
      }
    })()
  );

  // Also pull photo-rich Cointelegraph & Decrypt RSS articles for crypto / general markets
  const isCryptoContext =
    category === "solana" ||
    category === "crypto" ||
    category === "all" ||
    /sol|btc|eth|jup|wif|bonk|crypto|defi|pyth|jito/i.test(`${rawSymbol} ${rawTitle} ${rssQuery}`);
  if (isCryptoContext) {
    tasks.push(
      (async () => {
        const editorial = await getCryptoEditorialRssNews();
        const terms = `${rawSymbol} ${rssQuery}`
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((t) => t.length >= 3 && !["perp", "usd", "crypto", "price", "news", "market", "close", "24h"].includes(t));
        const matched = editorial.filter((item) => {
          const hay = item.title.toLowerCase();
          return terms.some((t) => hay.includes(t));
        });
        const chosen = matched.length >= 2 ? matched : [...matched, ...editorial].slice(0, 6);
        for (const item of chosen) {
          addItem(item);
        }
      })()
    );
  }

  await Promise.all(tasks);
  // Prioritize photo-rich editorial articles first, then newest first
  collected.sort((a, b) => {
    const aHasThumb = a.thumbnailUrl ? 0 : 1;
    const bHasThumb = b.thumbnailUrl ? 0 : 1;
    if (aHasThumb !== bHasThumb) return aHasThumb - bHasThumb;
    return b.publishedAtMs - a.publishedAtMs;
  });
  const top = collected.slice(0, 12);
  if (top.length > 0) {
    liveNewsCache.set(cacheKey, { fetchedAtMs: now, items: top });
  }
  return { query: rssQuery, items: top.slice(0, limit) };
}

type DiscussionStance = "bullish" | "bearish" | "research";

interface MarketDiscussionPostDto {
  readonly id: string;
  readonly marketKey: string;
  readonly author: string;
  readonly walletShort: string;
  readonly stance: DiscussionStance;
  readonly body: string;
  readonly sourceUrl?: string;
  readonly holderLabel?: string;
  readonly createdAtMs: number;
  upvotes: number;
}

const marketDiscussionRooms = new Map<string, MarketDiscussionPostDto[]>();

function normalizeDiscussionKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 64) || "general";
}

function getOrSeedDiscussionRoom(
  marketKey: string,
  symbolHint?: string,
  titleHint?: string
): MarketDiscussionPostDto[] {
  const existing = marketDiscussionRooms.get(marketKey);
  if (existing) return existing;
  const now = Date.now();
  const label = (symbolHint || titleHint || marketKey).toUpperCase().slice(0, 28);
  const isMacro =
    label.includes("FOMC") ||
    label.includes("CPI") ||
    label.includes("RATE") ||
    (titleHint ?? "").toLowerCase().includes("fed");
  const isPerp = label.includes("PERP") || marketKey.includes("perp");

  const seed: MarketDiscussionPostDto[] = isMacro
    ? [
        {
          id: `seed-${marketKey}-1`,
          marketKey,
          author: "macro_desk.sol",
          walletShort: "7xKp…4mQr",
          stance: "research",
          body: `Tracking front-end yields alongside ${label} implied odds. Pairing YES exposure with a delta hedge cuts required margin ~38% in the same Solana margin account.`,
          holderLabel: "Active Position",
          createdAtMs: now - 42 * 60_000,
          upvotes: 14,
        },
        {
          id: `seed-${marketKey}-2`,
          marketKey,
          author: "rates_vol",
          walletShort: "3nVb…9zLt",
          stance: "bullish",
          body: "Market-implied odds still lag the latest policy commentary — orderbook depth looks attractive on the bid side ahead of cutoff.",
          createdAtMs: now - 19 * 60_000,
          upvotes: 8,
        },
        {
          id: `seed-${marketKey}-3`,
          marketKey,
          author: "delta_neutral",
          walletShort: "9pQw…2cHx",
          stance: "bearish",
          body: "Fading the consensus spike here; keeping downside capped via 2x zero-liquidation collar floor so tail risk stays strictly bounded.",
          createdAtMs: now - 7 * 60_000,
          upvotes: 5,
        },
      ]
    : [
        {
          id: `seed-${marketKey}-1`,
          marketKey,
          author: "sol_basis.sol",
          walletShort: "8kMn…3rTy",
          stance: "bullish",
          body: isPerp
            ? `Open interest on ${label} is building cleanly while JitoSOL collateral earns staking yield underneath. Pairing with an event hedge keeps the SPAN liquidation buffer wide.`
            : `Orderbook + pm-AMM liquidity on ${label} is tight right now. Buying YES and pairing a small offsetting perp leg in 1 tx cuts initial margin significantly.`,
          holderLabel: "Verified Holder",
          createdAtMs: now - 54 * 60_000,
          upvotes: 19,
        },
        {
          id: `seed-${marketKey}-2`,
          marketKey,
          author: "pyth_quant",
          walletShort: "5dRt…8wLp",
          stance: "research",
          body: `Checked the 9-node SPAN Risk Simulator at -10% and +10% spot shocks — cross-margining ${label} inside one account offsets the worst-case Target 1+ hinge cleanly.`,
          createdAtMs: now - 23 * 60_000,
          upvotes: 12,
        },
        {
          id: `seed-${marketKey}-3`,
          marketKey,
          author: "fade_the_wick",
          walletShort: "4vCx…6nKm",
          stance: "bearish",
          body: `Watching resistance overhead on ${label} before sizing up. Good spot to express a capped downside view without getting wicked out.`,
          createdAtMs: now - 9 * 60_000,
          upvotes: 6,
        },
      ];
  marketDiscussionRooms.set(marketKey, seed);
  return seed;
}

function summarizeDiscussionSentiment(posts: readonly MarketDiscussionPostDto[]) {
  let bullish = 0;
  let bearish = 0;
  let research = 0;
  for (const p of posts) {
    if (p.stance === "bullish") bullish += 1;
    else if (p.stance === "bearish") bearish += 1;
    else research += 1;
  }
  const directional = bullish + bearish;
  const bullishPct = directional > 0 ? Math.round((bullish / directional) * 100) : 50;
  return {
    total: posts.length,
    bullish,
    bearish,
    research,
    bullishPct,
    bearishPct: 100 - bullishPct,
  };
}

async function enrichPythEntriesWithLivePrices(
  entries: readonly PythLazerDirectoryEntry[]
): Promise<Array<PythLazerDirectoryEntry & { priceUsd: number | null; priceKind: "usd" | "fx" | "yield" }>> {
  const needsCrypto = entries.some(
    (e) =>
      e.assetType === "crypto" ||
      e.assetType === "crypto-index" ||
      e.assetType === "crypto-redemption-rate" ||
      e.assetType === "funding-rate" ||
      e.assetType === "nav"
  );
  const needsFx = entries.some((e) => e.assetType === "fx");
  const [gateMap, fxRates] = await Promise.all([
    needsCrypto ? getGateSpotPriceMap() : Promise.resolve(new Map<string, number>()),
    needsFx ? getFrankfurterFxRates() : Promise.resolve({} as Record<string, number>),
  ]);

  return Promise.all(
    entries.map(async (entry) => {
      const baseRaw = entry.baseAsset.toUpperCase();
      const baseToken = baseRaw.split("/")[0]!.replace(/[^A-Z0-9]/g, "");
      if (entry.assetType === "interest-rate") {
        const ySym = mapPythEntryToYahooSymbol(entry);
        const px = ySym ? await fetchYahooSinglePrice(ySym) : null;
        return { ...entry, priceUsd: px, priceKind: "yield" as const };
      }
      if (
        entry.assetType === "crypto" ||
        entry.assetType === "crypto-index" ||
        entry.assetType === "crypto-redemption-rate" ||
        entry.assetType === "nav"
      ) {
        const direct = gateMap.get(baseToken);
        if (direct !== undefined) return { ...entry, priceUsd: direct, priceKind: "usd" as const };
        const stripped = baseToken.replace(/USD$/, "");
        const alt = gateMap.get(stripped);
        if (alt !== undefined) return { ...entry, priceUsd: alt, priceKind: "usd" as const };
        const ySym = mapPythEntryToYahooSymbol(entry);
        if (ySym) {
          const px = await fetchYahooSinglePrice(ySym);
          if (px !== null) return { ...entry, priceUsd: px, priceKind: "usd" as const };
        }
        return { ...entry, priceUsd: null, priceKind: "usd" as const };
      }
      if (entry.assetType === "fx") {
        const m = entry.symbol.toUpperCase().match(/([A-Z]{3})\/([A-Z]{3})/);
        if (m) {
          const rBase = fxRates[m[1]!];
          const rQuote = fxRates[m[2]!];
          if (typeof rBase === "number" && typeof rQuote === "number" && rBase > 0) {
            return { ...entry, priceUsd: Number((rQuote / rBase).toFixed(4)), priceKind: "fx" as const };
          }
        }
        const ySym = mapPythEntryToYahooSymbol(entry);
        const px = ySym ? await fetchYahooSinglePrice(ySym) : null;
        return { ...entry, priceUsd: px, priceKind: "fx" as const };
      }
      const ySym = mapPythEntryToYahooSymbol(entry);
      if (ySym) {
        const px = await fetchYahooSinglePrice(ySym);
        return { ...entry, priceUsd: px, priceKind: "usd" as const };
      }
      return { ...entry, priceUsd: null, priceKind: "usd" as const };
    })
  );
}

function parsePythBaseAsset(name: string, symbol: string): string {
  const fromSym = symbol
    .replace(/^(Crypto\.NAV|Crypto|Equity\.[A-Z]{2}|Equity\.Index|Equity|FX|Metal|Commodities|InterestRate|Rates)\./i, "")
    .replace(/\.RR$/i, "")
    .replace(/\/USD$/i, "")
    .replace(/-USD$/i, "")
    .trim()
    .toUpperCase();
  if (fromSym.length > 0 && fromSym.length <= 14) {
    return fromSym.replace(/[^A-Z0-9./-]/g, "");
  }
  const cleanName = name
    .trim()
    .toUpperCase()
    .replace(/\/USD$/i, "")
    .replace(/USD$/, "");
  if (cleanName.length > 0 && cleanName.length <= 14) {
    return cleanName.replace(/[^A-Z0-9./-]/g, "");
  }
  return (name.trim().toUpperCase().slice(0, 14) || "ASSET").replace(/[^A-Z0-9./-]/g, "");
}

async function getCachedPythLazerDirectory(): Promise<PythLazerDirectoryCache | null> {
  const now = Date.now();
  if (pythLazerDirectoryCache && now - pythLazerDirectoryCache.fetchedAtMs < PYTH_LAZER_CACHE_TTL_MS) {
    return pythLazerDirectoryCache;
  }
  try {
    const resp = await fetch("https://history.pyth-lazer.dourolabs.app/history/v1/symbols", {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!resp.ok) return pythLazerDirectoryCache;
    const raw = (await resp.json()) as unknown;
    if (!Array.isArray(raw)) return pythLazerDirectoryCache;
    const entries: PythLazerDirectoryEntry[] = [];
    const countsByType: Record<string, number> = {};
    for (const row of raw) {
      if (!row || typeof row !== "object") continue;
      const item = row as Record<string, unknown>;
      const feedId = Number(item.pyth_lazer_id);
      if (!Number.isInteger(feedId) || feedId <= 0 || feedId > 65535) continue;
      const state = typeof item.state === "string" ? item.state.toLowerCase() : "stable";
      if (state === "deprecated" || state === "inactive") continue;
      const symbol = typeof item.symbol === "string" ? item.symbol.trim() : "";
      const name = typeof item.name === "string" ? item.name.trim() : symbol;
      if (!symbol && !name) continue;
      const assetType = typeof item.asset_type === "string" ? item.asset_type.toLowerCase() : "crypto";
      const description = typeof item.description === "string" ? item.description.trim() : name;
      const exponent = Number.isFinite(Number(item.exponent)) ? Number(item.exponent) : -8;
      const hermesId = typeof item.hermes_id === "string" ? item.hermes_id : "";
      entries.push({
        feedId,
        symbol: symbol || name,
        baseAsset: parsePythBaseAsset(name, symbol || name),
        name: name || symbol,
        assetType,
        exponent,
        description,
        hermesId,
      });
      countsByType[assetType] = (countsByType[assetType] ?? 0) + 1;
    }
    pythLazerDirectoryCache = {
      fetchedAtMs: now,
      totalCount: entries.length,
      countsByType,
      entries,
    };
    return pythLazerDirectoryCache;
  } catch {
    return pythLazerDirectoryCache;
  }
}

function decodeIxData(ix: { dataHex?: string; dataBase64?: string }): Uint8Array {
  if (ix.dataHex) {
    const clean = ix.dataHex.startsWith("0x") ? ix.dataHex.slice(2) : ix.dataHex;
    return new Uint8Array(Buffer.from(clean, "hex"));
  }
  if (ix.dataBase64) {
    return new Uint8Array(Buffer.from(ix.dataBase64, "base64"));
  }
  return new Uint8Array(0);
}

function normalizeProgramIdBytes(
  programIdStr: string,
  activeProgramIdBytes: Uint8Array = MERIDIAN_PROGRAM_ID_BYTES,
  activeProgramIdStr: string = MERIDIAN_PROGRAM_ID.toBase58()
): Uint8Array {
  if (
    programIdStr === PROGRAM_ID_DISPLAY_STR ||
    programIdStr === MERIDIAN_PROGRAM_ID.toBase58() ||
    programIdStr === activeProgramIdStr
  ) {
    return activeProgramIdBytes;
  }
  return parsePubkeyBytes(programIdStr);
}

function buildDevnetGenesisShell(
  programId: PublicKey,
  manifest: DevnetManifest | null
): GenesisContext {
  const zeroPk = new PublicKey(new Uint8Array(32));
  const placeholderKp = Keypair.fromSeed(new Uint8Array(32));
  const [globalConfigPubkey] = deriveGlobalConfigPda(programId);
  const [backstopMlpVault] = deriveLiquidityVaultPda(0, 0, programId);
  const [juniorTailVault] = deriveLiquidityVaultPda(1, 0, programId);
  const [solVaultPubkey] = deriveSolVaultPda(programId);
  const [jitosolVaultPubkey] = deriveJitoSolVaultPda(programId);
  const [jitoRatePda] = deriveJitoRatePda(programId);

  const safePk = (val?: string, fallback: PublicKey = zeroPk): PublicKey => {
    if (!val) return fallback;
    try {
      return new PublicKey(val);
    } catch {
      return fallback;
    }
  };

  return {
    adminKeypair: placeholderKp,
    lazerSignerKeypair: placeholderKp,
    teeEnclaveKeypairs: [0, 1, 2, 3, 4].map(() => placeholderKp),
    mmMakerKeypair: placeholderKp,
    mmMarginPubkey: zeroPk,
    demoTraderKeypair: placeholderKp,
    demoMarginPubkey: zeroPk,
    globalConfigPubkey,
    globalConfigBytes: globalConfigPubkey.toBytes(),
    usdcMint: safePk(manifest?.usdcMint, zeroPk),
    jitosolMint: safePk(manifest?.jitosolMint, zeroPk),
    jitoStakePool: safePk(manifest?.jitoRateAccount, jitoRatePda),
    insuranceVault: safePk(manifest?.insuranceVault, zeroPk),
    adminUsdcAccount: zeroPk,
    solVaultPubkey: safePk(manifest?.solVault, solVaultPubkey),
    jitosolVaultPubkey: safePk(manifest?.jitosolVault, jitosolVaultPubkey),
    backstopMlpVault: safePk(manifest?.backstopMlpVault, backstopMlpVault),
    juniorTailVault: safePk(manifest?.juniorTailVault, juniorTailVault),
    markets: new Map<number, GenesisMarketMeta>(),
    bootSolSpotUsd: 185,
    dynamicSolStrikeUsd: 200,
  };
}

export type CandleTimeframeKey = "1m" | "5m" | "15m" | "1h" | "4h" | "1d" | "1w";

export interface CandleTimeframeSpec {
  readonly tf: CandleTimeframeKey;
  readonly gateInterval: string;
  readonly limit: number;
  readonly ttlMs: number;
  readonly bucketSec: number;
  readonly coingeckoDays: string;
}

export const CANDLE_TIMEFRAME_SPECS: Readonly<Record<CandleTimeframeKey, CandleTimeframeSpec>> = {
  "1m": { tf: "1m", gateInterval: "1m", limit: 300, ttlMs: 30_000, bucketSec: 60, coingeckoDays: "1" },
  "5m": { tf: "5m", gateInterval: "5m", limit: 288, ttlMs: 30_000, bucketSec: 300, coingeckoDays: "1" },
  "15m": { tf: "15m", gateInterval: "15m", limit: 288, ttlMs: 120_000, bucketSec: 900, coingeckoDays: "7" },
  "1h": { tf: "1h", gateInterval: "1h", limit: 336, ttlMs: 120_000, bucketSec: 3_600, coingeckoDays: "14" },
  "4h": { tf: "4h", gateInterval: "4h", limit: 360, ttlMs: 600_000, bucketSec: 14_400, coingeckoDays: "90" },
  "1d": { tf: "1d", gateInterval: "1d", limit: 365, ttlMs: 600_000, bucketSec: 86_400, coingeckoDays: "365" },
  "1w": { tf: "1w", gateInterval: "7d", limit: 156, ttlMs: 600_000, bucketSec: 604_800, coingeckoDays: "max" },
};

export function normalizeCandleTimeframe(raw: string | null | undefined): CandleTimeframeKey | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase();
  if (key in CANDLE_TIMEFRAME_SPECS) {
    return key as CandleTimeframeKey;
  }
  return null;
}

export function candleBucketStartMs(tsMs: number, tf: CandleTimeframeKey): number {
  const bucketMs = CANDLE_TIMEFRAME_SPECS[tf].bucketSec * 1_000;
  if (tf === "1w") {
    // Align weekly buckets to Monday 00:00 UTC (matches Gate.io 7d candlesticks; 1970-01-05 = 345_600s)
    const weekOffsetMs = 345_600_000;
    return Math.floor((tsMs - weekOffsetMs) / bucketMs) * bucketMs + weekOffsetMs;
  }
  return Math.floor(tsMs / bucketMs) * bucketMs;
}

/**
 * Enforce strict ascending timestamps (`bars[i].tsMs > bars[i-1].tsMs`) and valid OHLC invariants
 * (`low <= open, close <= high`, finite positive prices, non-negative volume) on every candle bar.
 */
export function sanitizeCandlesStrict(bars: readonly CandleTickDto[]): CandleTickDto[] {
  const valid: CandleTickDto[] = [];
  for (const raw of bars) {
    if (!Number.isFinite(raw.tsMs) || raw.tsMs <= 0) continue;
    const o = raw.open;
    const h = raw.high;
    const l = raw.low;
    const c = raw.close;
    if (!(Number.isFinite(o) && Number.isFinite(h) && Number.isFinite(l) && Number.isFinite(c))) continue;
    if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;
    valid.push({
      tsMs: Math.floor(raw.tsMs),
      slot: Number.isFinite(raw.slot) ? Math.max(0, Math.floor(raw.slot)) : 0,
      open: o,
      high: Math.max(o, h, l, c),
      low: Math.min(o, h, l, c),
      close: c,
      volumeLots: Number.isFinite(raw.volumeLots) && raw.volumeLots > 0 ? raw.volumeLots : 0,
      source: raw.source,
    });
  }
  if (valid.length <= 1) return valid;
  valid.sort((a, b) => a.tsMs - b.tsMs);

  const out: CandleTickDto[] = [];
  for (const bar of valid) {
    const prev = out[out.length - 1];
    if (prev && prev.tsMs === bar.tsMs) {
      prev.high = Math.max(prev.high, bar.high, prev.open, bar.close);
      prev.low = Math.min(prev.low, bar.low, prev.open, bar.close);
      prev.close = bar.close;
      prev.slot = Math.max(prev.slot, bar.slot);
      prev.volumeLots = Math.max(prev.volumeLots, bar.volumeLots);
      if (bar.source) prev.source = bar.source;
    } else {
      out.push(bar);
    }
  }
  return out;
}

export function aggregateCandleTicksToTimeframe(
  bars: readonly CandleTickDto[],
  tf: CandleTimeframeKey
): CandleTickDto[] {
  const clean = sanitizeCandlesStrict(bars);
  if (clean.length === 0) return [];
  const out: CandleTickDto[] = [];
  for (const bar of clean) {
    const bTs = candleBucketStartMs(bar.tsMs, tf);
    const prev = out[out.length - 1];
    if (prev && prev.tsMs === bTs) {
      prev.high = Math.max(prev.high, bar.high, prev.open, bar.close);
      prev.low = Math.min(prev.low, bar.low, prev.open, bar.close);
      prev.close = bar.close;
      prev.slot = Math.max(prev.slot, bar.slot);
      prev.volumeLots += bar.volumeLots;
      if (bar.source === "meridian-svm") prev.source = "meridian-svm";
    } else {
      out.push({
        tsMs: prev && bTs <= prev.tsMs ? prev.tsMs + 1_000 : bTs,
        slot: bar.slot,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volumeLots: bar.volumeLots,
        source: bar.source,
      });
    }
  }
  return sanitizeCandlesStrict(out);
}

const PYTH_BENCHMARKS_SYMBOL_BY_FEED: Readonly<Record<number, string>> = {
  1: "Crypto.BTC%2FUSD",
  2: "Crypto.ETH%2FUSD",
  6: "Crypto.SOL%2FUSD",
  7: "Crypto.JUP%2FUSD",
  8: "Crypto.WIF%2FUSD",
  9: "Crypto.SUI%2FUSD",
  10: "Crypto.DOGE%2FUSD",
  11: "Crypto.BONK%2FUSD",
  12: "Crypto.AVAX%2FUSD",
  13: "Crypto.LINK%2FUSD",
  14: "Crypto.ARB%2FUSD",
  15: "Crypto.HYPE%2FUSD",
};

function normalizeSymbolToSlug(symbol: string): string {
  return symbol
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function resolveNonCollidingCommunitySlug(
  candidateSlug: string,
  marketId: number,
  existingMarkets?: Map<number, GenesisMarketMeta>,
  clusterCtx?: { readonly clusterHeading?: string; readonly creatorPubkey?: string }
): string {
  const lower = candidateSlug.toLowerCase();
  if (!existingMarkets) return candidateSlug;
  for (const m of existingMarkets.values()) {
    if (m.marketId === marketId) continue;
    // Allow sibling legs of the same contiguous Simplex cluster (2..8 legs) to share their canonical cluster slug.
    const sameSimplexSibling =
      Boolean(clusterCtx?.clusterHeading) &&
      Boolean(clusterCtx?.creatorPubkey) &&
      m.clusterHeading === clusterCtx?.clusterHeading &&
      m.creatorPubkey === clusterCtx?.creatorPubkey &&
      Math.abs(m.marketId - marketId) < 8;
    if (sameSimplexSibling) continue;
    if (
      (m.slug && m.slug.toLowerCase() === lower) ||
      normalizeSymbolToSlug(m.symbol) === lower
    ) {
      return `${candidateSlug}-${marketId}`;
    }
  }
  return candidateSlug;
}

function applyCommunityRecordToMeta(
  meta: GenesisMarketMeta,
  rec: PersistedCommunityMarketRecord | undefined,
  existingMarkets?: Map<number, GenesisMarketMeta>
): GenesisMarketMeta {
  if (!rec) return meta;
  const cm = rec.metadata;
  const effectiveSlug = cm.slug
    ? resolveNonCollidingCommunitySlug(cm.slug, meta.marketId, existingMarkets, {
        clusterHeading: cm.clusterHeading ?? meta.clusterHeading,
        creatorPubkey: cm.creatorPubkey || meta.creatorPubkey,
      })
    : meta.slug;
  return {
    ...meta,
    symbol: cm.symbol || meta.symbol,
    title: cm.title || meta.title,
    question: cm.question ?? meta.question,
    slug: effectiveSlug,
    category: cm.category || meta.category,
    isCommunity: true,
    creatorPubkey: cm.creatorPubkey || meta.creatorPubkey,
    clusterHeading: cm.clusterHeading ?? meta.clusterHeading,
    outcomeLabel: cm.outcomeLabel ?? meta.outcomeLabel,
    imageUrl: cm.imageUrl ?? meta.imageUrl,
    imageSha256: cm.imageSha256 ?? meta.imageSha256,
    imageAttribution: cm.imageAttribution ?? meta.imageAttribution,
    resolutionSummary: cm.resolutionSummary ?? meta.resolutionSummary,
    resolutionSpec: cm.resolutionSpec ?? meta.resolutionSpec,
    resolutionSpecCanonicalJson: cm.resolutionSpec
      ? JSON.stringify(cm.resolutionSpec)
      : meta.resolutionSpecCanonicalJson,
  };
}

function buildDevnetMarketMeta(
  dm: ReturnType<typeof decodeMarketState>,
  marketPkBytes: Uint8Array,
  programId: PublicKey,
  manifest: DevnetManifest | null,
  existingMarkets: Map<number, GenesisMarketMeta>,
  metadataStore?: CommunityMetadataStore
): GenesisMarketMeta {
  const manifestEntry = manifest?.markets?.find((m) => m.marketId === dm.marketId);
  const [derivedSlab] = deriveSlabPda(dm.marketId, programId);
  const [derivedVault] = deriveMarketVaultPda(dm.marketId, programId);
  const slabPubkey =
    dm.orderbookSlab && dm.orderbookSlab !== SYSTEM_PROGRAM_ID.toBase58()
      ? new PublicKey(dm.orderbookSlab)
      : manifestEntry?.slabPda
        ? new PublicKey(manifestEntry.slabPda)
        : derivedSlab;
  const vaultPubkey =
    dm.usdcVault && dm.usdcVault !== SYSTEM_PROGRAM_ID.toBase58()
      ? new PublicKey(dm.usdcVault)
      : manifestEntry?.vaultPda
        ? new PublicKey(manifestEntry.vaultPda)
        : derivedVault;

  let symbol = manifestEntry?.symbol ?? "";
  let title = manifestEntry?.title ?? "";
  let resolutionSummary = manifestEntry?.resolutionSummary;
  let linkedMarketId: number | null | undefined;
  let resolutionSpec: ResolutionSpecV1 | undefined;
  let resolutionSpecCanonicalJson: string | undefined;

  const strikeUsd =
    dm.parametricStrikeQ64 > 0n ? Math.round(Number(dm.parametricStrikeQ64 >> 64n) / 1_000_000) : 0;

  if (dm.marketId === 1) {
    symbol = symbol || "SOL-PERP";
    title = title || "SOL Perpetual";
    resolutionSummary =
      resolutionSummary ?? "Continuous linear perpetual funded hourly against Pyth Lazer SOL/USD.";
    linkedMarketId = 3;
  } else if (dm.marketId === 2) {
    symbol = symbol || "BTC-PERP";
    title = title || "BTC Perpetual";
    resolutionSummary =
      resolutionSummary ?? "Continuous linear perpetual funded hourly against Pyth Lazer BTC/USD.";
    linkedMarketId = null;
  } else if (dm.marketId === 3) {
    const k = strikeUsd > 0 ? strikeUsd : 200;
    symbol = symbol || `SOL-${k}-24H`;
    title = title || `Will SOL close ≥ $${k}?`;
    resolutionSummary =
      resolutionSummary ??
      `Settles YES ($1.00) if Pyth Lazer SOL/USD ≥ $${k} at expiry; otherwise NO ($0.00).`;
    linkedMarketId = 1;
    resolutionSpec = {
      version: "ResolutionSpecV1",
      marketId: 3,
      symbol,
      question: `SOL >= $${k}.00 USD (Parametric Pyth Lazer OR-pm-AMM)`,
      sourceUrl: "https://pyth.network/price-feeds/crypto-sol-usd",
      selector: `pyth_lazer.feed_id(6).price_micro_usdc >= ${k}_000_000`,
      cutoffTsS: Number(dm.expiryTsS),
      comparisonOp: "GTE",
      thresholdBpsOrValue: `${k}.00 USD`,
      voidCondition: "Parametric deterministic settlement via Ed25519-verified Pyth Lazer feed",
      quorumRule: "100% Autonomous Pyth Lazer (<100ms post-expiry)",
    };
    resolutionSpecCanonicalJson = JSON.stringify(resolutionSpec);
  } else if (dm.marketId === 4) {
    symbol = symbol || "FOMC-CUT25";
    title = title || "Will the Fed cut ≥ 25 bps?";
    resolutionSummary =
      resolutionSummary ??
      "3-of-5 Switchboard TEE enclaves attest official FOMC target-rate cut ≥ 25 bps.";
    linkedMarketId = 10;
    resolutionSpec = {
      version: "ResolutionSpecV1",
      marketId: 4,
      symbol: "FOMC-CUT25",
      question: "FOMC Cuts Target Rate >= 25bps at Next Policy Meeting",
      sourceUrl: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
      selector: "federalreserve.gov/fomc/target_range_change_bps <= -25",
      cutoffTsS: Number(dm.expiryTsS),
      comparisonOp: "LTE",
      thresholdBpsOrValue: "-25bps",
      voidCondition: "Meeting cancelled or official statement unavailable 72h post-cutoff -> VOID_50_50",
      quorumRule: "3-of-5 Switchboard TEE Enclaves (5-of-5 required if |outcome - VWAP_300s| > 7500 bps)",
    };
    resolutionSpecCanonicalJson = JSON.stringify(resolutionSpec);
  } else if (dm.marketId === 5 || dm.marketId === 6 || dm.marketId === 7) {
    const idx = dm.isSimplexMarket ? dm.simplexOutcomeIdx : dm.marketId - 5;
    const defaultSyms = ["SOL-RANGE-LOW", "SOL-RANGE-MID", "SOL-RANGE-HIGH"];
    const defaultTitles = [
      "SOL Range Bucket 1/3 (Simplex)",
      "SOL Range Bucket 2/3 (Simplex)",
      "SOL Range Bucket 3/3 (Simplex)",
    ];
    symbol = symbol || defaultSyms[idx] || `SMPX-G${dm.simplexGroupId}-O${idx + 1}`;
    title = title || defaultTitles[idx] || `Simplex Outcome ${idx + 1}/${dm.simplexNOutcomes || 3}`;
    resolutionSummary =
      resolutionSummary ??
      `Mutually exclusive 3-outcome SOL range bucket (${idx + 1}/3); exactly one bucket settles $1.00.`;
    linkedMarketId = dm.marketId === 5 ? 1 : 5;
  } else if (dm.marketId === 8 || dm.isFundingRateEmaEquation) {
    const srcMeta = existingMarkets.get(dm.fundingSourceMarketId);
    const srcSym = srcMeta?.symbol ?? (dm.fundingSourceMarketId === 1 ? "SOL-PERP" : `MKT-${dm.fundingSourceMarketId}`);
    symbol = symbol || (dm.marketId === 8 ? "SOL-FUND-SWAP" : `FUND-${srcSym}`);
    title = title || (dm.marketId === 8 ? "SOL Funding Rate Swap" : `Funding-Rate Perp (${srcSym} EMA @ $${dm.fundingParUsd})`);
    resolutionSummary =
      resolutionSummary ??
      `Boros-native funding-rate perpetual tracking ${srcSym} 8h-EMA APR around $${dm.fundingParUsd} par.`;
    linkedMarketId = dm.fundingSourceMarketId || 1;
  } else if (dm.marketId === 9 || (dm.isEquationMarket && dm.eqOp === 1)) {
    symbol = symbol || "SOL/ETH×1000";
    title = title || "SOL ÷ ETH × 1000";
    resolutionSummary =
      resolutionSummary ??
      "Composable rational equation perpetual settling continuously to (SOL / ETH) × 1000.";
    linkedMarketId = 1;
  } else if (dm.marketId === 10 || dm.isProbWeightedEquation) {
    symbol = symbol || "SOL×P(FOMC)";
    title = title || "SOL × P(FOMC Cut)";
    resolutionSummary =
      resolutionSummary ??
      `Event-weighted equation perpetual tracking SOL spot × P(Market #${dm.eqLinkedEventMktId || 4}).`;
    linkedMarketId = dm.eqLinkedEventMktId || 4;
  } else if (dm.marketId === 32769 || (dm.isMicroSlab && dm.instrumentKind === 0 && !dm.isEquationMarket)) {
    const feedLbl = formatPythFeedLabel(dm.pythLazerFeedId);
    symbol =
      symbol ||
      (dm.marketId === 32769
        ? "MEME-PERP"
        : feedLbl
          ? `${feedLbl}-PERP-${dm.marketId}`
          : `PERP-${dm.marketId}`);
    title =
      title ||
      (dm.marketId === 32769
        ? "MEME Perpetual (Community)"
        : feedLbl
          ? `${feedLbl} Community Perpetual`
          : `Community Perpetual #${dm.marketId}`);
    resolutionSummary =
      resolutionSummary ??
      "Permissionless $500-bond isolated community perpetual (USDC-only margin, zero core MLP contagion).";
    linkedMarketId = null;
  } else if (dm.isContingentPerp) {
    const evMeta = existingMarkets.get(dm.contingentEventMarketId);
    const tgtMeta = existingMarkets.get(dm.contingentTargetPerpMarketId);
    const condLbl = dm.contingentTriggerOutcome === 2 ? "NO" : "YES";
    const tgtSym = tgtMeta?.symbol ?? `PERP-${dm.contingentTargetPerpMarketId}`;
    const evSym = evMeta?.symbol ?? `MKT-${dm.contingentEventMarketId}`;
    symbol = symbol || `${tgtSym}|${condLbl}`;
    title = title || `Contingent ${tgtSym} | IF ${evSym} == ${condLbl}`;
    linkedMarketId = dm.contingentEventMarketId;
  } else if (dm.isSimplexMarket) {
    if (dm.resolutionKind === 2 && dm.pythLazerFeedId === 0) {
      symbol = symbol || `EVENT-C${dm.simplexOutcomeIdx + 1}-${dm.marketId}`;
      title =
        title ||
        `Multi-Choice Event Outcome ${dm.simplexOutcomeIdx + 1}/${dm.simplexNOutcomes}`;
      resolutionSummary =
        resolutionSummary ??
        `Mutually exclusive ${dm.simplexNOutcomes}-outcome real-world event candidate; exactly one outcome settles $1.00 via Verdict TEE Panel + MERIDIAN DCR.`;
      linkedMarketId = dm.simplexAnchorMktId || null;
    } else {
      const feedLbl = formatPythFeedLabel(dm.pythLazerFeedId) || "ASSET";
      symbol = symbol || `${feedLbl}-RNG-${dm.simplexOutcomeIdx + 1}-${dm.marketId}`;
      title = title || `${feedLbl} Price Range Bucket ${dm.simplexOutcomeIdx + 1}/${dm.simplexNOutcomes}`;
      resolutionSummary =
        resolutionSummary ??
        `Mutually exclusive ${dm.simplexNOutcomes}-outcome ${feedLbl} price range bucket; exactly one range settles $1.00.`;
      linkedMarketId = dm.simplexAnchorMktId || null;
    }
  } else if (dm.isEquationMarket) {
    const formula = formatEquationFormula(dm);
    symbol = symbol || `EQ-${dm.marketId}`;
    title = title || `${formula} Perp`;
  } else if (dm.instrumentKind === 1 && strikeUsd > 0) {
    const feedLbl =
      formatPythFeedLabel(dm.pythLazerFeedId) ||
      (dm.riskGroupId === 0 ? "SOL" : dm.riskGroupId === 1 ? "BTC" : "ETH");
    const opStr = dm.comparisonOp === 1 ? "≤" : dm.comparisonOp === 3 ? "<" : "≥";
    symbol = symbol || `${feedLbl}-${strikeUsd}-${dm.marketId}`;
    title = title || `Will ${feedLbl} close ${opStr} $${strikeUsd}?`;
    resolutionSummary =
      resolutionSummary ??
      `Auto-settles YES ($1.00) if Pyth ${feedLbl}/USD ${opStr} $${strikeUsd} at expiry; otherwise NO ($0.00).`;
  } else {
    symbol = symbol || (dm.instrumentKind === 1 ? `EVENT-${dm.marketId}` : `PERP-${dm.marketId}`);
    title = title || (dm.instrumentKind === 1 ? `Community Event #${dm.marketId}` : `Market #${dm.marketId}`);
  }

  const baseMeta: GenesisMarketMeta = {
    marketId: dm.marketId,
    symbol,
    title,
    isCommunity: dm.marketId >= 0x8000 || dm.isMicroSlab,
    resolutionSummary,
    linkedMarketId,
    oracleSource: "pyth-hermes",
    marketPubkey: new PublicKey(marketPkBytes),
    marketBytes: new Uint8Array(marketPkBytes),
    slabPubkey,
    slabBytes: slabPubkey.toBytes(),
    vaultPubkey,
    vaultBytes: vaultPubkey.toBytes(),
    instrumentKind: dm.instrumentKind,
    riskGroupId: dm.riskGroupId,
    resolutionKind: dm.resolutionKind,
    resolutionSpec,
    resolutionSpecCanonicalJson,
    resolutionSpecHash: new Uint8Array(Buffer.from(dm.resolutionSpecHashHex, "hex")),
  };
  return applyCommunityRecordToMeta(baseMeta, metadataStore?.get(dm.marketId), existingMarkets);
}

function resolveMarketMeta(genesis: GenesisContext, idParam: string): GenesisMarketMeta | null {
  const num = Number(idParam);
  if (Number.isInteger(num) && genesis.markets.has(num)) {
    return genesis.markets.get(num)!;
  }
  const upper = idParam.toUpperCase();
  const lower = idParam.toLowerCase();
  for (const m of genesis.markets.values()) {
    if (
      m.symbol.toUpperCase() === upper ||
      m.marketPubkey.toBase58() === idParam ||
      (m.slug && m.slug.toLowerCase() === lower)
    ) {
      return m;
    }
  }
  return null;
}

function findMarketByPubkeyBytes(genesis: GenesisContext, pkBytes: Uint8Array): GenesisMarketMeta | null {
  const b58 = pubkeyToBase58(pkBytes);
  for (const m of genesis.markets.values()) {
    if (m.marketPubkey.toBase58() === b58) return m;
  }
  return null;
}

function resolveMarginPubkeyBytes(
  arena: SvmArena,
  ownerOrMargin: string,
  subaccountId?: number,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): Uint8Array | null {
  let pkBytes: Uint8Array;
  try {
    pkBytes = parsePubkeyBytes(ownerOrMargin);
  } catch {
    return null;
  }
  if (subaccountId !== undefined) {
    // Explicit subaccount lookup: allow direct MarginAccount PDA iff its subaccountId matches,
    // otherwise strictly derive PDA for (owner, subaccountId).
    if (arena.getAccountLen(pkBytes) === MARGIN_ACCOUNT_SIZE) {
      const raw = arena.readSmallIntoScratch(pkBytes, MARGIN_ACCOUNT_SIZE);
      if (raw && new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_MARGIN_ACCOUNT) {
        const decoded = decodeMarginAccount(raw, pkBytes);
        if (decoded.subaccountId === subaccountId) {
          return pkBytes;
        }
      }
    }
    try {
      const [pda] = deriveMarginPda(new PublicKey(pkBytes), subaccountId, programId);
      const pdaBytes = pda.toBytes();
      if (arena.getAccountLen(pdaBytes) === MARGIN_ACCOUNT_SIZE) {
        const raw = arena.readSmallIntoScratch(pdaBytes, MARGIN_ACCOUNT_SIZE);
        if (raw && new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_MARGIN_ACCOUNT) {
          return pdaBytes;
        }
      }
    } catch {
      // ignore
    }
    return null;
  }
  // 1. Direct MarginAccount PDA match
  const directLen = arena.getAccountLen(pkBytes);
  if (directLen === MARGIN_ACCOUNT_SIZE) {
    return pkBytes;
  }
  // 2. Derived MarginAccount PDA from owner wallet (subaccountId = 0)
  try {
    const [pda] = deriveMarginPda(new PublicKey(pkBytes), 0, programId);
    const pdaBytes = pda.toBytes();
    if (arena.getAccountLen(pdaBytes) === MARGIN_ACCOUNT_SIZE) {
      return pdaBytes;
    }
  } catch {
    // ignore
  }
  // 3. Scan existing MarginAccounts matching owner field (+0x08..+0x28)
  const ownerB58 = new PublicKey(pkBytes).toBase58();
  const margins = arena.listAccountsByDisc(DISC_MARGIN_ACCOUNT);
  for (const mPk of margins) {
    const raw = arena.readSmallIntoScratch(mPk, MARGIN_ACCOUNT_SIZE);
    if (!raw) continue;
    const decoded = decodeMarginAccount(raw, mPk);
    if (decoded.owner === ownerB58) return mPk;
  }
  return null;
}

interface DiscoveredMarginAccount {
  subaccountId: number;
  pkBytes: Uint8Array;
  pkB58: string;
  decoded: ReturnType<typeof decodeMarginAccount>;
}

function discoverOwnerSubaccounts(
  arena: SvmArena,
  genesis: GenesisContext,
  ownerPk: PublicKey,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): DiscoveredMarginAccount[] {
  const ownerB58 = ownerPk.toBase58();
  const bySubId = new Map<number, DiscoveredMarginAccount>();

  const candidateSubIds = new Set<number>();
  for (let i = 0; i < 16; i++) candidateSubIds.add(i);
  for (const m of genesis.markets.values()) {
    candidateSubIds.add(m.marketId & 0xffff);
  }

  for (const subId of candidateSubIds) {
    const [pda] = deriveMarginPda(ownerPk, subId, programId);
    const pdaBytes = pda.toBytes();
    if (arena.getAccountLen(pdaBytes) !== MARGIN_ACCOUNT_SIZE) continue;
    const raw = arena.readAccount(pdaBytes);
    if (!raw || raw.byteLength < MARGIN_ACCOUNT_SIZE) continue;
    if (new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) !== DISC_MARGIN_ACCOUNT) continue;
    const decoded = decodeMarginAccount(raw, pdaBytes);
    if (decoded.owner !== ownerB58) continue;
    bySubId.set(decoded.subaccountId, {
      subaccountId: decoded.subaccountId,
      pkBytes: pdaBytes,
      pkB58: pda.toBase58(),
      decoded,
    });
  }

  // Fallback scan of all initialized MarginAccounts to catch any custom subaccountId > 15
  const allMargins = arena.listAccountsByDisc(DISC_MARGIN_ACCOUNT);
  for (const mPk of allMargins) {
    const raw = arena.readAccount(mPk);
    if (!raw || raw.byteLength < MARGIN_ACCOUNT_SIZE) continue;
    const decoded = decodeMarginAccount(raw, mPk);
    if (decoded.owner === ownerB58 && !bySubId.has(decoded.subaccountId)) {
      bySubId.set(decoded.subaccountId, {
        subaccountId: decoded.subaccountId,
        pkBytes: mPk,
        pkB58: pubkeyToBase58(mPk),
        decoded,
      });
    }
  }

  return Array.from(bySubId.values()).sort((a, b) => a.subaccountId - b.subaccountId);
}

function serializeMarginPositions(decodedMargin: ReturnType<typeof decodeMarginAccount>) {
  return {
    perpPositions: decodedMargin.perpPositions.map((p) => ({
      slotIndex: p.slotIndex,
      marketId: p.marketId,
      riskGroupId: p.riskGroupId,
      baseLots: p.baseLots.toString(),
      quoteEntryMicroUsdc: p.quoteEntryMicroUsdc.toString(),
      entryMarkQ64: p.entryMarkQ64.toString(),
      cachedMarkPriceQ64: p.cachedMarkPriceQ64.toString(),
      lockedBidLots: p.lockedBidLots.toString(),
      lockedAskLots: p.lockedAskLots.toString(),
      realizedPnlMicro: p.realizedPnlMicro.toString(),
      isContingentSlot: p.isContingentSlot,
      isAnomalyProfitSlot: p.isAnomalyProfitSlot,
      oiMultInitBps: p.oiMultInitBps,
      oiMultMaintBps: p.oiMultMaintBps,
    })),
    outcomePositions: decodedMargin.outcomePositions.map((o) => ({
      slotIndex: o.slotIndex,
      marketId: o.marketId,
      riskGroupId: o.riskGroupId,
      yesLots: o.yesLots.toString(),
      noLots: o.noLots.toString(),
      lockedOrderLots: o.lockedOrderLots.toString(),
      leverageMode: o.leverageMode,
      collarFloorBps: o.collarFloorBps,
      collarLiqBufferBps: o.collarLiqBufferBps,
      trancheTraderCollateralMicro: o.trancheTraderCollateralMicro.toString(),
      trancheTailDebtMicro: o.trancheTailDebtMicro.toString(),
      cachedMarkProbBps: o.cachedMarkProbBps,
      expiryTsS: Number(o.expiryTsS),
    })),
  };
}

function serializeMarginResponse(
  tel: NonNullable<ReturnType<typeof buildSpanTelemetry>>,
  includeRaw = false
): Record<string, unknown> {
  const { perpPositions, outcomePositions } = serializeMarginPositions(tel.decodedMargin);
  const resp: Record<string, unknown> = {
    marginPubkey: tel.marginPubkey,
    owner: tel.owner,
    subaccountId: tel.decodedMargin.subaccountId,
    slot: tel.span.slot,
    usdcBalanceMicro: tel.usdcBalanceMicro,
    solLamports: tel.solLamports,
    jitosolLamports: tel.jitosolLamports,
    lockedOrderUsdcMicro: tel.lockedOrderUsdcMicro,
    openOrderCount: tel.decodedMargin.openOrderCount,
    anomalyProfitMask: tel.decodedMargin.anomalyProfitMask,
    perpPositions,
    outcomePositions,
    span: tel.span,
  };
  if (includeRaw) {
    resp.rawMarginBase64 = Buffer.from(tel.rawMargin).toString("base64");
  }
  return resp;
}

function buildWsMarginPayload(tel: NonNullable<ReturnType<typeof buildSpanTelemetry>>) {
  const { perpPositions, outcomePositions } = serializeMarginPositions(tel.decodedMargin);
  return {
    // Spread SpanTelemetryDto fields at top level for 100% backward compatibility
    ...tel.span,
    subaccountId: tel.decodedMargin.subaccountId,
    usdcBalanceMicro: tel.usdcBalanceMicro,
    solLamports: tel.solLamports,
    jitosolLamports: tel.jitosolLamports,
    lockedOrderUsdcMicro: tel.lockedOrderUsdcMicro,
    openOrderCount: tel.decodedMargin.openOrderCount,
    anomalyProfitMask: tel.decodedMargin.anomalyProfitMask,
    balances: {
      usdcBalanceMicro: tel.usdcBalanceMicro,
      solLamports: tel.solLamports,
      jitosolLamports: tel.jitosolLamports,
      lockedOrderUsdcMicro: tel.lockedOrderUsdcMicro,
    },
    perpPositions,
    outcomePositions,
    span: tel.span,
  };
}

function computeWsMarginCanonicalHash(payload: ReturnType<typeof buildWsMarginPayload>): bigint | number {
  return Bun.hash(
    JSON.stringify({
      ...payload,
      slot: 0,
      span: { ...payload.span, slot: 0 },
    })
  );
}

function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
    Math.exp(-ax * ax);
  const erf = sign * (1 - poly);
  return 0.5 * (1 + erf);
}

interface PythTvHistoryResponse {
  s: string;
  t?: number[];
  o?: number[];
  h?: number[];
  l?: number[];
  c?: number[];
  v?: number[];
}

function classifyOpcode(op: number): { opcodeHex: string; actionName: string; cuEstimate: number } {
  const opcodeHex = `0x${op.toString(16).padStart(2, "0")}`;
  switch (op) {
    case 0x00:
      return { opcodeHex, actionName: "InitGlobalConfig", cuEstimate: 18_000 };
    case 0x01:
      return { opcodeHex, actionName: "InitMarketAndSlab", cuEstimate: 42_000 };
    case 0x02:
      return { opcodeHex, actionName: "SyncPythLazerAndJito", cuEstimate: 22_000 };
    case 0x03:
      return { opcodeHex, actionName: "SettleParametricMarket", cuEstimate: 28_000 };
    case 0x05:
      return { opcodeHex, actionName: "InitOrFundLiquidityVault", cuEstimate: 20_000 };
    case 0x10:
      return { opcodeHex, actionName: "CancelOrder", cuEstimate: 9_500 };
    case 0x11:
      return { opcodeHex, actionName: "CancelUpToTick", cuEstimate: 14_000 };
    case 0x12:
      return { opcodeHex, actionName: "ReduceOrder", cuEstimate: 9_800 };
    case 0x20:
      return { opcodeHex, actionName: "LiquidatePartialSpan", cuEstimate: 54_000 };
    case 0x21:
      return { opcodeHex, actionName: "ProposeDcrOutcome", cuEstimate: 26_000 };
    case 0x22:
      return { opcodeHex, actionName: "ChallengeDcrOutcome", cuEstimate: 24_000 };
    case 0x23:
      return { opcodeHex, actionName: "FinalizeDcrOutcome", cuEstimate: 22_000 };
    case 0x24:
      return { opcodeHex, actionName: "LiquidateCollarStop", cuEstimate: 36_000 };
    case 0x30:
      return { opcodeHex, actionName: "PlaceMakerOrder", cuEstimate: 16_500 };
    case 0x31:
      return { opcodeHex, actionName: "ProvidePmAmmLiquidity", cuEstimate: 29_000 };
    case 0x32:
      return { opcodeHex, actionName: "OpenTranchedCollar", cuEstimate: 38_000 };
    case 0x40:
      return { opcodeHex, actionName: "ExecuteHybridTrade", cuEstimate: 34_000 };
    case 0x41:
      return { opcodeHex, actionName: "BatchUpdateMarket", cuEstimate: 46_000 };
    case 0x42:
      return { opcodeHex, actionName: "DepositOrWithdrawMargin", cuEstimate: 19_000 };
    case 0x43:
      return { opcodeHex, actionName: "ClaimResolvedPayout", cuEstimate: 21_000 };
    case 0x44:
      return { opcodeHex, actionName: "SettleContingentPerp", cuEstimate: 25_000 };
    case 0x45:
      return { opcodeHex, actionName: "ConvertNegRiskSimplex", cuEstimate: 48_000 };
    case 0x46:
      return { opcodeHex, actionName: "AtomicPairFlow", cuEstimate: 62_000 };
    case 0x47:
      return { opcodeHex, actionName: "ManageMicroSlab", cuEstimate: 24_000 };
    default:
      return { opcodeHex, actionName: `Opcode_${opcodeHex}`, cuEstimate: 20_000 };
  }
}

export function startIndexerServer(opts?: {
  port?: number;
  rpcUrl?: string;
  wsUrl?: string;
  programId?: PublicKey | string;
  richDemo?: boolean;
  bootSolSpotUsd?: number;
  bootBtcSpotUsd?: number;
  bootEthSpotUsd?: number;
  pythBenchmarksBaseUrl?: string;
  gateioBaseUrl?: string;
  coingeckoBaseUrl?: string;
  metadataStorePath?: string | null;
  mediaDir?: string;
  mediaStoreOptions?: Omit<MediaStoreOptions, "mediaDir">;
}): IndexerRuntime {
  const port = opts?.port ?? Number(process.env.PORT ?? 4000);
  const metadataStore = new CommunityMetadataStore(opts?.metadataStorePath);
  const mediaStore = new MarketMediaStore({
    ...opts?.mediaStoreOptions,
    ...(opts?.mediaDir !== undefined ? { mediaDir: opts.mediaDir } : {}),
  });
  const devnetManifest = loadDevnetManifest();
  const effectiveRpcUrl =
    opts?.rpcUrl ??
    process.env.SOLANA_RPC_URL ??
    (process.env.MERIDIAN_DEVNET === "1" ? devnetManifest?.rpcUrl ?? "https://api.devnet.solana.com" : undefined);
  const isDevnetSyncMode = Boolean(effectiveRpcUrl);
  const activeProgramId = isDevnetSyncMode
    ? resolveActiveProgramId({
        programId: opts?.programId,
        forceDevnet: true,
        manifest: devnetManifest,
      })
    : MERIDIAN_PROGRAM_ID;
  const activeProgramIdBytes = activeProgramId.toBytes();
  const activeProgramIdStr = activeProgramId.toBase58();
  const activeStructuredProgramId = resolveActiveStructuredProgramId({
    forceDevnet: isDevnetSyncMode,
    manifest: devnetManifest,
  });
  const richDemo = opts?.richDemo ?? process.env.MERIDIAN_RICH_DEMO === "1";
  const envBootSol = process.env.MERIDIAN_BOOT_SOL_USD ? Number(process.env.MERIDIAN_BOOT_SOL_USD) : undefined;
  const bootSolSpotUsd =
    opts?.bootSolSpotUsd !== undefined
      ? opts.bootSolSpotUsd
      : envBootSol !== undefined && Number.isFinite(envBootSol) && envBootSol > 0
        ? envBootSol
        : undefined;
  const startTimeMs = Date.now();
  const arena = new SvmArena();
  const simArena = new SvmArena();
  const genesis = isDevnetSyncMode
    ? buildDevnetGenesisShell(activeProgramId, devnetManifest)
    : runDeterministicGenesis(arena, {
        richDemo,
        bootSolSpotUsd,
        bootBtcSpotUsd: opts?.bootBtcSpotUsd,
        bootEthSpotUsd: opts?.bootEthSpotUsd,
      });

  // Live Devnet metadata hydrated from on-chain GlobalConfig & rpcSync
  const [devnetLazerStoragePda] = deriveLazerStoragePda(activeProgramId);
  const [devnetJitoRatePda] = deriveJitoRatePda(activeProgramId);
  const devnetState = {
    adminPubkey: devnetManifest?.adminPubkey ?? null as string | null,
    pythLazerStorage: devnetManifest?.lazerStorage ?? devnetLazerStoragePda.toBase58(),
    jitoRateAccount: devnetManifest?.jitoRateAccount ?? devnetJitoRatePda.toBase58(),
    lazerSignerPubkey: null as string | null,
    teeEnclavePubkeys: [] as string[],
    latestVaultBalances: null as DevnetVaultBalances | null,
    bootstrapCount: 0,
    pythBackfillStarted: false,
  };

  const canonicalRuntimeHex = new Set<string>([
    Buffer.from(SYSTEM_PROGRAM_ID.toBytes()).toString("hex"),
    Buffer.from(SPL_TOKEN_PROGRAM_ID.toBytes()).toString("hex"),
    Buffer.from(ED25519_PROGRAM_ID.toBytes()).toString("hex"),
    Buffer.from(SYSVAR_INSTRUCTIONS_ID.toBytes()).toString("hex"),
  ]);
  const makerIndex = new MakerPrefixIndex();
  if (!isDevnetSyncMode) {
    refreshMakerIndexFromArena(arena, makerIndex);
  }
  const sessionTracker = getOrCreateMarketSessionTracker(arena);

  // Bounded ring buffers for trade tape, price/prob candles, protocol activity & signed tx replay deduplication (`[P1-6]`)
  const MAX_TRADES_PER_MARKET = 250;
  const MAX_CANDLES_PER_MARKET = 500;
  const MAX_ACTIVITY_EVENTS = 120;
  const MAX_SEEN_TX_DIGESTS = 16_384;
  const TX_DIGEST_TTL_MS = 15 * 60 * 1_000;
  const MARGIN_WS_MIN_INTERVAL_MS = 250; // <= 4 Hz diff-gated WS margin throttle
  const seenTxDigests = new Map<string, number>();
  const tradesByMarket = new Map<number, TradeFillDto[]>();
  const candlesByMarket = new Map<number, CandleTickDto[]>();
  const activityLog: ActivityEventDto[] = [];
  let activitySeq = 1;
  const lastSentHashByMargin = new Map<string, bigint | number>();
  const lastSentTimeByMargin = new Map<string, number>();
  const pendingMarginTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const subscribedMarginTopics = new Map<string, number>();
  let serverStopped = false;
  let demoNonceSeq = 0;

  // V7.5: Multi-interval real OHLCV cache & singleflight coalescing per `(marketId, tf)`
  const candleTfCache = new Map<string, { candles: CandleTickDto[]; fetchedAtMs: number }>();
  const candleTfInFlight = new Map<string, Promise<CandleTickDto[]>>();
  const gateioBaseUrl = (opts?.gateioBaseUrl ?? "https://api.gateio.ws").replace(/\/+$/, "");
  const coingeckoBaseUrl = (opts?.coingeckoBaseUrl ?? "https://api.coingecko.com").replace(/\/+$/, "");
  const hasCustomCandleEndpoints = Boolean(opts?.gateioBaseUrl || opts?.coingeckoBaseUrl);

  // Live spot ticker cache (Devnet sync mode only) so Devnet markets & charts reflect real current spot prices
  const liveSpotByGatePair = new Map<string, { priceUsd: number; change24hBps: number | null; fetchedAtMs: number }>();
  let liveSpotRefreshTimer: ReturnType<typeof setInterval> | null = null;

  const refreshLiveSpotTickers = async (): Promise<void> => {
    if (!isDevnetSyncMode || serverStopped) return;
    if (process.env.MERIDIAN_OFFLINE === "1" && !hasCustomCandleEndpoints) return;
    const pairs = new Set<string>(["SOL_USDT", "BTC_USDT", "ETH_USDT"]);
    for (const meta of genesis.markets.values()) {
      const raw = arena.readAccount(meta.marketBytes);
      if (!raw || raw.byteLength < MARKET_STATE_SIZE) continue;
      const dm = decodeMarketState(raw);
      const feedA = getPythFeedById(dm.pythLazerFeedId);
      if (feedA?.gatePair) pairs.add(feedA.gatePair);
      if (dm.eqFeedBId) {
        const feedB = getPythFeedById(dm.eqFeedBId);
        if (feedB?.gatePair) pairs.add(feedB.gatePair);
      }
    }
    const nowMs = Date.now();
    await Promise.all(
      Array.from(pairs).map(async (pair) => {
        try {
          const resp = await fetch(
            `${gateioBaseUrl}/api/v4/spot/tickers?currency_pair=${encodeURIComponent(pair)}`,
            { signal: AbortSignal.timeout(4_500), headers: { accept: "application/json" } }
          );
          if (!resp.ok) return;
          const rows = (await resp.json()) as Array<{ last?: string; change_percentage?: string }>;
          const row = Array.isArray(rows) ? rows[0] : undefined;
          const priceUsd = Number(row?.last);
          const chgPct = Number(row?.change_percentage);
          if (Number.isFinite(priceUsd) && priceUsd > 0) {
            liveSpotByGatePair.set(pair, {
              priceUsd,
              change24hBps: Number.isFinite(chgPct) ? Math.round(chgPct * 100) : null,
              fetchedAtMs: nowMs,
            });
          }
        } catch {
          // Keep last cached live spot on transient network blip
        }
      })
    );
  };

  const resolveLiveSpotUsdForMarket = (
    dm: ReturnType<typeof decodeMarketState> | null
  ): { priceUsd: number; change24hBps: number | null } | null => {
    if (!isDevnetSyncMode || !dm || dm.instrumentKind !== 0) return null;
    if (dm.isFundingRateEmaEquation || dm.eqOp === EQ_OP_FUNDING_RATE_EMA) return null;
    const feedA = getPythFeedById(dm.pythLazerFeedId);
    const spotA = feedA?.gatePair ? liveSpotByGatePair.get(feedA.gatePair) : undefined;
    if (!spotA || !(spotA.priceUsd > 0)) return null;
    if (!dm.isEquationMarket) {
      return { priceUsd: spotA.priceUsd, change24hBps: spotA.change24hBps };
    }
    const scale = Math.pow(10, dm.eqScaleExp || 0);
    if (dm.eqOp === EQ_OP_RATIO || dm.eqOp === EQ_OP_PRODUCT || dm.eqOp === EQ_OP_SPREAD) {
      const feedB = getPythFeedById(dm.eqFeedBId);
      const spotB = feedB?.gatePair ? liveSpotByGatePair.get(feedB.gatePair) : undefined;
      if (!spotB || !(spotB.priceUsd > 0)) return null;
      const val =
        dm.eqOp === EQ_OP_RATIO
          ? (spotA.priceUsd / spotB.priceUsd) * scale
          : dm.eqOp === EQ_OP_PRODUCT
            ? spotA.priceUsd * spotB.priceUsd * scale
            : (spotA.priceUsd - spotB.priceUsd) * scale + (dm.eqSpreadBiasUsd || 0);
      if (!(val > 0) || !Number.isFinite(val)) return null;
      return { priceUsd: val, change24hBps: spotA.change24hBps };
    }
    if (dm.eqOp === EQ_OP_PROB_WEIGHTED) {
      let pEvent = 0.64;
      const linkedMeta = genesis.markets.get(dm.eqLinkedEventMktId);
      if (linkedMeta) {
        const rawEv = arena.readAccount(linkedMeta.marketBytes);
        if (rawEv && rawEv.byteLength >= MARKET_STATE_SIZE) {
          const ev = decodeMarketState(rawEv);
          const pCalc = Number((ev.markPriceQ64 * 10_000n) >> 64n) / 10_000;
          if (pCalc > 0 && pCalc <= 1) pEvent = pCalc;
        }
      }
      const val = spotA.priceUsd * pEvent * scale;
      if (!(val > 0) || !Number.isFinite(val)) return null;
      return { priceUsd: val, change24hBps: spotA.change24hBps };
    }
    return null;
  };

  const applyLiveSpotOverlayToDto = (
    dto: MarketSummaryExtendedDto | null,
    meta: GenesisMarketMeta
  ): MarketSummaryExtendedDto | null => {
    if (!dto || !isDevnetSyncMode || meta.instrumentKind !== 0) return dto;
    const raw = arena.readAccount(meta.marketBytes);
    if (!raw || raw.byteLength < MARKET_STATE_SIZE) return dto;
    const dm = decodeMarketState(raw);
    const live = resolveLiveSpotUsdForMarket(dm);
    if (!live) return dto;
    const micro = BigInt(Math.max(1, Math.round(live.priceUsd * 1_000_000)));
    const q64Str = (micro * ONE_Q64).toString();
    return {
      ...dto,
      markPriceQ64: q64Str,
      indexPriceQ64: q64Str,
      change24hBps: live.change24hBps ?? dto.change24hBps,
    };
  };

  type UnifiedBookDto = NonNullable<ReturnType<typeof buildUnifiedBookSnapshot>>["book"];

  const applyLiveSpotOverlayToBook = (book: UnifiedBookDto, meta: GenesisMarketMeta): UnifiedBookDto => {
    if (!isDevnetSyncMode || meta.instrumentKind !== 0) return book;
    const rawM = arena.readAccount(meta.marketBytes);
    if (!rawM || rawM.byteLength < MARKET_STATE_SIZE) return book;
    const dm = decodeMarketState(rawM);
    const live = resolveLiveSpotUsdForMarket(dm);
    if (!live || !(live.priceUsd > 0)) return book;
    const micro = BigInt(Math.max(1, Math.round(live.priceUsd * 1_000_000)));
    const q64Str = (micro * ONE_Q64).toString();
    const tickMicro = Math.max(1, book.tickSizeMicroUsdc || 10_000);
    const liveTick = Math.max(1, Math.round((live.priceUsd * 1_000_000) / tickMicro));
    const bestBidTick = book.bids[0]?.priceBps ?? 0;
    const bestAskTick = book.asks[0]?.priceBps ?? 0;
    const refTick =
      bestBidTick > 0 && bestAskTick > 0
        ? Math.round((bestBidTick + bestAskTick) / 2)
        : bestBidTick || bestAskTick;
    if (refTick > 0 && Math.abs(liveTick - refTick) / refTick > 0.05) {
      const shift = liveTick - refTick;
      return {
        ...book,
        markPriceQ64: q64Str,
        indexPriceQ64: q64Str,
        asks: book.asks.map((l) => ({ ...l, priceBps: Math.max(1, l.priceBps + shift) })),
        bids: book.bids.map((l) => ({ ...l, priceBps: Math.max(1, l.priceBps + shift) })),
      };
    }
    return {
      ...book,
      markPriceQ64: q64Str,
      indexPriceQ64: q64Str,
    };
  };

  const fetchLiveSpotBarsForTimeframe = async (
    feedId: number,
    tf: CandleTimeframeKey
  ): Promise<CandleTickDto[]> => {
    if (process.env.MERIDIAN_OFFLINE === "1" && !hasCustomCandleEndpoints) {
      return [];
    }
    if (!Number.isInteger(feedId) || feedId <= 0) return [];
    const sources = await resolveDynamicFeedCandleSources(feedId);
    const spec = CANDLE_TIMEFRAME_SPECS[tf];

    // 1. Primary: Gate.io v4 live spot candlesticks (covers all major + long-tail crypto pairs)
    if (sources.gatePair) {
      try {
        const resp = await fetch(
          `${gateioBaseUrl}/api/v4/spot/candlesticks?currency_pair=${encodeURIComponent(sources.gatePair)}&interval=${encodeURIComponent(spec.gateInterval)}&limit=${spec.limit}`,
          { signal: AbortSignal.timeout(5_000), headers: { accept: "application/json" } }
        );
        if (resp.ok) {
          const rows = (await resp.json()) as string[][];
          if (Array.isArray(rows) && rows.length >= 2) {
            const bars: CandleTickDto[] = [];
            for (const row of rows) {
              // Gate.io format: [ts_sec, quote_vol, close, high, low, open, base_vol, is_closed]
              if (!Array.isArray(row) || row.length < 6) continue;
              const tsMs = Number(row[0]) * 1_000;
              const c = Number(row[2]);
              const h = Number(row[3]);
              const l = Number(row[4]);
              const o = Number(row[5]);
              const vol = Number(row[6] ?? row[1] ?? 0);
              if (!(Number.isFinite(tsMs) && tsMs > 0 && o > 0 && h > 0 && l > 0 && c > 0)) continue;
              bars.push({
                tsMs,
                slot: 0,
                open: o,
                high: Math.max(o, h, l, c),
                low: Math.min(o, h, l, c),
                close: c,
                volumeLots: Number.isFinite(vol) ? Math.max(0, vol) : 0,
                source: "pyth-benchmarks",
              });
            }
            const clean = sanitizeCandlesStrict(bars);
            if (clean.length >= 2) return clean;
          }
        }
      } catch {
        // Fall through to Pyth Benchmarks / Yahoo Finance / CoinGecko
      }
    }

    // 2. Yahoo Finance multi-timeframe OHLCV (covers all 2,045 equities/ETFs, 250 metals/commodities, 318 FX pairs, Treasury yields & LSTs)
    if (sources.yahooSymbol) {
      const yahooBars = await fetchYahooHistoricalCandles(sources.yahooSymbol, tf);
      if (yahooBars.length >= 2) return yahooBars;
    }

    // 3. Pyth Benchmarks TradingView history (supports Equities, FX, Metals, Commodities & Crypto natively)
    if (sources.benchmarksSymbol) {
      try {
        const pythBase = (opts?.pythBenchmarksBaseUrl ?? "https://benchmarks.pyth.network").replace(/\/+$/, "");
        const toS = Math.floor(Date.now() / 1_000);
        const tfWindowS =
          tf === "1m" ? 4 * 3_600 : tf === "5m" ? 24 * 3_600 : tf === "15m" ? 3 * 86_400 : tf === "1h" ? 7 * 86_400 : 30 * 86_400;
        const tvRes = tf === "1m" ? "1" : tf === "5m" ? "5" : tf === "15m" ? "15" : tf === "1h" ? "60" : "D";
        const resp = await fetch(
          `${pythBase}/v1/shims/tradingview/history?symbol=${encodeURIComponent(sources.benchmarksSymbol)}&resolution=${tvRes}&from=${toS - tfWindowS}&to=${toS}`,
          { signal: AbortSignal.timeout(4_500) }
        );
        if (resp.ok) {
          const data = (await resp.json()) as PythTvHistoryResponse;
          if (data.s === "ok" && Array.isArray(data.t) && Array.isArray(data.o) && Array.isArray(data.h) && Array.isArray(data.l) && Array.isArray(data.c)) {
            const bars: CandleTickDto[] = [];
            const n = Math.min(data.t.length, data.o.length, data.h.length, data.l.length, data.c.length);
            for (let i = 0; i < n; i += 1) {
              const tsMs = data.t[i]! * 1_000;
              const o = data.o[i]!;
              const h = data.h[i]!;
              const l = data.l[i]!;
              const c = data.c[i]!;
              if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;
              bars.push({
                tsMs,
                slot: 0,
                open: o,
                high: Math.max(o, h, l, c),
                low: Math.min(o, h, l, c),
                close: c,
                volumeLots: Array.isArray(data.v) && Number.isFinite(data.v[i]) ? Math.max(0, data.v[i]!) : 0,
                source: "pyth-benchmarks",
              });
            }
            const clean = sanitizeCandlesStrict(bars);
            if (clean.length >= 2) return clean;
          }
        }
      } catch {
        // Non-fatal Pyth Benchmarks miss
      }
    }

    // 4. Fallback: CoinGecko multi-day OHLC (crypto)
    if (sources.coingeckoId) {
      try {
        const resp = await fetch(
          `${coingeckoBaseUrl}/api/v3/coins/${encodeURIComponent(sources.coingeckoId)}/ohlc?vs_currency=usd&days=${encodeURIComponent(spec.coingeckoDays)}`,
          { signal: AbortSignal.timeout(5_000), headers: { accept: "application/json" } }
        );
        if (resp.ok) {
          const rows = (await resp.json()) as number[][];
          if (Array.isArray(rows) && rows.length >= 2) {
            const bars: CandleTickDto[] = [];
            for (const row of rows) {
              if (!Array.isArray(row) || row.length < 5) continue;
              const tsMs = Number(row[0]);
              const o = Number(row[1]);
              const h = Number(row[2]);
              const l = Number(row[3]);
              const c = Number(row[4]);
              if (!(Number.isFinite(tsMs) && tsMs > 0 && o > 0 && h > 0 && l > 0 && c > 0)) continue;
              bars.push({
                tsMs,
                slot: 0,
                open: o,
                high: Math.max(o, h, l, c),
                low: Math.min(o, h, l, c),
                close: c,
                volumeLots: 0,
                source: "pyth-benchmarks",
              });
            }
            const clean = sanitizeCandlesStrict(bars);
            if (clean.length >= 2) return clean;
          }
        }
      } catch {
        // Non-fatal fallback miss
      }
    }
    return [];
  };

  const stitchLiveMarkSeam = (
    marketId: number,
    dm: ReturnType<typeof decodeMarketState> | null,
    tf: CandleTimeframeKey,
    historicalBars: readonly CandleTickDto[]
  ): CandleTickDto[] => {
    const clean = sanitizeCandlesStrict(historicalBars).map((b) => ({ ...b }));
    const liveSpotOverride = resolveLiveSpotUsdForMarket(dm);
    const liveMark = liveSpotOverride?.priceUsd ?? (dm ? extractNormalizedCandlePrice(dm) : 0);
    const curSlot = arena.slot();
    const nowMs = Date.now();
    const nowBucketMs = candleBucketStartMs(nowMs, tf);

    // Collect any live SVM ticks in the active bucket from `candlesByMarket`
    const liveSeries = (candlesByMarket.get(marketId) ?? []).filter((b) => b.source === "meridian-svm");
    let liveBucketHigh = liveMark > 0 ? liveMark : 0;
    let liveBucketLow = liveMark > 0 ? liveMark : Number.POSITIVE_INFINITY;
    let liveBucketVol = 0;
    for (const lb of liveSeries) {
      if (lb.tsMs >= nowBucketMs && lb.close > 0) {
        liveBucketHigh = Math.max(liveBucketHigh, lb.high);
        liveBucketLow = Math.min(liveBucketLow, lb.low);
        liveBucketVol += Math.max(0, lb.volumeLots);
      }
    }

    if (clean.length === 0) {
      if (liveMark > 0) {
        return [
          {
            tsMs: nowBucketMs,
            slot: curSlot,
            open: liveMark,
            high: Math.max(liveMark, liveBucketHigh),
            low: Number.isFinite(liveBucketLow) ? Math.min(liveMark, liveBucketLow) : liveMark,
            close: liveMark,
            volumeLots: liveBucketVol,
            source: "meridian-svm",
          },
        ];
      }
      return [];
    }

    if (!(liveMark > 0) || !Number.isFinite(liveMark)) {
      return clean;
    }

    const last = clean[clean.length - 1]!;
    if (last.tsMs >= nowBucketMs) {
      last.close = liveMark;
      last.high = Math.max(last.high, last.open, liveMark, liveBucketHigh);
      last.low = Math.min(
        last.low,
        last.open,
        liveMark,
        Number.isFinite(liveBucketLow) ? liveBucketLow : liveMark
      );
      last.volumeLots = Math.max(0, last.volumeLots + liveBucketVol);
      last.slot = curSlot;
      last.source = "meridian-svm";
    } else {
      const openVal = last.close;
      const seamTsMs = Math.max(nowBucketMs, last.tsMs + 1_000);
      clean.push({
        tsMs: seamTsMs,
        slot: curSlot,
        open: openVal,
        high: Math.max(openVal, liveMark, liveBucketHigh),
        low: Math.min(
          openVal,
          liveMark,
          Number.isFinite(liveBucketLow) ? liveBucketLow : liveMark
        ),
        close: liveMark,
        volumeLots: liveBucketVol,
        source: "meridian-svm",
      });
    }

    return sanitizeCandlesStrict(clean);
  };

  const resolveHistoricalCandlesForTimeframe = async (
    meta: GenesisMarketMeta,
    tf: CandleTimeframeKey,
    dm: ReturnType<typeof decodeMarketState> | null
  ): Promise<CandleTickDto[]> => {
    let derived: CandleTickDto[] = [];

    if (dm) {
      if (dm.isEquationMarket && dm.eqOp >= EQ_OP_RATIO && dm.eqOp <= EQ_OP_PROB_WEIGHTED) {
        const scale = Math.pow(10, dm.eqScaleExp || 0);
        if (dm.eqOp === EQ_OP_RATIO || dm.eqOp === EQ_OP_PRODUCT || dm.eqOp === EQ_OP_SPREAD) {
          const [barsA, barsB] = await Promise.all([
            fetchLiveSpotBarsForTimeframe(dm.pythLazerFeedId, tf),
            fetchLiveSpotBarsForTimeframe(dm.eqFeedBId, tf),
          ]);
          if (barsA.length >= 2 && barsB.length >= 2) {
            const bByTs = new Map<number, CandleTickDto>();
            for (const b of barsB) bByTs.set(b.tsMs, b);
            const eqBars: CandleTickDto[] = [];
            for (const a of barsA) {
              const b = bByTs.get(a.tsMs);
              if (!b || b.open <= 0 || b.close <= 0 || b.high <= 0 || b.low <= 0) continue;
              let o: number;
              let h: number;
              let l: number;
              let c: number;
              if (dm.eqOp === EQ_OP_RATIO) {
                o = (a.open / b.open) * scale;
                c = (a.close / b.close) * scale;
                h = Math.max(o, c, (a.high / Math.max(1e-9, b.low)) * scale);
                l = Math.min(o, c, (a.low / Math.max(1e-9, b.high)) * scale);
              } else if (dm.eqOp === EQ_OP_PRODUCT) {
                o = a.open * b.open * scale;
                c = a.close * b.close * scale;
                h = Math.max(o, c, a.high * b.high * scale);
                l = Math.min(o, c, a.low * b.low * scale);
              } else {
                const bias = dm.eqSpreadBiasUsd || 0;
                o = (a.open - b.open) * scale + bias;
                c = (a.close - b.close) * scale + bias;
                h = Math.max(o, c, (a.high - b.low) * scale + bias);
                l = Math.min(o, c, (a.low - b.high) * scale + bias);
              }
              if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;
              eqBars.push({
                tsMs: a.tsMs,
                slot: 0,
                open: Number(o.toFixed(6)),
                high: Number(Math.max(o, h, l, c).toFixed(6)),
                low: Number(Math.min(o, h, l, c).toFixed(6)),
                close: Number(c.toFixed(6)),
                volumeLots: a.volumeLots,
                source: "pyth-benchmarks",
              });
            }
            derived = sanitizeCandlesStrict(eqBars);
          }
        } else if (dm.eqOp === EQ_OP_PROB_WEIGHTED) {
          const barsA = await fetchLiveSpotBarsForTimeframe(dm.pythLazerFeedId, tf);
          if (barsA.length >= 2) {
            let pEvent = 0.64;
            const linkedMeta = genesis.markets.get(dm.eqLinkedEventMktId);
            if (linkedMeta) {
              const rawEv = arena.readAccount(linkedMeta.marketBytes);
              if (rawEv && rawEv.byteLength >= MARKET_STATE_SIZE) {
                const ev = decodeMarketState(rawEv);
                const pCalc = Number((ev.markPriceQ64 * 10_000n) >> 64n) / 10_000;
                if (pCalc > 0 && pCalc <= 1) pEvent = pCalc;
              }
            }
            const factor = pEvent * scale;
            derived = sanitizeCandlesStrict(
              barsA.map((a) => {
                const o = Number((a.open * factor).toFixed(6));
                const h = Number((a.high * factor).toFixed(6));
                const l = Number((a.low * factor).toFixed(6));
                const c = Number((a.close * factor).toFixed(6));
                return {
                  tsMs: a.tsMs,
                  slot: 0,
                  open: o,
                  high: Math.max(o, h, l, c),
                  low: Math.min(o, h, l, c),
                  close: c,
                  volumeLots: a.volumeLots,
                  source: "pyth-benchmarks",
                };
              })
            );
          }
        }
      } else if (dm.isFundingRateEmaEquation || dm.eqOp === EQ_OP_FUNDING_RATE_EMA) {
        derived = aggregateCandleTicksToTimeframe(candlesByMarket.get(meta.marketId) ?? [], tf);
      } else if (dm.instrumentKind === INSTRUMENT_BINARY_OUTCOME && dm.parametricStrikeQ64 > 0n) {
        const spotBars = await fetchLiveSpotBarsForTimeframe(dm.pythLazerFeedId, tf);
        if (spotBars.length >= 2) {
          const nowS = Math.floor(Date.now() / 1_000);
          const strikeUsd = Number(dm.parametricStrikeQ64 >> 64n) / 1_000_000;
          const expiryS = Number(dm.expiryTsS) > nowS ? Number(dm.expiryTsS) : nowS + 86_400;
          const sigma = dm.orSigmaBps > 0 ? dm.orSigmaBps / 10_000 : 0.8;
          const spotToProb = (spotUsd: number, tsMs: number): number => {
            const tauS = Math.max(3_600, expiryS - Math.floor(tsMs / 1_000));
            const tauYears = tauS / 31_536_000;
            const z =
              Math.log(Math.max(1e-6, spotUsd) / Math.max(1e-6, strikeUsd)) /
              (sigma * Math.sqrt(tauYears));
            const p = normalCdf(z);
            return Number(
              Math.min(0.99, Math.max(0.01, dm.comparisonOp === 1 || dm.comparisonOp === 3 ? 1 - p : p)).toFixed(6)
            );
          };
          derived = sanitizeCandlesStrict(
            spotBars.map((b) => {
              const po = spotToProb(b.open, b.tsMs);
              const ph = spotToProb(b.high, b.tsMs);
              const pl = spotToProb(b.low, b.tsMs);
              const pc = spotToProb(b.close, b.tsMs);
              return {
                tsMs: b.tsMs,
                slot: 0,
                open: po,
                high: Math.max(po, ph, pl, pc),
                low: Math.min(po, ph, pl, pc),
                close: pc,
                volumeLots: b.volumeLots,
                source: "pyth-benchmarks",
              };
            })
          );
        }
      } else {
        derived = await fetchLiveSpotBarsForTimeframe(dm.pythLazerFeedId, tf);
      }
    }

    if (derived.length === 0) {
      derived = aggregateCandleTicksToTimeframe(candlesByMarket.get(meta.marketId) ?? [], tf);
    }

    return derived;
  };

  const getMarketCandlesForTimeframe = async (
    meta: GenesisMarketMeta,
    tf: CandleTimeframeKey
  ): Promise<CandleTickDto[]> => {
    const cacheKey = `${meta.marketId}:${tf}`;
    const spec = CANDLE_TIMEFRAME_SPECS[tf];
    const readDm = () => {
      const rawM = arena.readAccount(meta.marketBytes);
      return rawM && rawM.byteLength >= MARKET_STATE_SIZE ? decodeMarketState(rawM) : null;
    };
    const now = Date.now();
    const cached = candleTfCache.get(cacheKey);
    if (cached && now - cached.fetchedAtMs < spec.ttlMs) {
      return stitchLiveMarkSeam(meta.marketId, readDm(), tf, cached.candles);
    }

    let inFlight = candleTfInFlight.get(cacheKey);
    if (!inFlight) {
      inFlight = (async () => {
        try {
          const hist = await resolveHistoricalCandlesForTimeframe(meta, tf, readDm());
          if (hist.length > 0) {
            candleTfCache.set(cacheKey, { candles: hist, fetchedAtMs: Date.now() });
          }
          return hist;
        } finally {
          candleTfInFlight.delete(cacheKey);
        }
      })();
      candleTfInFlight.set(cacheKey, inFlight);
    }

    const hist = await inFlight;
    return stitchLiveMarkSeam(meta.marketId, readDm(), tf, hist);
  };

  // V7.3: 45s TTL cache + singleflight coalescing + stale-while-revalidate for /api/devnet/proofs
  const DEVNET_PROOFS_TTL_MS = 45_000;
  let devnetProofsCache: { report: DevnetProofsReport; fetchedAtMs: number } | null = null;
  let devnetProofsLastGood: DevnetProofsReport | null = null;
  let devnetProofsInFlight: Promise<DevnetProofsReport> | null = null;

  const countPassedProofs = (r: DevnetProofsReport | null): number =>
    r ? r.proofs.filter((p) => p.passed).length : 0;
  const hasProofRateLimitErr = (r: DevnetProofsReport): boolean =>
    r.proofs.some((p) => typeof p.error === "string" && /429|rate.?limit|too many/i.test(p.error));

  function runSingleflightDevnetProofs(
    proofRpcUrl: string,
    proofProgramId: PublicKey
  ): Promise<DevnetProofsReport> {
    if (devnetProofsInFlight) {
      return devnetProofsInFlight;
    }
    const p = verifyDevnetProofs({
      rpcUrl: proofRpcUrl,
      programId: proofProgramId,
      manifest: devnetManifest,
      arena: isDevnetSyncMode ? arena : undefined,
      vaultBalances: isDevnetSyncMode ? devnetState.latestVaultBalances : null,
    })
      .then((fresh) => {
        const freshPassed = countPassedProofs(fresh);
        const lastGoodPassed = countPassedProofs(devnetProofsLastGood);
        const rateLimited = hasProofRateLimitErr(fresh);

        if (fresh.allPassed || (!rateLimited && freshPassed > 0)) {
          devnetProofsCache = { report: fresh, fetchedAtMs: Date.now() };
          if (!devnetProofsLastGood || freshPassed >= lastGoodPassed) {
            devnetProofsLastGood = fresh;
          }
          return fresh;
        }
        // If Devnet RPC 429'd and degraded the report below our last-good cached report, preserve last-good
        if (devnetProofsLastGood && freshPassed < lastGoodPassed) {
          devnetProofsCache = { report: devnetProofsLastGood, fetchedAtMs: Date.now() };
          return devnetProofsLastGood;
        }
        devnetProofsCache = { report: fresh, fetchedAtMs: Date.now() };
        return fresh;
      })
      .catch((err) => {
        if (devnetProofsLastGood) {
          return devnetProofsLastGood;
        }
        throw err;
      })
      .finally(() => {
        devnetProofsInFlight = null;
      });
    devnetProofsInFlight = p;
    return p;
  }

  const liveSeamTsMs = startTimeMs;
  const liveSeamSlot = arena.slot();
  sessionTracker.setLiveSeam(liveSeamTsMs, liveSeamSlot);

  function extractNormalizedCandlePrice(dm: ReturnType<typeof decodeMarketState>): number {
    if (dm.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
      return Number((dm.markPriceQ64 * 10_000n) >> 64n) / 10_000;
    }
    const liveSpot = resolveLiveSpotUsdForMarket(dm);
    if (liveSpot && liveSpot.priceUsd > 0) {
      return liveSpot.priceUsd;
    }
    return Number(resolveLiveMarketMarkMicro(arena, dm, activeProgramId)) / 1_000_000;
  }

  function refreshMarketSeriesStats(marketId: number, oracleSource?: OracleSourceKind): void {
    const arr = candlesByMarket.get(marketId);
    if (!arr || arr.length === 0) return;
    const sparkSlice = arr.slice(-32);
    const sparkline = sparkSlice.map((c) => Number(c.close.toFixed(6)));
    const firstOpen = arr[0].open;
    const lastClose = arr[arr.length - 1].close;
    const change24hBps =
      arr.length >= 2 && firstOpen > 0
        ? Math.round(((lastClose - firstOpen) / firstOpen) * 10_000)
        : null;
    sessionTracker.setMarketSeriesStats(marketId, sparkline, change24hBps, oracleSource);
  }

  for (const m of genesis.markets.values()) {
    const rawM = arena.readAccount(m.marketBytes)!;
    const dm = decodeMarketState(rawM);
    sessionTracker.observeMarket(arena, dm, startTimeMs);
    const initialPrice = extractNormalizedCandlePrice(dm);
    tradesByMarket.set(m.marketId, []);
    const warmupBars = genesis.warmupCandlesByMarket?.get(m.marketId);
    if (warmupBars && warmupBars.length > 0) {
      candlesByMarket.set(m.marketId, warmupBars.slice(-MAX_CANDLES_PER_MARKET));
    } else {
      candlesByMarket.set(m.marketId, [
        {
          tsMs: startTimeMs,
          slot: liveSeamSlot,
          open: initialPrice,
          high: initialPrice,
          low: initialPrice,
          close: initialPrice,
          volumeLots: 0,
          source: "meridian-svm",
        },
      ]);
    }
    const warmupVol = genesis.warmupVolumeByMarket?.get(m.marketId);
    if (warmupVol && warmupVol > 0n) {
      sessionTracker.addSessionVolume(m.marketId, warmupVol);
    }
    refreshMarketSeriesStats(m.marketId, m.oracleSource);
  }

  if (genesis.warmupFills && genesis.warmupFills.length > 0) {
    for (const fill of genesis.warmupFills) {
      const arr = tradesByMarket.get(fill.marketId);
      if (!arr) continue;
      arr.push(fill);
      if (arr.length > MAX_TRADES_PER_MARKET) {
        arr.shift();
      }
    }
  }

  if (genesis.warmupActivities && genesis.warmupActivities.length > 0) {
    for (const evt of genesis.warmupActivities.slice(-MAX_ACTIVITY_EVENTS)) {
      activityLog.push({ ...evt, seq: activitySeq++ });
    }
  } else if (!isDevnetSyncMode) {
    activityLog.push({
      seq: activitySeq++,
      tsMs: startTimeMs,
      slot: liveSeamSlot,
      marketId: 0,
      marketSymbol: "GLOBAL",
      opcodeHex: "0x00",
      actionName: "InitGlobalConfig",
      signerRole: "admin",
      summary: `Genesis complete (${genesis.markets.size} markets, 0 µUSDC drift)`,
      cuEstimate: 18_000,
      driftMicroUsdc: "0",
    });
  } else {
    activityLog.push({
      seq: activitySeq++,
      tsMs: startTimeMs,
      slot: liveSeamSlot,
      marketId: 0,
      marketSymbol: "DEVNET",
      opcodeHex: "0x00",
      actionName: "DevnetRpcSync",
      signerRole: "keeper",
      summary: `Connected to Solana Devnet (${activeProgramIdStr.slice(0, 8)}…) — streaming live accounts`,
      cuEstimate: 0,
      driftMicroUsdc: "0",
    });
  }

  function recordCandle(
    marketId: number,
    slot: number,
    priceVal: number,
    volumeLots: number,
    source: CandleSource = "meridian-svm"
  ): void {
    const arr = candlesByMarket.get(marketId);
    if (!arr || priceVal <= 0) return;
    const nowMs = Date.now();
    const last = arr[arr.length - 1];
    // 5-second live candle buckets (never merge into historical pyth-benchmarks/simulated-offline bars!)
    if (last && last.source === source && nowMs - last.tsMs < 5_000) {
      last.high = Math.max(last.high, priceVal);
      last.low = Math.min(last.low, priceVal);
      last.close = priceVal;
      last.slot = slot;
      last.volumeLots += volumeLots;
    } else {
      const openVal = last ? last.close : priceVal;
      arr.push({
        tsMs: nowMs,
        slot,
        open: openVal,
        high: Math.max(openVal, priceVal),
        low: Math.min(openVal, priceVal),
        close: priceVal,
        volumeLots,
        source,
      });
      if (arr.length > MAX_CANDLES_PER_MARKET) {
        arr.shift();
      }
    }
    refreshMarketSeriesStats(marketId);
  }

  function recordTrade(trade: TradeFillDto): void {
    const arr = tradesByMarket.get(trade.marketId);
    if (!arr) return;
    arr.push(trade);
    if (arr.length > MAX_TRADES_PER_MARKET) {
      arr.shift();
    }
    try {
      const lots = BigInt(trade.lots);
      const pxMicro = BigInt(trade.priceMicro);
      if (lots > 0n && pxMicro > 0n) {
        sessionTracker.addSessionVolume(trade.marketId, lots * pxMicro);
      }
    } catch {
      // ignore malformed numeric fields
    }
  }

  // Authorize ReferenceMakerRfqQuoter with genesis admin/pool authority keypair (`[P0-2]` in notes_handlers.rs)
  const rfqQuoter = new ReferenceMakerRfqQuoter(genesis.adminKeypair.secretKey.subarray(0, 32));

  function buildAllMarketsDtos(conservationOk: boolean, kindFilter = "all", includeRaw = false): MarketSummaryExtendedDto[] {
    const out: MarketSummaryExtendedDto[] = [];
    const sortedMetas = Array.from(genesis.markets.values()).sort((a, b) => a.marketId - b.marketId);
    for (const meta of sortedMetas) {
      if (kindFilter === "perp" && meta.instrumentKind !== 0) continue;
      if (kindFilter === "outcome" && meta.instrumentKind !== 1) continue;
      const dto = applyLiveSpotOverlayToDto(
        buildMarketDto(arena, meta, conservationOk, includeRaw, undefined, activeProgramId),
        meta
      );
      if (dto) out.push(dto);
    }
    return out;
  }

  function computeEffectiveConservation() {
    const c = arena.verifyConservation();
    if (!isDevnetSyncMode) return c;
    // In Devnet Sync mode, custody vaults live on Devnet under activeProgramId (not MERIDIAN_PROGRAM_ID),
    // so reconcile against live synced Devnet SPL/SOL vault balances when available.
    const vb = devnetState.latestVaultBalances;
    if (!vb) {
      return {
        ...c,
        marketCount: genesis.markets.size,
        conservationOk: c.pmAmmSolvencyOk && c.slabIntegrityOk && c.driftMicroUsdc === 0n,
      };
    }
    const splBacked = vb.totalUsdcVaultMicro >= c.totalSystemUsdcMicro;
    const solBacked = vb.solVaultLamports >= c.sumSolLamports;
    const jitoBacked = vb.jitosolVaultLamports >= c.sumJitoLamports;
    const devnetDrift =
      vb.totalUsdcVaultMicro >= c.totalSystemUsdcMicro
        ? 0n
        : c.totalSystemUsdcMicro - vb.totalUsdcVaultMicro;
    return {
      ...c,
      slot: vb.slot > c.slot ? vb.slot : c.slot,
      marketCount: genesis.markets.size,
      driftMicroUsdc: devnetDrift,
      conservationOk:
        splBacked &&
        solBacked &&
        jitoBacked &&
        c.pmAmmSolvencyOk &&
        c.slabIntegrityOk &&
        c.sumPerpBaseLots === 0n,
    };
  }

  let nextClientId = 1;

  const server = Bun.serve<WsClientData>({
    port,
    hostname: process.env.HOST ?? "0.0.0.0",
    async fetch(req, srv) {
      const url = new URL(req.url);
      const path = url.pathname;

      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }

      if (path === "/ws" || path === "/v1/stream") {
        const upgraded = srv.upgrade(req, {
          data: { id: nextClientId++, topics: new Set<string>() },
        });
        if (upgraded) return undefined;
        return jsonResponse({ error: "WebSocket upgrade failed" }, 400);
      }

      // GET /api/health or /v1/health
      if (req.method === "GET" && (path === "/api/health" || path === "/v1/health")) {
        const mem = process.memoryUsage();
        const conservation = computeEffectiveConservation();
        const vb = devnetState.latestVaultBalances;
        return jsonResponse({
          ok: conservation.conservationOk,
          slot: conservation.slot,
          rssBytes: mem.rss,
          rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
          activeMarkets: conservation.marketCount,
          conservationDriftMicro: conservation.driftMicroUsdc.toString(),
          vaultConservationOk: conservation.conservationOk,
          pmAmmSolvencyOk: conservation.pmAmmSolvencyOk,
          slabIntegrityOk: conservation.slabIntegrityOk,
          sumTraderUsdcMicro: conservation.sumTraderUsdcMicro.toString(),
          sumMarketVaultUsdcMicro: conservation.sumMarketVaultUsdcMicro.toString(),
          sumLiquidityVaultUsdcMicro: conservation.sumLiquidityVaultUsdcMicro.toString(),
          uptimeSec: Math.floor((Date.now() - startTimeMs) / 1000),
          rpcMode: isDevnetSyncMode ? "devnet-rpc-sync" : "rust-svm-ffi-arena",
          isDevnet: isDevnetSyncMode,
          programId: activeProgramIdStr,
          ...(vb
            ? {
                vaultBalances: {
                  insuranceVaultUsdcMicro: vb.insuranceVaultUsdcMicro.toString(),
                  jitosolVaultLamports: vb.jitosolVaultLamports.toString(),
                  solVaultLamports: vb.solVaultLamports.toString(),
                  totalUsdcVaultMicro: vb.totalUsdcVaultMicro.toString(),
                  updatedAtMs: vb.updatedAtMs,
                },
              }
            : {}),
        });
      }

      // GET /api/demo-accounts & /api/protocol-config (plus /v1/* aliases; `[P0-13]`: public keys ONLY!)
      if (
        req.method === "GET" &&
        (path === "/api/demo-accounts" ||
          path === "/v1/demo-accounts" ||
          path === "/api/protocol-config" ||
          path === "/v1/protocol-config")
      ) {
        const phase2ScaleAndBam = buildProtocolScaleAndBamAceConfig(arena);
        if (isDevnetSyncMode) {
          return jsonResponse({
            isDevnet: true,
            rpcUrl: effectiveRpcUrl,
            programId: activeProgramIdStr,
            structuredProgramId: activeStructuredProgramId.toBase58(),
            lookupTableAddress: devnetManifest?.lookupTableAddress ?? null,
            globalConfigPubkey: genesis.globalConfigPubkey.toBase58(),
            usdcMint: genesis.usdcMint.toBase58(),
            jitosolMint: genesis.jitosolMint.toBase58(),
            insuranceVault: genesis.insuranceVault.toBase58(),
            solVault: genesis.solVaultPubkey.toBase58(),
            jitosolVault: genesis.jitosolVaultPubkey.toBase58(),
            lazerStorage: devnetState.pythLazerStorage,
            pythLazerStorage: devnetState.pythLazerStorage,
            jitoRateAccount: devnetState.jitoRateAccount,
            jitoStakePool: genesis.jitoStakePool.toBase58(),
            backstopMlpVault: genesis.backstopMlpVault.toBase58(),
            juniorTailVault: genesis.juniorTailVault.toBase58(),
            adminPubkey: devnetState.adminPubkey,
            lazerSignerPubkey: devnetState.lazerSignerPubkey ?? devnetState.adminPubkey,
            teeEnclavePubkeys: devnetState.teeEnclavePubkeys,
            demoTraderPubkey: null,
            demoMarginPubkey: null,
            mmMakerPubkey: null,
            mmMarginPubkey: null,
            ...phase2ScaleAndBam,
          });
        }
        return jsonResponse({
          isDevnet: false,
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          structuredProgramId: activeStructuredProgramId.toBase58(),
          lookupTableAddress: devnetManifest?.lookupTableAddress ?? null,
          globalConfigPubkey: genesis.globalConfigPubkey.toBase58(),
          backstopMlpVault: genesis.backstopMlpVault.toBase58(),
          juniorTailVault: genesis.juniorTailVault.toBase58(),
          jitoStakePool: genesis.jitoStakePool.toBase58(),
          jitoRateAccount: genesis.jitoStakePool.toBase58(),
          lazerStorage: PYTH_LAZER_STORAGE_ID.toBase58(),
          pythLazerStorage: "3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL",
          lazerSignerPubkey: genesis.lazerSignerKeypair.publicKey.toBase58(),
          teeEnclavePubkeys: genesis.teeEnclaveKeypairs.map((k) => k.publicKey.toBase58()),
          adminPubkey: genesis.adminKeypair.publicKey.toBase58(),
          demoTraderPubkey: genesis.demoTraderKeypair.publicKey.toBase58(),
          demoMarginPubkey: genesis.demoMarginPubkey.toBase58(),
          mmMakerPubkey: genesis.mmMakerKeypair.publicKey.toBase58(),
          mmMarginPubkey: genesis.mmMarginPubkey.toBase58(),
          usdcMint: genesis.usdcMint.toBase58(),
          jitosolMint: genesis.jitosolMint.toBase58(),
          insuranceVault: genesis.insuranceVault.toBase58(),
          solVault: genesis.solVaultPubkey.toBase58(),
          jitosolVault: genesis.jitosolVaultPubkey.toBase58(),
          ...phase2ScaleAndBam,
        });
      }

      // GET /api/devnet/proofs & POST /api/devnet/proofs/verify (Live on-chain Solana Devnet verifier)
      if (
        (req.method === "GET" && (path === "/api/devnet/proofs" || path === "/v1/devnet/proofs")) ||
        (req.method === "POST" &&
          (path === "/api/devnet/proofs/verify" || path === "/v1/devnet/proofs/verify"))
      ) {
        let proofIds: string[] | undefined;
        if (req.method === "POST") {
          try {
            const parsed = (await req.json()) as { proofId?: string; proofIds?: string[] };
            if (typeof parsed?.proofId === "string" && parsed.proofId.trim().length > 0) {
              proofIds = [parsed.proofId.trim()];
            } else if (Array.isArray(parsed?.proofIds)) {
              proofIds = parsed.proofIds.filter((s): s is string => typeof s === "string" && s.length > 0);
            }
          } catch {
            // Optional JSON body; empty body verifies all 7 proofs
          }
        }
        const proofRpcUrl = effectiveRpcUrl ?? devnetManifest?.rpcUrl ?? "https://api.devnet.solana.com";
        const proofProgramId = isDevnetSyncMode
          ? activeProgramId
          : resolveActiveProgramId({ forceDevnet: true, manifest: devnetManifest });

        // Subset verification via POST bypasses full-report cache
        if (proofIds && proofIds.length > 0) {
          const report = await verifyDevnetProofs({
            rpcUrl: proofRpcUrl,
            programId: proofProgramId,
            manifest: devnetManifest,
            arena: isDevnetSyncMode ? arena : undefined,
            vaultBalances: isDevnetSyncMode ? devnetState.latestVaultBalances : null,
            proofIds,
          });
          return jsonResponse(report);
        }

        const forceRefresh =
          req.method === "POST" ||
          url.searchParams.get("refresh") === "1" ||
          url.searchParams.get("force") === "1";

        if (!forceRefresh && devnetProofsCache) {
          const ageMs = Date.now() - devnetProofsCache.fetchedAtMs;
          if (ageMs < DEVNET_PROOFS_TTL_MS) {
            return jsonResponse(devnetProofsCache.report);
          }
          // Stale-while-revalidate: return last cached report immediately and refresh in background
          void runSingleflightDevnetProofs(proofRpcUrl, proofProgramId).catch(() => {});
          return jsonResponse(devnetProofsCache.report);
        }

        const report = await runSingleflightDevnetProofs(proofRpcUrl, proofProgramId);
        return jsonResponse(report);
      }

      // POST /api/faucet or /v1/faucet (`[P1-1]`: Real Devnet SPL Minting OR Local Arena provisioning)
      if (req.method === "POST" && (path === "/api/faucet" || path === "/v1/faucet")) {
        if (!isDevnetSyncMode && process.env.SOLANA_RPC_URL) {
          return jsonResponse({ ok: false, error: "Faucet disabled in RPC sync mode" }, 403);
        }
        let body: {
          owner?: string;
          usdcAmount?: number | string;
          jitosolAmount?: number | string;
          usdcAmountMicro?: string;
          solLamports?: string;
          jitosolAmountLamports?: string;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
        }
        if (!body.owner || typeof body.owner !== "string") {
          return jsonResponse({ ok: false, error: "Missing owner pubkey" }, 400);
        }
        let ownerBytes: Uint8Array;
        try {
          ownerBytes = parsePubkeyBytes(body.owner);
        } catch {
          return jsonResponse({ ok: false, error: "Invalid owner pubkey" }, 400);
        }
        const ownerPk = new PublicKey(ownerBytes);

        // Real Solana Devnet SPL Faucet Mode
        if (isDevnetSyncMode && effectiveRpcUrl) {
          const mintAuth = resolveDevnetMintAuthorityKeypair();
          if (!mintAuth) {
            return jsonResponse(
              {
                ok: false,
                error:
                  "Devnet faucet mint authority keypair is not configured. Set DEVNET_MINT_AUTHORITY_KEYPAIR=/path/to/mint-authority.json to mint Devnet Test USDC & Test JitoSOL.",
              },
              503
            );
          }
          const zeroB58 = new PublicKey(new Uint8Array(32)).toBase58();
          if (
            genesis.usdcMint.toBase58() === zeroB58 ||
            genesis.jitosolMint.toBase58() === zeroB58
          ) {
            return jsonResponse(
              {
                ok: false,
                error:
                  "Devnet GlobalConfig has not synced yet (usdcMint / jitosolMint unavailable). Retry in a few seconds.",
              },
              503
            );
          }

          const MAX_DEVNET_USDC_MICRO = 100_000_000_000n; // 100,000 Test USDC cap per request
          const MAX_DEVNET_JITO_LAMPORTS = 50_000_000_000n; // 50 Test JitoSOL cap per request
          let usdcMicro = 10_000_000_000n; // Default: 10,000 Test USDC
          let jitoLamports = 2_000_000_000n; // Default: 2 Test JitoSOL
          try {
            if (body.usdcAmountMicro !== undefined) {
              usdcMicro = BigInt(body.usdcAmountMicro);
            } else if (body.usdcAmount !== undefined) {
              const n = Number(body.usdcAmount);
              if (!Number.isFinite(n) || n < 0) throw new Error("Invalid usdcAmount");
              usdcMicro = BigInt(Math.round(n * 1_000_000));
            }
            if (body.jitosolAmountLamports !== undefined) {
              jitoLamports = BigInt(body.jitosolAmountLamports);
            } else if (body.jitosolAmount !== undefined) {
              const n = Number(body.jitosolAmount);
              if (!Number.isFinite(n) || n < 0) throw new Error("Invalid jitosolAmount");
              jitoLamports = BigInt(Math.round(n * 1_000_000_000));
            }
          } catch {
            return jsonResponse({ ok: false, error: "Invalid usdcAmount or jitosolAmount" }, 400);
          }
          if (usdcMicro < 0n) usdcMicro = 0n;
          if (usdcMicro > MAX_DEVNET_USDC_MICRO) usdcMicro = MAX_DEVNET_USDC_MICRO;
          if (jitoLamports < 0n) jitoLamports = 0n;
          if (jitoLamports > MAX_DEVNET_JITO_LAMPORTS) jitoLamports = MAX_DEVNET_JITO_LAMPORTS;

          try {
            const minted = await executeDevnetFaucetMint({
              rpcUrl: effectiveRpcUrl,
              mintAuthority: mintAuth,
              owner: ownerPk,
              usdcMint: genesis.usdcMint,
              jitosolMint: genesis.jitosolMint,
              usdcAmountMicro: usdcMicro,
              jitosolAmountLamports: jitoLamports,
            });
            return jsonResponse({
              ok: true,
              owner: ownerPk.toBase58(),
              signature: minted.signature,
              solscanUrl: minted.solscanUrl,
              usdcAta: minted.usdcAta,
              jitosolAta: minted.jitosolAta,
              userUsdcAccount: minted.usdcAta,
              userJitosolAccount: minted.jitosolAta,
              usdcMinted: (Number(minted.usdcAmountMicro) / 1_000_000).toString(),
              jitosolMinted: (Number(minted.jitosolAmountLamports) / 1_000_000_000).toString(),
              usdcAmountMicro: minted.usdcAmountMicro.toString(),
              jitosolAmountLamports: minted.jitosolAmountLamports.toString(),
              usdcMint: genesis.usdcMint.toBase58(),
              jitosolMint: genesis.jitosolMint.toBase58(),
              insuranceVault: genesis.insuranceVault.toBase58(),
              solVault: genesis.solVaultPubkey.toBase58(),
              jitosolVault: genesis.jitosolVaultPubkey.toBase58(),
            });
          } catch (err) {
            return jsonResponse(
              {
                ok: false,
                error: `Devnet faucet mint failed: ${err instanceof Error ? err.message : String(err)}`,
              },
              502
            );
          }
        }

        const [userUsdcPk] = deriveUserTokenPda(ownerPk, genesis.usdcMint);
        const [userJitoPk] = deriveUserTokenPda(ownerPk, genesis.jitosolMint);

        const MAX_FAUCET_GRANT = 10_000_000_000_000_000n;
        const parseGrant = (val: string | undefined, fallback: bigint): bigint => {
          if (val === undefined) return fallback;
          const n = BigInt(val);
          if (n < 0n) return 0n;
          return n > MAX_FAUCET_GRANT ? MAX_FAUCET_GRANT : n;
        };

        const readExistingSplAmount = (pkBytes: Uint8Array): bigint | null => {
          const raw = arena.readAccount(pkBytes);
          if (!raw || raw.byteLength < 72) return null;
          return new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(64, true);
        };

        const curUsdc = readExistingSplAmount(userUsdcPk.toBytes());
        const curJito = readExistingSplAmount(userJitoPk.toBytes());
        const curSol = arena.getAccountLamports(ownerBytes);

        const nextUsdc =
          (curUsdc ?? 0n) + parseGrant(body.usdcAmountMicro, curUsdc === null ? 100_000_000_000n : 0n);
        const nextJito =
          (curJito ?? 0n) +
          parseGrant(body.jitosolAmountLamports, curJito === null ? 100_000_000_000n : 0n);
        const solGrant = parseGrant(
          body.solLamports,
          curSol === null ? 100_000_000_000n : 0n
        );
        const targetSolLamports = (curSol ?? 0n) + solGrant;

        if (curSol === null || solGrant > 0n) {
          arena.upsertAccount(
            ownerBytes,
            SYSTEM_PROGRAM_ID.toBytes(),
            targetSolLamports,
            true,
            true,
            new Uint8Array(0)
          );
        }
        if (curUsdc === null || nextUsdc !== curUsdc) {
          arena.upsertSplToken(
            userUsdcPk.toBytes(),
            genesis.usdcMint.toBytes(),
            ownerBytes,
            nextUsdc,
            true
          );
        }
        if (curJito === null || nextJito !== curJito) {
          arena.upsertSplToken(
            userJitoPk.toBytes(),
            genesis.jitosolMint.toBytes(),
            ownerBytes,
            nextJito,
            true
          );
        }

        return jsonResponse({
          ok: true,
          owner: ownerPk.toBase58(),
          usdcMint: genesis.usdcMint.toBase58(),
          jitosolMint: genesis.jitosolMint.toBase58(),
          insuranceVault: genesis.insuranceVault.toBase58(),
          solVault: genesis.solVaultPubkey.toBase58(),
          jitosolVault: genesis.jitosolVaultPubkey.toBase58(),
          userUsdcAccount: userUsdcPk.toBase58(),
          userJitosolAccount: userJitoPk.toBase58(),
          usdcAmountMicro: nextUsdc.toString(),
          solLamports: targetSolLamports.toString(),
          jitosolAmountLamports: nextJito.toString(),
        });
      }

      // GET /api/activity or /v1/activity (`P0-3`: Live Protocol Activity Stream)
      if (req.method === "GET" && (path === "/api/activity" || path === "/v1/activity")) {
        const limitParam = Number(url.searchParams.get("limit") ?? MAX_ACTIVITY_EVENTS);
        const limit = Number.isFinite(limitParam)
          ? Math.min(MAX_ACTIVITY_EVENTS, Math.max(1, Math.floor(limitParam)))
          : MAX_ACTIVITY_EVENTS;
        return jsonResponse(activityLog.slice(-limit).reverse());
      }

      // Curated & runtime Hyper-Simplex metadata (title, slug, category, named outcomeLabels)
      const CURATED_HYPER_META: Record<
        number,
        {
          readonly title: string;
          readonly slug: string;
          readonly category: string;
          readonly outcomeLabels: readonly string[];
        }
      > = {
        20261: {
          title: "Which Solana protocol leads Q4 on-chain volume?",
          slug: "solana-defi-volume-leader-2026",
          category: "Crypto",
          outcomeLabels: [
            "Jupiter",
            "Raydium",
            "Pump.fun",
            "Meteora",
            "Orca",
            "Drift Protocol",
            "Kamino Finance",
            "Jito",
            "Phoenix",
            "Sanctum",
            "Lifinity",
            "Other",
          ],
        },
        20262: {
          title: "Which AI lab tops the Chatbot Arena leaderboard at year-end?",
          slug: "ai-frontier-model-benchmark-leader",
          category: "Culture",
          outcomeLabels: [
            "Google DeepMind",
            "OpenAI",
            "Anthropic",
            "xAI",
            "Meta AI",
            "DeepSeek",
            "Mistral",
            "Other",
          ],
        },
      };

      // GET /api/hyper-markets or /v1/hyper-markets (Phase 1: 2-64 outcome Hyper-Simplex markets)
      if (req.method === "GET" && (path === "/api/hyper-markets" || path === "/v1/hyper-markets")) {
        const hyperMarkets = [];
        for (const pkBytes of arena.listAccountsByDisc(DISC_HYPER_SIMPLEX_MARKET)) {
          const raw = arena.readSmallIntoScratch(pkBytes, HYPER_SIMPLEX_MARKET_SIZE);
          if (raw) {
            try {
              const decoded = decodeHyperSimplexMarket(raw);
              const meta = CURATED_HYPER_META[decoded.eventId];
              hyperMarkets.push({
                pubkey: new PublicKey(pkBytes).toBase58(),
                ...decoded,
                ...(meta
                  ? {
                      title: meta.title,
                      slug: meta.slug,
                      category: meta.category,
                      outcomeLabels: [...meta.outcomeLabels],
                    }
                  : {}),
              });
            } catch {
              // ignore malformed
            }
          }
        }
        hyperMarkets.sort((a, b) => a.eventId - b.eventId);
        return jsonResponse(hyperMarkets);
      }

      // GET /api/hyper-markets/:eventId (optional ?owner=<pubkey>&subaccount=0)
      const hyperMatch = path.match(/^\/(?:api|v1)\/hyper-markets\/(\d+)$/);
      if (req.method === "GET" && hyperMatch) {
        const eventId = Number(hyperMatch[1]);
        let found:
          | (ReturnType<typeof decodeHyperSimplexMarket> & {
              pubkey: string;
              title?: string;
              slug?: string;
              category?: string;
              outcomeLabels?: string[];
            })
          | null = null;
        for (const pkBytes of arena.listAccountsByDisc(DISC_HYPER_SIMPLEX_MARKET)) {
          const raw = arena.readSmallIntoScratch(pkBytes, HYPER_SIMPLEX_MARKET_SIZE);
          if (raw) {
            try {
              const d = decodeHyperSimplexMarket(raw);
              if (d.eventId === eventId) {
                const meta = CURATED_HYPER_META[d.eventId];
                found = {
                  pubkey: new PublicKey(pkBytes).toBase58(),
                  ...d,
                  ...(meta
                    ? {
                        title: meta.title,
                        slug: meta.slug,
                        category: meta.category,
                        outcomeLabels: [...meta.outcomeLabels],
                      }
                    : {}),
                };
                break;
              }
            } catch {
              // ignore
            }
          }
        }
        if (!found) {
          return jsonResponse({ ok: false, error: `Hyper-Simplex event #${eventId} not found` }, 404);
        }
        const ownerParam = url.searchParams.get("owner");
        const subParam = Number(url.searchParams.get("subaccount") ?? 0);
        let position: (ReturnType<typeof decodeHyperSimplexPosition> & { pubkey: string }) | null = null;
        if (ownerParam) {
          for (const pkBytes of arena.listAccountsByDisc(DISC_HYPER_SIMPLEX_POSITION)) {
            const rawPos = arena.readSmallIntoScratch(pkBytes, HYPER_SIMPLEX_POSITION_SIZE);
            if (rawPos) {
              try {
                const p = decodeHyperSimplexPosition(rawPos);
                if (p.eventId === eventId && p.owner === ownerParam && p.subaccountId === subParam) {
                  position = { pubkey: new PublicKey(pkBytes).toBase58(), ...p };
                  break;
                }
              } catch {
                // ignore
              }
            }
          }
        }
        return jsonResponse({ market: found, position });
      }

      // GET /api/markets or /v1/markets
      if (req.method === "GET" && (path === "/api/markets" || path === "/v1/markets")) {
        const kindFilter = url.searchParams.get("kind") ?? "all";
        const includeRaw = url.searchParams.get("raw") === "1";
        const conservation = computeEffectiveConservation();
        return jsonResponse(buildAllMarketsDtos(conservation.conservationOk, kindFilter, includeRaw));
      }

      // GET /api/markets/next-id?count=N or /v1/markets/next-id (V6.2 contiguous community ID allocator >= 0x8000)
      if (req.method === "GET" && (path === "/api/markets/next-id" || path === "/v1/markets/next-id")) {
        const countRaw = Number(url.searchParams.get("count") ?? 1);
        const count =
          Number.isInteger(countRaw) && countRaw >= 1 && countRaw <= 16 ? countRaw : 1;
        const usedIds = new Set<number>();
        for (const id of genesis.markets.keys()) {
          if (id >= 0x8000) usedIds.add(id);
        }
        for (const rec of metadataStore.getAll()) {
          usedIds.add(rec.metadata.marketId);
        }
        for (const pkBytes of arena.listAccountsByDisc(DISC_MARKET_STATE)) {
          const rawM = arena.readSmallIntoScratch(pkBytes, MARKET_STATE_SIZE);
          if (rawM && rawM.byteLength >= 10) {
            const id = new DataView(rawM.buffer, rawM.byteOffset, 10).getUint16(0x08, true);
            if (id >= 0x8000) usedIds.add(id);
          }
        }
        let startMarketId = -1;
        for (let cand = 0x8001; cand <= 0xffff - count + 1; cand += 1) {
          let free = true;
          for (let j = 0; j < count; j += 1) {
            if (usedIds.has(cand + j)) {
              free = false;
              cand = cand + j;
              break;
            }
          }
          if (free) {
            startMarketId = cand;
            break;
          }
        }
        if (startMarketId < 0) {
          return jsonResponse({ ok: false, error: "No contiguous permissionless market IDs available" }, 503);
        }
        const marketIds = Array.from({ length: count }, (_, i) => startMarketId + i);
        return jsonResponse({
          ok: true,
          startMarketId,
          count,
          marketIds,
          simplexGroupId: startMarketId,
        });
      }

      // -----------------------------------------------------------------------
      // V7.4 FORT-KNOX MARKET MEDIA STORE & SSRF-PROOF WIKIMEDIA COMMONS ROUTES
      // (Registered strictly BEFORE /:file and /:id/* routes!)
      // -----------------------------------------------------------------------
      const resolveClientIp = (): string => {
        const sockIp = srv.requestIP(req)?.address;
        if (sockIp) return sockIp;
        if (process.env.MERIDIAN_TRUST_PROXY === "1") {
          const xff = req.headers.get("x-forwarded-for");
          if (xff) return xff.split(",")[0]!.trim() || "unknown";
        }
        return "unknown";
      };

      // GET /api/news?q=<symbol>&title=<title>&category=<cat>&limit=8
      // Live real-time asset news feed (Yahoo Finance News + Google News RSS) for ALL 3,285+ assets
      if (req.method === "GET" && (path === "/api/news" || path === "/v1/news")) {
        const q = (url.searchParams.get("q") ?? url.searchParams.get("symbol") ?? "").trim().slice(0, 64);
        const title = (url.searchParams.get("title") ?? "").trim().slice(0, 120);
        const category = (url.searchParams.get("category") ?? "all").trim().toLowerCase().slice(0, 24);
        const limitRaw = Number(url.searchParams.get("limit") ?? 8);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(12, Math.floor(limitRaw))) : 8;
        const result = await fetchLiveNewsForAsset(q, title, category, limit);
        return jsonResponse({
          ok: true,
          query: result.query,
          items: result.items,
        });
      }

      // GET /api/markets/:key/discussion — Live market research & sentiment room
      const discGetMatch = path.match(/^\/(?:api|v1)\/markets\/([^/]+)\/discussion$/);
      if (req.method === "GET" && discGetMatch) {
        const marketKey = normalizeDiscussionKey(decodeURIComponent(discGetMatch[1]!));
        const symbolHint = (url.searchParams.get("symbol") ?? "").trim().slice(0, 32);
        const titleHint = (url.searchParams.get("title") ?? "").trim().slice(0, 80);
        const posts = getOrSeedDiscussionRoom(marketKey, symbolHint, titleHint);
        const ordered = [...posts].sort((a, b) => b.createdAtMs - a.createdAtMs);
        return jsonResponse({
          ok: true,
          marketKey,
          sentiment: summarizeDiscussionSentiment(posts),
          posts: ordered,
        });
      }

      // POST /api/markets/:key/discussion — Post sentiment or research thesis to a market room
      if (req.method === "POST" && discGetMatch) {
        const marketKey = normalizeDiscussionKey(decodeURIComponent(discGetMatch[1]!));
        let payload: Record<string, unknown> = {};
        try {
          payload = (await req.json()) as Record<string, unknown>;
        } catch {
          return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
        }
        const body = typeof payload.body === "string" ? payload.body.trim() : "";
        if (body.length < 3 || body.length > 600) {
          return jsonResponse({ ok: false, error: "Post must be between 3 and 600 characters" }, 400);
        }
        const stanceRaw = typeof payload.stance === "string" ? payload.stance.toLowerCase() : "research";
        const stance: DiscussionStance =
          stanceRaw === "bullish" || stanceRaw === "bearish" || stanceRaw === "research"
            ? stanceRaw
            : "research";
        const authorRaw = typeof payload.author === "string" ? payload.author.trim() : "";
        const author = (authorRaw || "trader.sol").replace(/[<>]/g, "").slice(0, 28);
        const walletRaw = typeof payload.wallet === "string" ? payload.wallet.trim() : "";
        const walletShort =
          walletRaw.length >= 10
            ? `${walletRaw.slice(0, 4)}…${walletRaw.slice(-4)}`
            : "Guest";
        const holderLabel =
          typeof payload.holderLabel === "string" && payload.holderLabel.trim().length > 0
            ? payload.holderLabel.trim().slice(0, 28)
            : undefined;
        let sourceUrl: string | undefined;
        if (typeof payload.sourceUrl === "string" && payload.sourceUrl.trim().length > 0) {
          try {
            const parsed = new URL(payload.sourceUrl.trim());
            if (parsed.protocol === "https:") {
              sourceUrl = parsed.toString().slice(0, 320);
            }
          } catch {
            // Ignore malformed URL
          }
        }
        const symbolHint = typeof payload.symbol === "string" ? payload.symbol : undefined;
        const titleHint = typeof payload.title === "string" ? payload.title : undefined;
        const posts = getOrSeedDiscussionRoom(marketKey, symbolHint, titleHint);
        const post: MarketDiscussionPostDto = {
          id: `post-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          marketKey,
          author,
          walletShort,
          stance,
          body,
          sourceUrl,
          holderLabel,
          createdAtMs: Date.now(),
          upvotes: 1,
        };
        posts.push(post);
        if (posts.length > 100) {
          posts.splice(0, posts.length - 100);
        }
        return jsonResponse({
          ok: true,
          post,
          sentiment: summarizeDiscussionSentiment(posts),
        });
      }

      // POST /api/markets/:key/discussion/:postId/upvote — Upvote a thesis note
      const discUpvoteMatch = path.match(/^\/(?:api|v1)\/markets\/([^/]+)\/discussion\/([^/]+)\/upvote$/);
      if (req.method === "POST" && discUpvoteMatch) {
        const marketKey = normalizeDiscussionKey(decodeURIComponent(discUpvoteMatch[1]!));
        const postId = decodeURIComponent(discUpvoteMatch[2]!);
        const posts = marketDiscussionRooms.get(marketKey) ?? [];
        const target = posts.find((p) => p.id === postId);
        if (!target) {
          return jsonResponse({ ok: false, error: "Post not found" }, 404);
        }
        target.upvotes += 1;
        return jsonResponse({ ok: true, post: target });
      }

      // GET /api/directory/pyth-lazer/candles?feed_id=<u16>&tf=15m
      // Read-only historical OHLCV preview for ANY of the 3,285+ Pyth Lazer feeds
      if (
        req.method === "GET" &&
        (path === "/api/directory/pyth-lazer/candles" || path === "/v1/directory/pyth-lazer/candles")
      ) {
        const feedId = Number(url.searchParams.get("feed_id") ?? "0");
        const tf = normalizeCandleTimeframe(url.searchParams.get("tf")) ?? "15m";
        if (!Number.isInteger(feedId) || feedId <= 0 || feedId > 65535) {
          return jsonResponse({ ok: false, error: "Invalid feed_id" }, 400);
        }
        const bars = await fetchLiveSpotBarsForTimeframe(feedId, tf);
        return jsonResponse({
          ok: true,
          feedId,
          tf,
          count: bars.length,
          candles: bars,
        });
      }

      // GET /api/directory/pyth-lazer?q=<query>&asset_type=<type>&limit=<n>&offset=<k>
      // Cached live search over Pyth Lazer's 3,200+ active cryptographically signed feeds
      // (Equities, Crypto, FX, Commodities, Metals, LST Redemption Rates, Interest Rates).
      if (
        req.method === "GET" &&
        (path === "/api/directory/pyth-lazer" || path === "/v1/directory/pyth-lazer")
      ) {
        const qRaw = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim().toLowerCase().slice(0, 64);
        const assetType = (url.searchParams.get("asset_type") ?? "all").trim().toLowerCase().slice(0, 32);
        const limitRaw = Number(url.searchParams.get("limit") ?? 18);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(60, Math.floor(limitRaw))) : 18;
        const offsetRaw = Number(url.searchParams.get("offset") ?? 0);
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
        const catalog = await getCachedPythLazerDirectory();
        if (!catalog) {
          return jsonResponse({
            ok: false,
            source: "pyth_lazer",
            fallback: true,
            totalCount: 0,
            matchedCount: 0,
            countsByType: {},
            items: [],
          });
        }
        const effectiveAssetType = qRaw.length > 0 ? "all" : assetType;
        const typeSet =
          effectiveAssetType === "commodities"
            ? new Set(["commodity", "metal"])
            : effectiveAssetType === "rwas"
              ? new Set(["crypto-redemption-rate", "interest-rate", "nav", "macro"])
              : effectiveAssetType === "crypto"
                ? new Set(["crypto", "crypto-index", "funding-rate"])
                : null;
        const typeFiltered =
          !effectiveAssetType || effectiveAssetType === "all"
            ? catalog.entries
            : typeSet
              ? catalog.entries.filter((e) => typeSet.has(e.assetType))
              : catalog.entries.filter((e) => e.assetType === effectiveAssetType);

        let allMatched: readonly PythLazerDirectoryEntry[];
        if (!qRaw) {
          const PRIORITY_RWAS = new Set(["MSOL", "JITOSOL", "STETH", "WSTETH", "RETH", "CBETH", "US10Y", "US30Y", "US5Y", "US3M", "PAXG", "XAUT", "USDE", "SUSDE", "BSOL", "INF"]);
          const PRIORITY_FX = new Set(["EUR/USD", "USD/JPY", "GBP/USD", "USD/CHF", "AUD/USD", "USD/CAD", "NZD/USD", "EUR/GBP", "EUR/JPY", "USD/MXN", "USD/SGD", "USD/HKD"]);
          const PRIORITY_METALS = new Set(["XAU", "XAG", "XPT", "XPD", "XCU", "WTI", "USOILSPOT", "BRENT", "NATGAS", "COPPER"]);
          allMatched = [...typeFiltered].sort((a, b) => {
            const rank = (e: PythLazerDirectoryEntry): number => {
              const token = e.baseAsset.split("/")[0]!.toUpperCase();
              if (e.assetType === "crypto-redemption-rate" || e.assetType === "interest-rate" || e.assetType === "nav") {
                if (PRIORITY_RWAS.has(token)) return 0;
                if (e.assetType === "interest-rate" && token.startsWith("US")) return 1;
                if (e.assetType === "crypto-redemption-rate") return 2;
                return 3;
              }
              if (e.assetType === "fx") {
                if (PRIORITY_FX.has(e.baseAsset.toUpperCase())) return 0;
                if (e.symbol.endsWith("/USD") || e.symbol.includes("USD/")) return 1;
                return 2;
              }
              if (e.assetType === "metal" || e.assetType === "commodity") {
                const hasLiveQuote = mapPythEntryToYahooSymbol(e) !== null;
                if (PRIORITY_METALS.has(token) && hasLiveQuote) return 0;
                if (hasLiveQuote) return 1;
                return 2;
              }
              if (e.symbol.startsWith("Equity.US.")) return 0;
              if (e.symbol.endsWith("/USD")) return 1;
              return 2;
            };
            return rank(a) - rank(b) || a.feedId - b.feedId;
          });
        } else {
          const exact: PythLazerDirectoryEntry[] = [];
          const starts: PythLazerDirectoryEntry[] = [];
          const partial: PythLazerDirectoryEntry[] = [];
          for (const entry of typeFiltered) {
            const baseLower = entry.baseAsset.toLowerCase();
            const nameLower = entry.name.toLowerCase();
            const symLower = entry.symbol.toLowerCase();
            const descLower = entry.description.toLowerCase();
            const typeLower = entry.assetType.toLowerCase();
            const idStr = String(entry.feedId);
            if (baseLower === qRaw || nameLower === qRaw || idStr === qRaw) {
              exact.push(entry);
            } else if (baseLower.startsWith(qRaw) || nameLower.startsWith(qRaw) || symLower.startsWith(qRaw)) {
              starts.push(entry);
            } else if (symLower.includes(qRaw) || descLower.includes(qRaw) || nameLower.includes(qRaw) || typeLower.includes(qRaw)) {
              partial.push(entry);
            }
          }
          allMatched = [...exact, ...starts, ...partial];
        }
        const pageItems = allMatched.slice(offset, offset + limit);
        const enrichedItems = await enrichPythEntriesWithLivePrices(pageItems);
        return jsonResponse({
          ok: true,
          source: "pyth_lazer",
          totalCount: catalog.totalCount,
          matchedCount: allMatched.length,
          countsByType: catalog.countsByType,
          items: enrichedItems,
        });
      }

      // GET /api/markets/media/search?q=<query>&limit=8 (or /v1/markets/media/search)
      if (
        req.method === "GET" &&
        (path === "/api/markets/media/search" || path === "/v1/markets/media/search")
      ) {
        const q = url.searchParams.get("q") ?? "";
        const limitRaw = Number(url.searchParams.get("limit") ?? 8);
        const searchRes = await mediaStore.searchWikimedia(q, limitRaw, resolveClientIp());
        if (!searchRes.ok) {
          return jsonResponse(
            { ok: false, error: searchRes.error },
            searchRes.status,
            searchRes.retryAfterSec !== undefined
              ? { "retry-after": String(searchRes.retryAfterSec) }
              : undefined
          );
        }
        return jsonResponse({
          ok: true,
          query: searchRes.query,
          items: searchRes.items,
          cached: searchRes.cached,
        });
      }

      // POST /api/markets/media/import (or /v1/markets/media/import)
      if (
        req.method === "POST" &&
        (path === "/api/markets/media/import" || path === "/v1/markets/media/import")
      ) {
        const cl = req.headers.get("content-length");
        if (cl && Number(cl) > 8_192) {
          return jsonResponse({ ok: false, error: "Import request body exceeds 8192 bytes" }, 413);
        }
        const streamed = await readStreamWithByteCap(req.body, 8_192);
        if (!streamed.ok) {
          return jsonResponse({ ok: false, error: streamed.error }, streamed.tooLarge ? 413 : 400);
        }
        let body: { url?: unknown; attribution?: unknown };
        try {
          body = JSON.parse(Buffer.from(streamed.bytes).toString("utf8")) as {
            url?: unknown;
            attribution?: unknown;
          };
        } catch {
          return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
        }
        if (typeof body?.url !== "string") {
          return jsonResponse({ ok: false, error: "Missing 'url' string in request body" }, 400);
        }
        const importRes = await mediaStore.importWikimediaImage(
          body.url,
          typeof body.attribution === "string" ? body.attribution : undefined,
          resolveClientIp()
        );
        if (!importRes.ok) {
          return jsonResponse(
            { ok: false, error: importRes.error },
            importRes.status,
            importRes.retryAfterSec !== undefined
              ? { "retry-after": String(importRes.retryAfterSec) }
              : undefined
          );
        }
        return jsonResponse(importRes);
      }

      // POST /api/markets/media (or /v1/markets/media)
      if (req.method === "POST" && (path === "/api/markets/media" || path === "/v1/markets/media")) {
        const rate = mediaStore.checkWriteRateLimit(resolveClientIp());
        if (!rate.allowed) {
          return jsonResponse(
            { ok: false, error: "Media upload rate limit exceeded; please retry shortly" },
            429,
            { "retry-after": String(rate.retryAfterSec) }
          );
        }

        const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
        const isJson = contentType.startsWith("application/json");
        const maxRawBody = isJson ? mediaStore.maxJsonBodyBytes : mediaStore.maxUploadBytes;
        const contentLenHeader = req.headers.get("content-length");
        if (contentLenHeader !== null) {
          const parsedLen = Number(contentLenHeader);
          if (Number.isFinite(parsedLen) && parsedLen > maxRawBody) {
            return jsonResponse(
              { ok: false, error: `Request payload exceeds ${maxRawBody} bytes` },
              413
            );
          }
        }

        const streamed = await readStreamWithByteCap(req.body, maxRawBody);
        if (!streamed.ok) {
          return jsonResponse({ ok: false, error: streamed.error }, streamed.tooLarge ? 413 : 400);
        }

        let imageBytes: Uint8Array;
        if (isJson) {
          let body: { dataBase64?: unknown; mimeType?: unknown };
          try {
            body = JSON.parse(Buffer.from(streamed.bytes).toString("utf8")) as {
              dataBase64?: unknown;
              mimeType?: unknown;
            };
          } catch {
            return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
          }
          if (typeof body?.dataBase64 !== "string" || body.dataBase64.trim().length === 0) {
            return jsonResponse({ ok: false, error: "Missing 'dataBase64' string in JSON body" }, 400);
          }
          const cleanB64 = body.dataBase64.replace(/\s+/g, "");
          if (cleanB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)) {
            return jsonResponse({ ok: false, error: "Invalid base64 encoding in 'dataBase64'" }, 400);
          }
          const decoded = Buffer.from(cleanB64, "base64");
          if (decoded.byteLength > mediaStore.maxUploadBytes) {
            return jsonResponse(
              { ok: false, error: `Decoded image exceeds ${mediaStore.maxUploadBytes} bytes` },
              413
            );
          }
          imageBytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
        } else {
          imageBytes = streamed.bytes;
        }

        const stored = mediaStore.storeValidatedBytes(imageBytes, mediaStore.maxUploadBytes);
        if (!stored.ok) {
          return jsonResponse({ ok: false, error: stored.error }, stored.status);
        }
        return jsonResponse(stored);
      }

      // GET / HEAD /api/markets/media/:file (or /v1/markets/media/:file)
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        (path.startsWith("/api/markets/media/") || path.startsWith("/v1/markets/media/"))
      ) {
        const fileMatch = path.match(MEDIA_ROUTE_FILE_REGEX);
        if (!fileMatch) {
          return jsonResponse({ ok: false, error: "Media file not found" }, 404);
        }
        const filename = fileMatch[1]!;
        const isHead = req.method === "HEAD";
        const readRes = mediaStore.readFile(filename, !isHead);
        if (!readRes.ok) {
          return jsonResponse({ ok: false, error: readRes.error }, 404);
        }
        const inm = req.headers.get("if-none-match");
        const etagMatches =
          typeof inm === "string" &&
          inm
            .split(",")
            .map((t) => t.trim())
            .some(
              (t) =>
                t === "*" ||
                t === readRes.etag ||
                t === `W/${readRes.etag}` ||
                t === readRes.sha256
            );
        if (etagMatches) {
          return new Response(null, {
            status: 304,
            headers: buildMediaResponseHeaders(readRes.mimeType, readRes.etag),
          });
        }
        const headers = buildMediaResponseHeaders(readRes.mimeType, readRes.etag, readRes.size);
        return new Response(isHead ? null : (readRes.bytes ?? new Uint8Array(new ArrayBuffer(0))), {
          status: 200,
          headers,
        });
      }

      // GET /api/markets/:id/metadata or /v1/markets/:id/metadata
      const metaGetMatch = path.match(/^\/(?:api|v1)\/markets\/([^/]+)\/metadata$/);
      if (req.method === "GET" && metaGetMatch) {
        const rawParam = decodeURIComponent(metaGetMatch[1]);
        const meta = resolveMarketMeta(genesis, rawParam);
        const byId = Number.isInteger(Number(rawParam))
          ? metadataStore.get(Number(rawParam))
          : undefined;
        const rec = (meta ? metadataStore.get(meta.marketId) : undefined) ?? byId ?? metadataStore.getBySlug(rawParam);
        if (!rec) {
          return jsonResponse({ ok: false, error: "Community metadata not found" }, 404);
        }
        return jsonResponse({
          ok: true,
          marketId: rec.metadata.marketId,
          slug: rec.metadata.slug,
          sha256Hex: rec.sha256Hex,
          verifiedBy: rec.verifiedBy,
          locked: rec.locked,
          metadata: rec.metadata,
        });
      }

      // POST /api/markets/metadata or /v1/markets/metadata (V6.2 Tamper-Resistant Metadata Registration)
      if (req.method === "POST" && (path === "/api/markets/metadata" || path === "/v1/markets/metadata")) {
        const contentLenHeader = req.headers.get("content-length");
        if (contentLenHeader && Number(contentLenHeader) > MAX_METADATA_REQUEST_BYTES) {
          return jsonResponse(
            { ok: false, error: `Request payload exceeds ${MAX_METADATA_REQUEST_BYTES} bytes` },
            413
          );
        }
        let rawBodyText: string;
        try {
          rawBodyText = await req.text();
        } catch {
          return jsonResponse({ ok: false, error: "Failed to read request body" }, 400);
        }
        if (Buffer.byteLength(rawBodyText, "utf8") > MAX_METADATA_REQUEST_BYTES) {
          return jsonResponse(
            { ok: false, error: `Request payload exceeds ${MAX_METADATA_REQUEST_BYTES} bytes` },
            413
          );
        }
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(rawBodyText) as Record<string, unknown>;
        } catch {
          return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
        }
        const validated = validateCommunityMetadataShape(body.metadata);
        if (!validated.ok) {
          return jsonResponse({ ok: false, error: validated.error }, 400);
        }
        const rawMeta = validated.metadata;
        const marketId = rawMeta.marketId;

        const [expectedMarketPk] = deriveMarketPda(marketId, activeProgramId);
        if (rawMeta.marketPubkey !== expectedMarketPk.toBase58()) {
          return jsonResponse(
            {
              ok: false,
              error: `metadata.marketPubkey mismatch: expected ${expectedMarketPk.toBase58()}`,
            },
            400
          );
        }

        // Verify on-chain MarketState exists in arena (or lazy-fetch from Devnet RPC if just deployed!)
        const expectedMarketBytes = expectedMarketPk.toBytes();
        let rawMarket = arena.readAccount(expectedMarketBytes);
        if ((!rawMarket || rawMarket.byteLength < MARKET_STATE_SIZE) && isDevnetSyncMode && effectiveRpcUrl) {
          try {
            const rpcResp = await fetch(effectiveRpcUrl, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "getAccountInfo",
                params: [expectedMarketPk.toBase58(), { encoding: "base64", commitment: "confirmed" }],
              }),
              signal: AbortSignal.timeout(6_000),
            });
            const rpcJson = (await rpcResp.json()) as {
              result?: { value?: { owner?: string; lamports?: number; data?: [string, string] } | null };
            };
            const val = rpcJson.result?.value;
            if (val && val.owner === activeProgramIdStr && Array.isArray(val.data) && val.data[0]) {
              const bytes = new Uint8Array(Buffer.from(val.data[0], "base64"));
              if (
                bytes.byteLength >= MARKET_STATE_SIZE &&
                new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true) === DISC_MARKET_STATE
              ) {
                arena.upsertAccount(
                  expectedMarketBytes,
                  activeProgramIdBytes,
                  BigInt(val.lamports ?? 0),
                  false,
                  true,
                  bytes
                );
                rawMarket = bytes;
              }
            }
          } catch {
            // Fall through to 404 below
          }
        }
        if (!rawMarket || rawMarket.byteLength < MARKET_STATE_SIZE) {
          return jsonResponse(
            { ok: false, error: `On-chain MarketState #${marketId} not found yet` },
            404
          );
        }
        const dm = decodeMarketState(rawMarket);
        if (dm.marketId !== marketId) {
          return jsonResponse(
            { ok: false, error: `On-chain MarketState marketId mismatch (${dm.marketId} != ${marketId})` },
            400
          );
        }

        // Lazy-fetch OrderbookSlab in Devnet mode if not yet synced so microSlab header is immediately available
        const [expectedSlabPk] = deriveSlabPda(marketId, activeProgramId);
        const expectedSlabBytes = expectedSlabPk.toBytes();
        let rawSlab = arena.readSlabIntoScratch(expectedSlabBytes);
        if ((!rawSlab || rawSlab.byteLength < 240) && isDevnetSyncMode && effectiveRpcUrl) {
          try {
            const rpcResp = await fetch(effectiveRpcUrl, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "getAccountInfo",
                params: [expectedSlabPk.toBase58(), { encoding: "base64", commitment: "confirmed" }],
              }),
              signal: AbortSignal.timeout(6_000),
            });
            const rpcJson = (await rpcResp.json()) as {
              result?: { value?: { owner?: string; lamports?: number; data?: [string, string] } | null };
            };
            const val = rpcJson.result?.value;
            if (val && val.owner === activeProgramIdStr && Array.isArray(val.data) && val.data[0]) {
              const bytes = new Uint8Array(Buffer.from(val.data[0], "base64"));
              const slabDisc =
                bytes.byteLength >= 8
                  ? new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true)
                  : 0n;
              if (
                (bytes.byteLength >= ORDERBOOK_SLAB_SIZE && slabDisc === DISC_ORDERBOOK_SLAB) ||
                (bytes.byteLength >= COMPACT_SLAB_SIZE && slabDisc === DISC_COMPACT_SLAB)
              ) {
                arena.upsertAccount(
                  expectedSlabBytes,
                  activeProgramIdBytes,
                  BigInt(val.lamports ?? 0),
                  false,
                  true,
                  bytes
                );
                rawSlab = bytes;
              }
            }
          } catch {
            // Optional slab hydration; programSubscribe will catch up
          }
        }

        // Cryptographic verification against on-chain `resolution_spec_hash` OR creator Ed25519 signature (legacy 0x00..00)
        const sha256Hex = computeCommunityMetadataHashHex(rawMeta);
        const hasOnchainHash = !/^0+$/.test(dm.resolutionSpecHashHex);
        let verifiedBy: "onchain_hash" | "creator_signature";
        let metaToPersist = rawMeta;

        if (hasOnchainHash) {
          if (sha256Hex !== dm.resolutionSpecHashHex) {
            return jsonResponse(
              {
                ok: false,
                error: `Metadata SHA-256 mismatch against on-chain resolution_spec_hash (got ${sha256Hex.slice(0, 16)}..., expected ${dm.resolutionSpecHashHex.slice(0, 16)}...)`,
              },
              403
            );
          }
          verifiedBy = "onchain_hash";
        } else {
          // Legacy micro-slab with zero resolution_spec_hash: require creator Ed25519 signature + creatorMarginKeyPrefix check
          const sigHex = typeof body.signatureHex === "string" ? body.signatureHex.trim() : "";
          if (!/^(?:0x)?[0-9a-fA-F]{128}$/.test(sigHex)) {
            return jsonResponse(
              {
                ok: false,
                error: "Market has zero resolution_spec_hash; valid 64-byte Ed25519 signatureHex by creator is required",
              },
              403
            );
          }
          let creatorPkBytes: Uint8Array;
          try {
            creatorPkBytes = parsePubkeyBytes(rawMeta.creatorPubkey);
          } catch {
            return jsonResponse({ ok: false, error: "Invalid metadata.creatorPubkey" }, 400);
          }
          const cleanSig = sigHex.startsWith("0x") ? sigHex.slice(2) : sigHex;
          const sigBytes = Buffer.from(cleanSig, "hex");
          const challenge = Buffer.from(`MERIDIAN_META_V1|${marketId}|${sha256Hex}`, "utf8");
          try {
            const keyObj = getCachedEd25519PublicKey(Buffer.from(creatorPkBytes).toString("hex"), creatorPkBytes);
            if (!cryptoVerify(null, challenge, keyObj, sigBytes)) {
              return jsonResponse({ ok: false, error: "Creator Ed25519 signature verification failed" }, 403);
            }
          } catch {
            return jsonResponse({ ok: false, error: "Malformed creator Ed25519 signature" }, 403);
          }
          if (rawSlab && rawSlab.byteLength >= 240) {
            const slabGate5 = decodeSlabHeaderGate5(rawSlab);
            if (slabGate5.microSlab.creatorMarginKeyPrefix !== 0n) {
              const subId =
                typeof body.creatorSubaccountId === "number" &&
                Number.isInteger(body.creatorSubaccountId) &&
                body.creatorSubaccountId >= 0 &&
                body.creatorSubaccountId <= 0xffff
                  ? body.creatorSubaccountId
                  : 0;
              const [expectedMarginPk] = deriveMarginPda(new PublicKey(creatorPkBytes), subId, activeProgramId);
              const expectedPrefix = pubkeyPrefixU64(expectedMarginPk.toBytes());
              if (expectedPrefix !== slabGate5.microSlab.creatorMarginKeyPrefix) {
                return jsonResponse(
                  { ok: false, error: "Signer does not match on-chain OrderbookSlab creatorMarginKeyPrefix" },
                  403
                );
              }
            }
          }
          metaToPersist = sanitizeMetadataInput(rawMeta);
          verifiedBy = "creator_signature";
        }

        const upsertRes = await metadataStore.upsertAsync({
          metadata: metaToPersist,
          sha256Hex,
          verifiedBy,
          deduplicateSlug: !hasOnchainHash,
        });
        if (!upsertRes.ok) {
          return jsonResponse({ ok: false, error: upsertRes.error }, upsertRes.status);
        }

        // Hydrate / update genesis.markets & broadcast immediately to all connected WS clients
        const existingMeta = genesis.markets.get(marketId);
        const updatedMeta = existingMeta
          ? applyCommunityRecordToMeta(existingMeta, upsertRes.record, genesis.markets)
          : buildDevnetMarketMeta(
              dm,
              expectedMarketBytes,
              activeProgramId,
              devnetManifest,
              genesis.markets,
              metadataStore
            );
        genesis.markets.set(marketId, updatedMeta);
        if (!tradesByMarket.has(marketId)) {
          tradesByMarket.set(marketId, []);
        }
        if (!candlesByMarket.has(marketId)) {
          const pVal = extractNormalizedCandlePrice(dm);
          candlesByMarket.set(
            marketId,
            pVal > 0
              ? [
                  {
                    tsMs: Date.now(),
                    slot: arena.slot(),
                    open: pVal,
                    high: pVal,
                    low: pVal,
                    close: pVal,
                    volumeLots: 0,
                    source: "meridian-svm",
                  },
                ]
              : []
          );
          refreshMarketSeriesStats(marketId, isDevnetSyncMode ? "pyth-hermes" : "svm-local");
        }
        backfillMarketFromPythBenchmarks(marketId, dm);

        const conservation = computeEffectiveConservation();
        const marketDto = buildMarketDto(arena, updatedMeta, conservation.conservationOk, false, undefined, activeProgramId);
        const allMarkets = buildAllMarketsDtos(conservation.conservationOk);
        server.publish(
          "markets",
          JSON.stringify({ type: "markets", topic: "markets", slot: conservation.slot, data: allMarkets })
        );
        if (updatedMeta.instrumentKind === 1) {
          const dcr = buildDcrExplorer(arena, genesis, updatedMeta);
          if (dcr) {
            server.publish(
              `dcr:${marketId}`,
              JSON.stringify({ type: "dcr", topic: `dcr:${marketId}`, slot: conservation.slot, data: dcr })
            );
          }
        }

        return jsonResponse({
          ok: true,
          marketId,
          slug: updatedMeta.slug ?? upsertRes.record.metadata.slug,
          sha256Hex,
          verifiedBy,
          locked: upsertRes.record.locked,
          market: marketDto ?? undefined,
        });
      }

      // GET /api/markets/:id/book or /v1/markets/:id/l2
      const bookMatch = path.match(/^\/(?:api|v1)\/markets\/([^/]+)\/(?:book|l2)$/);
      if (req.method === "GET" && bookMatch) {
        const meta = resolveMarketMeta(genesis, decodeURIComponent(bookMatch[1]));
        if (!meta) return jsonResponse({ error: "Market not found" }, 404);
        const depth = Math.min(200, Math.max(1, Number(url.searchParams.get("depth") ?? 50)));
        const includeRaw = url.searchParams.get("raw") === "1";
        const conservation = computeEffectiveConservation();
        const marketDto = applyLiveSpotOverlayToDto(
          buildMarketDto(arena, meta, conservation.conservationOk, includeRaw, undefined, activeProgramId),
          meta
        );
        const snap = buildUnifiedBookSnapshot(arena, meta, makerIndex, conservation, depth, "snapshot", includeRaw, activeProgramId);
        if (!marketDto) return jsonResponse({ error: "Market state unavailable" }, 404);
        if (!snap) {
          return jsonResponse({
            market: marketDto,
            book: {
              marketId: meta.marketId,
              symbol: meta.symbol,
              slot: conservation.slot,
              markPriceQ64: marketDto.markPriceQ64,
              midPriceMicro: "0",
              spreadBps: 0,
              bids: [],
              asks: [],
              totalBidDepthLots: "0",
              totalAskDepthLots: "0",
              rpiCashbackPoolMicroUsdc: "0",
            },
            cone: undefined,
            recentTrades: (tradesByMarket.get(meta.marketId) ?? []).slice(-50).reverse(),
            candles: candlesByMarket.get(meta.marketId) ?? [],
            liveSeamTsMs,
            liveSeamSlot,
            rpiCashbackPoolMicroUsdc: "0",
            restingOrders: [],
          });
        }
        const effectiveBook = applyLiveSpotOverlayToBook(snap.book, meta);
        const cone =
          meta.instrumentKind === 1 ? buildProbabilityCone(arena, meta, conservation.slot, 24) : undefined;
        const recentTrades = (tradesByMarket.get(meta.marketId) ?? []).slice(-50).reverse();
        const candles = candlesByMarket.get(meta.marketId) ?? [];
        const resp: Record<string, unknown> = {
          market: marketDto,
          book: effectiveBook,
          cone: cone ?? undefined,
          recentTrades,
          candles,
          liveSeamTsMs,
          liveSeamSlot,
          rpiCashbackPoolMicroUsdc: snap.book.rpiCashbackPoolMicroUsdc,
          restingOrders: snap.restingOrders.map((o) => ({
            slotIdx: o.slotIdx,
            priceTick: o.priceTick,
            qtyLots: o.qtyLots.toString(),
            clientOrderId: o.clientOrderId.toString(),
            ownerMarginPrefix: `0x${o.ownerMarginPrefix.toString(16)}`,
            makerMarginPubkey: o.makerMarginPubkey,
            flags: o.flags,
            pegOrTtl: o.pegOrTtlSlots,
            isBid: o.isBid,
            isSyntheticNo: o.isSyntheticNo,
            isOraclePegged: o.isOraclePegged,
            isRpi: o.isRpi,
          })),
        };
        if (includeRaw && snap.rawMarket && snap.rawSlab) {
          resp.rawMarketBase64 = Buffer.from(snap.rawMarket).toString("base64");
          resp.rawSlabBase64 = Buffer.from(snap.rawSlab).toString("base64");
        }
        return jsonResponse(resp);
      }

      // GET /api/markets/:id/cone or /v1/markets/:id/cone
      const coneMatch = path.match(/^\/(?:api|v1)\/markets\/([^/]+)\/cone$/);
      if (req.method === "GET" && coneMatch) {
        const meta = resolveMarketMeta(genesis, decodeURIComponent(coneMatch[1]));
        if (!meta) return jsonResponse({ error: "Market not found" }, 404);
        const steps = Number(url.searchParams.get("steps") ?? 24);
        const cone = buildProbabilityCone(arena, meta, arena.slot(), steps);
        if (!cone) return jsonResponse({ error: "Cone unavailable" }, 404);
        return jsonResponse(cone);
      }

      // GET /api/markets/:id/dcr or /v1/markets/:id/dcr
      const dcrMatch = path.match(/^\/(?:api|v1)\/markets\/([^/]+)\/dcr$/);
      if (req.method === "GET" && dcrMatch) {
        const meta = resolveMarketMeta(genesis, decodeURIComponent(dcrMatch[1]));
        if (!meta) return jsonResponse({ error: "Market not found" }, 404);
        const dcr = buildDcrExplorer(arena, genesis, meta);
        if (!dcr) return jsonResponse({ error: "DCR unavailable" }, 404);
        return jsonResponse(dcr);
      }

      // POST /api/verdict/lint or /v1/verdict/lint (V7.6 Deterministic Verdict Rule Linter)
      if (req.method === "POST" && (path === "/api/verdict/lint" || path === "/v1/verdict/lint")) {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
        }
        const question = typeof body.question === "string" ? body.question : "";
        const rules = typeof body.rules === "string" ? body.rules : "";
        const sources = Array.isArray(body.sources)
          ? body.sources.filter((s): s is string => typeof s === "string")
          : undefined;
        const cutoffUtcIso = typeof body.cutoffUtcIso === "string" ? body.cutoffUtcIso : undefined;
        const candidates = Array.isArray(body.candidates)
          ? body.candidates.filter((c): c is string => typeof c === "string")
          : undefined;
        const report = lintResolutionRules({ question, rules, sources, cutoffUtcIso, candidates });
        return jsonResponse({
          ok: true,
          report,
          rulesHashHex: verdictSha256Hex(rules.trim()),
          promptTemplateHashHex: VERDICT_PROMPT_TEMPLATE_HASH_HEX,
        });
      }

      // POST /api/verdict/verify-bundle or /v1/verdict/verify-bundle (V7.6 TEE Panel Bundle Verifier)
      if (
        req.method === "POST" &&
        (path === "/api/verdict/verify-bundle" || path === "/v1/verdict/verify-bundle")
      ) {
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
        }
        const marketId = Number(body.marketId);
        const round = Number(body.round ?? 1);
        const rules = typeof body.rules === "string" ? body.rules : "";
        const rawEvidence = body.evidence as Record<string, unknown> | null | undefined;
        const rawVotes = Array.isArray(body.votes) ? body.votes : [];
        if (
          !Number.isInteger(marketId) ||
          marketId <= 0 ||
          !Number.isInteger(round) ||
          round < 1 ||
          !rules.trim() ||
          !rawEvidence ||
          typeof rawEvidence !== "object" ||
          Array.isArray(rawEvidence) ||
          typeof rawEvidence.question !== "string" ||
          typeof rawEvidence.rules !== "string" ||
          typeof rawEvidence.marketEndUtcIso !== "string" ||
          !Array.isArray(rawEvidence.sourceSnapshots)
        ) {
          return jsonResponse(
            {
              ok: false,
              error:
                "marketId, round >= 1, rules, and evidence.{question, rules, marketEndUtcIso, sourceSnapshots[]} are required",
            },
            400
          );
        }
        if (rules !== rawEvidence.rules) {
          return jsonResponse(
            { ok: false, error: "rules must match evidence.rules exactly" },
            400
          );
        }
        for (const snap of rawEvidence.sourceSnapshots) {
          if (
            !snap ||
            typeof snap !== "object" ||
            Array.isArray(snap) ||
            typeof (snap as Record<string, unknown>).url !== "string" ||
            typeof (snap as Record<string, unknown>).fetchedAtIso !== "string" ||
            typeof (snap as Record<string, unknown>).text !== "string"
          ) {
            return jsonResponse(
              { ok: false, error: "Each evidence.sourceSnapshots item must have string url, fetchedAtIso, and text" },
              400
            );
          }
        }
        for (const v of rawVotes) {
          if (
            !v ||
            typeof v !== "object" ||
            Array.isArray(v) ||
            typeof (v as Record<string, unknown>).model !== "string" ||
            typeof (v as Record<string, unknown>).requestRaw !== "string" ||
            typeof (v as Record<string, unknown>).responseRaw !== "string" ||
            !(v as Record<string, unknown>).attestation ||
            typeof (v as Record<string, unknown>).attestation !== "object"
          ) {
            return jsonResponse(
              { ok: false, error: "Each vote must include string model, requestRaw, responseRaw, and attestation object" },
              400
            );
          }
        }
        const evidence = rawEvidence as unknown as VerdictEvidenceBundleInput;
        const votes = rawVotes as VerdictModelVoteInput[];
        let builtBundle: ReturnType<typeof buildVerdictEvidenceBundle>;
        try {
          builtBundle = buildVerdictEvidenceBundle(evidence);
        } catch (err) {
          return jsonResponse(
            { ok: false, error: err instanceof Error ? err.message : "Invalid evidence bundle" },
            400
          );
        }
        const rulesHashHex = verdictSha256Hex(rules);
        const minPanelQuorum =
          typeof body.minPanelQuorum === "number" &&
          Number.isInteger(body.minPanelQuorum) &&
          body.minPanelQuorum >= 1
            ? body.minPanelQuorum
            : 3;
        const minIndependentSources =
          typeof body.minIndependentSources === "number" &&
          Number.isInteger(body.minIndependentSources) &&
          body.minIndependentSources >= 1
            ? body.minIndependentSources
            : 2;
        const decision = evaluateVerdictPanelDecision({
          marketId,
          round,
          rulesHashHex,
          promptTemplateHashHex:
            typeof body.promptTemplateHashHex === "string"
              ? body.promptTemplateHashHex
              : VERDICT_PROMPT_TEMPLATE_HASH_HEX,
          evidenceBundleHashHex: builtBundle.evidenceBundleHashHex,
          independentSourceDomains: builtBundle.independentDomains,
          votes,
          requireHardwareVerified: body.requireHardwareVerified !== false,
          minPanelQuorum,
          minIndependentSources,
        });
        const meta = genesis.markets.get(marketId);
        const rawMkt = meta ? arena.readAccount(meta.marketBytes) : null;
        const onChainSpecHashHex = rawMkt ? decodeMarketState(rawMkt).resolutionSpecHashHex : null;
        return jsonResponse({
          ok: true,
          marketId,
          round,
          onChainSpecHashHex,
          evidenceBundleHashHex: builtBundle.evidenceBundleHashHex,
          independentSourceDomains: builtBundle.independentDomains,
          decision,
        });
      }

      // GET /api/markets/:id/trades or /v1/markets/:id/trades
      const tradesMatch = path.match(/^\/(?:api|v1)\/markets\/([^/]+)\/trades$/);
      if (req.method === "GET" && tradesMatch) {
        const meta = resolveMarketMeta(genesis, decodeURIComponent(tradesMatch[1]));
        if (!meta) return jsonResponse({ error: "Market not found" }, 404);
        return jsonResponse({
          marketId: meta.marketId,
          trades: (tradesByMarket.get(meta.marketId) ?? []).slice(-100).reverse(),
          candles: candlesByMarket.get(meta.marketId) ?? [],
          liveSeamTsMs,
          liveSeamSlot,
        });
      }

      // GET /api/markets/:id/candles or /v1/markets/:id/candles (Multi-interval real Gate.io/CoinGecko OHLCV + live Devnet SVM seam)
      const candlesMatch = path.match(/^\/(?:api|v1)\/markets\/([^/]+)\/candles$/);
      if (req.method === "GET" && candlesMatch) {
        const meta = resolveMarketMeta(genesis, decodeURIComponent(candlesMatch[1]));
        if (!meta) return jsonResponse({ error: "Market not found" }, 404);
        const tfRaw = url.searchParams.get("tf");
        if (tfRaw !== null && tfRaw.trim() !== "") {
          const tf = normalizeCandleTimeframe(tfRaw);
          if (!tf) {
            return jsonResponse(
              {
                error: `Unsupported timeframe "${tfRaw}". Allowed: 1m, 5m, 15m, 1h, 4h, 1d, 1w`,
              },
              400
            );
          }
          const spec = CANDLE_TIMEFRAME_SPECS[tf];
          const allBars = await getMarketCandlesForTimeframe(meta, tf);
          const limitRaw = url.searchParams.get("limit");
          let bars = allBars;
          if (limitRaw !== null && limitRaw.trim() !== "") {
            const limitNum = Number(limitRaw);
            if (Number.isFinite(limitNum) && limitNum >= 1) {
              const clamped = Math.min(Math.max(MAX_CANDLES_PER_MARKET, spec.limit + 4), Math.floor(limitNum));
              bars = allBars.slice(-clamped);
            }
          }
          return jsonResponse({
            marketId: meta.marketId,
            symbol: meta.symbol,
            timeframe: tf,
            interval: spec.gateInterval,
            count: bars.length,
            candles: bars,
            liveSeamTsMs,
            liveSeamSlot,
          });
        }
        const limitParam = Number(url.searchParams.get("limit") ?? MAX_CANDLES_PER_MARKET);
        const limit = Number.isFinite(limitParam)
          ? Math.min(MAX_CANDLES_PER_MARKET, Math.max(1, Math.floor(limitParam)))
          : MAX_CANDLES_PER_MARKET;
        const candles = sanitizeCandlesStrict((candlesByMarket.get(meta.marketId) ?? []).slice(-limit));
        return jsonResponse({
          marketId: meta.marketId,
          symbol: meta.symbol,
          candles,
          liveSeamTsMs,
          liveSeamSlot,
        });
      }

      // GET /api/makers/resolve?marketId=...&side=buy|sell&limit=12
      if (req.method === "GET" && (path === "/api/makers/resolve" || path === "/v1/makers/resolve")) {
        const mktParam = url.searchParams.get("marketId") ?? "1";
        const side = (url.searchParams.get("side") ?? "buy").toLowerCase() === "sell" ? "sell" : "buy";
        const limit = Math.min(16, Math.max(1, Number(url.searchParams.get("limit") ?? 16)));
        const meta = resolveMarketMeta(genesis, mktParam);
        if (!meta) return jsonResponse({ error: "Market not found" }, 404);
        refreshMakerIndexFromArena(arena, makerIndex);
        const conservation = computeEffectiveConservation();
        const snap = buildUnifiedBookSnapshot(arena, meta, makerIndex, conservation, 50, "snapshot", false, activeProgramId);
        if (!snap) return jsonResponse({ error: "Slab unavailable" }, 500);
        const primary = side === "buy" ? snap.book.topAskMakerMargins : snap.book.topBidMakerMargins;
        const seen = new Set<string>(primary);
        const merged = [...primary];
        for (const entry of makerIndex.resolveAllForMarket(meta.marketId)) {
          if (!seen.has(entry.marginPubkey)) {
            seen.add(entry.marginPubkey);
            merged.push(entry.marginPubkey);
          }
        }
        // Only append fallback maker margin when no resting makers exist on this slab in local arena mode,
        // and NEVER append cross-margin sub0 onto an isolated micro-slab (`marketId >= 0x8000`)!
        if (!isDevnetSyncMode && merged.length === 0) {
          const fallbackB58 =
            meta.marketId >= 0x8000
              ? genesis.mmMicroMarginPubkey?.toBase58()
              : genesis.mmMarginPubkey.toBase58();
          if (fallbackB58 && !seen.has(fallbackB58)) {
            seen.add(fallbackB58);
            merged.push(fallbackB58);
          }
        }
        const makerMarginPubkeys = merged.slice(0, limit);
        return jsonResponse({
          marketId: meta.marketId,
          side,
          makerMarginPubkeys,
          prefixEntries: makerIndex.resolveAllForMarket(meta.marketId),
        });
      }

      // GET /api/margin/:owner (or /v1/margin/:owner or /v1/margin/:owner/span), optional ?subaccountId=N
      const marginMatch = path.match(/^\/(?:api|v1)\/margin\/([^/]+)(?:\/span)?$/);
      if (req.method === "GET" && marginMatch) {
        const ownerOrMargin = decodeURIComponent(marginMatch[1]);
        const subParam = url.searchParams.get("subaccountId");
        let parsedSubId: number | undefined;
        if (subParam !== null) {
          if (!/^\d+$/.test(subParam)) {
            return jsonResponse({ error: "Invalid subaccountId (must be integer 0..65535)" }, 400);
          }
          const n = Number(subParam);
          if (!Number.isInteger(n) || n < 0 || n > 0xffff) {
            return jsonResponse({ error: "Invalid subaccountId (must be integer 0..65535)" }, 400);
          }
          parsedSubId = n;
        }
        const marginPkBytes = resolveMarginPubkeyBytes(arena, ownerOrMargin, parsedSubId, activeProgramId);
        if (!marginPkBytes) {
          return jsonResponse({ error: "MarginAccount not found" }, 404);
        }
        const includeRaw = url.searchParams.get("raw") === "1";
        const tel = buildSpanTelemetry(arena, genesis.globalConfigBytes, marginPkBytes, arena.slot());
        if (!tel) return jsonResponse({ error: "MarginAccount decode failed" }, 500);
        if (path.endsWith("/span")) {
          return jsonResponse(tel.span);
        }
        return jsonResponse(serializeMarginResponse(tel, includeRaw));
      }

      // GET /api/margins/:owner (or /v1/margins/:owner) — Delta #4 Subaccount Discovery
      const marginsListMatch = path.match(/^\/(?:api|v1)\/margins\/([^/]+)$/);
      if (req.method === "GET" && marginsListMatch) {
        let ownerBytes: Uint8Array;
        try {
          ownerBytes = parsePubkeyBytes(decodeURIComponent(marginsListMatch[1]));
        } catch {
          return jsonResponse({ error: "Invalid owner pubkey" }, 400);
        }
        const ownerPk = new PublicKey(ownerBytes);
        const includeRaw = url.searchParams.get("raw") === "1";
        const curSlot = arena.slot();
        const discovered = discoverOwnerSubaccounts(arena, genesis, ownerPk, activeProgramId);
        const subaccounts: Record<string, unknown>[] = [];
        for (const item of discovered) {
          const tel = buildSpanTelemetry(arena, genesis.globalConfigBytes, item.pkBytes, curSlot);
          if (tel) {
            subaccounts.push(serializeMarginResponse(tel, includeRaw));
          }
        }
        return jsonResponse({
          owner: ownerPk.toBase58(),
          subaccounts,
        });
      }

      // GET /api/orders/:owner (or /v1/orders/:owner) — Delta #2 Cross-Market Resting Orders
      const ordersMatch = path.match(/^\/(?:api|v1)\/orders\/([^/]+)$/);
      if (req.method === "GET" && ordersMatch) {
        let pkBytes: Uint8Array;
        try {
          pkBytes = parsePubkeyBytes(decodeURIComponent(ordersMatch[1]));
        } catch {
          return jsonResponse({ error: "Invalid owner pubkey" }, 400);
        }
        refreshMakerIndexFromArena(arena, makerIndex);

        let resolvedOwnerB58 = new PublicKey(pkBytes).toBase58();
        let ownerMargins: DiscoveredMarginAccount[];
        if (arena.getAccountLen(pkBytes) === MARGIN_ACCOUNT_SIZE) {
          const rawDirect = arena.readAccount(pkBytes);
          if (
            rawDirect &&
            rawDirect.byteLength >= MARGIN_ACCOUNT_SIZE &&
            new DataView(rawDirect.buffer, rawDirect.byteOffset, 8).getBigUint64(0, true) === DISC_MARGIN_ACCOUNT
          ) {
            const decoded = decodeMarginAccount(rawDirect, pkBytes);
            resolvedOwnerB58 = decoded.owner;
            ownerMargins = [
              {
                subaccountId: decoded.subaccountId,
                pkBytes,
                pkB58: pubkeyToBase58(pkBytes),
                decoded,
              },
            ];
          } else {
            ownerMargins = [];
          }
        } else {
          ownerMargins = discoverOwnerSubaccounts(arena, genesis, new PublicKey(pkBytes), activeProgramId);
        }

        const marginByPk = new Map<string, DiscoveredMarginAccount>();
        const marginsByPrefix = new Map<bigint, DiscoveredMarginAccount[]>();
        for (const entry of ownerMargins) {
          marginByPk.set(entry.pkB58, entry);
          const list = marginsByPrefix.get(entry.decoded.marginKeyPrefix) ?? [];
          list.push(entry);
          marginsByPrefix.set(entry.decoded.marginKeyPrefix, list);
        }

        const orders: Array<{
          subaccountId: number;
          marginPubkey: string;
          marketId: number;
          ticker: string;
          orderId: string;
          slotIdx: number;
          side: "buy" | "sell";
          tickIdx: number;
          priceMicroUsdc: string;
          qtyLots: string;
          flags: number;
          pegOrTtl: number;
          isSyntheticNo: boolean;
          isOraclePegged: boolean;
          isRpi: boolean;
        }> = [];

        if (ownerMargins.length > 0) {
          for (const meta of genesis.markets.values()) {
            const rawMarket = arena.readSmallIntoScratch(meta.marketBytes, MARKET_STATE_SIZE);
            const rawSlab = arena.readSlabIntoScratch(meta.slabBytes);
            if (!rawMarket || !rawSlab || rawSlab.byteLength < ORDERBOOK_SLAB_SIZE) continue;
            const m = decodeMarketState(rawMarket);
            const slabTickSize = new DataView(rawSlab.buffer, rawSlab.byteOffset, 96).getUint32(0x5c, true);
            const tickUnit =
              m.instrumentKind === INSTRUMENT_BINARY_OUTCOME
                ? m.tickSizeMicroUsdc || 100
                : Math.max(1, slabTickSize, m.tickSizeMicroUsdc || 1_000_000);
            const liveMarkMicro =
              m.instrumentKind === INSTRUMENT_BINARY_OUTCOME ? 0n : resolveLiveMarketMarkMicro(arena, m, activeProgramId);
            const liveMarkTick =
              m.instrumentKind === INSTRUMENT_BINARY_OUTCOME
                ? Number((m.markPriceQ64 * 10_000n) >> 64n)
                : liveMarkMicro > 0n
                  ? Math.max(1, Number(liveMarkMicro / BigInt(tickUnit)))
                  : 0;
            const slabDecoded = decodeSlabL2Book(
              rawSlab,
              makerIndex,
              SLAB_MAX_TICKS,
              liveMarkTick > 0 ? liveMarkTick : undefined
            );
            for (const o of slabDecoded.restingOrders) {
              let matched: DiscoveredMarginAccount | undefined =
                o.makerMarginPubkey !== null ? marginByPk.get(o.makerMarginPubkey) : undefined;
              if (!matched) {
                const candidates = marginsByPrefix.get(o.ownerMarginPrefix);
                if (candidates && candidates.length > 0) {
                  // Prefer micro-slab matching subaccountId when multiple subaccounts share a prefix
                  matched =
                    candidates.find((c) => c.subaccountId === (meta.marketId & 0xffff)) ?? candidates[0];
                }
              }
              if (!matched) continue;
              const priceMicroUsdc =
                m.instrumentKind === INSTRUMENT_BINARY_OUTCOME
                  ? BigInt(o.priceTick) * 100n
                  : BigInt(o.priceTick) * BigInt(tickUnit);
              orders.push({
                subaccountId: matched.subaccountId,
                marginPubkey: matched.pkB58,
                marketId: meta.marketId,
                ticker: meta.symbol,
                orderId: o.clientOrderId.toString(),
                slotIdx: o.slotIdx,
                side: o.isBid ? "buy" : "sell",
                tickIdx: o.priceTick,
                priceMicroUsdc: priceMicroUsdc.toString(),
                qtyLots: o.qtyLots.toString(),
                flags: o.flags,
                pegOrTtl: o.pegOrTtlSlots,
                isSyntheticNo: o.isSyntheticNo,
                isOraclePegged: o.isOraclePegged,
                isRpi: o.isRpi,
              });
            }
          }
        }

        return jsonResponse({
          owner: resolvedOwnerB58,
          orders,
        });
      }

      // GET /api/lp/:owner (or /v1/lp/:owner) — Delta #5 User pm-AMM LP Positions
      const lpMatch = path.match(/^\/(?:api|v1)\/lp\/([^/]+)$/);
      if (req.method === "GET" && lpMatch) {
        let ownerBytes: Uint8Array;
        try {
          ownerBytes = parsePubkeyBytes(decodeURIComponent(lpMatch[1]));
        } catch {
          return jsonResponse({ error: "Invalid owner pubkey" }, 400);
        }
        const ownerPk = new PublicKey(ownerBytes);
        const positions: Array<{
          lpPubkey: string;
          marketId: number;
          ticker: string;
          marketPubkey: string;
          ammShares: string;
          totalPoolShares: string;
          shareOfPoolBps: number;
          rewardDebtUsdcQ64: string;
          rewardDebtYesQ64: string;
          rewardDebtNoQ64: string;
          pendingUsdcMicro: string;
          pendingYesLots: string;
          pendingNoLots: string;
        }> = [];

        for (const meta of genesis.markets.values()) {
          if (meta.instrumentKind !== INSTRUMENT_BINARY_OUTCOME) continue;
          const [lpPda] = deriveLpPositionPda(meta.marketPubkey, ownerPk, activeProgramId);
          const rawLp = arena.readAccount(lpPda.toBytes());
          if (!rawLp || rawLp.byteLength < LP_POSITION_SIZE) continue;
          if (new DataView(rawLp.buffer, rawLp.byteOffset, 8).getBigUint64(0, true) !== DISC_LP_POSITION) {
            continue;
          }
          const lp = decodeLpPosition(rawLp);
          const rawMkt = arena.readAccount(meta.marketBytes);
          if (!rawMkt || rawMkt.byteLength < MARKET_STATE_SIZE) continue;
          const m = decodeMarketState(rawMkt);

          // Exact pending LP reward claim math matching `crates/meridian-core/src/clearing.rs:583-595`
          const sharesQ64 = lp.lpShares << 64n;
          const rawUsdcLotsQ64 = ((sharesQ64 * m.accUsdcPerShareQ64) >> 64n) - lp.rewardDebtUsdcQ64;
          const rawUsdcMicro = rawUsdcLotsQ64 > 0n ? (rawUsdcLotsQ64 * 1_000_000n) >> 64n : 0n;
          const availPoolUsdc = m.ammBledUsdcMicro + m.ammLpFeeMicroUsdc;
          const pendingUsdcMicro = rawUsdcMicro > availPoolUsdc ? availPoolUsdc : rawUsdcMicro;

          const rawYesQ64 = ((sharesQ64 * m.accYesPerShareQ64) >> 64n) - lp.rewardDebtYesQ64;
          const rawYesLots = rawYesQ64 > 0n ? rawYesQ64 >> 64n : 0n;
          const pendingYesLots = rawYesLots > m.ammBledYesLots ? m.ammBledYesLots : rawYesLots;

          const rawNoQ64 = ((sharesQ64 * m.accNoPerShareQ64) >> 64n) - lp.rewardDebtNoQ64;
          const rawNoLots = rawNoQ64 > 0n ? rawNoQ64 >> 64n : 0n;
          const pendingNoLots = rawNoLots > m.ammBledNoLots ? m.ammBledNoLots : rawNoLots;

          if (
            lp.lpShares > 0n ||
            pendingUsdcMicro > 0n ||
            pendingYesLots > 0n ||
            pendingNoLots > 0n
          ) {
            const shareOfPoolBps =
              m.ammTotalLpShares > 0n
                ? Math.min(10_000, Number((lp.lpShares * 10_000n) / m.ammTotalLpShares))
                : 0;
            positions.push({
              lpPubkey: lpPda.toBase58(),
              marketId: meta.marketId,
              ticker: meta.symbol,
              marketPubkey: meta.marketPubkey.toBase58(),
              ammShares: lp.lpShares.toString(),
              totalPoolShares: m.ammTotalLpShares.toString(),
              shareOfPoolBps,
              rewardDebtUsdcQ64: lp.rewardDebtUsdcQ64.toString(),
              rewardDebtYesQ64: lp.rewardDebtYesQ64.toString(),
              rewardDebtNoQ64: lp.rewardDebtNoQ64.toString(),
              pendingUsdcMicro: pendingUsdcMicro.toString(),
              pendingYesLots: pendingYesLots.toString(),
              pendingNoLots: pendingNoLots.toString(),
            });
          }
        }

        return jsonResponse({
          owner: ownerPk.toBase58(),
          positions,
        });
      }

      // Stage 2 Tranches: GET /api/tranches & GET /api/tranches/:kind (plus /v1 aliases)
      if (req.method === "GET" && (path === "/api/tranches" || path === "/v1/tranches")) {
        return jsonResponse(buildTranchesSnapshot(arena));
      }
      if (
        req.method === "GET" &&
        (path.startsWith("/api/tranches/") || path.startsWith("/v1/tranches/"))
      ) {
        const kindParam = decodeURIComponent(
          path.replace(/^\/(?:api|v1)\/tranches\//, "")
        ).replace(/\/+$/, "");
        const detail = buildTrancheDetail(arena, kindParam);
        if (!detail) {
          return jsonResponse({ error: `Tranche not found: ${kindParam}` }, 404);
        }
        return jsonResponse(detail);
      }

      // Stage 3 Structured Notes & OP-AMM: GET /api/structured/series & GET /api/structured/series/:id
      if (
        req.method === "GET" &&
        (path === "/api/structured/series" || path === "/v1/structured/series")
      ) {
        return jsonResponse(buildStructuredSeriesSnapshot(arena));
      }
      if (
        req.method === "GET" &&
        (path.startsWith("/api/structured/series/") || path.startsWith("/v1/structured/series/"))
      ) {
        const seriesParam = decodeURIComponent(
          path.replace(/^\/(?:api|v1)\/structured\/series\//, "")
        ).replace(/\/+$/, "");
        const detail = buildStructuredSeriesDetail(arena, seriesParam);
        if (!detail) {
          return jsonResponse({ error: `Structured series not found: ${seriesParam}` }, 404);
        }
        return jsonResponse(detail);
      }

      // Stage 3 Reference Ed25519 Maker RFQ Quoter: POST /api/rfq/quote
      if (req.method === "POST" && (path === "/api/rfq/quote" || path === "/v1/rfq/quote")) {
        try {
          const body = (await req.json()) as RfqQuoteRequest;
          const quoteDto = rfqQuoter.quote(arena, body, {
            clearingProgramId: activeProgramId,
            structuredProgramId: activeStructuredProgramId,
          });
          return jsonResponse(quoteDto);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = msg.includes("not found") ? 404 : 400;
          return jsonResponse({ error: msg }, status);
        }
      }

      // Stage 3 Fair-Genesis Auctions: GET /api/genesis/auctions & GET /api/genesis/auctions/:id
      if (
        req.method === "GET" &&
        (path === "/api/genesis/auctions" || path === "/v1/genesis/auctions")
      ) {
        return jsonResponse(buildFairGenesisSnapshot(arena));
      }
      if (
        req.method === "GET" &&
        (path.startsWith("/api/genesis/auctions/") || path.startsWith("/v1/genesis/auctions/"))
      ) {
        const auctionParam = decodeURIComponent(
          path.replace(/^\/(?:api|v1)\/genesis\/auctions\//, "")
        ).replace(/\/+$/, "");
        const detail = buildFairGenesisDetail(arena, auctionParam);
        if (!detail) {
          return jsonResponse({ error: `Fair-Genesis auction not found: ${auctionParam}` }, 404);
        }
        return jsonResponse(detail);
      }

      // Phase 2 DeFi Collateral NAV Feeds: GET /api/defi/nav-feeds (plus /v1 alias)
      if (
        req.method === "GET" &&
        (path === "/api/defi/nav-feeds" || path === "/v1/defi/nav-feeds")
      ) {
        const liveNowTsS = isDevnetSyncMode ? Math.floor(Date.now() / 1000) : undefined;
        return jsonResponse(buildDefiNavFeeds(arena, activeStructuredProgramId, liveNowTsS));
      }

      // Phase 2 Watcher Readiness Telemetry: GET /api/watcher/status (plus /v1 alias)
      if (
        req.method === "GET" &&
        (path === "/api/watcher/status" || path === "/v1/watcher/status")
      ) {
        const liveNowTsS = isDevnetSyncMode ? Math.floor(Date.now() / 1000) : undefined;
        return jsonResponse(
          buildWatcherReadiness(arena, liveNowTsS !== undefined ? { nowTsS: liveNowTsS } : undefined)
        );
      }

      // GET /api/vaults or /v1/vaults
      if (req.method === "GET" && (path === "/api/vaults" || path === "/v1/vaults")) {
        return jsonResponse(buildVaultsSummary(arena, activeProgramId));
      }

      // GET /api/chaos/scenarios or /v1/chaos/scenarios (Kernel Verification & Stress Runner catalog)
      if (req.method === "GET" && (path === "/api/chaos/scenarios" || path === "/v1/chaos/scenarios")) {
        return jsonResponse({ scenarios: CHAOS_SCENARIOS });
      }

      // POST /api/chaos/run or /v1/chaos/run (Executes real Rust SVM kernel chaos proofs on isolated ephemeral arenas)
      // `[P1-8]`: Strictly disabled or token-gated in live RPC / production mode to prevent unauthenticated CPU-DoS!
      if (req.method === "POST" && (path === "/api/chaos/run" || path === "/v1/chaos/run")) {
        const isLiveOrProd =
          isDevnetSyncMode ||
          process.env.NODE_ENV === "production" ||
          Boolean(process.env.SOLANA_RPC_URL?.trim());
        if (isLiveOrProd) {
          const expectedToken = process.env.MERIDIAN_CHAOS_TOKEN?.trim() ?? "";
          const authHeader = req.headers.get("authorization") ?? "";
          const bearer = authHeader.toLowerCase().startsWith("bearer ")
            ? authHeader.slice(7).trim()
            : "";
          const suppliedToken = (req.headers.get("x-meridian-chaos-token") ?? bearer).trim();
          if (!expectedToken || suppliedToken !== expectedToken) {
            return jsonResponse(
              {
                ok: false,
                error:
                  "POST /api/chaos/run is disabled in live RPC / production mode without valid MERIDIAN_CHAOS_TOKEN",
              },
              403
            );
          }
        }
        let body: { scenarioId?: string };
        try {
          body = (await req.json()) as { scenarioId?: string };
        } catch {
          return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
        }
        const scenarioId = typeof body?.scenarioId === "string" ? body.scenarioId.trim() : "";
        if (!scenarioId) {
          return jsonResponse({ ok: false, error: "Missing scenarioId" }, 400);
        }
        if (scenarioId === "all") {
          const batch = runAllChaosScenarios({ arena, genesis });
          return jsonResponse({
            ok: batch.allPassed,
            allPassed: batch.allPassed,
            totalDurationMs: batch.totalDurationMs,
            results: batch.results,
          });
        }
        const result = runChaosScenario(scenarioId, { arena, genesis });
        if (!result) {
          return jsonResponse(
            {
              ok: false,
              error: `Unknown scenarioId: ${scenarioId}`,
              validScenarioIds: CHAOS_SCENARIOS.map((s) => s.id),
            },
            404
          );
        }
        return jsonResponse({ ok: result.passed, result });
      }

      // GET /api/accounts/:pubkey
      const acctMatch = path.match(/^\/(?:api|v1)\/accounts\/([^/]+)$/);
      if (req.method === "GET" && acctMatch) {
        try {
          const pkBytes = parsePubkeyBytes(decodeURIComponent(acctMatch[1]));
          const raw = arena.readAccount(pkBytes);
          if (!raw) return jsonResponse({ error: "Account not found" }, 404);
          return jsonResponse({
            pubkey: acctMatch[1],
            len: raw.byteLength,
            base64: Buffer.from(raw).toString("base64"),
          });
        } catch {
          return jsonResponse({ error: "Invalid pubkey" }, 400);
        }
      }

      // POST /api/tx/simulate or /v1/tx/simulate (Dedicated isolated `simArena`, zero primary mutation)
      if (req.method === "POST" && (path === "/api/tx/simulate" || path === "/v1/tx/simulate")) {
        if (!isDevnetSyncMode && process.env.SOLANA_RPC_URL) {
          return jsonResponse(
            {
              ok: false,
              errorCode: 6013,
              errorMessage:
                "POST /api/tx/simulate is disabled in Devnet RPC sync mode; use wallet/RPC simulateTransaction",
              slot: String(arena.slot()),
              marginPubkey: "",
              preSpan: null,
              postSpan: null,
              postMargin: null,
            },
            501
          );
        }

        let body: SimulateTxRequestBody;
        try {
          const parsed: unknown = await req.json();
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            return jsonResponse(
              {
                ok: false,
                errorCode: 1,
                errorMessage: "Request body must be a JSON object",
                slot: String(arena.slot()),
                marginPubkey: "",
                preSpan: null,
                postSpan: null,
                postMargin: null,
              },
              400
            );
          }
          body = parsed as SimulateTxRequestBody;
        } catch {
          return jsonResponse(
            {
              ok: false,
              errorCode: 1,
              errorMessage: "Invalid JSON body",
              slot: String(arena.slot()),
              marginPubkey: "",
              preSpan: null,
              postSpan: null,
              postMargin: null,
            },
            400
          );
        }

        // Strict input validation BEFORE entering the synchronous simulation critical section
        const simErrResp = (status: number, errorCode: number, errorMessage: string) =>
          jsonResponse(
            {
              ok: false,
              errorCode,
              errorMessage,
              slot: String(arena.slot()),
              marginPubkey: "",
              preSpan: null,
              postSpan: null,
              postMargin: null,
            },
            status
          );

        if (body.instructions !== undefined && !Array.isArray(body.instructions)) {
          return simErrResp(400, 1, "instructions must be an array");
        }
        const rawInstructions: unknown[] = body.instructions ?? [];
        if (rawInstructions.length > 16) {
          return simErrResp(400, 1, `Too many instructions: ${rawInstructions.length} (max 16)`);
        }

        if (body.marginPubkey !== undefined && typeof body.marginPubkey !== "string") {
          return simErrResp(400, 1, "marginPubkey must be a string");
        }
        if (body.owner !== undefined && typeof body.owner !== "string") {
          return simErrResp(400, 1, "owner must be a string");
        }

        if (body.subaccountId !== undefined) {
          if (
            typeof body.subaccountId !== "number" ||
            !Number.isInteger(body.subaccountId) ||
            body.subaccountId < 0 ||
            body.subaccountId > 0xffff
          ) {
            return simErrResp(400, 1, "Invalid subaccountId (must be integer 0..65535)");
          }
        }

        if (body.nowTsS !== undefined) {
          if (
            typeof body.nowTsS !== "number" ||
            !Number.isSafeInteger(body.nowTsS) ||
            body.nowTsS < 0
          ) {
            return simErrResp(400, 1, "Invalid nowTsS (must be non-negative safe integer)");
          }
        }

        const parsedShocks: Array<[number, number]> = [];
        if (body.spotShockBpsByGroup !== undefined) {
          if (
            body.spotShockBpsByGroup === null ||
            typeof body.spotShockBpsByGroup !== "object" ||
            Array.isArray(body.spotShockBpsByGroup)
          ) {
            return simErrResp(
              400,
              1,
              "spotShockBpsByGroup must be an object mapping group '0'|'1'|'2' to bps"
            );
          }
          for (const [grpKey, shockVal] of Object.entries(body.spotShockBpsByGroup)) {
            if (grpKey !== "0" && grpKey !== "1" && grpKey !== "2") {
              return simErrResp(400, 1, `Invalid risk group key in spotShockBpsByGroup: ${grpKey}`);
            }
            if (
              typeof shockVal !== "number" ||
              !Number.isFinite(shockVal) ||
              !Number.isInteger(shockVal) ||
              shockVal <= -10_000 ||
              shockVal > 100_000
            ) {
              return simErrResp(
                400,
                1,
                `Invalid shock bps for group ${grpKey} (must be integer in (-10000, 100000])`
              );
            }
            parsedShocks.push([Number(grpKey), shockVal]);
          }
        }

        if (body.demoSignAs !== undefined) {
          if (isDevnetSyncMode) {
            return simErrResp(403, 6013, "demoSignAs is disabled in Devnet mode");
          }
          if (body.demoSignAs !== "demoTrader") {
            return simErrResp(
              403,
              6013,
              "Unsupported demoSignAs role; only 'demoTrader' is permitted"
            );
          }
        }

        let ixs: ArenaInstruction[];
        try {
          ixs = rawInstructions.map((rawIx, ixIdx) => {
            if (rawIx === null || typeof rawIx !== "object" || Array.isArray(rawIx)) {
              throw new Error(`Instruction ${ixIdx} must be an object`);
            }
            const ixRec = rawIx as Record<string, unknown>;
            if (typeof ixRec.programId !== "string" || ixRec.programId.length === 0) {
              throw new Error(`Instruction ${ixIdx} missing string programId`);
            }
            if (!Array.isArray(ixRec.accounts)) {
              throw new Error(`Instruction ${ixIdx} missing accounts array`);
            }
            if (ixRec.accounts.length > 64) {
              throw new Error(`Instruction ${ixIdx} has too many accounts (max 64)`);
            }
            const accounts = ixRec.accounts.map((rawAcct, acctIdx) => {
              if (rawAcct === null || typeof rawAcct !== "object" || Array.isArray(rawAcct)) {
                throw new Error(`Instruction ${ixIdx} account ${acctIdx} must be an object`);
              }
              const acctRec = rawAcct as Record<string, unknown>;
              if (typeof acctRec.pubkey !== "string" || acctRec.pubkey.length === 0) {
                throw new Error(`Instruction ${ixIdx} account ${acctIdx} missing string pubkey`);
              }
              if (acctRec.isSigner !== undefined && typeof acctRec.isSigner !== "boolean") {
                throw new Error(`Instruction ${ixIdx} account ${acctIdx} isSigner must be boolean`);
              }
              if (acctRec.isWritable !== undefined && typeof acctRec.isWritable !== "boolean") {
                throw new Error(`Instruction ${ixIdx} account ${acctIdx} isWritable must be boolean`);
              }
              return {
                pubkey: parsePubkeyBytes(acctRec.pubkey),
                isSigner: Boolean(acctRec.isSigner),
                isWritable: Boolean(acctRec.isWritable),
              };
            });
            if (ixRec.dataHex !== undefined && typeof ixRec.dataHex !== "string") {
              throw new Error(`Instruction ${ixIdx} dataHex must be string`);
            }
            if (ixRec.dataBase64 !== undefined && typeof ixRec.dataBase64 !== "string") {
              throw new Error(`Instruction ${ixIdx} dataBase64 must be string`);
            }
            const data = decodeIxData({
              dataHex: ixRec.dataHex as string | undefined,
              dataBase64: ixRec.dataBase64 as string | undefined,
            });
            if (data.length > 0xffff) {
              throw new Error(`Instruction ${ixIdx} data too large (max 65535 bytes)`);
            }
            return {
              programId: normalizeProgramIdBytes(
                ixRec.programId,
                activeProgramIdBytes,
                activeProgramIdStr
              ),
              accounts,
              data,
            };
          });
        } catch (err) {
          return simErrResp(400, 1, err instanceof Error ? err.message : String(err));
        }

        // Strict `demoSignAs` guard matching `POST /api/tx` 1-to-1 (canonical pubkey comparison on parsed `ixs`)
        if (body.demoSignAs === "demoTrader") {
          const demoTraderB58 = genesis.demoTraderKeypair.publicKey.toBase58();
          const requiredSigners = new Set<string>();
          for (const ix of ixs) {
            for (const a of ix.accounts) {
              if (a.isSigner) {
                requiredSigners.add(pubkeyToBase58(a.pubkey));
              }
            }
          }
          for (const signerB58 of requiredSigners) {
            if (signerB58 !== demoTraderB58) {
              return simErrResp(
                403,
                6013,
                `demoSignAs='demoTrader' cannot sign for non-demoTrader key ${signerB58}`
              );
            }
          }
          if (requiredSigners.size === 0) {
            return simErrResp(
              400,
              6013,
              "demoSignAs='demoTrader' requires at least one demoTrader signer account"
            );
          }
        }

        const edProgBytes = ED25519_PROGRAM_ID.toBytes();
        for (const ix of ixs) {
          if (Buffer.from(ix.programId).equals(Buffer.from(edProgBytes))) {
            const check = verifyEd25519PrecompileIx(ix.data);
            if (!check.ok) {
              return simErrResp(400, 6019, check.error);
            }
          }
        }

        // Resolve target MarginAccount pubkey synchronously
        let marginPkBytes: Uint8Array | null = null;
        try {
          if (typeof body.marginPubkey === "string" && body.marginPubkey.length > 0) {
            marginPkBytes = parsePubkeyBytes(body.marginPubkey);
          } else if (typeof body.owner === "string" && body.owner.length > 0) {
            const subId = body.subaccountId ?? 0;
            const resolved = resolveMarginPubkeyBytes(arena, body.owner, subId, activeProgramId);
            if (resolved) {
              marginPkBytes = resolved;
            } else {
              const ownerBytes = parsePubkeyBytes(body.owner);
              marginPkBytes = deriveMarginPda(new PublicKey(ownerBytes), subId, activeProgramId)[0].toBytes();
            }
          } else if (body.subaccountId !== undefined && body.demoSignAs === "demoTrader") {
            marginPkBytes = deriveMarginPda(
              genesis.demoTraderKeypair.publicKey,
              body.subaccountId,
              activeProgramId
            )[0].toBytes();
          } else {
            // Infer primary MarginAccount from the first Meridian instruction using exact `processor.rs` account indices
            for (const ix of ixs) {
              const isMeridianIx =
                ix.programId.length === 32 &&
                (ix.programId.every((b, idx) => b === activeProgramIdBytes[idx]) ||
                  ix.programId.every((b, idx) => b === MERIDIAN_PROGRAM_ID_BYTES[idx]));
              if (!isMeridianIx || ix.data.length === 0) continue;
              const op = ix.data[0];
              const candidateIdx =
                op === 0x46
                  ? 6
                  : op === 0x30 || op === 0x32 || op === 0x40 || op === 0x41 || op === 0x47
                    ? 4
                    : op === 0x10 || op === 0x11 || op === 0x12 || op === 0x44
                      ? 3
                      : op === 0x31 || op === 0x42 || op === 0x43 || op === 0x45
                        ? 2
                        : -1;
              if (candidateIdx >= 0 && candidateIdx < ix.accounts.length) {
                const candPk = ix.accounts[candidateIdx].pubkey;
                if (arena.getAccountLen(candPk) === MARGIN_ACCOUNT_SIZE || op === 0x42) {
                  marginPkBytes = candPk;
                  break;
                }
              }
            }
            if (!marginPkBytes && body.demoSignAs === "demoTrader") {
              marginPkBytes = genesis.demoMarginPubkey.toBytes();
            }
          }
        } catch (err) {
          return simErrResp(400, 1, err instanceof Error ? err.message : String(err));
        }

        const marginPkStr = marginPkBytes ? pubkeyToBase58(marginPkBytes) : "";

        // SYNCHRONOUS CRITICAL SECTION (ZERO `await`): copy primary arena -> `simArena`, shock, exec, eval
        const keysToCopy = new Map<string, Uint8Array>();
        const addKey = (pk: Uint8Array | null | undefined): void => {
          if (!pk || pk.length !== 32) return;
          const hex = Buffer.from(pk).toString("hex");
          if (canonicalRuntimeHex.has(hex) || keysToCopy.has(hex)) return;
          keysToCopy.set(hex, pk);
        };

        addKey(genesis.globalConfigBytes);
        addKey(marginPkBytes);
        for (const ix of ixs) {
          for (const acct of ix.accounts) {
            addKey(acct.pubkey);
          }
        }
        // All active markets (MarketState + OrderbookSlab + MarketUsdcVault)
        for (const meta of genesis.markets.values()) {
          addKey(meta.marketBytes);
          addKey(meta.slabBytes);
          addKey(meta.vaultBytes);
        }
        // Also copy any live MarketState present in `arena` (catches linked event / dynamic markets)
        for (const mktPk of arena.listAccountsByDisc(DISC_MARKET_STATE)) {
          addKey(mktPk);
        }
        // Any additional markets referenced by `marginPkBytes` position slots
        if (marginPkBytes && arena.getAccountLen(marginPkBytes) === MARGIN_ACCOUNT_SIZE) {
          const rawMgn = arena.readAccount(marginPkBytes);
          if (
            rawMgn &&
            new DataView(rawMgn.buffer, rawMgn.byteOffset, 8).getBigUint64(0, true) === DISC_MARGIN_ACCOUNT
          ) {
            const decodedMgn = decodeMarginAccount(rawMgn, marginPkBytes);
            const posMarketIds = new Set<number>();
            for (const p of decodedMgn.perpPositions) posMarketIds.add(p.marketId);
            for (const o of decodedMgn.outcomePositions) posMarketIds.add(o.marketId);
            for (const mId of posMarketIds) {
              if (!genesis.markets.has(mId)) {
                addKey(deriveMarketPda(mId, activeProgramId)[0].toBytes());
                addKey(deriveSlabPda(mId, activeProgramId)[0].toBytes());
                addKey(deriveMarketVaultPda(mId, activeProgramId)[0].toBytes());
              }
            }
          }
        }
        // LiquidityVault PDAs & SPL/SOL custody accounts
        addKey(genesis.backstopMlpVault.toBytes());
        addKey(genesis.juniorTailVault.toBytes());
        for (const lvPk of arena.listAccountsByDisc(DISC_LIQUIDITY_VAULT)) {
          addKey(lvPk);
        }
        addKey(genesis.insuranceVault.toBytes());
        addKey(genesis.solVaultPubkey.toBytes());
        addKey(genesis.jitosolVaultPubkey.toBytes());
        addKey(genesis.usdcMint.toBytes());
        addKey(genesis.jitosolMint.toBytes());
        addKey(genesis.jitoStakePool.toBytes());
        addKey(genesis.adminUsdcAccount.toBytes());
        addKey(PYTH_LAZER_STORAGE_ID.toBytes());
        copyStage2And3KeysToSim(arena, addKey);

        const simBaseSlot = arena.slot();
        const rawPrimaryGlobal = arena.readAccount(genesis.globalConfigBytes);
        const primaryGlobal = rawPrimaryGlobal ? decodeGlobalConfig(rawPrimaryGlobal) : null;
        const effectiveNowTsS =
          body.nowTsS !== undefined
            ? BigInt(body.nowTsS)
            : primaryGlobal && primaryGlobal.lastOracleSyncTsS > 0n
              ? primaryGlobal.lastOracleSyncTsS
              : BigInt(Math.floor(Date.now() / 1000));

        try {
          simArena.reset();
          simArena.setClock(BigInt(simBaseSlot), effectiveNowTsS);
          const simTracker = getOrCreateMarketSessionTracker(simArena);
          simTracker.jitoRateState = sessionTracker.jitoRateState
            ? { ...sessionTracker.jitoRateState }
            : null;

          for (const pkBytes of keysToCopy.values()) {
            const raw = arena.readAccount(pkBytes);
            if (raw === null) continue;
            const lamports = arena.getAccountLamports(pkBytes) ?? 0n;
            const owner = arena.getAccountOwner(pkBytes) ?? SYSTEM_PROGRAM_ID.toBytes();
            simArena.upsertAccount(pkBytes, owner, lamports, false, true, raw);
          }

          // Evaluate baseline `preSpan` BEFORE shock & BEFORE `execTx`
          const preTel =
            marginPkBytes && simArena.getAccountLen(marginPkBytes) === MARGIN_ACCOUNT_SIZE
              ? buildSpanTelemetry(simArena, genesis.globalConfigBytes, marginPkBytes, simArena.slot())
              : null;
          const preSpan = preTel ? preTel.span : null;

          // When simulating instructions in Devnet Sync mode (`activeProgramId !== MERIDIAN_PROGRAM_ID`),
          // remap Devnet PDAs -> kernel `MERIDIAN_PROGRAM_ID` PDAs strictly inside `simArena` so
          // `simArena.execTx` runs the real Rust Pinocchio SVM kernel against live Devnet account bytes!
          const needDevnetRemap =
            isDevnetSyncMode && ixs.length > 0 && !activeProgramId.equals(MERIDIAN_PROGRAM_ID);
          const pkRemap = new Map<string, Uint8Array>();
          const prefixRemap = new Map<bigint, bigint>();
          let simGlobalPkBytes = genesis.globalConfigBytes;
          let simMarginPkBytes = marginPkBytes;
          let simIxs = ixs;

          if (needDevnetRemap) {
            const registerMap = (oldPk: Uint8Array, newPk: Uint8Array) => {
              pkRemap.set(Buffer.from(oldPk).toString("hex"), newPk);
            };
            const [localGlobalPk, localGlobalBump] = deriveGlobalConfigPda(MERIDIAN_PROGRAM_ID);
            const [localSolVault] = deriveSolVaultPda(MERIDIAN_PROGRAM_ID);
            const [localJitoVault] = deriveJitoSolVaultPda(MERIDIAN_PROGRAM_ID);
            registerMap(genesis.globalConfigBytes, localGlobalPk.toBytes());
            registerMap(genesis.solVaultPubkey.toBytes(), localSolVault.toBytes());
            registerMap(genesis.jitosolVaultPubkey.toBytes(), localJitoVault.toBytes());
            registerMap(genesis.backstopMlpVault.toBytes(), deriveLiquidityVaultPda(0, 0, MERIDIAN_PROGRAM_ID)[0].toBytes());
            registerMap(genesis.juniorTailVault.toBytes(), deriveLiquidityVaultPda(1, 0, MERIDIAN_PROGRAM_ID)[0].toBytes());

            // Pre-register MarketState / Slab / Vault / Margin / LiquidityVault / LpPosition PDAs
            for (const pkBytes of keysToCopy.values()) {
              const raw = arena.readAccount(pkBytes);
              if (!raw || raw.byteLength < 8) continue;
              const disc = new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true);
              if (disc === DISC_MARKET_STATE && raw.byteLength >= MARKET_STATE_SIZE) {
                const dm = decodeMarketState(raw);
                registerMap(pkBytes, deriveMarketPda(dm.marketId, MERIDIAN_PROGRAM_ID)[0].toBytes());
                registerMap(parsePubkeyBytes(dm.orderbookSlab), deriveSlabPda(dm.marketId, MERIDIAN_PROGRAM_ID)[0].toBytes());
                registerMap(parsePubkeyBytes(dm.usdcVault), deriveMarketVaultPda(dm.marketId, MERIDIAN_PROGRAM_ID)[0].toBytes());
              } else if (disc === DISC_MARGIN_ACCOUNT && raw.byteLength >= MARGIN_ACCOUNT_SIZE) {
                const dm = decodeMarginAccount(raw, pkBytes);
                const [localMgn] = deriveMarginPda(new PublicKey(dm.owner), dm.subaccountId, MERIDIAN_PROGRAM_ID);
                const localBytes = localMgn.toBytes();
                registerMap(pkBytes, localBytes);
                prefixRemap.set(dm.marginKeyPrefix, pubkeyPrefixU64(localBytes));
              } else if (disc === DISC_LIQUIDITY_VAULT && raw.byteLength >= LIQUIDITY_VAULT_SIZE) {
                const dv = decodeLiquidityVault(raw);
                registerMap(pkBytes, deriveLiquidityVaultPda(dv.vaultKind, 0, MERIDIAN_PROGRAM_ID)[0].toBytes());
              } else if (disc === DISC_LP_POSITION && raw.byteLength >= LP_POSITION_SIZE) {
                const dl = decodeLpPosition(raw);
                const mappedTarget = pkRemap.get(Buffer.from(parsePubkeyBytes(dl.vaultOrMarket)).toString("hex")) ?? parsePubkeyBytes(dl.vaultOrMarket);
                registerMap(pkBytes, deriveLpPositionPda(new PublicKey(mappedTarget), new PublicKey(dl.owner), MERIDIAN_PROGRAM_ID)[0].toBytes());
              }
            }

            // Re-upsert remapped accounts into fresh `simArena` with patched bumps/prefixes/owners
            const mapPk = (pk: Uint8Array): Uint8Array =>
              pkRemap.get(Buffer.from(pk).toString("hex")) ?? pk;

            simArena.reset();
            simArena.setClock(BigInt(simBaseSlot), effectiveNowTsS);
            for (const pkBytes of keysToCopy.values()) {
              const rawOrig = arena.readAccount(pkBytes);
              if (rawOrig === null) continue;
              const copy = new Uint8Array(rawOrig);
              const lamports = arena.getAccountLamports(pkBytes) ?? 0n;
              let owner = arena.getAccountOwner(pkBytes) ?? SYSTEM_PROGRAM_ID.toBytes();
              if (owner.every((b, idx) => b === activeProgramIdBytes[idx])) {
                owner = MERIDIAN_PROGRAM_ID_BYTES;
              }
              const targetPk = mapPk(pkBytes);
              if (copy.byteLength >= 8) {
                const v = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
                const disc = v.getBigUint64(0, true);
                if (disc === DISC_GLOBAL_CONFIG && copy.byteLength >= GLOBAL_CONFIG_SIZE) {
                  copy[0x1f2] = localGlobalBump;
                  if (parsedShocks.length > 0) {
                    for (const [grpIdx, shockBps] of parsedShocks) {
                      const off = GLOBAL_CONFIG_GROUP_SPOT_PRICE_OFFSET + grpIdx * 16;
                      const origQ64 = readQ64(v, off);
                      const shockedQ64 = (origQ64 * BigInt(10_000 + shockBps)) / 10_000n;
                      const clampedQ64 = shockedQ64 > ONE_Q64 ? shockedQ64 : ONE_Q64;
                      v.setBigUint64(off, BigInt.asUintN(64, clampedQ64), true);
                      v.setBigInt64(off + 8, BigInt.asIntN(64, clampedQ64 >> 64n), true);
                    }
                  }
                } else if (disc === DISC_MARKET_STATE && copy.byteLength >= MARKET_STATE_SIZE) {
                  const mktId = v.getUint16(0x008, true);
                  const [, mb] = deriveMarketPda(mktId, MERIDIAN_PROGRAM_ID);
                  const [ls] = deriveSlabPda(mktId, MERIDIAN_PROGRAM_ID);
                  const [lv, lvb] = deriveMarketVaultPda(mktId, MERIDIAN_PROGRAM_ID);
                  copy[0x00e] = mb;
                  copy[0x00f] = lvb;
                  copy.set(ls.toBytes(), 0x010);
                  copy.set(lv.toBytes(), 0x030);
                } else if (disc === DISC_ORDERBOOK_SLAB && copy.byteLength >= ORDERBOOK_SLAB_SIZE) {
                  const mktId = v.getUint16(0x48, true);
                  const [, sb] = deriveSlabPda(mktId, MERIDIAN_PROGRAM_ID);
                  copy[0x58] = sb;
                  // Remap active resting order ownerMarginPrefix values
                  if (prefixRemap.size > 0) {
                    const watermark = Math.min(1_508, v.getUint16(0x4c, true));
                    for (let s = 0; s < watermark; s++) {
                      const ordOff = 0x14380 + s * 32;
                      const oldPref = v.getBigUint64(ordOff + 16, true);
                      const newPref = prefixRemap.get(oldPref);
                      if (newPref !== undefined) {
                        v.setBigUint64(ordOff + 16, newPref, true);
                      }
                    }
                  }
                } else if (disc === DISC_MARGIN_ACCOUNT && copy.byteLength >= MARGIN_ACCOUNT_SIZE) {
                  const ownerPkStr = pubkeyToBase58(copy.subarray(0x008, 0x028));
                  const subId = v.getUint16(0x070, true);
                  const [lm, lmb] = deriveMarginPda(new PublicKey(ownerPkStr), subId, MERIDIAN_PROGRAM_ID);
                  copy[0x075] = lmb;
                  v.setBigUint64(0x078, pubkeyPrefixU64(lm.toBytes()), true);
                } else if (disc === DISC_LIQUIDITY_VAULT && copy.byteLength >= LIQUIDITY_VAULT_SIZE) {
                  const vk = copy[0x178];
                  const [, lvb] = deriveLiquidityVaultPda(vk, 0, MERIDIAN_PROGRAM_ID);
                  copy[0x179] = lvb;
                } else if (
                  owner.every((b, idx) => b === SPL_TOKEN_PROGRAM_ID.toBytes()[idx]) &&
                  copy.byteLength >= 165
                ) {
                  // Remap SPL token owner if it was Devnet GlobalConfig PDA
                  const tokOwner = copy.subarray(32, 64);
                  if (tokOwner.every((b, idx) => b === genesis.globalConfigBytes[idx])) {
                    copy.set(localGlobalPk.toBytes(), 32);
                  }
                }
              }
              simArena.upsertAccount(targetPk, owner, lamports, false, true, copy);
            }

            simGlobalPkBytes = localGlobalPk.toBytes();
            simMarginPkBytes = marginPkBytes ? mapPk(marginPkBytes) : null;
            simIxs = ixs.map((ix) => {
              const isDevnetMerd = ix.programId.every((b, idx) => b === activeProgramIdBytes[idx]);
              return {
                programId: isDevnetMerd ? MERIDIAN_PROGRAM_ID_BYTES : ix.programId,
                accounts: ix.accounts.map((a) => ({
                  ...a,
                  pubkey: mapPk(a.pubkey),
                })),
                data: ix.data,
              };
            });
          } else if (parsedShocks.length > 0) {
            const simGlobalBytes = simArena.readAccount(genesis.globalConfigBytes);
            if (simGlobalBytes && simGlobalBytes.byteLength >= GLOBAL_CONFIG_SIZE) {
              const gView = new DataView(
                simGlobalBytes.buffer,
                simGlobalBytes.byteOffset,
                simGlobalBytes.byteLength
              );
              for (const [grpIdx, shockBps] of parsedShocks) {
                const off = GLOBAL_CONFIG_GROUP_SPOT_PRICE_OFFSET + grpIdx * 16;
                const origQ64 = readQ64(gView, off);
                const shockedQ64 = (origQ64 * BigInt(10_000 + shockBps)) / 10_000n;
                const clampedQ64 = shockedQ64 > ONE_Q64 ? shockedQ64 : ONE_Q64;
                gView.setBigUint64(off, BigInt.asUintN(64, clampedQ64), true);
                gView.setBigInt64(off + 8, BigInt.asIntN(64, clampedQ64 >> 64n), true);
              }
              const gLamports = simArena.getAccountLamports(genesis.globalConfigBytes) ?? 10_000_000n;
              simArena.upsertAccount(
                genesis.globalConfigBytes,
                activeProgramIdBytes,
                gLamports,
                false,
                true,
                simGlobalBytes
              );
            }
          }

          // Auto-provision fresh accounts inside `simArena` ONLY (mirroring `POST /api/tx`) and execute
          if (simIxs.length > 0) {
            for (const ix of simIxs) {
              for (const m of ix.accounts) {
                if (m.isSigner && !simArena.hasAccount(m.pubkey)) {
                  simArena.upsertAccount(
                    m.pubkey,
                    SYSTEM_PROGRAM_ID.toBytes(),
                    10_000_000_000n,
                    true,
                    m.isWritable,
                    new Uint8Array(0)
                  );
                }
              }
              autoProvisionStage2And3Accounts(simArena, ix);
              const isMeridianIx =
                ix.programId.length === 32 &&
                ix.programId.every((b, idx) => b === MERIDIAN_PROGRAM_ID_BYTES[idx]);
              if (!isMeridianIx) continue;
              const op = ix.data[0];
              if (op === 0x01 && ix.accounts.length >= 5) {
                const mktPk = ix.accounts[2].pubkey;
                const slabPk = ix.accounts[3].pubkey;
                const vaultPk = ix.accounts[4].pubkey;
                if (!simArena.hasAccount(mktPk)) {
                  simArena.upsertAccount(
                    mktPk,
                    MERIDIAN_PROGRAM_ID_BYTES,
                    10_000_000n,
                    false,
                    true,
                    new Uint8Array(MARKET_STATE_SIZE)
                  );
                }
                if (!simArena.hasAccount(slabPk)) {
                  simArena.upsertAccount(
                    slabPk,
                    MERIDIAN_PROGRAM_ID_BYTES,
                    900_000_000n,
                    false,
                    true,
                    new Uint8Array(ORDERBOOK_SLAB_SIZE)
                  );
                }
                if (!simArena.hasAccount(vaultPk)) {
                  simArena.upsertSplToken(
                    vaultPk,
                    genesis.usdcMint.toBytes(),
                    simGlobalPkBytes,
                    0n,
                    true
                  );
                }
              } else if (op === 0x42 && ix.data[1] === 1 && ix.accounts.length >= 3) {
                const marginPk = ix.accounts[2].pubkey;
                if (!simArena.hasAccount(marginPk)) {
                  simArena.upsertAccount(
                    marginPk,
                    MERIDIAN_PROGRAM_ID_BYTES,
                    10_000_000n,
                    false,
                    true,
                    new Uint8Array(MARGIN_ACCOUNT_SIZE)
                  );
                }
              } else if (op === 0x31 && ix.accounts.length >= 4) {
                const lpPk = ix.accounts[3].pubkey;
                if (!simArena.hasAccount(lpPk)) {
                  simArena.upsertAccount(
                    lpPk,
                    MERIDIAN_PROGRAM_ID_BYTES,
                    5_000_000n,
                    false,
                    true,
                    new Uint8Array(LP_POSITION_SIZE)
                  );
                }
              } else if (op === 0x06 && ix.accounts.length >= 5) {
                const hmPk = ix.accounts[2].pubkey;
                const hpPk = ix.accounts[4].pubkey;
                if (!simArena.hasAccount(hmPk)) {
                  simArena.upsertAccount(
                    hmPk,
                    MERIDIAN_PROGRAM_ID_BYTES,
                    30_000_000n,
                    false,
                    true,
                    new Uint8Array(HYPER_SIMPLEX_MARKET_SIZE)
                  );
                }
                if (!simArena.hasAccount(hpPk)) {
                  simArena.upsertAccount(
                    hpPk,
                    MERIDIAN_PROGRAM_ID_BYTES,
                    10_000_000n,
                    false,
                    true,
                    new Uint8Array(HYPER_SIMPLEX_POSITION_SIZE)
                  );
                }
              } else if (op === 0x07 && ix.accounts.length >= 4 && ix.data.length >= 13) {
                const hyperEventId = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength).getUint32(
                  1 + 8,
                  true
                );
                if (hyperEventId === 0) {
                  const mktPk = ix.accounts[2].pubkey;
                  if (!simArena.hasAccount(mktPk)) {
                    simArena.upsertAccount(
                      mktPk,
                      MERIDIAN_PROGRAM_ID_BYTES,
                      10_000_000n,
                      false,
                      true,
                      new Uint8Array(MARKET_STATE_SIZE)
                    );
                  }
                }
                const slabPk = ix.accounts[3].pubkey;
                if (!simArena.hasAccount(slabPk)) {
                  simArena.upsertAccount(
                    slabPk,
                    MERIDIAN_PROGRAM_ID_BYTES,
                    70_000_000n,
                    false,
                    true,
                    new Uint8Array(COMPACT_SLAB_SIZE)
                  );
                }
              } else if ((op === 0x34 || op === 0x48) && ix.accounts.length >= 5) {
                const hpPk = ix.accounts[4].pubkey;
                if (!simArena.hasAccount(hpPk)) {
                  simArena.upsertAccount(
                    hpPk,
                    MERIDIAN_PROGRAM_ID_BYTES,
                    10_000_000n,
                    false,
                    true,
                    new Uint8Array(HYPER_SIMPLEX_POSITION_SIZE)
                  );
                }
              } else if (
                (op === 0x33 || op === 0x4a) &&
                ix.accounts.length >= 6 &&
                simArena.getAccountLen(ix.accounts[2].pubkey) === HYPER_SIMPLEX_MARKET_SIZE
              ) {
                const hpPk = ix.accounts[5].pubkey;
                if (!simArena.hasAccount(hpPk)) {
                  simArena.upsertAccount(
                    hpPk,
                    MERIDIAN_PROGRAM_ID_BYTES,
                    10_000_000n,
                    false,
                    true,
                    new Uint8Array(HYPER_SIMPLEX_POSITION_SIZE)
                  );
                }
              } else if (op === 0x04 && ix.accounts.length >= 3) {
                const tlPk = ix.accounts[2].pubkey;
                if (!simArena.hasAccount(tlPk)) {
                  simArena.upsertAccount(
                    tlPk,
                    MERIDIAN_PROGRAM_ID_BYTES,
                    5_000_000n,
                    false,
                    true,
                    new Uint8Array(256)
                  );
                }
              }
            }

            const execRes = simArena.execTx(simIxs);
            if (!execRes.ok) {
              return jsonResponse({
                ok: false,
                errorCode: execRes.code,
                errorMessage: execRes.error,
                slot: String(simArena.slot()),
                marginPubkey: marginPkStr,
                preSpan,
                postSpan: null,
                postMargin: null,
              });
            }
          }

          const postTel =
            simMarginPkBytes && simArena.getAccountLen(simMarginPkBytes) === MARGIN_ACCOUNT_SIZE
              ? buildSpanTelemetry(simArena, simGlobalPkBytes, simMarginPkBytes, simArena.slot())
              : null;
          const postSpan = postTel ? { ...postTel.span, marginPubkey: marginPkStr || postTel.span.marginPubkey } : null;
          const postMargin = postTel
            ? { ...serializeMarginResponse(postTel, false), marginPubkey: marginPkStr || postTel.marginPubkey }
            : null;

          return jsonResponse({
            ok: true,
            errorCode: 0,
            slot: String(simArena.slot()),
            marginPubkey: marginPkStr,
            preSpan,
            postSpan,
            postMargin,
          });
        } finally {
          simArena.reset();
        }
      }

      // POST /api/tx or /v1/tx
      if (req.method === "POST" && (path === "/api/tx" || path === "/v1/tx")) {
        let body: GatewayTxRequestBody;
        try {
          body = (await req.json()) as GatewayTxRequestBody;
        } catch {
          return jsonResponse({ ok: false, errorMessage: "Invalid JSON body" }, 400);
        }
        if (!Array.isArray(body.instructions) || body.instructions.length === 0) {
          return jsonResponse({ ok: false, errorMessage: "No instructions supplied" }, 400);
        }

        try {
          let ixs: ArenaInstruction[] = body.instructions.map((ix) => ({
            programId: normalizeProgramIdBytes(ix.programId),
            accounts: ix.accounts.map((a) => ({
              pubkey: parsePubkeyBytes(a.pubkey),
              isSigner: Boolean(a.isSigner),
              isWritable: Boolean(a.isWritable),
            })),
            data: decodeIxData(ix),
          }));

          // Verify Curve25519 Ed25519SigVerify precompile cryptography before kernel execution
          const edProgBytes = ED25519_PROGRAM_ID.toBytes();
          for (const ix of ixs) {
            if (Buffer.from(ix.programId).equals(Buffer.from(edProgBytes))) {
              const check = verifyEd25519PrecompileIx(ix.data);
              if (!check.ok) {
                return jsonResponse(
                  {
                    ok: false,
                    slot: arena.slot(),
                    signature: "",
                    errorCode: 6019,
                    errorMessage: check.error,
                  },
                  400
                );
              }
            }
          }

          // `[P0-7]`: Optional server-side local demo signing (`demoSignAs: "demoTrader"`), strictly gated
          // to local Rust-FFI arena mode (`!effectiveRpcUrl && !process.env.SOLANA_RPC_URL`) and strictly
          // limited to instructions where ONLY `genesis.demoTraderKeypair.publicKey` is a required signer!
          let effectiveBody: GatewayTxRequestBody = body;
          if (body.demoSignAs !== undefined) {
            if (effectiveRpcUrl || process.env.SOLANA_RPC_URL) {
              return jsonResponse(
                {
                  ok: false,
                  slot: arena.slot(),
                  signature: "",
                  errorCode: 6013,
                  errorMessage: "demoSignAs is disabled in RPC sync mode",
                },
                403
              );
            }
            if (body.demoSignAs !== "demoTrader") {
              return jsonResponse(
                {
                  ok: false,
                  slot: arena.slot(),
                  signature: "",
                  errorCode: 6013,
                  errorMessage: "Unsupported demoSignAs role; only 'demoTrader' is permitted",
                },
                403
              );
            }
            const demoTraderB58 = genesis.demoTraderKeypair.publicKey.toBase58();
            const requiredSigners = new Set<string>();
            for (const ix of body.instructions) {
              for (const a of ix.accounts) {
                if (a.isSigner) {
                  requiredSigners.add(a.pubkey);
                }
              }
            }
            for (const signerB58 of requiredSigners) {
              if (signerB58 !== demoTraderB58) {
                return jsonResponse(
                  {
                    ok: false,
                    slot: arena.slot(),
                    signature: "",
                    errorCode: 6013,
                    errorMessage: `demoSignAs='demoTrader' cannot sign for non-demoTrader key ${signerB58}`,
                  },
                  403
                );
              }
            }
            if (requiredSigners.size === 0) {
              return jsonResponse(
                {
                  ok: false,
                  slot: arena.slot(),
                  signature: "",
                  errorCode: 6013,
                  errorMessage: "demoSignAs='demoTrader' requires at least one demoTrader signer account",
                },
                400
              );
            }
            const nonce =
              body.nonce !== undefined ? body.nonce : `demo-trader-${Date.now()}-${++demoNonceSeq}`;
            const digest = computeGatewayTxDigest(body.instructions, {
              aceOrdered: Boolean(body.aceOrdered),
              nonce,
            });
            const demoSig = signEd25519WithSeed(
              genesis.demoTraderKeypair.secretKey.subarray(0, 32),
              digest
            );
            effectiveBody = {
              ...body,
              nonce,
              signatures: [
                ...(Array.isArray(body.signatures) ? body.signatures : []),
                {
                  pubkey: demoTraderB58,
                  signatureHex: Buffer.from(demoSig).toString("hex"),
                },
              ],
            };
          }

          // `[P0-13, P1-6]`: Verify cryptographic Ed25519 transaction signatures (bound to `aceOrdered` & `nonce`)
          // and reject replayed signed transaction digests!
          const txSigCheck = verifyGatewayTxSignatures(effectiveBody);
          if (!txSigCheck.ok) {
            return jsonResponse(
              {
                ok: false,
                slot: arena.slot(),
                signature: "",
                errorCode: 6013,
                errorMessage: txSigCheck.error,
              },
              401
            );
          }
          if (txSigCheck.digestHex) {
            const nowDigestMs = Date.now();
            for (const [k, tsMs] of seenTxDigests) {
              if (nowDigestMs - tsMs > TX_DIGEST_TTL_MS) {
                seenTxDigests.delete(k);
              } else {
                break;
              }
            }
            if (seenTxDigests.has(txSigCheck.digestHex)) {
              return jsonResponse(
                {
                  ok: false,
                  slot: arena.slot(),
                  signature: "",
                  errorCode: 6013,
                  errorMessage: "Duplicate/replayed transaction signature digest rejected",
                },
                409
              );
            }
            if (seenTxDigests.size >= MAX_SEEN_TX_DIGESTS) {
              const oldest = seenTxDigests.keys().next().value;
              if (oldest !== undefined) seenTxDigests.delete(oldest);
            }
            seenTxDigests.set(txSigCheck.digestHex, nowDigestMs);
          }

          // ACE Priority Tier Ordering: keep Ed25519 precompile ixs first, sort Meridian ixs by (opcode >> 4)
          if (body.aceOrdered) {
            const edIxs = ixs.filter((ix) => ix.data.length === 0 || Buffer.from(ix.programId).equals(Buffer.from(edProgBytes)));
            const merIxs = ixs
              .filter((ix) => !edIxs.includes(ix))
              .sort((a, b) => ((a.data[0] ?? 0) >> 4) - ((b.data[0] ?? 0) >> 4));
            ixs = [...edIxs, ...merIxs];
          }

          // Auto-provision fresh PDA accounts on 0x42 (Deposit MarginAccount) & 0x31 (LpPosition)
          // and ensure signers exist in the Arena, tracking newly provisioned keys for rollback if `execTx` fails (`[P1-6]`).
          const newlyProvisionedKeys: Uint8Array[] = [];
          const provisionedHex = new Set<string>();
          const recordProvisioned = (pk: Uint8Array) => {
            const h = Buffer.from(pk).toString("hex");
            if (!provisionedHex.has(h)) {
              provisionedHex.add(h);
              newlyProvisionedKeys.push(pk);
            }
          };

          for (const ix of ixs) {
            for (const m of ix.accounts) {
              if (m.isSigner && !arena.hasAccount(m.pubkey)) {
                arena.upsertAccount(
                  m.pubkey,
                  parsePubkeyBytes("11111111111111111111111111111111"),
                  10_000_000_000n,
                  true,
                  m.isWritable,
                  new Uint8Array(0)
                );
                recordProvisioned(m.pubkey);
              }
            }
            autoProvisionStage2And3Accounts(arena, ix, recordProvisioned);
            const isMeridianIx =
              ix.programId.length === 32 &&
              ix.programId.every((b, idx) => b === MERIDIAN_PROGRAM_ID_BYTES[idx]);
            if (!isMeridianIx) continue;
            const op = ix.data[0];
            if (op === 0x01 && ix.accounts.length >= 5) {
              // Auto-provision fresh MarketState, OrderbookSlab, and MarketUsdcVault PDAs for 0x01 InitMarketAndSlab
              const mktPk = ix.accounts[2].pubkey;
              const slabPk = ix.accounts[3].pubkey;
              const vaultPk = ix.accounts[4].pubkey;
              if (!arena.hasAccount(mktPk)) {
                arena.upsertAccount(
                  mktPk,
                  MERIDIAN_PROGRAM_ID_BYTES,
                  10_000_000n,
                  false,
                  true,
                  new Uint8Array(MARKET_STATE_SIZE)
                );
                recordProvisioned(mktPk);
              }
              if (!arena.hasAccount(slabPk)) {
                arena.upsertAccount(
                  slabPk,
                  MERIDIAN_PROGRAM_ID_BYTES,
                  900_000_000n,
                  false,
                  true,
                  new Uint8Array(ORDERBOOK_SLAB_SIZE)
                );
                recordProvisioned(slabPk);
              }
              if (!arena.hasAccount(vaultPk)) {
                arena.upsertSplToken(
                  vaultPk,
                  genesis.usdcMint.toBytes(),
                  genesis.globalConfigBytes,
                  0n,
                  true
                );
                recordProvisioned(vaultPk);
              }
            } else if (op === 0x42 && ix.data[1] === 1 && ix.accounts.length >= 3) {
              const marginPk = ix.accounts[2].pubkey;
              if (!arena.hasAccount(marginPk)) {
                arena.upsertAccount(
                  marginPk,
                  MERIDIAN_PROGRAM_ID_BYTES,
                  10_000_000n,
                  false,
                  true,
                  new Uint8Array(MARGIN_ACCOUNT_SIZE)
                );
                recordProvisioned(marginPk);
              }
            } else if (op === 0x31 && ix.accounts.length >= 4) {
              const lpPk = ix.accounts[3].pubkey;
              if (!arena.hasAccount(lpPk)) {
                arena.upsertAccount(
                  lpPk,
                  MERIDIAN_PROGRAM_ID_BYTES,
                  5_000_000n,
                  false,
                  true,
                  new Uint8Array(LP_POSITION_SIZE)
                );
                recordProvisioned(lpPk);
              }
            } else if (op === 0x06 && ix.accounts.length >= 5) {
              const hmPk = ix.accounts[2].pubkey;
              const hpPk = ix.accounts[4].pubkey;
              if (!arena.hasAccount(hmPk)) {
                arena.upsertAccount(
                  hmPk,
                  MERIDIAN_PROGRAM_ID_BYTES,
                  30_000_000n,
                  false,
                  true,
                  new Uint8Array(HYPER_SIMPLEX_MARKET_SIZE)
                );
                recordProvisioned(hmPk);
              }
              if (!arena.hasAccount(hpPk)) {
                arena.upsertAccount(
                  hpPk,
                  MERIDIAN_PROGRAM_ID_BYTES,
                  10_000_000n,
                  false,
                  true,
                  new Uint8Array(HYPER_SIMPLEX_POSITION_SIZE)
                );
                recordProvisioned(hpPk);
              }
            } else if (op === 0x07 && ix.accounts.length >= 4 && ix.data.length >= 13) {
              const hyperEventId = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength).getUint32(
                1 + 8,
                true
              );
              if (hyperEventId === 0) {
                const mktPk = ix.accounts[2].pubkey;
                if (!arena.hasAccount(mktPk)) {
                  arena.upsertAccount(
                    mktPk,
                    MERIDIAN_PROGRAM_ID_BYTES,
                    10_000_000n,
                    false,
                    true,
                    new Uint8Array(MARKET_STATE_SIZE)
                  );
                  recordProvisioned(mktPk);
                }
              }
              const slabPk = ix.accounts[3].pubkey;
              if (!arena.hasAccount(slabPk)) {
                arena.upsertAccount(
                  slabPk,
                  MERIDIAN_PROGRAM_ID_BYTES,
                  70_000_000n,
                  false,
                  true,
                  new Uint8Array(COMPACT_SLAB_SIZE)
                );
                recordProvisioned(slabPk);
              }
            } else if ((op === 0x34 || op === 0x48) && ix.accounts.length >= 5) {
              const hpPk = ix.accounts[4].pubkey;
              if (!arena.hasAccount(hpPk)) {
                arena.upsertAccount(
                  hpPk,
                  MERIDIAN_PROGRAM_ID_BYTES,
                  10_000_000n,
                  false,
                  true,
                  new Uint8Array(HYPER_SIMPLEX_POSITION_SIZE)
                );
                recordProvisioned(hpPk);
              }
            } else if (
              (op === 0x33 || op === 0x4a) &&
              ix.accounts.length >= 6 &&
              arena.getAccountLen(ix.accounts[2].pubkey) === HYPER_SIMPLEX_MARKET_SIZE
            ) {
              const hpPk = ix.accounts[5].pubkey;
              if (!arena.hasAccount(hpPk)) {
                arena.upsertAccount(
                  hpPk,
                  MERIDIAN_PROGRAM_ID_BYTES,
                  10_000_000n,
                  false,
                  true,
                  new Uint8Array(HYPER_SIMPLEX_POSITION_SIZE)
                );
                recordProvisioned(hpPk);
              }
            } else if (op === 0x04 && ix.accounts.length >= 3) {
              const tlPk = ix.accounts[2].pubkey;
              if (!arena.hasAccount(tlPk)) {
                arena.upsertAccount(
                  tlPk,
                  MERIDIAN_PROGRAM_ID_BYTES,
                  5_000_000n,
                  false,
                  true,
                  new Uint8Array(256)
                );
                recordProvisioned(tlPk);
              }
            }
          }

          // Snapshot pre-tx MarginAccount balances for touched takers to compute exact trade fills
          const preMarginByPk = new Map<string, ReturnType<typeof decodeMarginAccount>>();
          const touchedMarkets = new Set<number>();
          const touchedMargins = new Set<string>();
          let sawOracleSync = false;

          for (const ix of ixs) {
            const op = ix.data[0];
            if (op === 0x02) sawOracleSync = true;
            for (const m of ix.accounts) {
              const mktMeta = findMarketByPubkeyBytes(genesis, m.pubkey);
              if (mktMeta) touchedMarkets.add(mktMeta.marketId);
              const len = arena.getAccountLen(m.pubkey);
              if (len === MARGIN_ACCOUNT_SIZE) {
                const pkB58 = pubkeyToBase58(m.pubkey);
                touchedMargins.add(pkB58);
                if (!preMarginByPk.has(pkB58)) {
                  const raw = arena.readAccount(m.pubkey);
                  if (raw && new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_MARGIN_ACCOUNT) {
                    preMarginByPk.set(pkB58, decodeMarginAccount(raw, m.pubkey));
                  }
                }
              }
            }
          }

          const preAmmByMkt = new Map<number, { x: bigint; y: bigint }>();
          const preRpiByMkt = new Map<
            number,
            Map<number, { qtyLots: bigint; clientOrderId: bigint; isBid: boolean }>
          >();
          const canceledSlotsByMkt = new Map<number, Set<number>>();
          const hasTradeIx = ixs.some((ix) => {
            const isMeridianIx =
              ix.programId.length === 32 &&
              ix.programId.every((b, idx) => b === MERIDIAN_PROGRAM_ID_BYTES[idx]);
            if (!isMeridianIx || ix.data.length === 0) return false;
            const op = ix.data[0];
            if (op === 0x41) {
              return ix.data.length >= 4 && ix.data[3] > 0;
            }
            return op === 0x40 || op === 0x46 || op === 0x32;
          });

          if (hasTradeIx) {
            for (const ix of ixs) {
              const isMeridianIx =
                ix.programId.length === 32 &&
                ix.programId.every((b, idx) => b === MERIDIAN_PROGRAM_ID_BYTES[idx]);
              if (!isMeridianIx || ix.data.length === 0) continue;
              const op = ix.data[0];
              if (op === 0x10 && ix.accounts.length >= 2 && ix.data.length >= 3) {
                const mktMeta = findMarketByPubkeyBytes(genesis, ix.accounts[1].pubkey);
                if (mktMeta) {
                  const slotIdx = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength).getUint16(1, true);
                  let set = canceledSlotsByMkt.get(mktMeta.marketId);
                  if (!set) {
                    set = new Set<number>();
                    canceledSlotsByMkt.set(mktMeta.marketId, set);
                  }
                  set.add(slotIdx);
                }
              } else if (op === 0x41 && ix.accounts.length >= 3 && ix.data.length >= 4) {
                const mktMeta = findMarketByPubkeyBytes(genesis, ix.accounts[2].pubkey);
                const nCancels = ix.data[1];
                if (mktMeta && nCancels > 0 && ix.data.length >= 4 + nCancels * 10) {
                  const dv = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
                  let set = canceledSlotsByMkt.get(mktMeta.marketId);
                  if (!set) {
                    set = new Set<number>();
                    canceledSlotsByMkt.set(mktMeta.marketId, set);
                  }
                  for (let c = 0; c < nCancels; c++) {
                    set.add(dv.getUint16(4 + c * 10, true));
                  }
                }
              }
            }
          }

          for (const mktId of touchedMarkets) {
            const meta = genesis.markets.get(mktId)!;
            const raw = arena.readAccount(meta.marketBytes);
            if (raw) {
              const dm = decodeMarketState(raw);
              preAmmByMkt.set(mktId, { x: dm.ammYesReserveQ64, y: dm.ammNoReserveQ64 });
            }
            if (hasTradeIx) {
              const rawSlab = arena.readSlabIntoScratch(meta.slabBytes);
              if (rawSlab && rawSlab.byteLength >= ORDERBOOK_SLAB_SIZE) {
                const decodedSlab = decodeSlabL2Book(rawSlab, makerIndex, 50);
                if (decodedSlab.rpiOrderCount > 0) {
                  const rpiMap = new Map<number, { qtyLots: bigint; clientOrderId: bigint; isBid: boolean }>();
                  for (const o of decodedSlab.restingOrders) {
                    if (o.isRpi) {
                      rpiMap.set(o.slotIdx, {
                        qtyLots: o.qtyLots,
                        clientOrderId: o.clientOrderId,
                        isBid: o.isBid,
                      });
                    }
                  }
                  if (rpiMap.size > 0) {
                    preRpiByMkt.set(mktId, rpiMap);
                  }
                }
              }
            }
          }

          const execRes = arena.execTx(ixs);
          if (!execRes.ok) {
            // `[P1-6]`: Roll back any newly provisioned accounts when transaction execution fails!
            for (const pk of newlyProvisionedKeys) {
              arena.removeAccount(pk);
            }
            return jsonResponse(
              {
                ok: false,
                slot: arena.slot(),
                signature: "",
                errorCode: execRes.code,
                errorMessage: execRes.error,
              },
              400
            );
          }

          const conservation = arena.verifyConservation();

          // Dynamically register any newly created market from `0x01 InitMarketAndSlab` (e.g., Contingent Perps or extra strikes)
          let sawMarketInit = false;
          for (const ix of ixs) {
            const isMeridianIx =
              ix.programId.length === 32 &&
              ix.programId.every((b, idx) => b === MERIDIAN_PROGRAM_ID_BYTES[idx]);
            if (isMeridianIx && ix.data[0] === 0x01 && ix.accounts.length >= 5) {
              sawMarketInit = true;
              const mktPkBytes = ix.accounts[2].pubkey;
              const slabPkBytes = ix.accounts[3].pubkey;
              const vaultPkBytes = ix.accounts[4].pubkey;
              const rawNewMkt = arena.readAccount(mktPkBytes);
              if (rawNewMkt && rawNewMkt.byteLength >= MARKET_STATE_SIZE) {
                const dm = decodeMarketState(rawNewMkt);
                if (!genesis.markets.has(dm.marketId)) {
                  let symbol = dm.instrumentKind === 1 ? `EVENT-${dm.marketId}` : `PERP-${dm.marketId}`;
                  let title = `Market #${dm.marketId}`;
                  if (dm.isContingentPerp) {
                    const evMeta = genesis.markets.get(dm.contingentEventMarketId);
                    const tgtMeta = genesis.markets.get(dm.contingentTargetPerpMarketId);
                    const condLbl = dm.contingentTriggerOutcome === 2 ? "NO" : "YES";
                    const tgtSym = tgtMeta?.symbol ?? `PERP-${dm.contingentTargetPerpMarketId}`;
                    const evSym = evMeta?.symbol ?? `MKT-${dm.contingentEventMarketId}`;
                    symbol = `${tgtSym}|${condLbl}`;
                    title = `Contingent ${tgtSym} | IF ${evSym} == ${condLbl}`;
                  } else if (dm.isFundingRateEmaEquation) {
                    const srcMeta = genesis.markets.get(dm.fundingSourceMarketId);
                    const srcSym = srcMeta?.symbol ?? `MKT-${dm.fundingSourceMarketId}`;
                    symbol = `FUND-${srcSym}`;
                    title = `Boros Funding-Rate Perp (${srcSym} EMA @ $${dm.fundingParUsd})`;
                  } else if (dm.isMicroSlab) {
                    symbol = `MICRO-${dm.marketId.toString(16).toUpperCase()}`;
                    title = `Isolated Micro-Slab Perp #0x${dm.marketId.toString(16).toUpperCase()}`;
                  } else if (dm.isEquationMarket) {
                    const formula = formatEquationFormula(dm);
                    symbol = `EQ-${dm.marketId}`;
                    title = `Equation Perp: ${formula}`;
                  } else if (dm.isSimplexMarket) {
                    symbol = `SMPX-G${dm.simplexGroupId}-O${dm.simplexOutcomeIdx + 1}`;
                    title = `Simplex Group #${dm.simplexGroupId} Outcome ${dm.simplexOutcomeIdx + 1}/${dm.simplexNOutcomes}`;
                  } else if (dm.instrumentKind === 1 && dm.parametricStrikeQ64 > 0n) {
                    const strikeUsd = Number(dm.parametricStrikeQ64 >> 64n) / 1_000_000;
                    const grpSym = dm.riskGroupId === 0 ? "SOL" : dm.riskGroupId === 1 ? "BTC" : "ETH";
                    symbol = `${grpSym}>${Math.round(strikeUsd)}`;
                    title = `${grpSym} > $${Math.round(strikeUsd)} Parametric Binary`;
                  }
                  const specHash = new Uint8Array(Buffer.from(dm.resolutionSpecHashHex, "hex"));
                  const rawNewMeta: GenesisMarketMeta = {
                    marketId: dm.marketId,
                    symbol,
                    title,
                    isCommunity: dm.marketId >= 0x8000 || dm.isMicroSlab,
                    marketPubkey: new PublicKey(mktPkBytes),
                    marketBytes: new Uint8Array(mktPkBytes),
                    slabPubkey: new PublicKey(slabPkBytes),
                    slabBytes: new Uint8Array(slabPkBytes),
                    vaultPubkey: new PublicKey(vaultPkBytes),
                    vaultBytes: new Uint8Array(vaultPkBytes),
                    instrumentKind: dm.instrumentKind,
                    riskGroupId: dm.riskGroupId,
                    resolutionKind: dm.resolutionKind,
                    resolutionSpecHash: specHash,
                  };
                  const newMeta = applyCommunityRecordToMeta(
                    rawNewMeta,
                    metadataStore.get(dm.marketId),
                    genesis.markets
                  );
                  genesis.markets.set(dm.marketId, newMeta);
                  touchedMarkets.add(dm.marketId);
                  const createdTsMs = Date.now();
                  sessionTracker.observeMarket(arena, dm, createdTsMs);
                  const initPrice = extractNormalizedCandlePrice(dm);
                  tradesByMarket.set(dm.marketId, []);
                  candlesByMarket.set(dm.marketId, [
                    {
                      tsMs: createdTsMs,
                      slot: execRes.slot,
                      open: initPrice,
                      high: initPrice,
                      low: initPrice,
                      close: initPrice,
                      volumeLots: 0,
                      source: "meridian-svm",
                    },
                  ]);
                  refreshMarketSeriesStats(dm.marketId, "svm-local");
                }
              }
            }
          }

          // Refresh maker prefix index for touched MarginAccounts
          for (const pkStr of touchedMargins) {
            const pkBytes = parsePubkeyBytes(pkStr);
            const raw = arena.readAccount(pkBytes);
            if (raw && raw.byteLength === MARGIN_ACCOUNT_SIZE) {
              makerIndex.upsertMarginAccount(pkStr, raw);
            }
          }

          // Detect which touched markets matched any resting `ORDER_FLAG_RPI` maker order (`P0-9`)
          const rpiMatchedByMkt = new Map<number, { bidMatched: boolean; askMatched: boolean }>();
          if (preRpiByMkt.size > 0) {
            for (const [mktId, preRpiMap] of preRpiByMkt.entries()) {
              const meta = genesis.markets.get(mktId);
              if (!meta) continue;
              const rawSlab = arena.readSlabIntoScratch(meta.slabBytes);
              if (!rawSlab || rawSlab.byteLength < ORDERBOOK_SLAB_SIZE) continue;
              const postSlab = decodeSlabL2Book(rawSlab, makerIndex, 50);
              const postRpiBySlot = new Map<number, { qtyLots: bigint; clientOrderId: bigint }>();
              for (const o of postSlab.restingOrders) {
                if (o.isRpi) {
                  postRpiBySlot.set(o.slotIdx, { qtyLots: o.qtyLots, clientOrderId: o.clientOrderId });
                }
              }
              const canceledSlots = canceledSlotsByMkt.get(mktId);
              let bidMatched = false;
              let askMatched = false;
              for (const [slotIdx, preOrd] of preRpiMap.entries()) {
                if (canceledSlots?.has(slotIdx)) continue;
                const postOrd = postRpiBySlot.get(slotIdx);
                const filled =
                  !postOrd ||
                  postOrd.clientOrderId !== preOrd.clientOrderId ||
                  postOrd.qtyLots < preOrd.qtyLots;
                if (filled) {
                  if (preOrd.isBid) bidMatched = true;
                  else askMatched = true;
                }
              }
              if (bidMatched || askMatched) {
                rpiMatchedByMkt.set(mktId, { bidMatched, askMatched });
              }
            }
          }
          const isRpiMatched = (marketId: number, side: "buy" | "sell"): boolean => {
            const match = rpiMatchedByMkt.get(marketId);
            if (!match) return false;
            return side === "buy" ? match.askMatched : match.bidMatched;
          };

          // Extract exact real fills & candle ticks from state transitions
          const emittedTrades: TradeFillDto[] = [];
          for (const ix of ixs) {
            const op = ix.data[0];
            if ((op === 0x40 || op === 0x41) && ix.accounts.length >= 5) {
              const mktMeta = findMarketByPubkeyBytes(genesis, ix.accounts[2].pubkey);
              const takerPk = pubkeyToBase58(ix.accounts[4].pubkey);
              const preTaker = preMarginByPk.get(takerPk);
              const postRaw = arena.readAccount(ix.accounts[4].pubkey);
              if (mktMeta && preTaker && postRaw) {
                const postTaker = decodeMarginAccount(postRaw, ix.accounts[4].pubkey);
                const postMkt = decodeMarketState(arena.readAccount(mktMeta.marketBytes)!);
                const preAmm = preAmmByMkt.get(mktMeta.marketId);
                const ammMoved =
                  preAmm !== undefined &&
                  (preAmm.x !== postMkt.ammYesReserveQ64 || preAmm.y !== postMkt.ammNoReserveQ64);

                if (mktMeta.instrumentKind === 0) {
                  const preP = preTaker.perpPositions.find((p) => p.marketId === mktMeta.marketId);
                  const postP = postTaker.perpPositions.find((p) => p.marketId === mktMeta.marketId);
                  const preLots = preP?.baseLots ?? 0n;
                  const postLots = postP?.baseLots ?? 0n;
                  const deltaLots = postLots - preLots;
                  if (deltaLots !== 0n) {
                    const absLots = deltaLots < 0n ? -deltaLots : deltaLots;
                    const deltaQuote =
                      postTaker.usdcBalanceMicro +
                      (postP?.quoteEntryMicroUsdc ?? 0n) -
                      (preTaker.usdcBalanceMicro + (preP?.quoteEntryMicroUsdc ?? 0n));
                    const absQuote = deltaQuote < 0n ? -deltaQuote : deltaQuote;
                    const execMicro =
                      absQuote > 0n ? absQuote / absLots : resolveLiveMarketMarkMicro(arena, postMkt);
                    const priceUsd = Number(execMicro) / 1_000_000;
                    const tradeSide: "buy" | "sell" = deltaLots > 0n ? "buy" : "sell";
                    const trade: TradeFillDto = {
                      slot: execRes.slot,
                      tsMs: Date.now(),
                      marketId: mktMeta.marketId,
                      side: tradeSide,
                      outcome: "PERP",
                      matchKind: "PERP",
                      priceBps: priceUsd,
                      priceMicro: execMicro.toString(),
                      lots: absLots.toString(),
                      taker: takerPk,
                      isRpi: isRpiMatched(mktMeta.marketId, tradeSide),
                    };
                    recordTrade(trade);
                    recordCandle(mktMeta.marketId, execRes.slot, priceUsd, Number(absLots));
                    emittedTrades.push(trade);
                  }
                } else {
                  const preO = preTaker.outcomePositions.find(
                    (o) => o.marketId === mktMeta.marketId && o.leverageMode === 0
                  );
                  const postO = postTaker.outcomePositions.find(
                    (o) => o.marketId === mktMeta.marketId && o.leverageMode === 0
                  );
                  const dy = (postO?.yesLots ?? 0n) - (preO?.yesLots ?? 0n);
                  const dn = (postO?.noLots ?? 0n) - (preO?.noLots ?? 0n);
                  const absLots = (dy < 0n ? -dy : dy) + (dn < 0n ? -dn : dn);
                  if (absLots > 0n) {
                    const probBps = Number((postMkt.markPriceQ64 * 10_000n) >> 64n);
                    const tradeSide: "buy" | "sell" = dy > 0n || dn < 0n ? "buy" : "sell";
                    const trade: TradeFillDto = {
                      slot: execRes.slot,
                      tsMs: Date.now(),
                      marketId: mktMeta.marketId,
                      side: tradeSide,
                      outcome: dn !== 0n && dy === 0n ? "NO" : "YES",
                      matchKind: ammMoved ? "PM_AMM" : dy !== 0n && dn !== 0n ? "MINT" : "DIRECT_YES",
                      priceBps: probBps,
                      priceMicro: (BigInt(probBps) * 100n).toString(),
                      lots: absLots.toString(),
                      taker: takerPk,
                      isRpi: isRpiMatched(mktMeta.marketId, tradeSide),
                    };
                    recordTrade(trade);
                    recordCandle(mktMeta.marketId, execRes.slot, probBps / 10_000, Number(absLots), "meridian-svm");
                    emittedTrades.push(trade);
                  }
                }
              }
            } else if (op === 0x46 && ix.accounts.length >= 7) {
              // Gate 5 `#6A`: Extract real fills & candle ticks for BOTH legs (MarketA [2] & MarketB [4])
              const takerPk = pubkeyToBase58(ix.accounts[6].pubkey);
              const preTaker = preMarginByPk.get(takerPk);
              const postRaw = arena.readAccount(ix.accounts[6].pubkey);
              if (preTaker && postRaw) {
                const postTaker = decodeMarginAccount(postRaw, ix.accounts[6].pubkey);
                for (const mktAcctIdx of [2, 4] as const) {
                  const mktMeta = findMarketByPubkeyBytes(genesis, ix.accounts[mktAcctIdx].pubkey);
                  if (!mktMeta) continue;
                  const postMkt = decodeMarketState(arena.readAccount(mktMeta.marketBytes)!);
                  const preAmm = preAmmByMkt.get(mktMeta.marketId);
                  const ammMoved =
                    preAmm !== undefined &&
                    (preAmm.x !== postMkt.ammYesReserveQ64 || preAmm.y !== postMkt.ammNoReserveQ64);
                  if (mktMeta.instrumentKind === 0) {
                    const preP = preTaker.perpPositions.find((p) => p.marketId === mktMeta.marketId);
                    const postP = postTaker.perpPositions.find((p) => p.marketId === mktMeta.marketId);
                    const preBase = preP?.baseLots ?? 0n;
                    const postBase = postP?.baseLots ?? 0n;
                    const deltaLots = postBase - preBase;
                    if (deltaLots !== 0n) {
                      const absLots = deltaLots < 0n ? -deltaLots : deltaLots;
                      const absPre = preBase < 0n ? -preBase : preBase;
                      const absPost = postBase < 0n ? -postBase : postBase;
                      const isOpeningOrIncreasing =
                        preBase === 0n ||
                        ((preBase > 0n) === (postBase > 0n) && absPost > absPre);
                      const dQuoteEntry =
                        (postP?.quoteEntryMicroUsdc ?? 0n) - (preP?.quoteEntryMicroUsdc ?? 0n);
                      const absQuote = dQuoteEntry < 0n ? -dQuoteEntry : dQuoteEntry;
                      const execMicro =
                        isOpeningOrIncreasing && absQuote > 0n
                          ? absQuote / absLots
                          : resolveLiveMarketMarkMicro(arena, postMkt);
                      const priceUsd = Number(execMicro) / 1_000_000;
                      const tradeSide: "buy" | "sell" = deltaLots > 0n ? "buy" : "sell";
                      const trade: TradeFillDto = {
                        slot: execRes.slot,
                        tsMs: Date.now(),
                        marketId: mktMeta.marketId,
                        side: tradeSide,
                        outcome: "PERP",
                        matchKind: "PERP",
                        priceBps: priceUsd,
                        priceMicro: execMicro.toString(),
                        lots: absLots.toString(),
                        taker: takerPk,
                        isRpi: isRpiMatched(mktMeta.marketId, tradeSide),
                      };
                      recordTrade(trade);
                      recordCandle(mktMeta.marketId, execRes.slot, priceUsd, Number(absLots));
                      emittedTrades.push(trade);
                    }
                  } else {
                    const preO = preTaker.outcomePositions.find(
                      (o) => o.marketId === mktMeta.marketId && o.leverageMode === 0
                    );
                    const postO = postTaker.outcomePositions.find(
                      (o) => o.marketId === mktMeta.marketId && o.leverageMode === 0
                    );
                    const dy = (postO?.yesLots ?? 0n) - (preO?.yesLots ?? 0n);
                    const dn = (postO?.noLots ?? 0n) - (preO?.noLots ?? 0n);
                    const absLots = (dy < 0n ? -dy : dy) + (dn < 0n ? -dn : dn);
                    if (absLots > 0n) {
                      const probBps = Number((postMkt.markPriceQ64 * 10_000n) >> 64n);
                      const tradeSide: "buy" | "sell" = dy > 0n || dn < 0n ? "buy" : "sell";
                      const trade: TradeFillDto = {
                        slot: execRes.slot,
                        tsMs: Date.now(),
                        marketId: mktMeta.marketId,
                        side: tradeSide,
                        outcome: dn !== 0n && dy === 0n ? "NO" : "YES",
                        matchKind: ammMoved ? "PM_AMM" : dy !== 0n && dn !== 0n ? "MINT" : "DIRECT_YES",
                        priceBps: probBps,
                        priceMicro: (BigInt(probBps) * 100n).toString(),
                        lots: absLots.toString(),
                        taker: takerPk,
                        isRpi: isRpiMatched(mktMeta.marketId, tradeSide),
                      };
                      recordTrade(trade);
                      recordCandle(mktMeta.marketId, execRes.slot, probBps / 10_000, Number(absLots), "meridian-svm");
                      emittedTrades.push(trade);
                    }
                  }
                }
              }
            } else if (op === 0x32 && ix.accounts.length >= 5) {
              const mktMeta = findMarketByPubkeyBytes(genesis, ix.accounts[2].pubkey);
              if (mktMeta) {
                const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
                const lots = view.getBigUint64(1, true);
                const limitBps = view.getUint16(11, true);
                const rawPostMkt = arena.readAccount(mktMeta.marketBytes);
                const postProbBps =
                  rawPostMkt && rawPostMkt.byteLength >= MARKET_STATE_SIZE
                    ? Number((decodeMarketState(rawPostMkt).markPriceQ64 * 10_000n) >> 64n)
                    : 0;
                const fillProbBps = postProbBps > 0 ? postProbBps : limitBps;
                const trade: TradeFillDto = {
                  slot: execRes.slot,
                  tsMs: Date.now(),
                  marketId: mktMeta.marketId,
                  side: "buy",
                  outcome: "YES",
                  matchKind: "MINT",
                  priceBps: fillProbBps,
                  priceMicro: (BigInt(fillProbBps) * 100n).toString(),
                  lots: lots.toString(),
                  taker: pubkeyToBase58(ix.accounts[4].pubkey),
                  isRpi: isRpiMatched(mktMeta.marketId, "buy"),
                };
                recordTrade(trade);
                recordCandle(mktMeta.marketId, execRes.slot, fillProbBps / 10_000, Number(lots), "meridian-svm");
                emittedTrades.push(trade);
              }
            }
          }

          const sawSimplexConvert = ixs.some(
            (ix) =>
              ix.programId.length === 32 &&
              ix.programId.every((b, idx) => b === MERIDIAN_PROGRAM_ID_BYTES[idx]) &&
              ix.data.length > 0 &&
              ix.data[0] === 0x45
          );

          // Broadcast real-time diffs via Bun uWebSockets in <2ms
          for (const mktId of touchedMarkets) {
            const meta = genesis.markets.get(mktId);
            if (!meta) continue;
            const snap = buildUnifiedBookSnapshot(arena, meta, makerIndex, conservation, 50, "delta");
            if (snap) {
              server.publish(
                `book:${mktId}`,
                JSON.stringify({
                  type: "book",
                  topic: `book:${mktId}`,
                  slot: execRes.slot,
                  data: applyLiveSpotOverlayToBook(snap.book, meta),
                })
              );
              const priceVal = extractNormalizedCandlePrice(snap.decodedMarket);
              if (sawOracleSync || sawSimplexConvert) {
                recordCandle(mktId, execRes.slot, priceVal, 0, "meridian-svm");
              }
            }
            if (meta.instrumentKind === 1) {
              const cone = buildProbabilityCone(arena, meta, execRes.slot, 24);
              if (cone) {
                server.publish(
                  `cone:${mktId}`,
                  JSON.stringify({ type: "cone", topic: `cone:${mktId}`, slot: execRes.slot, data: cone })
                );
              }
              const dcr = buildDcrExplorer(arena, genesis, meta);
              if (dcr) {
                server.publish(
                  `dcr:${mktId}`,
                  JSON.stringify({ type: "dcr", topic: `dcr:${mktId}`, slot: execRes.slot, data: dcr })
                );
              }
            }
          }

          for (const t of emittedTrades) {
            server.publish(
              `trades:${t.marketId}`,
              JSON.stringify({ type: "trade", topic: `trades:${t.marketId}`, slot: execRes.slot, data: t })
            );
          }

          if (sawOracleSync) {
            const rawGlobal = arena.readAccount(genesis.globalConfigBytes);
            if (rawGlobal) {
              const g = decodeGlobalConfig(rawGlobal);
              server.publish(
                "oracle:lazer",
                JSON.stringify({
                  type: "oracle",
                  topic: "oracle:lazer",
                  slot: execRes.slot,
                  data: {
                    slot: execRes.slot,
                    lastOracleSyncTsS: Number(g.lastOracleSyncTsS),
                    jitosolExchangeRateQ64: g.jitosolExchangeRateQ64.toString(),
                    groupSpotPriceQ64: g.groupSpotPriceQ64.map((x) => x.toString()),
                    groupImpliedVolBps: g.groupImpliedVolBps,
                  },
                })
              );
            }
          }

          if (sawMarketInit) {
            const allMarkets = buildAllMarketsDtos(conservation.conservationOk);
            server.publish(
              "markets",
              JSON.stringify({ type: "markets", topic: "markets", slot: execRes.slot, data: allMarkets })
            );
          }

          if (sawOracleSync && subscribedMarginTopics.size > 0) {
            for (const target of subscribedMarginTopics.keys()) {
              const pkBytes = resolveMarginPubkeyBytes(arena, target);
              if (pkBytes) {
                touchedMargins.add(pubkeyToBase58(pkBytes));
              }
            }
          }

          for (const pkStr of touchedMargins) {
            scheduleMarginBroadcast(pkStr);
          }

          // P0-3: Record every executed Meridian instruction into the bounded Protocol Activity ring buffer & broadcast WS "activity"
          const adminB58 = genesis.adminKeypair.publicKey.toBase58();
          const mmB58 = genesis.mmMakerKeypair.publicKey.toBase58();
          const hasEd25519Precompile = ixs.some(
            (x) => x.programId.length === 32 && Buffer.from(x.programId).equals(Buffer.from(edProgBytes))
          );
          const nowActMs = Date.now();
          let totalComputeUnits = 0;
          let touchedTranches = false;
          let touchedStructured = false;
          let touchedGenesis = false;
          for (const ix of ixs) {
            if (ix.programId.length === 32 && Buffer.from(ix.programId).equals(Buffer.from(edProgBytes))) {
              const numSigs = ix.data.length > 0 ? Math.max(1, ix.data[0]) : 1;
              totalComputeUnits += numSigs * 2_280;
              continue;
            }
            const isMeridianIx =
              ix.programId.length === 32 &&
              ix.programId.every((b, idx) => b === MERIDIAN_PROGRAM_ID_BYTES[idx]);
            const isStructuredIx =
              ix.programId.length === 32 &&
              ix.programId.every((b, idx) => b === MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES[idx]);
            if ((!isMeridianIx && !isStructuredIx) || ix.data.length === 0) continue;
            const op = ix.data[0];
            if (isMeridianIx && (op === 0x0b || op === 0x0c || op === 0x25 || op === 0x35 || op === 0x4b)) {
              touchedTranches = true;
            }
            if (isStructuredIx) {
              if (op >= 0x80 && op <= 0x86) touchedStructured = true;
              else if (op >= 0x88 && op <= 0x90) touchedGenesis = true;
            }
            const stage23Info = classifyStage2Or3Opcode(ix.programId, op, ix.data);
            const baseInfo = stage23Info
              ? { opcodeHex: stage23Info.opcodeHex, actionName: stage23Info.actionName, cuEstimate: isStructuredIx ? 45_000 : 25_000 }
              : classifyOpcode(op);
            totalComputeUnits += baseInfo.cuEstimate;
            let mktId = 0;
            let mktSym = isStructuredIx ? (op >= 0x88 ? "GENESIS" : "STRUCTURED") : "GLOBAL";
            if (!isStructuredIx && op !== 0x00 && op !== 0x42) {
              for (const acct of ix.accounts) {
                const found = findMarketByPubkeyBytes(genesis, acct.pubkey);
                if (found) {
                  mktId = found.marketId;
                  mktSym = found.symbol;
                  break;
                }
              }
            }
            const firstSignerAcct = ix.accounts.find((a) => a.isSigner);
            const signerB58 = firstSignerAcct ? pubkeyToBase58(firstSignerAcct.pubkey) : "";
            let signerRole: ActivitySignerRole = stage23Info ? stage23Info.signerRole : "user";
            if (op === 0x21 || (op === 0x41 && hasEd25519Precompile)) {
              signerRole = "tee";
            } else if (signerB58 === mmB58) {
              signerRole = "mm";
            } else if (signerB58 === adminB58 && !stage23Info) {
              signerRole =
                op === 0x02 || op === 0x03 || op === 0x20 || op === 0x23 || op === 0x24 || op === 0x45
                  ? "keeper"
                  : "admin";
            }
            const actEvt: ActivityEventDto = {
              seq: activitySeq++,
              tsMs: nowActMs,
              slot: execRes.slot,
              marketId: mktId,
              marketSymbol: mktSym,
              opcodeHex: baseInfo.opcodeHex,
              actionName: baseInfo.actionName,
              signerRole,
              summary: `${baseInfo.actionName} on ${mktSym} (${signerRole}, drift=${conservation.driftMicroUsdc} µUSDC)`,
              cuEstimate: baseInfo.cuEstimate,
              driftMicroUsdc: conservation.driftMicroUsdc.toString(),
            };
            activityLog.push(actEvt);
            if (activityLog.length > MAX_ACTIVITY_EVENTS) {
              activityLog.shift();
            }
            server.publish(
              "activity",
              JSON.stringify({ type: "activity", topic: "activity", slot: execRes.slot, data: actEvt })
            );
          }

          if (touchedTranches) {
            server.publish(
              "tranches",
              JSON.stringify({
                type: "tranches",
                topic: "tranches",
                slot: execRes.slot,
                data: buildTranchesSnapshot(arena),
              })
            );
          }
          if (touchedStructured) {
            server.publish(
              "structured",
              JSON.stringify({
                type: "structured",
                topic: "structured",
                slot: execRes.slot,
                data: buildStructuredSeriesSnapshot(arena),
              })
            );
          }
          if (touchedGenesis) {
            server.publish(
              "genesis",
              JSON.stringify({
                type: "genesis",
                topic: "genesis",
                slot: execRes.slot,
                data: buildFairGenesisSnapshot(arena),
              })
            );
          }

          const sigHash = createHash("sha256")
            .update(`MERIDIAN_SLOT_${execRes.slot}_${Date.now()}`)
            .digest();
          const fakeSig = pubkeyToBase58(sigHash) + pubkeyToBase58(sigHash).slice(0, 20);

          return jsonResponse({
            ok: true,
            slot: execRes.slot,
            signature: fakeSig,
            computeUnits: totalComputeUnits > 0 ? totalComputeUnits : 15_000,
            conservationDriftMicro: conservation.driftMicroUsdc.toString(),
            vaultConservationOk: conservation.conservationOk,
          });
        } catch (err) {
          return jsonResponse(
            {
              ok: false,
              slot: arena.slot(),
              signature: "",
              errorMessage: err instanceof Error ? err.message : String(err),
            },
            400
          );
        }
      }

      // Stage 3 Local Pyth Lazer Ed25519 Attestation Helper: GET /api/lazer/attestation
      if (
        req.method === "GET" &&
        (path === "/api/lazer/attestation" || path === "/v1/lazer/attestation")
      ) {
        if (isDevnetSyncMode || effectiveRpcUrl || process.env.SOLANA_RPC_URL?.trim()) {
          return jsonResponse(
            {
              error: "GET /api/lazer/attestation is disabled in Devnet/RPC sync mode; use live Hermes/Lazer feed",
            },
            403
          );
        }
        const feedId = Number(url.searchParams.get("feedId") ?? "6");
        if (!Number.isInteger(feedId) || feedId <= 0) {
          return jsonResponse({ error: "Invalid feedId" }, 400);
        }
        const confBps = Math.max(1, Math.min(500, Number(url.searchParams.get("confBps") ?? "8")));
        const rawGlobal = arena.readAccount(genesis.globalConfigBytes);
        const globalCfg = rawGlobal ? decodeGlobalConfig(rawGlobal) : null;
        const clockPk = new PublicKey("SysvarC1ock11111111111111111111111111111111").toBytes();
        const rawClock = arena.readAccount(clockPk);
        const clockTsS =
          rawClock && rawClock.byteLength >= 40
            ? new DataView(rawClock.buffer, rawClock.byteOffset, 40).getBigInt64(32, true)
            : (globalCfg?.lastOracleSyncTsS ?? BigInt(Math.floor(Date.now() / 1000)));
        const fallbackGroupIdx = feedId === 1 ? 1 : feedId === 2 ? 2 : 0;
        const fallbackGroupDefaultMicro =
          fallbackGroupIdx === 1
            ? 95_000_000_000n
            : fallbackGroupIdx === 2
              ? 3_500_000_000n
              : 150_000_000n;
        const fallbackSpotMicro = globalCfg
          ? (globalCfg.groupSpotPriceQ64[fallbackGroupIdx] ?? 0n) >> 64n
          : fallbackGroupDefaultMicro;
        const priceMicroParam = url.searchParams.get("priceMicro");
        const priceMicro =
          priceMicroParam && /^\d+$/.test(priceMicroParam) && BigInt(priceMicroParam) > 0n
            ? BigInt(priceMicroParam)
            : fallbackSpotMicro > 0n
              ? fallbackSpotMicro
              : fallbackGroupDefaultMicro;
        const emaPriceMicroParam = url.searchParams.get("emaPriceMicro");
        const emaPriceMicro =
          emaPriceMicroParam && /^\d+$/.test(emaPriceMicroParam) && BigInt(emaPriceMicroParam) > 0n
            ? BigInt(emaPriceMicroParam)
            : priceMicro;
        const timestampUs = (clockTsS > 0n ? clockTsS : BigInt(Math.floor(Date.now() / 1000))) * 1_000_000n;
        const lazerMsg = buildOfficialLazerMessage(timestampUs, [
          {
            feedId,
            priceMicroUsdc: priceMicro,
            confBps,
            emaPriceMicroUsdc: emaPriceMicro,
          },
        ]);
        const lazerSig = signEd25519WithSeed(
          genesis.lazerSignerKeypair.secretKey.subarray(0, 32),
          lazerMsg
        );
        const edData = buildEd25519IxData(
          [genesis.lazerSignerKeypair.publicKey.toBytes()],
          [lazerSig],
          lazerMsg,
          SELF_INSTRUCTION_INDEX
        );
        return jsonResponse({
          feedId,
          priceMicro: priceMicro.toString(),
          emaPriceMicro: emaPriceMicro.toString(),
          confBps,
          timestampUs: timestampUs.toString(),
          ed25519VerifyIx: {
            programId: ED25519_PROGRAM_ID.toBase58(),
            keys: [],
            dataBase64: Buffer.from(edData).toString("base64"),
          },
        });
      }

      // Stage 3 Local Admin/Crank SVM Execution (`0x83 ObserveAutocallOrBreaker`, `0x90 ClaimTeeBond`)
      if (
        req.method === "POST" &&
        (path === "/api/stage3/action" || path === "/v1/stage3/action")
      ) {
        if (isDevnetSyncMode || effectiveRpcUrl || process.env.SOLANA_RPC_URL?.trim()) {
          return jsonResponse(
            {
              ok: false,
              error: "POST /api/stage3/action is disabled in Devnet/RPC sync mode; sign via wallet",
            },
            403
          );
        }
        let body: {
          kind?: string;
          seriesId?: string | number;
          auctionId?: string | number;
          fundingAprBps?: number;
          action?: number;
          spotPriceMicro?: string | number;
          clnDefaultFlag?: number;
        };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
        }

        let clockSnapshot: { prevSlot: bigint; prevClockTsS: bigint } | null = null;
        const restoreClockSnapshot = () => {
          if (clockSnapshot !== null) {
            arena.setClock(clockSnapshot.prevSlot, clockSnapshot.prevClockTsS);
            clockSnapshot = null;
          }
        };

        try {
          const ixs: ArenaInstruction[] = [];
          let actionLabel = "";
          if (body.kind === "observeAutocallOrBreaker") {
            const seriesId = BigInt(body.seriesId ?? "1");
            const [seriesPk] = deriveStructuredSeriesPda(seriesId);
            const [seriesAuthPk] = deriveSeriesAuthPda(seriesId);
            const [seriesMarginPk] = deriveSeriesMarginPda(seriesId);
            const [seriesVaultPk] = deriveSeriesUsdcVaultPda(seriesId);
            const rawSeries = arena.readAccount(seriesPk.toBytes());
            if (!rawSeries) {
              return jsonResponse({ ok: false, error: `Structured series #${seriesId} not found` }, 404);
            }
            const decoded = decodeStructuredNoteSeries(rawSeries, seriesPk.toBase58());
            // `[Adv P2-2]`: Reject non-active series BEFORE warping the clock or executing 0x02
            if (decoded.status !== 1) {
              return jsonResponse(
                {
                  ok: false,
                  slot: arena.slot(),
                  signature: "",
                  errorCode: 7008,
                  errorMessage: `Structured series #${seriesId} is not active (status=${decoded.status})`,
                },
                400
              );
            }
            const inferredAction =
              decoded.templateKind === 0
                ? 1
                : decoded.templateKind === 7
                  ? 2
                  : decoded.templateKind === 9
                    ? 3
                    : decoded.templateKind === 1 || decoded.templateKind === 2 || decoded.templateKind === 11
                      ? 0
                      : 4;
            const actionByte =
              typeof body.action === "number" && Number.isInteger(body.action) && body.action >= 0 && body.action <= 4
                ? body.action
                : inferredAction;
            const isBasisAction = actionByte === 1;
            const isClnAction = actionByte === 3;
            const isMaturityAction = actionByte === 4;
            const rawGlobal = arena.readAccount(genesis.globalConfigBytes);
            const globalCfg = rawGlobal ? decodeGlobalConfig(rawGlobal) : null;
            const curOracleTsS = Number(globalCfg?.lastOracleSyncTsS ?? 1_700_000_000n);
            const nextClockTsS = Math.max(
              curOracleTsS,
              Math.floor(Date.now() / 1000),
              isBasisAction
                ? decoded.lastFundingCheckTsS + 28_801
                : isMaturityAction && decoded.expiryTsS > 0
                  ? decoded.expiryTsS + 1
                  : decoded.nextObsTsS > 0
                    ? decoded.nextObsTsS + 1
                    : curOracleTsS + 1
            );
            const overrideSpotMicro =
              body.spotPriceMicro !== undefined && BigInt(body.spotPriceMicro) > 0n
                ? BigInt(body.spotPriceMicro)
                : null;

            // `[Adv P2-2]`: Snapshot (slot, SysvarClock.unix_timestamp) BEFORE warping clock
            const prevSlot = BigInt(arena.slot());
            const prevClockRaw = arena.readAccount(SYSVAR_CLOCK_PUBKEY.toBytes());
            const prevClockTsS =
              prevClockRaw && prevClockRaw.byteLength >= 40
                ? new DataView(
                    prevClockRaw.buffer,
                    prevClockRaw.byteOffset,
                    prevClockRaw.byteLength
                  ).getBigInt64(32, true)
                : 0n;
            clockSnapshot = { prevSlot, prevClockTsS };
            arena.setClock(prevSlot + 1n, BigInt(nextClockTsS));

            if (nextClockTsS > curOracleTsS && globalCfg) {
              const groupIdx = Math.max(
                0,
                Math.min(decoded.riskGroupId, Math.max(0, globalCfg.groupSpotPriceQ64.length - 1))
              );
              const solMicro =
                overrideSpotMicro !== null && groupIdx === 0
                  ? overrideSpotMicro
                  : ((globalCfg.groupSpotPriceQ64[0] ?? 0n) >> 64n) || 150_000_000n;
              const btcMicro =
                overrideSpotMicro !== null && groupIdx === 1
                  ? overrideSpotMicro
                  : ((globalCfg.groupSpotPriceQ64[1] ?? 0n) >> 64n) || 95_000_000_000n;
              const ethMicro =
                overrideSpotMicro !== null && groupIdx === 2
                  ? overrideSpotMicro
                  : ((globalCfg.groupSpotPriceQ64[2] ?? 0n) >> 64n) || 3_500_000_000n;
              const syncFeeds: Array<{
                feedId: number;
                priceMicroUsdc: bigint;
                confBps: number;
                emaPriceMicroUsdc: bigint;
              }> = [
                { feedId: 6, priceMicroUsdc: solMicro, confBps: 8, emaPriceMicroUsdc: solMicro },
                { feedId: 1, priceMicroUsdc: btcMicro, confBps: 8, emaPriceMicroUsdc: btcMicro },
                { feedId: 2, priceMicroUsdc: ethMicro, confBps: 8, emaPriceMicroUsdc: ethMicro },
                { feedId: 99, priceMicroUsdc: 640_000n, confBps: 5, emaPriceMicroUsdc: 640_000n },
              ];
              if (
                decoded.pythLazerFeedId > 0 &&
                !syncFeeds.some((f) => f.feedId === decoded.pythLazerFeedId)
              ) {
                const grpSpot = (globalCfg.groupSpotPriceQ64[groupIdx] ?? 0n) >> 64n;
                const strikeMicro = BigInt(decoded.strikePriceMicro);
                const customSpot =
                  overrideSpotMicro ??
                  (grpSpot > 0n ? grpSpot : strikeMicro > 0n ? strikeMicro : 150_000_000n);
                syncFeeds.push({
                  feedId: decoded.pythLazerFeedId,
                  priceMicroUsdc: customSpot,
                  confBps: 8,
                  emaPriceMicroUsdc: customSpot,
                });
              }
              const syncMsg = buildOfficialLazerMessage(BigInt(nextClockTsS) * 1_000_000n, syncFeeds);
              const syncSig = signEd25519WithSeed(
                genesis.lazerSignerKeypair.secretKey.subarray(0, 32),
                syncMsg
              );
              const syncEd = buildEd25519IxData(
                [genesis.lazerSignerKeypair.publicKey.toBytes()],
                [syncSig],
                syncMsg,
                SELF_INSTRUCTION_INDEX
              );
              const syncMkt = genesis.markets.get(1) ?? genesis.markets.values().next().value;
              const syncAccounts: ArenaInstruction["accounts"] = [
                { pubkey: genesis.adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
                { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
                { pubkey: SYSVAR_INSTRUCTIONS_ID.toBytes(), isSigner: false, isWritable: false },
                { pubkey: PYTH_LAZER_STORAGE_ID.toBytes(), isSigner: false, isWritable: false },
                { pubkey: genesis.jitoStakePool.toBytes(), isSigner: false, isWritable: false },
              ];
              if (syncMkt) {
                syncAccounts.push(
                  { pubkey: syncMkt.marketBytes, isSigner: false, isWritable: true },
                  { pubkey: syncMkt.slabBytes, isSigner: false, isWritable: true }
                );
              }
              // Prepend [Ed25519(sync), 0x02] at indices [0, 1] into the SAME atomic execTx as 0x83
              ixs.push(
                { programId: ED25519_PROGRAM_ID.toBytes(), accounts: [], data: syncEd },
                {
                  programId: MERIDIAN_PROGRAM_ID_BYTES,
                  accounts: syncAccounts,
                  data: Uint8Array.of(0x02, syncMkt ? 1 : 0, 0),
                }
              );
            }

            const data = new Uint8Array(17);
            const view = new DataView(data.buffer);
            data[0] = 0x83;
            data[2] = actionByte;

            if (isBasisAction) {
              const fundingAprBps =
                typeof body.fundingAprBps === "number" && Number.isFinite(body.fundingAprBps)
                  ? BigInt(Math.trunc(body.fundingAprBps))
                  : -5_500n;
              data[1] = 0xff;
              view.setBigInt64(9, fundingAprBps, true);
              // `[Adv P1-5]` / `[For P1-3]`: Always append the 5 unwind accounts `[seriesMargin,
              // seriesVault, insuranceVault, clearingProgram, tokenProgram]` for
              // `OBSERVE_ACTION_MBASIS_BREAKER`, and append the 6th `payerAta` whenever
              // `blended_apr_bps = 375 + funding_apr_bps > 0` (i.e. `fundingAprBps > -375n`).
              const accounts = [
                { pubkey: genesis.adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
                { pubkey: seriesPk.toBytes(), isSigner: false, isWritable: true },
                { pubkey: seriesAuthPk.toBytes(), isSigner: false, isWritable: false },
                { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
                { pubkey: seriesMarginPk.toBytes(), isSigner: false, isWritable: true },
                { pubkey: seriesVaultPk.toBytes(), isSigner: false, isWritable: true },
                { pubkey: genesis.insuranceVault.toBytes(), isSigner: false, isWritable: true },
                { pubkey: MERIDIAN_PROGRAM_ID_BYTES, isSigner: false, isWritable: false },
                { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
              ];
              if (fundingAprBps > -375n) {
                accounts.push({
                  pubkey: genesis.adminUsdcAccount.toBytes(),
                  isSigner: false,
                  isWritable: true,
                });
              }
              ixs.push({ programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, accounts, data });
              actionLabel = `Observed basis breaker on series #${seriesId} (${fundingAprBps} bps)`;
            } else if (isClnAction) {
              // 89 B CLN 3-of-5 TEE DCR credit-event attestation (`MERIDIAN_CLN_DCR`)
              const defaultFlag = body.clnDefaultFlag === 0 ? 0 : 1;
              const dcrMsg = new Uint8Array(89);
              dcrMsg.set(new TextEncoder().encode("MERIDIAN_CLN_DCR"), 0);
              dcrMsg.set(MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 16);
              dcrMsg.set(seriesPk.toBytes(), 48);
              new DataView(dcrMsg.buffer).setBigInt64(80, BigInt(nextClockTsS), true);
              dcrMsg[88] = defaultFlag;
              const teeSigners = genesis.teeEnclaveKeypairs.slice(0, 3);
              const dcrEd = buildEd25519IxData(
                teeSigners.map((k) => k.publicKey.toBytes()),
                teeSigners.map((k) => signEd25519WithSeed(k.secretKey.subarray(0, 32), dcrMsg)),
                dcrMsg,
                SELF_INSTRUCTION_INDEX
              );
              const dcrEdIxIdx = ixs.length;
              ixs.push({ programId: ED25519_PROGRAM_ID.toBytes(), accounts: [], data: dcrEd });
              data[1] = dcrEdIxIdx;
              view.setBigInt64(9, BigInt(defaultFlag), true);
              ixs.push({
                programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
                accounts: [
                  { pubkey: genesis.adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
                  { pubkey: seriesPk.toBytes(), isSigner: false, isWritable: true },
                  { pubkey: seriesAuthPk.toBytes(), isSigner: false, isWritable: false },
                  { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
                  { pubkey: PYTH_LAZER_STORAGE_ID.toBytes(), isSigner: false, isWritable: false },
                  { pubkey: SYSVAR_INSTRUCTIONS_ID.toBytes(), isSigner: false, isWritable: false },
                  { pubkey: seriesMarginPk.toBytes(), isSigner: false, isWritable: true },
                  { pubkey: seriesVaultPk.toBytes(), isSigner: false, isWritable: true },
                  { pubkey: genesis.insuranceVault.toBytes(), isSigner: false, isWritable: true },
                  { pubkey: MERIDIAN_PROGRAM_ID_BYTES, isSigner: false, isWritable: false },
                  { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
                ],
                data,
              });
              actionLabel = `Observed CLN DCR credit event on series #${seriesId} (default=${defaultFlag})`;
            } else {
              const groupIdx = Math.max(
                0,
                Math.min(
                  decoded.riskGroupId,
                  Math.max(0, (globalCfg?.groupSpotPriceQ64.length ?? 1) - 1)
                )
              );
              const defaultGroupSpotMicro =
                groupIdx === 1
                  ? 95_000_000_000n
                  : groupIdx === 2
                    ? 3_500_000_000n
                    : 150_000_000n;
              const globalGroupSpotMicro = globalCfg
                ? (globalCfg.groupSpotPriceQ64[groupIdx] ?? 0n) >> 64n
                : 0n;
              const strikeFallbackMicro = BigInt(decoded.strikePriceMicro);
              const spotMicro =
                overrideSpotMicro !== null
                  ? overrideSpotMicro
                  : globalGroupSpotMicro > 0n
                    ? globalGroupSpotMicro
                    : strikeFallbackMicro > 0n
                      ? strikeFallbackMicro
                      : defaultGroupSpotMicro;
              const seriesFeedId =
                decoded.pythLazerFeedId > 0
                  ? decoded.pythLazerFeedId
                  : groupIdx === 1
                    ? 1
                    : groupIdx === 2
                      ? 2
                      : 6;
              const lazerMsg = buildOfficialLazerMessage(BigInt(nextClockTsS) * 1_000_000n, [
                {
                  feedId: seriesFeedId,
                  priceMicroUsdc: spotMicro,
                  confBps: 8,
                  emaPriceMicroUsdc: spotMicro,
                },
              ]);
              const lazerSig = signEd25519WithSeed(
                genesis.lazerSignerKeypair.secretKey.subarray(0, 32),
                lazerMsg
              );
              const edData = buildEd25519IxData(
                [genesis.lazerSignerKeypair.publicKey.toBytes()],
                [lazerSig],
                lazerMsg,
                SELF_INSTRUCTION_INDEX
              );
              const lazerEdIxIdx = ixs.length;
              ixs.push({ programId: ED25519_PROGRAM_ID.toBytes(), accounts: [], data: edData });
              data[1] = lazerEdIxIdx;
              ixs.push({
                programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
                accounts: [
                  { pubkey: genesis.adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
                  { pubkey: seriesPk.toBytes(), isSigner: false, isWritable: true },
                  { pubkey: seriesAuthPk.toBytes(), isSigner: false, isWritable: false },
                  { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
                  { pubkey: PYTH_LAZER_STORAGE_ID.toBytes(), isSigner: false, isWritable: false },
                  { pubkey: SYSVAR_INSTRUCTIONS_ID.toBytes(), isSigner: false, isWritable: false },
                  { pubkey: seriesMarginPk.toBytes(), isSigner: false, isWritable: true },
                  { pubkey: seriesVaultPk.toBytes(), isSigner: false, isWritable: true },
                  { pubkey: genesis.insuranceVault.toBytes(), isSigner: false, isWritable: true },
                  { pubkey: MERIDIAN_PROGRAM_ID_BYTES, isSigner: false, isWritable: false },
                  { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
                ],
                data,
              });
              actionLabel =
                actionByte === 2
                  ? `Observed Shark-Fin knock-out on series #${seriesId}`
                  : actionByte === 4
                    ? `Observed maturity settlement on series #${seriesId}`
                    : `Observed autocall on series #${seriesId}`;
            }
          } else if (body.kind === "claimTeeBond") {
            const auctionId = BigInt(body.auctionId ?? "1");
            const [auctionPk] = deriveFairGenesisPda(auctionId);
            const [auctionAuthPk] = deriveAuctionAuthPda(auctionId);
            const [usdcVaultPk] = deriveGenesisUsdcVaultPda(auctionId);
            const [derivedTokenVaultPk] = deriveGenesisTokenVaultPda(auctionId);
            const accounts: ArenaInstruction["accounts"] = [
              { pubkey: genesis.adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
              { pubkey: genesis.adminUsdcAccount.toBytes(), isSigner: false, isWritable: true },
              { pubkey: auctionPk.toBytes(), isSigner: false, isWritable: true },
              { pubkey: auctionAuthPk.toBytes(), isSigner: false, isWritable: false },
              { pubkey: usdcVaultPk.toBytes(), isSigner: false, isWritable: true },
              { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
            ];
            const rawAuction = arena.readAccount(auctionPk.toBytes());
            if (rawAuction) {
              const auction = decodeFairGenesisAuction(rawAuction, auctionPk.toBase58());
              // `[Adv P2-2]`: On aborted auctions (`GENESIS_PHASE_ABORTED === 5`), append
              // `[tokenVault, creatorTokenAta, globalConfig, insuranceVault]` so the creator
              // reclaims unsold token supply and protocol sweeps aborted POL USDC to insurance_vault.
              if (auction.phase === 5) {
                const isCreator =
                  auction.creator === genesis.adminKeypair.publicKey.toBase58();
                const hasReclaimableSupply =
                  isCreator &&
                  BigInt(auction.totalSupplyLots) > 0n &&
                  BigInt(auction.allocatedSupplyLots) === 0n;
                if (hasReclaimableSupply) {
                  const tokenVaultPk =
                    auction.tokenVault && auction.tokenVault !== SYSTEM_PROGRAM_ID.toBase58()
                      ? new PublicKey(auction.tokenVault)
                      : derivedTokenVaultPk;
                  const rawTokenVault = arena.readAccount(tokenVaultPk.toBytes());
                  const tokenMintBytes =
                    rawTokenVault && rawTokenVault.byteLength >= 32
                      ? rawTokenVault.subarray(0, 32)
                      : parsePubkeyBytes(auction.targetMintOrMarket);
                  const creatorPk = new PublicKey(auction.creator);
                  const tokenMintPk = new PublicKey(tokenMintBytes);
                  const [userTokenPda] = deriveUserTokenPda(creatorPk, tokenMintPk);
                  const [stdAta] = deriveAssociatedTokenAddress(creatorPk, tokenMintPk);
                  const creatorTokenAtaBytes = arena.hasAccount(userTokenPda.toBytes())
                    ? userTokenPda.toBytes()
                    : arena.hasAccount(stdAta.toBytes())
                      ? stdAta.toBytes()
                      : userTokenPda.toBytes();
                  if (!arena.hasAccount(creatorTokenAtaBytes)) {
                    arena.upsertSplToken(
                      creatorTokenAtaBytes,
                      tokenMintBytes,
                      creatorPk.toBytes(),
                      0n,
                      true
                    );
                  }
                  accounts.push(
                    { pubkey: tokenVaultPk.toBytes(), isSigner: false, isWritable: true },
                    { pubkey: creatorTokenAtaBytes, isSigner: false, isWritable: true }
                  );
                }
                accounts.push(
                  { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
                  { pubkey: genesis.insuranceVault.toBytes(), isSigner: false, isWritable: true }
                );
              }
            }
            ixs.push({
              programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
              accounts,
              data: Uint8Array.of(0x90),
            });
            actionLabel = `Claimed TEE bond on auction #${auctionId}`;
          } else {
            return jsonResponse(
              { ok: false, error: `Unsupported server Stage 3 crank action: ${String(body.kind ?? "")}` },
              400
            );
          }

          const execRes = arena.execTx(ixs);
          if (!execRes.ok) {
            restoreClockSnapshot();
            return jsonResponse(
              {
                ok: false,
                slot: arena.slot(),
                signature: "",
                errorCode: execRes.code,
                errorMessage: execRes.error,
              },
              400
            );
          }

          const conservation = computeEffectiveConservation();
          const sigHash = createHash("sha256")
            .update(`MERIDIAN_STAGE3_SLOT_${execRes.slot}_${Date.now()}`)
            .digest();
          const signature = pubkeyToBase58(sigHash) + pubkeyToBase58(sigHash).slice(0, 20);
          server.publish(
            "structured",
            JSON.stringify({
              type: "structured",
              topic: "structured",
              slot: execRes.slot,
              data: buildStructuredSeriesSnapshot(arena),
            })
          );
          server.publish(
            "genesis",
            JSON.stringify({
              type: "genesis",
              topic: "genesis",
              slot: execRes.slot,
              data: buildFairGenesisSnapshot(arena),
            })
          );
          return jsonResponse({
            ok: true,
            slot: execRes.slot,
            signature,
            conservationDriftMicro: conservation.driftMicroUsdc.toString(),
            vaultConservationOk: conservation.conservationOk,
            summary: actionLabel,
          });
        } catch (err) {
          restoreClockSnapshot();
          return jsonResponse(
            {
              ok: false,
              slot: arena.slot(),
              signature: "",
              errorMessage: err instanceof Error ? err.message : String(err),
            },
            400
          );
        }
      }

      return jsonResponse({ error: "Not found" }, 404);
    },

    websocket: {
      open(ws: ServerWebSocket<WsClientData>) {
        ws.send(
          JSON.stringify({
            type: "pong",
            slot: arena.slot(),
            data: { status: "connected", markets: Array.from(genesis.markets.keys()) },
          })
        );
      },
      message(ws: ServerWebSocket<WsClientData>, message: string | Buffer) {
        try {
          const parsed = JSON.parse(String(message)) as {
            op?: "subscribe" | "unsubscribe" | "ping";
            topics?: string[];
            ts?: number;
          };
          if (parsed.op === "ping") {
            ws.send(JSON.stringify({ type: "pong", slot: arena.slot(), data: { ts: parsed.ts ?? Date.now() } }));
            return;
          }
          if (parsed.op === "subscribe" && Array.isArray(parsed.topics)) {
            const conservation = computeEffectiveConservation();
            for (const topic of parsed.topics) {
              const isNewTopic = !ws.data.topics.has(topic);
              ws.data.topics.add(topic);
              ws.subscribe(topic);
              if (isNewTopic && topic.startsWith("margin:")) {
                const target = topic.slice(7);
                subscribedMarginTopics.set(target, (subscribedMarginTopics.get(target) ?? 0) + 1);
              }

              if (topic === "markets") {
                const allMarkets = buildAllMarketsDtos(conservation.conservationOk);
                ws.send(JSON.stringify({ type: "markets", topic: "markets", slot: conservation.slot, data: allMarkets }));
              } else if (topic === "activity") {
                ws.send(
                  JSON.stringify({
                    type: "activity",
                    topic: "activity",
                    slot: conservation.slot,
                    data: activityLog.slice(-30).reverse(),
                  })
                );
              } else if (topic === "tranches") {
                ws.send(
                  JSON.stringify({
                    type: "tranches",
                    topic: "tranches",
                    slot: conservation.slot,
                    data: buildTranchesSnapshot(arena),
                  })
                );
              } else if (topic === "structured") {
                ws.send(
                  JSON.stringify({
                    type: "structured",
                    topic: "structured",
                    slot: conservation.slot,
                    data: buildStructuredSeriesSnapshot(arena),
                  })
                );
              } else if (topic === "genesis") {
                ws.send(
                  JSON.stringify({
                    type: "genesis",
                    topic: "genesis",
                    slot: conservation.slot,
                    data: buildFairGenesisSnapshot(arena),
                  })
                );
              } else if (topic.startsWith("book:")) {
                const mktId = Number(topic.slice(5));
                const meta = genesis.markets.get(mktId);
                if (meta) {
                  const snap = buildUnifiedBookSnapshot(arena, meta, makerIndex, conservation, 50, "snapshot", false, activeProgramId);
                  if (snap) {
                    ws.send(
                      JSON.stringify({
                        type: "book",
                        topic,
                        slot: conservation.slot,
                        data: applyLiveSpotOverlayToBook(snap.book, meta),
                      })
                    );
                  }
                }
              } else if (topic.startsWith("cone:")) {
                const mktId = Number(topic.slice(5));
                const meta = genesis.markets.get(mktId);
                if (meta) {
                  const cone = buildProbabilityCone(arena, meta, conservation.slot, 24);
                  if (cone) {
                    ws.send(JSON.stringify({ type: "cone", topic, slot: conservation.slot, data: cone }));
                  }
                }
              } else if (topic.startsWith("dcr:")) {
                const mktId = Number(topic.slice(4));
                const meta = genesis.markets.get(mktId);
                if (meta) {
                  const dcr = buildDcrExplorer(arena, genesis, meta);
                  if (dcr) {
                    ws.send(JSON.stringify({ type: "dcr", topic, slot: conservation.slot, data: dcr }));
                  }
                }
              } else if (topic.startsWith("margin:")) {
                const target = topic.slice(7);
                const pkBytes = resolveMarginPubkeyBytes(arena, target, undefined, activeProgramId);
                if (pkBytes) {
                  const tel = buildSpanTelemetry(arena, genesis.globalConfigBytes, pkBytes, conservation.slot);
                  if (tel) {
                    const initPayload = buildWsMarginPayload(tel);
                    lastSentHashByMargin.set(tel.marginPubkey, computeWsMarginCanonicalHash(initPayload));
                    ws.send(
                      JSON.stringify({
                        type: "margin",
                        topic,
                        slot: conservation.slot,
                        data: initPayload,
                      })
                    );
                  }
                }
              }
            }
          } else if (parsed.op === "unsubscribe" && Array.isArray(parsed.topics)) {
            for (const topic of parsed.topics) {
              const removed = ws.data.topics.delete(topic);
              ws.unsubscribe(topic);
              if (removed && topic.startsWith("margin:")) {
                const target = topic.slice(7);
                const nextCount = (subscribedMarginTopics.get(target) ?? 0) - 1;
                if (nextCount <= 0) {
                  subscribedMarginTopics.delete(target);
                } else {
                  subscribedMarginTopics.set(target, nextCount);
                }
              }
            }
          }
        } catch {
          // ignore malformed WS client message
        }
      },
      close(ws: ServerWebSocket<WsClientData>) {
        for (const t of ws.data.topics) {
          ws.unsubscribe(t);
          if (t.startsWith("margin:")) {
            const target = t.slice(7);
            const nextCount = (subscribedMarginTopics.get(target) ?? 0) - 1;
            if (nextCount <= 0) {
              subscribedMarginTopics.delete(target);
            } else {
              subscribedMarginTopics.set(target, nextCount);
            }
          }
        }
        ws.data.topics.clear();
      },
    },
  });

  function flushMarginBroadcast(pkStr: string): void {
    pendingMarginTimers.delete(pkStr);
    if (serverStopped) return;
    let pkBytes: Uint8Array;
    try {
      pkBytes = parsePubkeyBytes(pkStr);
    } catch {
      return;
    }
    const curSlot = arena.slot();
    const tel = buildSpanTelemetry(arena, genesis.globalConfigBytes, pkBytes, curSlot);
    if (!tel) return;
    const payload = buildWsMarginPayload(tel);
    // Diff-gate on semantic state (excluding monotonic `slot`) via Bun.hash
    const nextHash = computeWsMarginCanonicalHash(payload);
    if (lastSentHashByMargin.get(pkStr) === nextHash) {
      return;
    }
    lastSentHashByMargin.set(pkStr, nextHash);
    lastSentTimeByMargin.set(pkStr, Date.now());

    server.publish(
      `margin:${pkStr}`,
      JSON.stringify({ type: "margin", topic: `margin:${pkStr}`, slot: curSlot, data: payload })
    );
    if (tel.decodedMargin.subaccountId === 0 && tel.owner !== pkStr) {
      server.publish(
        `margin:${tel.owner}`,
        JSON.stringify({ type: "margin", topic: `margin:${tel.owner}`, slot: curSlot, data: payload })
      );
    }
  }

  function scheduleMarginBroadcast(pkStr: string): void {
    if (serverStopped) return;
    const now = Date.now();
    const lastSent = lastSentTimeByMargin.get(pkStr) ?? 0;
    const elapsed = now - lastSent;
    if (elapsed >= MARGIN_WS_MIN_INTERVAL_MS && !pendingMarginTimers.has(pkStr)) {
      flushMarginBroadcast(pkStr);
      return;
    }
    if (pendingMarginTimers.has(pkStr)) {
      return;
    }
    const delayMs = Math.max(1, MARGIN_WS_MIN_INTERVAL_MS - elapsed);
    const timer = setTimeout(() => {
      flushMarginBroadcast(pkStr);
    }, delayMs);
    pendingMarginTimers.set(pkStr, timer);
  }

  // Shared real-time historical candle fetcher for ALL 3,285+ Pyth Lazer feeds:
  // Pyth Benchmarks -> Gate.io live 5m OHLCV -> Yahoo Finance 5m OHLCV -> CoinGecko OHLC
  const fetchLiveHistoricalSpotBars = async (
    feedId: number,
    fromS: number,
    toS: number,
    clipBeforeLiveSeam: boolean
  ): Promise<CandleTickDto[]> => {
    const pythBase = (opts?.pythBenchmarksBaseUrl ?? "https://benchmarks.pyth.network").replace(/\/+$/, "");
    const sources = await resolveDynamicFeedCandleSources(feedId);
    const benchSym = sources.benchmarksSymbol;

    // 1. Try Pyth Benchmarks TradingView shim first
    if (benchSym) {
      try {
        const resp = await fetch(
          `${pythBase}/v1/shims/tradingview/history?symbol=${encodeURIComponent(benchSym)}&resolution=1&from=${fromS}&to=${toS}`,
          { signal: AbortSignal.timeout(3_500) }
        );
        if (resp.ok) {
          const data = (await resp.json()) as PythTvHistoryResponse;
          if (
            data.s === "ok" &&
            Array.isArray(data.t) &&
            Array.isArray(data.o) &&
            Array.isArray(data.h) &&
            Array.isArray(data.l) &&
            Array.isArray(data.c)
          ) {
            const bars: CandleTickDto[] = [];
            const n = Math.min(data.t.length, data.o.length, data.h.length, data.l.length, data.c.length);
            for (let i = 0; i < n; i += 1) {
              const tsMs = data.t[i]! * 1_000;
              if (clipBeforeLiveSeam && tsMs >= liveSeamTsMs) continue;
              const o = data.o[i]!;
              const h = data.h[i]!;
              const l = data.l[i]!;
              const c = data.c[i]!;
              if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;
              bars.push({
                tsMs,
                slot: 0,
                open: o,
                high: h,
                low: l,
                close: c,
                volumeLots: Array.isArray(data.v) && Number.isFinite(data.v[i]) ? Math.max(0, data.v[i]!) : 0,
                source: "pyth-benchmarks",
              });
            }
            if (bars.length >= 5) return bars;
          }
        }
      } catch {
        // Fall through to Gate.io / Yahoo Finance candlesticks
      }
    }

    // 2. Gate.io real-time 5m OHLCV candlesticks (288 bars = full 24h for crypto pairs)
    if (sources.gatePair) {
      try {
        const resp = await fetch(
          `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${encodeURIComponent(sources.gatePair)}&interval=5m&limit=288`,
          { signal: AbortSignal.timeout(4_500), headers: { accept: "application/json" } }
        );
        if (resp.ok) {
          const rows = (await resp.json()) as string[][];
          if (Array.isArray(rows) && rows.length >= 5) {
            const bars: CandleTickDto[] = [];
            for (const row of rows) {
              if (!Array.isArray(row) || row.length < 6) continue;
              const tsMs = Number(row[0]) * 1_000;
              if (!Number.isFinite(tsMs) || (clipBeforeLiveSeam && tsMs >= liveSeamTsMs)) continue;
              const c = Number(row[2]);
              const h = Number(row[3]);
              const l = Number(row[4]);
              const o = Number(row[5]);
              const vol = Number(row[6] ?? row[1] ?? 0);
              if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;
              bars.push({
                tsMs,
                slot: 0,
                open: o,
                high: h,
                low: l,
                close: c,
                volumeLots: Number.isFinite(vol) ? Math.max(0, vol) : 0,
                source: "pyth-benchmarks",
              });
            }
            if (bars.length >= 5) return bars;
          }
        }
      } catch {
        // Fall through to Yahoo Finance / CoinGecko
      }
    }

    // 3. Yahoo Finance 5m OHLCV (all 2,045 equities/ETFs, 250 metals/commodities, 318 FX pairs, Treasury yields & LSTs)
    if (sources.yahooSymbol) {
      const yahooBars = await fetchYahooHistoricalCandles(sources.yahooSymbol, "5m");
      const filtered = clipBeforeLiveSeam ? yahooBars.filter((b) => b.tsMs < liveSeamTsMs) : yahooBars;
      if (filtered.length >= 5) return filtered;
    }

    // 4. CoinGecko 24h OHLC fallback
    if (sources.coingeckoId) {
      try {
        const resp = await fetch(
          `https://api.coingecko.com/api/v3/coins/${encodeURIComponent(sources.coingeckoId)}/ohlc?vs_currency=usd&days=1`,
          { signal: AbortSignal.timeout(4_500), headers: { accept: "application/json" } }
        );
        if (resp.ok) {
          const rows = (await resp.json()) as number[][];
          if (Array.isArray(rows) && rows.length >= 5) {
            const bars: CandleTickDto[] = [];
            for (const row of rows) {
              if (!Array.isArray(row) || row.length < 5) continue;
              const tsMs = Number(row[0]);
              if (!Number.isFinite(tsMs) || (clipBeforeLiveSeam && tsMs >= liveSeamTsMs)) continue;
              const o = Number(row[1]);
              const h = Number(row[2]);
              const l = Number(row[3]);
              const c = Number(row[4]);
              if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;
              bars.push({
                tsMs,
                slot: 0,
                open: o,
                high: h,
                low: l,
                close: c,
                volumeLots: 0,
                source: "pyth-benchmarks",
              });
            }
            if (bars.length >= 5) return bars;
          }
        }
      } catch {
        // Non-fatal
      }
    }
    return [];
  };

  // Async non-blocking historical candle backfill (`#134` / `#136` / V6.2 Live Spot + ALL 3,285+ Pyth Lazer feeds):
  // Runs in `richDemo` OR live Devnet Sync Mode (when `MERIDIAN_OFFLINE !== "1"`).
  const backfilledMarkets = new Set<number>();
  const backfillMarketFromPythBenchmarks = (
    marketId: number,
    dm: ReturnType<typeof decodeMarketState>
  ): void => {
    if (process.env.MERIDIAN_OFFLINE === "1" || serverStopped || backfilledMarkets.has(marketId)) {
      return;
    }
    if (!Number.isInteger(dm.pythLazerFeedId) || dm.pythLazerFeedId <= 0) {
      return;
    }
    backfilledMarkets.add(marketId);
    void (async () => {
      try {
        const nowS = Math.floor(Date.now() / 1_000);
        const fromS = nowS - 24 * 3_600;
        const spotBars = await fetchLiveHistoricalSpotBars(dm.pythLazerFeedId, fromS, nowS, false);
        if (spotBars.length < 5 || serverStopped) return;
        let finalBars: CandleTickDto[] = spotBars;
        if (dm.instrumentKind === INSTRUMENT_BINARY_OUTCOME && dm.parametricStrikeQ64 > 0n) {
          const strikeUsd = Number(dm.parametricStrikeQ64 >> 64n) / 1_000_000;
          const expiryS = Number(dm.expiryTsS) > nowS ? Number(dm.expiryTsS) : nowS + 86_400;
          const sigma = dm.orSigmaBps > 0 ? dm.orSigmaBps / 10_000 : 0.8;
          const spotToProb = (spotUsd: number, tsMs: number): number => {
            const tauS = Math.max(3_600, expiryS - Math.floor(tsMs / 1_000));
            const tauYears = tauS / 31_536_000;
            const z = Math.log(Math.max(1e-6, spotUsd) / Math.max(1e-6, strikeUsd)) / (sigma * Math.sqrt(tauYears));
            const p = normalCdf(z);
            return Number(Math.min(0.99, Math.max(0.01, dm.comparisonOp === 1 || dm.comparisonOp === 3 ? 1 - p : p)).toFixed(6));
          };
          finalBars = spotBars.map((b) => {
            const po = spotToProb(b.open, b.tsMs);
            const ph = spotToProb(b.high, b.tsMs);
            const pl = spotToProb(b.low, b.tsMs);
            const pc = spotToProb(b.close, b.tsMs);
            return {
              ...b,
              open: po,
              high: Math.max(po, ph, pl, pc),
              low: Math.min(po, ph, pl, pc),
              close: pc,
            };
          });
        }
        const existing = candlesByMarket.get(marketId) ?? [];
        const liveOnly = existing.filter((b) => b.source === "meridian-svm");
        const maxHist = Math.max(0, MAX_CANDLES_PER_MARKET - liveOnly.length);
        candlesByMarket.set(marketId, [...finalBars.slice(-maxHist), ...liveOnly]);
        refreshMarketSeriesStats(marketId, "pyth-benchmarks");
        const cons = computeEffectiveConservation();
        const allMarkets = buildAllMarketsDtos(cons.conservationOk);
        server.publish(
          "markets",
          JSON.stringify({ type: "markets", topic: "markets", slot: cons.slot, data: allMarkets })
        );
      } catch {
        // Non-fatal historical backfill failure
      }
    })();
  };

  const runPythBenchmarksBackfill = (): void => {
    if (process.env.MERIDIAN_OFFLINE === "1" || devnetState.pythBackfillStarted || serverStopped) {
      return;
    }
    devnetState.pythBackfillStarted = true;

    const stitchHistoricalBars = (marketId: number, historical: CandleTickDto[]): void => {
      if (serverStopped || historical.length === 0) return;
      const existing = candlesByMarket.get(marketId) ?? [];
      const liveOnly = existing.filter((b) => b.source === "meridian-svm" && b.tsMs >= liveSeamTsMs);
      const maxHist = Math.max(0, MAX_CANDLES_PER_MARKET - liveOnly.length);
      const merged = [...historical.slice(-maxHist), ...liveOnly];
      candlesByMarket.set(marketId, merged);
      refreshMarketSeriesStats(marketId, "pyth-benchmarks");
    };

    void (async () => {
      const toS = Math.floor(liveSeamTsMs / 1_000);
      const fromS = toS - 24 * 3_600; // 24 hours of live historical bars -> real 24h % change!
      const [solBars, btcBars, ethBars] = await Promise.all([
        fetchLiveHistoricalSpotBars(6, fromS, toS, true),
        fetchLiveHistoricalSpotBars(1, fromS, toS, true),
        fetchLiveHistoricalSpotBars(2, fromS, toS, true),
      ]);
      if (serverStopped) return;

      if (solBars.length >= 20) {
        stitchHistoricalBars(1, solBars);

        // Derive historical #3 SOL >= K_sol binary probability candles via OR-pm-AMM normalCdf (0..1 units!)
        const m3Meta = genesis.markets.get(3);
        if (m3Meta) {
          const rawM3 = arena.readAccount(m3Meta.marketBytes);
          const dm3 = rawM3 && rawM3.byteLength >= MARKET_STATE_SIZE ? decodeMarketState(rawM3) : null;
          const strikeUsd = dm3 && dm3.parametricStrikeQ64 > 0n
            ? Number(dm3.parametricStrikeQ64 >> 64n) / 1_000_000
            : genesis.dynamicSolStrikeUsd;
          const expiryS = dm3 && Number(dm3.expiryTsS) > toS ? Number(dm3.expiryTsS) : toS + 85 * 86_400;
          const sigma = dm3 && dm3.orSigmaBps > 0 ? dm3.orSigmaBps / 10_000 : 0.8;
          const spotToProb = (spotUsd: number, tsMs: number): number => {
            const tauS = Math.max(3_600, expiryS - Math.floor(tsMs / 1_000));
            const tauYears = tauS / 31_536_000;
            const z = Math.log(Math.max(1e-6, spotUsd) / Math.max(1e-6, strikeUsd)) / (sigma * Math.sqrt(tauYears));
            return Number(Math.min(0.99, Math.max(0.01, normalCdf(z))).toFixed(6));
          };
          const binaryBars: CandleTickDto[] = solBars.map((b) => {
            const po = spotToProb(b.open, b.tsMs);
            const ph = spotToProb(b.high, b.tsMs);
            const pl = spotToProb(b.low, b.tsMs);
            const pc = spotToProb(b.close, b.tsMs);
            return {
              tsMs: b.tsMs,
              slot: 0,
              open: po,
              high: Math.max(po, ph, pl, pc),
              low: Math.min(po, ph, pl, pc),
              close: pc,
              volumeLots: b.volumeLots,
              source: "pyth-benchmarks",
            };
          });
          stitchHistoricalBars(3, binaryBars);
        }

        // Derive historical #10 SOL * P(FOMC) candles
        const m4Meta = genesis.markets.get(4);
        if (m4Meta && genesis.markets.has(10)) {
          const rawM4 = arena.readAccount(m4Meta.marketBytes);
          const pFomc =
            rawM4 && rawM4.byteLength >= MARKET_STATE_SIZE
              ? Number((decodeMarketState(rawM4).markPriceQ64 * 10_000n) >> 64n) / 10_000
              : 0.64;
          const pwBars: CandleTickDto[] = solBars.map((b) => ({
            tsMs: b.tsMs,
            slot: 0,
            open: Number((b.open * pFomc).toFixed(4)),
            high: Number((b.high * pFomc).toFixed(4)),
            low: Number((b.low * pFomc).toFixed(4)),
            close: Number((b.close * pFomc).toFixed(4)),
            volumeLots: b.volumeLots,
            source: "pyth-benchmarks",
          }));
          stitchHistoricalBars(10, pwBars);
        }
      }

      let anyStitched = false;
      if (solBars.length >= 20) {
        anyStitched = true;
      }

      if (btcBars.length >= 20) {
        stitchHistoricalBars(2, btcBars);
        anyStitched = true;
      }

      if (solBars.length >= 20 && ethBars.length >= 20 && (genesis.markets.has(9) || genesis.markets.has(25))) {
        const ethByTs = new Map<number, CandleTickDto>();
        for (const eb of ethBars) ethByTs.set(eb.tsMs, eb);
        const ratioBars: CandleTickDto[] = [];
        for (const sb of solBars) {
          const eb = ethByTs.get(sb.tsMs);
          if (!eb || eb.close <= 0 || eb.open <= 0) continue;
          const o = (sb.open / eb.open) * 1_000;
          const c = (sb.close / eb.close) * 1_000;
          const h = Math.max(o, c, (sb.high / Math.max(1e-6, eb.low)) * 1_000);
          const l = Math.min(o, c, (sb.low / Math.max(1e-6, eb.high)) * 1_000);
          ratioBars.push({
            tsMs: sb.tsMs,
            slot: 0,
            open: Number(o.toFixed(4)),
            high: Number(h.toFixed(4)),
            low: Number(l.toFixed(4)),
            close: Number(c.toFixed(4)),
            volumeLots: sb.volumeLots,
            source: "pyth-benchmarks",
          });
        }
        if (ratioBars.length >= 20) {
          if (genesis.markets.has(9)) stitchHistoricalBars(9, ratioBars);
          if (genesis.markets.has(25)) stitchHistoricalBars(25, ratioBars);
          anyStitched = true;
        }
      }

      if (anyStitched && !serverStopped) {
        const cons = computeEffectiveConservation();
        const allMarkets = buildAllMarketsDtos(cons.conservationOk);
        server.publish(
          "markets",
          JSON.stringify({ type: "markets", topic: "markets", slot: cons.slot, data: allMarkets })
        );
      }
    })();
  };

  if (richDemo && !isDevnetSyncMode) {
    runPythBenchmarksBackfill();
  }

  // Live Solana Devnet RPC Sync Mode (`bootstrapSnapshot()` + `programSubscribe` + periodic slot/vault polling)
  let rpcSync: SolanaProgramSync | null = null;
  let readyPromise: Promise<void> | undefined;
  if (isDevnetSyncMode && effectiveRpcUrl) {
    const handleDevnetAccountUpdate = (pkStr: string, rawData: Uint8Array, isBootstrap = false): void => {
      if (serverStopped || rawData.byteLength < 8) return;
      const disc = new DataView(rawData.buffer, rawData.byteOffset, 8).getBigUint64(0, true);
      const curSlot = arena.slot();

      if (disc === DISC_GLOBAL_CONFIG && rawData.byteLength >= GLOBAL_CONFIG_SIZE) {
        try {
          const g = decodeGlobalConfig(rawData);
          devnetState.adminPubkey = g.adminAuthority;
          devnetState.pythLazerStorage = g.pythLazerStorage;
          devnetState.jitoRateAccount = g.jitoStakePool;
          devnetState.teeEnclavePubkeys = g.teeEnclaveSigners;
          genesis.usdcMint = new PublicKey(g.usdcMint);
          genesis.jitosolMint = new PublicKey(g.jitosolMint);
          genesis.jitoStakePool = new PublicKey(g.jitoStakePool);
          genesis.insuranceVault = new PublicKey(g.insuranceVault);
          if (g.lastOracleSyncTsS > 0n) {
            sessionTracker.observeJitoRate(g.lastOracleSyncTsS, g.jitosolExchangeRateQ64);
          }
          if (!isBootstrap) {
            server.publish(
              "oracle:lazer",
              JSON.stringify({
                type: "oracle",
                topic: "oracle:lazer",
                slot: curSlot,
                data: {
                  slot: curSlot,
                  lastOracleSyncTsS: Number(g.lastOracleSyncTsS),
                  jitosolExchangeRateQ64: g.jitosolExchangeRateQ64.toString(),
                  groupSpotPriceQ64: g.groupSpotPriceQ64.map((x) => x.toString()),
                  groupImpliedVolBps: g.groupImpliedVolBps,
                },
              })
            );
            for (const target of subscribedMarginTopics.keys()) {
              const pkBytes = resolveMarginPubkeyBytes(arena, target, undefined, activeProgramId);
              if (pkBytes) scheduleMarginBroadcast(pubkeyToBase58(pkBytes));
            }
          }
        } catch {
          // ignore malformed GlobalConfig
        }
        return;
      }

      // Check LazerStorage (32 B PDA holding trusted Ed25519 signer pubkey)
      if (pkStr === devnetState.pythLazerStorage && rawData.byteLength >= 32) {
        try {
          devnetState.lazerSignerPubkey = pubkeyToBase58(rawData.subarray(0, 32));
        } catch {
          // ignore
        }
        return;
      }

      if (disc === DISC_MARKET_STATE && rawData.byteLength >= MARKET_STATE_SIZE) {
        try {
          const dm = decodeMarketState(rawData);
          const pkBytes = parsePubkeyBytes(pkStr);
          const isNew = !genesis.markets.has(dm.marketId);
          const meta = buildDevnetMarketMeta(
            dm,
            pkBytes,
            activeProgramId,
            devnetManifest,
            genesis.markets,
            metadataStore
          );
          genesis.markets.set(dm.marketId, meta);
          if (isNew && dm.marketId >= 0x8000 && !isBootstrap) {
            backfillMarketFromPythBenchmarks(dm.marketId, dm);
          }
          sessionTracker.observeMarket(arena, dm, Date.now());
          const priceVal = extractNormalizedCandlePrice(dm);
          if (!tradesByMarket.has(dm.marketId)) {
            tradesByMarket.set(dm.marketId, []);
          }
          if (!candlesByMarket.has(dm.marketId)) {
            candlesByMarket.set(
              dm.marketId,
              priceVal > 0
                ? [
                    {
                      tsMs: Date.now(),
                      slot: curSlot,
                      open: priceVal,
                      high: priceVal,
                      low: priceVal,
                      close: priceVal,
                      volumeLots: 0,
                      source: "meridian-svm",
                    },
                  ]
                : []
            );
            refreshMarketSeriesStats(dm.marketId, "pyth-hermes");
          } else if (!isBootstrap && priceVal > 0) {
            recordCandle(dm.marketId, curSlot, priceVal, 0, "meridian-svm");
          }

          if (!isBootstrap) {
            const conservation = computeEffectiveConservation();
            const snap = buildUnifiedBookSnapshot(arena, meta, makerIndex, conservation, 50, "delta", false, activeProgramId);
            if (snap) {
              server.publish(
                `book:${meta.marketId}`,
                JSON.stringify({
                  type: "book",
                  topic: `book:${meta.marketId}`,
                  slot: conservation.slot,
                  data: applyLiveSpotOverlayToBook(snap.book, meta),
                })
              );
            }
            if (meta.instrumentKind === 1) {
              const cone = buildProbabilityCone(arena, meta, conservation.slot, 24);
              if (cone) {
                server.publish(
                  `cone:${meta.marketId}`,
                  JSON.stringify({ type: "cone", topic: `cone:${meta.marketId}`, slot: conservation.slot, data: cone })
                );
              }
              const dcr = buildDcrExplorer(arena, genesis, meta);
              if (dcr) {
                server.publish(
                  `dcr:${meta.marketId}`,
                  JSON.stringify({ type: "dcr", topic: `dcr:${meta.marketId}`, slot: conservation.slot, data: dcr })
                );
              }
            }
            const allMarkets = buildAllMarketsDtos(conservation.conservationOk);
            server.publish(
              "markets",
              JSON.stringify({ type: "markets", topic: "markets", slot: conservation.slot, data: allMarkets })
            );
            const actEvt: ActivityEventDto = {
              seq: activitySeq++,
              tsMs: Date.now(),
              slot: conservation.slot,
              marketId: meta.marketId,
              marketSymbol: meta.symbol,
              opcodeHex: isNew ? "0x01" : "0x02",
              actionName: isNew ? "DevnetMarketDiscovered" : "DevnetMarketUpdate",
              signerRole: "keeper",
              summary: `Live Devnet state update on ${meta.symbol} (slot ${conservation.slot})`,
              cuEstimate: 22_000,
              driftMicroUsdc: conservation.driftMicroUsdc.toString(),
            };
            activityLog.push(actEvt);
            if (activityLog.length > MAX_ACTIVITY_EVENTS) activityLog.shift();
            server.publish(
              "activity",
              JSON.stringify({ type: "activity", topic: "activity", slot: conservation.slot, data: actEvt })
            );
          }
        } catch {
          // ignore malformed MarketState
        }
        return;
      }

      if (
        (disc === DISC_ORDERBOOK_SLAB && rawData.byteLength >= ORDERBOOK_SLAB_SIZE) ||
        (disc === DISC_COMPACT_SLAB && rawData.byteLength >= COMPACT_SLAB_SIZE)
      ) {
        if (!isBootstrap) {
          const conservation = computeEffectiveConservation();
          for (const meta of genesis.markets.values()) {
            if (meta.slabPubkey.toBase58() === pkStr) {
              const snap = buildUnifiedBookSnapshot(arena, meta, makerIndex, conservation, 50, "delta", false, activeProgramId);
              if (snap) {
                server.publish(
                  `book:${meta.marketId}`,
                  JSON.stringify({
                    type: "book",
                    topic: `book:${meta.marketId}`,
                    slot: conservation.slot,
                    data: applyLiveSpotOverlayToBook(snap.book, meta),
                  })
                );
                // V6.2: When a micro-slab or funding-swap slab arrives after MarketState, immediately republish
                // `"markets"` so `microSlab` / `fundingRate` header telemetry hydrates without waiting for the next MarketState write!
                if (snap.decodedMarket.isMicroSlab || snap.decodedMarket.isFundingRateEmaEquation) {
                  const allMarkets = buildAllMarketsDtos(conservation.conservationOk);
                  server.publish(
                    "markets",
                    JSON.stringify({ type: "markets", topic: "markets", slot: conservation.slot, data: allMarkets })
                  );
                }
              }
              break;
            }
          }
        }
        return;
      }

      if (disc === DISC_MARGIN_ACCOUNT && rawData.byteLength >= MARGIN_ACCOUNT_SIZE) {
        makerIndex.upsertMarginAccount(pkStr, rawData);
        if (!isBootstrap) {
          scheduleMarginBroadcast(pkStr);
        }
      }
    };

    let bootstrapping = true;
    rpcSync = new SolanaProgramSync({
      rpcUrl: effectiveRpcUrl,
      wsUrl: opts?.wsUrl ?? process.env.SOLANA_WS_URL,
      programId: activeProgramId,
      arena,
      onAccountUpdated: (pkStr, rawData) => {
        handleDevnetAccountUpdate(pkStr, rawData, bootstrapping);
      },
      onVaultBalancesUpdated: (balances) => {
        devnetState.latestVaultBalances = balances;
      },
    });

    const runDevnetBootstrap = async (attempt = 1): Promise<void> => {
      if (serverStopped || !rpcSync) return;
      bootstrapping = true;
      try {
        const count = await rpcSync.bootstrapSnapshot();
        bootstrapping = false;
        devnetState.bootstrapCount = count;
        if (serverStopped) return;
        if (genesis.markets.size === 0 && attempt < 12) {
          setTimeout(() => {
            void runDevnetBootstrap(attempt + 1);
          }, 4_000);
          return;
        }
        refreshMakerIndexFromArena(arena, makerIndex);
        await refreshLiveSpotTickers();
        // Replace any pre-live-spot bootstrap seam bars with the live spot price so charts never jump to stale Devnet seed prices
        for (const meta of genesis.markets.values()) {
          if (meta.instrumentKind !== 0) continue;
          const rawM = arena.readAccount(meta.marketBytes);
          if (!rawM || rawM.byteLength < MARKET_STATE_SIZE) continue;
          const dm = decodeMarketState(rawM);
          const live = resolveLiveSpotUsdForMarket(dm);
          if (!live || !(live.priceUsd > 0)) continue;
          const existing = candlesByMarket.get(meta.marketId);
          if (existing && existing.length > 0) {
            const cleaned = existing.filter((b) => b.source !== "meridian-svm");
            cleaned.push({
              tsMs: Date.now(),
              slot: arena.slot(),
              open: live.priceUsd,
              high: live.priceUsd,
              low: live.priceUsd,
              close: live.priceUsd,
              volumeLots: 0,
              source: "meridian-svm",
            });
            candlesByMarket.set(meta.marketId, cleaned.slice(-MAX_CANDLES_PER_MARKET));
            refreshMarketSeriesStats(meta.marketId, "pyth-hermes");
          }
        }
        const conservation = computeEffectiveConservation();
        const allMarkets = buildAllMarketsDtos(conservation.conservationOk);
        server.publish(
          "markets",
          JSON.stringify({ type: "markets", topic: "markets", slot: conservation.slot, data: allMarkets })
        );
        if (!liveSpotRefreshTimer && !serverStopped) {
          liveSpotRefreshTimer = setInterval(() => {
            void refreshLiveSpotTickers().then(() => {
              if (serverStopped) return;
              const cNow = computeEffectiveConservation();
              server.publish(
                "markets",
                JSON.stringify({
                  type: "markets",
                  topic: "markets",
                  slot: cNow.slot,
                  data: buildAllMarketsDtos(cNow.conservationOk),
                })
              );
            });
          }, 15_000);
        }
        activityLog.push({
          seq: activitySeq++,
          tsMs: Date.now(),
          slot: conservation.slot,
          marketId: 0,
          marketSymbol: "DEVNET",
          opcodeHex: "0x00",
          actionName: "DevnetBootstrapComplete",
          signerRole: "keeper",
          summary: `Synced ${count} live Devnet accounts (${genesis.markets.size} markets, slot ${conservation.slot})`,
          cuEstimate: 0,
          driftMicroUsdc: conservation.driftMicroUsdc.toString(),
        });
        if (activityLog.length > MAX_ACTIVITY_EVENTS) activityLog.shift();
        runPythBenchmarksBackfill();
        rpcSync?.start();
      } catch (err) {
        bootstrapping = false;
        if (!serverStopped) {
          console.warn(
            `[indexer-api] Devnet bootstrapSnapshot attempt ${attempt} warning (${activeProgramIdStr}): ${err instanceof Error ? err.message : String(err)}`
          );
          if (attempt < 12) {
            setTimeout(() => {
              void runDevnetBootstrap(attempt + 1);
            }, 4_000);
          } else {
            rpcSync?.start();
          }
        }
      }
    };
    readyPromise = runDevnetBootstrap(1);
  }

  return {
    arena,
    genesis,
    makerIndex,
    mediaStore,
    server,
    rpcSync,
    programId: activeProgramId,
    isDevnet: isDevnetSyncMode,
    ready: readyPromise,
    stop: () => {
      serverStopped = true;
      if (liveSpotRefreshTimer) {
        clearInterval(liveSpotRefreshTimer);
        liveSpotRefreshTimer = null;
      }
      for (const timer of pendingMarginTimers.values()) {
        clearTimeout(timer);
      }
      pendingMarginTimers.clear();
      subscribedMarginTopics.clear();
      lastSentHashByMargin.clear();
      lastSentTimeByMargin.clear();
      candlesByMarket.clear();
      tradesByMarket.clear();
      candleTfCache.clear();
      candleTfInFlight.clear();
      activityLog.length = 0;
      seenTxDigests.clear();
      rpcSync?.stop();
      server.stop(true);
      simArena.destroy();
      arena.destroy();
    },
  };
}
