/**
 * Typed HTTP Gateway API client and Solana Devnet Wallet Session Manager for Project MERIDIAN.
 *
 * 100% Solana Devnet-only execution (`v0` VersionedTransaction + Address Lookup Table).
 * Security invariant: ZERO hardcoded secret keypair seeds in client code.
 * Browser wallets (`Phantom`, `Backpack`, `Solflare`) are lazily imported via `../wallet/solanaWallet`.
 */

import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type {
  ChaosRunResultDto,
  ChaosScenarioDto,
  GatewayFaucetRequest,
  GatewayFaucetResponse,
  GatewayMakerResolveResponse,
  GatewayTxInstructionDto,
  GatewayTxRequest,
  GatewayTxResponse,
  HyperSimplexMarketDto,
  NextMarketIdResponse,
  RegisterMarketMetadataRequest,
  RegisterMarketMetadataResponse,
  SimulateTxRequest,
  SimulateTxResponse,
  TradeFillDto,
  UserLpResponse,
  UserMarginsListResponse,
  UserOrdersResponse,
} from "@meridian/sdk/api-types";
import type {
  BatchProgressEvent,
  DeployPermissionlessMarketParams,
  DeployPermissionlessMarketResult,
} from "@meridian/sdk/client";
import { resolveNetworkConfig } from "../config/networks";
import { aggregateCandles, type TimeframeKey } from "../utils/chartMath";
import { enforceCandleInvariants, type CanvasCandle } from "./telemetryStore";
import type {
  ActivityEventDto,
  ActivityResponseDto,
  CandleDto,
  DcrExplorerDto,
  DemoAccountsDto,
  ExtendedBookResponse,
  ExtendedHealthDto,
  ExtendedMarginResponse,
  ExtendedMarketDto,
  GatewayWsFrame,
  VaultSummaryDto,
} from "./apiTypes";
import type {
  DevnetProofItemDto,
  DevnetProofMetricDto,
  DevnetProofsResponse,
} from "./devnetProofs";
import type { Stage3WalletSigner } from "./stage3Types";

export type { DevnetProofItemDto, DevnetProofMetricDto, DevnetProofsResponse };

const HEX_CHARS = "0123456789abcdef";

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    out += HEX_CHARS[b >> 4]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function serializeIxDto(ix: TransactionInstruction): GatewayTxInstructionDto {
  const bytes = new Uint8Array(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  return {
    programId: ix.programId.toBase58(),
    accounts: ix.keys.map((k) => ({
      pubkey: k.pubkey.toBase58(),
      isSigner: k.isSigner,
      isWritable: k.isWritable,
    })),
    dataHex: toHex(bytes),
    dataBase64: toBase64(bytes),
  };
}

export interface DevnetFaucetResponse extends GatewayFaucetResponse {
  signature?: string;
  solscanUrl?: string;
  usdcMinted?: string;
  jitosolMinted?: string;
}

export interface MarketTradesResponse {
  marketId: number;
  trades: TradeFillDto[];
  candles: CandleDto[];
  liveSeamTsMs?: number;
  liveSeamSlot?: number;
}

export interface MarketCandlesResponse {
  marketId: number;
  symbol?: string;
  timeframe?: TimeframeKey;
  interval?: string;
  count?: number;
  candles: CandleDto[];
  liveSeamTsMs?: number;
  liveSeamSlot?: number;
}

let activeGatewayBaseUrl: string | null = null;

export function mapCandleDtosToCanvas(dtos: readonly CandleDto[]): CanvasCandle[] {
  const out: CanvasCandle[] = [];
  for (const c of dtos) {
    const tsS = Math.floor(c.tsMs / 1_000);
    if (!Number.isFinite(tsS) || tsS <= 0 || !Number.isFinite(c.close) || c.close <= 0) continue;
    const normalized = enforceCandleInvariants({
      tsS,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: Number.isFinite(c.volumeLots) ? Math.max(0, c.volumeLots) : 0,
      ema: c.close,
      source: c.source,
    });
    const prev = out[out.length - 1];
    if (prev && normalized.tsS <= prev.tsS) {
      if (normalized.tsS === prev.tsS) {
        prev.high = Math.max(prev.high, normalized.high, prev.open, normalized.close);
        prev.low = Math.min(prev.low, normalized.low, prev.open, normalized.close);
        prev.close = normalized.close;
        prev.volume = Math.max(prev.volume, normalized.volume);
        prev.ema = normalized.ema;
        if (normalized.source) prev.source = normalized.source;
      }
      continue;
    }
    out.push(normalized);
  }
  return out;
}

/**
 * Fetch real multi-interval OHLCV candlesticks (`1m | 5m | 15m | 1h | 4h | 1d | 1w`)
 * from `/api/markets/:id/candles?tf=...` with clean timeout and graceful fallback
 * to client-side `aggregateCandles` when offline or during SSR.
 */
export async function getMarketCandles(
  marketId: number,
  tf: TimeframeKey,
  opts?: {
    baseUrl?: string;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    fallbackCandles?: readonly CanvasCandle[];
    signal?: AbortSignal;
  }
): Promise<CanvasCandle[]> {
  const fallback = (): CanvasCandle[] =>
    opts?.fallbackCandles && opts.fallbackCandles.length > 0
      ? aggregateCandles(opts.fallbackCandles, tf)
      : [];

  const fetchImpl = opts?.fetchFn ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
  if (!fetchImpl || (typeof window === "undefined" && !opts?.fetchFn && !opts?.baseUrl)) {
    return fallback();
  }

  const base = (opts?.baseUrl ?? activeGatewayBaseUrl ?? resolveNetworkConfig("devnet").gatewayUrl).replace(
    /\/+$/,
    ""
  );
  const controller = new AbortController();
  const timeoutMs = opts?.timeoutMs ?? 6_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (opts?.signal) {
    if (opts.signal.aborted) {
      clearTimeout(timer);
      return fallback();
    }
    opts.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const res = await fetchImpl(
      `${base}/api/markets/${encodeURIComponent(String(marketId))}/candles?tf=${encodeURIComponent(tf)}`,
      { signal: controller.signal, headers: { accept: "application/json" } }
    );
    if (!res.ok) {
      return fallback();
    }
    const payload = (await res.json()) as MarketCandlesResponse;
    if (Array.isArray(payload?.candles) && payload.candles.length > 0) {
      const mapped = mapCandleDtosToCanvas(payload.candles);
      if (mapped.length > 0) return mapped;
    }
    return fallback();
  } catch {
    return fallback();
  } finally {
    clearTimeout(timer);
    if (opts?.signal) {
      opts.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

function isActivityEvent(v: unknown): v is ActivityEventDto {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.seq === "number" &&
    typeof o.tsMs === "number" &&
    typeof o.opcodeHex === "string" &&
    typeof o.summary === "string"
  );
}

export function normalizeActivityFrameData(data: unknown): ActivityEventDto[] {
  if (Array.isArray(data)) {
    return data.filter(isActivityEvent);
  }
  return isActivityEvent(data) ? [data] : [];
}

export function parseGatewayWsFrame(raw: string): GatewayWsFrame | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed.type !== "string") return null;
    return parsed as unknown as GatewayWsFrame;
  } catch {
    return null;
  }
}

export interface RawAccountResponse {
  pubkey: string;
  len: number;
  base64: string;
}

export interface MarketMediaUploadResponse {
  ok: boolean;
  sha256: string;
  url: string;
  mimeType: string;
  bytes: number;
  deduplicated?: boolean;
  attribution?: string;
  error?: string;
}

export interface WikimediaSearchItemDto {
  title: string;
  thumbUrl: string;
  sourceUrl: string;
  mimeType: string;
  width: number;
  height: number;
  license: string;
  attribution: string;
}

export interface WikimediaSearchResponse {
  ok: boolean;
  query: string;
  items: WikimediaSearchItemDto[];
  error?: string;
}

function normalizeWikimediaItem(raw: unknown): WikimediaSearchItemDto | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const thumbUrl =
    typeof o.thumbUrl === "string"
      ? o.thumbUrl
      : typeof o.thumburl === "string"
        ? o.thumburl
        : "";
  const sourceUrl =
    typeof o.sourceUrl === "string"
      ? o.sourceUrl
      : typeof o.url === "string"
        ? o.url
        : thumbUrl;
  if (!thumbUrl) return null;
  return {
    title: typeof o.title === "string" ? o.title : "Wikimedia Commons image",
    thumbUrl,
    sourceUrl,
    mimeType:
      typeof o.mimeType === "string"
        ? o.mimeType
        : typeof o.mime === "string"
          ? o.mime
          : "image/jpeg",
    width: typeof o.width === "number" ? o.width : 0,
    height: typeof o.height === "number" ? o.height : 0,
    license: typeof o.license === "string" ? o.license : "CC",
    attribution: typeof o.attribution === "string" ? o.attribution : "",
  };
}

export interface GatewayApiClientOptions {
  baseUrl?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export class GatewayApiClient {
  public readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: GatewayApiClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "http://localhost:4000").replace(/\/+$/, "");
    activeGatewayBaseUrl = this.baseUrl;
    this.fetchFn = opts.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 8_000;
  }

  public get wsUrl(): string {
    return `${this.baseUrl.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://")}/ws`;
  }

  private async requestJson<T>(
    path: string,
    init?: RequestInit,
    timeoutMs = this.timeoutMs,
    allowStructuredOkError = false
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {};
      if (init?.body !== undefined) {
        headers["content-type"] = "application/json";
      }
      if (init?.headers) {
        Object.assign(headers, init.headers);
      }
      const res = await this.fetchFn(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers,
      });
      const text = await res.text();
      if (res.ok) {
        return JSON.parse(text) as T;
      }
      if (allowStructuredOkError && text.length > 0) {
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (parsed && typeof parsed.ok === "boolean") {
            return parsed as T;
          }
        } catch {
          // Fall through to HTTP error
        }
      }
      throw new Error(`HTTP ${res.status} on ${path}: ${text}`);
    } finally {
      clearTimeout(timer);
    }
  }

  public getHealth(opts?: { timeoutMs?: number }): Promise<ExtendedHealthDto> {
    return this.requestJson<ExtendedHealthDto>("/api/health", undefined, opts?.timeoutMs);
  }

  public async getActivity(limit = 60): Promise<ActivityResponseDto> {
    try {
      const q = limit > 0 ? `?limit=${Math.floor(limit)}` : "";
      const res = await this.requestJson<ActivityEventDto[] | { events?: ActivityEventDto[] }>(
        `/api/activity${q}`
      );
      return Array.isArray(res) ? res : Array.isArray(res.events) ? res.events : [];
    } catch {
      return [];
    }
  }

  public getDemoAccounts(): Promise<DemoAccountsDto> {
    return this.requestJson<DemoAccountsDto>("/api/demo-accounts");
  }

  public requestFaucet(req: GatewayFaucetRequest): Promise<DevnetFaucetResponse> {
    return this.requestJson<DevnetFaucetResponse>(
      "/api/faucet",
      {
        method: "POST",
        body: JSON.stringify(req),
      },
      25_000
    );
  }

  public async getMarkets(opts?: {
    kind?: string;
    includeRaw?: boolean;
    timeoutMs?: number;
  }): Promise<ExtendedMarketDto[]> {
    const params = new URLSearchParams();
    if (opts?.kind) params.set("kind", opts.kind);
    if (opts?.includeRaw) params.set("raw", "1");
    const q = params.toString();
    const res = await this.requestJson<ExtendedMarketDto[] | { markets: ExtendedMarketDto[] }>(
      `/api/markets${q ? `?${q}` : ""}`,
      undefined,
      opts?.timeoutMs
    );
    return Array.isArray(res) ? res : res.markets;
  }

  public getMarketBook(
    marketId: number,
    opts?: { depth?: number; includeRaw?: boolean }
  ): Promise<ExtendedBookResponse> {
    const params = new URLSearchParams();
    if (opts?.depth !== undefined) params.set("depth", String(opts.depth));
    if (opts?.includeRaw) params.set("raw", "1");
    const q = params.toString();
    return this.requestJson<ExtendedBookResponse>(`/api/markets/${marketId}/book${q ? `?${q}` : ""}`);
  }

  public getMarketTrades(marketId: number): Promise<MarketTradesResponse> {
    return this.requestJson<MarketTradesResponse>(`/api/markets/${marketId}/trades`);
  }

  public getMarketCandles(
    marketId: number,
    tf: TimeframeKey,
    opts?: { limit?: number }
  ): Promise<MarketCandlesResponse> {
    const params = new URLSearchParams({ tf });
    if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
    return this.requestJson<MarketCandlesResponse>(
      `/api/markets/${marketId}/candles?${params.toString()}`,
      undefined,
      6_000
    );
  }

  public getMarketDcr(marketId: number): Promise<DcrExplorerDto> {
    return this.requestJson<DcrExplorerDto>(`/api/markets/${marketId}/dcr`);
  }

  public getHyperMarkets(opts?: { timeoutMs?: number }): Promise<HyperSimplexMarketDto[]> {
    return this.requestJson<HyperSimplexMarketDto[]>("/api/hyper-markets", undefined, opts?.timeoutMs);
  }

  public getHyperMarket(
    eventId: number,
    opts?: { owner?: string; subaccount?: number }
  ): Promise<{ market: Record<string, unknown>; position: Record<string, unknown> | null }> {
    const params = new URLSearchParams();
    if (opts?.owner) params.set("owner", opts.owner);
    if (opts?.subaccount !== undefined) params.set("subaccount", String(opts.subaccount));
    const q = params.toString();
    return this.requestJson<{ market: Record<string, unknown>; position: Record<string, unknown> | null }>(
      `/api/hyper-markets/${eventId}${q ? `?${q}` : ""}`
    );
  }

  public getNextMarketId(count = 1): Promise<NextMarketIdResponse> {
    const n = Math.max(1, Math.min(8, Math.floor(count)));
    return this.requestJson<NextMarketIdResponse>(`/api/markets/next-id?count=${n}`);
  }

  public registerMarketMetadata(
    req: RegisterMarketMetadataRequest
  ): Promise<RegisterMarketMetadataResponse> {
    return this.requestJson<RegisterMarketMetadataResponse>(
      "/api/markets/metadata",
      {
        method: "POST",
        body: JSON.stringify(req),
      },
      12_000,
      true
    );
  }

  public async uploadMarketMedia(
    blob: Blob,
    mimeType?: string
  ): Promise<MarketMediaUploadResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const contentType = mimeType || blob.type || "application/octet-stream";
      const res = await this.fetchFn(`${this.baseUrl}/api/markets/media`, {
        method: "POST",
        body: blob,
        signal: controller.signal,
        headers: {
          "content-type": contentType,
        },
      });
      const text = await res.text();
      let parsed: Record<string, unknown> | null = null;
      if (text.length > 0) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      }
      if (res.ok && parsed) {
        return parsed as unknown as MarketMediaUploadResponse;
      }
      if (parsed && typeof parsed.ok === "boolean") {
        return parsed as unknown as MarketMediaUploadResponse;
      }
      const errMsg =
        parsed && typeof parsed.error === "string"
          ? parsed.error
          : `HTTP ${res.status} uploading market image`;
      throw new Error(errMsg);
    } finally {
      clearTimeout(timer);
    }
  }

  public async searchWikimediaMedia(
    query: string,
    limit = 8
  ): Promise<WikimediaSearchResponse> {
    const cleanQuery = query.trim();
    const clamped = Math.max(1, Math.min(12, Math.floor(limit)));
    const raw = await this.requestJson<Record<string, unknown>>(
      `/api/markets/media/search?q=${encodeURIComponent(cleanQuery)}&limit=${clamped}`,
      undefined,
      10_000,
      true
    );
    const rawList = Array.isArray(raw.items)
      ? raw.items
      : Array.isArray(raw.results)
        ? raw.results
        : [];
    const items = rawList
      .map(normalizeWikimediaItem)
      .filter((item): item is WikimediaSearchItemDto => item !== null);
    return {
      ok: raw.ok !== false,
      query: typeof raw.query === "string" ? raw.query : cleanQuery,
      items,
      error: typeof raw.error === "string" ? raw.error : undefined,
    };
  }

  public importWikimediaMedia(
    url: string,
    attribution?: string
  ): Promise<MarketMediaUploadResponse> {
    const payload: { url: string; attribution?: string } = { url };
    if (attribution && attribution.trim().length > 0) {
      payload.attribution = attribution.trim();
    }
    return this.requestJson<MarketMediaUploadResponse>(
      "/api/markets/media/import",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      15_000,
      true
    );
  }

  public getMargin(
    ownerOrPubkey: string,
    opts?: { subaccountId?: number; includeRaw?: boolean }
  ): Promise<ExtendedMarginResponse> {
    const params = new URLSearchParams();
    if (opts?.subaccountId !== undefined) params.set("subaccountId", String(opts.subaccountId));
    if (opts?.includeRaw) params.set("raw", "1");
    const q = params.toString();
    return this.requestJson<ExtendedMarginResponse>(
      `/api/margin/${encodeURIComponent(ownerOrPubkey)}${q ? `?${q}` : ""}`
    );
  }

  public getMargins(
    owner: string,
    opts?: { includeRaw?: boolean }
  ): Promise<UserMarginsListResponse> {
    const q = opts?.includeRaw ? "?raw=1" : "";
    return this.requestJson<UserMarginsListResponse>(`/api/margins/${encodeURIComponent(owner)}${q}`);
  }

  public getUserOrders(owner: string): Promise<UserOrdersResponse> {
    return this.requestJson<UserOrdersResponse>(`/api/orders/${encodeURIComponent(owner)}`);
  }

  public getUserLp(owner: string): Promise<UserLpResponse> {
    return this.requestJson<UserLpResponse>(`/api/lp/${encodeURIComponent(owner)}`);
  }

  public getVaults(opts?: { timeoutMs?: number }): Promise<VaultSummaryDto[]> {
    return this.requestJson<VaultSummaryDto[]>("/api/vaults", undefined, opts?.timeoutMs);
  }

  public getChaosScenarios(opts?: { timeoutMs?: number }): Promise<{ scenarios: ChaosScenarioDto[] }> {
    return this.requestJson<{ scenarios: ChaosScenarioDto[] }>(
      "/api/chaos/scenarios",
      undefined,
      opts?.timeoutMs
    );
  }

  public runChaosScenario(scenarioId: string): Promise<{
    ok: boolean;
    allPassed?: boolean;
    totalDurationMs?: number;
    result?: ChaosRunResultDto;
    results?: ChaosRunResultDto[];
  }> {
    return this.requestJson(
      "/api/chaos/run",
      {
        method: "POST",
        body: JSON.stringify({ scenarioId }),
      },
      25_000,
      true
    );
  }

  public resolveMakers(
    marketId: number,
    side: "buy" | "sell" = "buy",
    limit = 8
  ): Promise<GatewayMakerResolveResponse> {
    return this.requestJson<GatewayMakerResolveResponse>(
      `/api/makers/resolve?marketId=${marketId}&side=${side}&limit=${limit}`
    );
  }

  public getRawAccount(pubkey: string): Promise<RawAccountResponse> {
    return this.requestJson<RawAccountResponse>(`/api/accounts/${encodeURIComponent(pubkey)}`);
  }

  public sendTx(req: GatewayTxRequest): Promise<GatewayTxResponse> {
    return this.requestJson<GatewayTxResponse>(
      "/api/tx",
      {
        method: "POST",
        body: JSON.stringify(req),
      },
      12_000,
      true
    );
  }

  public simulateTx(req: SimulateTxRequest): Promise<SimulateTxResponse> {
    return this.requestJson<SimulateTxResponse>(
      "/api/tx/simulate",
      {
        method: "POST",
        body: JSON.stringify(req),
      },
      10_000,
      true
    );
  }

  public async getDevnetProofs(opts?: { rpcUrl?: string; refresh?: boolean }): Promise<DevnetProofsResponse> {
    const net = resolveNetworkConfig("devnet");
    const rpcUrl = opts?.rpcUrl ?? net.rpcUrl;
    const mod = await import("./devnetProofs");
    try {
      const path = opts?.refresh ? "/api/devnet/proofs?refresh=1" : "/api/devnet/proofs";
      const raw = await this.requestJson<Record<string, unknown>>(
        path,
        undefined,
        20_000
      );
      const normalized = mod.normalizeGatewayDevnetProofs(
        raw,
        rpcUrl,
        net.programId,
        net.lookupTableAddress
      );
      if (normalized) return normalized;
    } catch {
      // Fallback directly to live Solana Devnet JSON-RPC below
    }
    return mod.verifyDevnetOnChainDirect({ rpcUrl, fetchFn: this.fetchFn });
  }

  public async verifyDevnetProofs(opts?: { rpcUrl?: string }): Promise<DevnetProofsResponse> {
    const net = resolveNetworkConfig("devnet");
    const rpcUrl = opts?.rpcUrl ?? net.rpcUrl;
    const mod = await import("./devnetProofs");
    try {
      const raw = await this.requestJson<Record<string, unknown>>(
        "/api/devnet/proofs/verify",
        { method: "POST" },
        20_000
      );
      const normalized = mod.normalizeGatewayDevnetProofs(
        raw,
        rpcUrl,
        net.programId,
        net.lookupTableAddress
      );
      if (normalized) return normalized;
    } catch {
      // Fallback directly to live Solana Devnet JSON-RPC below
    }
    return mod.verifyDevnetOnChainDirect({ rpcUrl, fetchFn: this.fetchFn });
  }
}

// ============================================================================
// SOLANA DEVNET WALLET SESSION MANAGER (0 BUNDLED SECRETS, LAZY ADAPTER IMPORT)
// ============================================================================

export type WalletSessionMode = "external-wallet";

export interface WalletSessionSnapshot {
  mode: WalletSessionMode;
  pubkey: PublicKey | null;
  pubkeyStr: string;
  label: string;
  brandName?: string;
  subaccountId: number;
  isRpcMode: boolean;
}

export interface ExternalWalletChoice {
  id: "phantom" | "backpack" | "solflare";
  name: string;
}

interface ExternalProviderHandle {
  brandName: string;
  disconnect: () => Promise<void>;
  cleanupListeners?: () => void;
  signMessage?: (message: Uint8Array) => Promise<Uint8Array | { signature: Uint8Array }>;
  walletSigner: {
    publicKey: PublicKey;
    signMessage?: (message: Uint8Array) => Promise<Uint8Array | { signature: Uint8Array }>;
    signTransaction: (
      tx: import("@solana/web3.js").VersionedTransaction
    ) => Promise<import("@solana/web3.js").VersionedTransaction>;
    signAllTransactions: (
      txs: import("@solana/web3.js").VersionedTransaction[]
    ) => Promise<import("@solana/web3.js").VersionedTransaction[]>;
  };
}

export class WalletSessionManager {
  private readonly mode: WalletSessionMode = "external-wallet";
  private pubkey: PublicKey | null = null;
  private subaccountId = 0;
  private externalHandle: ExternalProviderHandle | null = null;
  private rpcUrl: string;
  private lookupTableAddressStr: string | null;
  private readonly listeners = new Set<(snap: WalletSessionSnapshot) => void>();

  public constructor(private readonly api: GatewayApiClient) {
    const net = resolveNetworkConfig("devnet");
    this.rpcUrl = net.rpcUrl;
    this.lookupTableAddressStr = net.lookupTableAddress;
  }

  public onSessionChange(listener: (snap: WalletSessionSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitSessionChange(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  public configureRpc(opts: { rpcUrl: string | null; lookupTableAddress?: string | null }): void {
    const net = resolveNetworkConfig("devnet");
    this.rpcUrl = opts.rpcUrl || net.rpcUrl;
    this.lookupTableAddressStr = opts.lookupTableAddress ?? net.lookupTableAddress;
  }

  public setSubaccountId(subaccountId: number): void {
    this.subaccountId = Math.max(0, Math.min(0xffff, Math.floor(subaccountId)));
  }

  public getSnapshot(): WalletSessionSnapshot {
    const pubkeyStr = this.pubkey ? this.pubkey.toBase58() : "";
    const shortPk = pubkeyStr ? `${pubkeyStr.slice(0, 4)}..${pubkeyStr.slice(-4)}` : "";
    const label = !pubkeyStr
      ? "Connect Wallet"
      : this.externalHandle
        ? `${this.externalHandle.brandName} ${shortPk}`
        : shortPk;
    return {
      mode: this.mode,
      pubkey: this.pubkey,
      pubkeyStr,
      label,
      brandName: this.externalHandle?.brandName,
      subaccountId: this.subaccountId,
      isRpcMode: true,
    };
  }

  public getWalletSigner(): Stage3WalletSigner | null {
    return this.externalHandle?.walletSigner ?? null;
  }

  private walletModCache: typeof import("../wallet/solanaWallet") | null = null;

  private async loadWalletMod(): Promise<typeof import("../wallet/solanaWallet")> {
    if (this.walletModCache) return this.walletModCache;
    const mod = await import("../wallet/solanaWallet");
    this.walletModCache = mod;
    return mod;
  }

  /**
   * Lazily detect installed Solana wallets without pulling adapter code into the initial bundle.
   */
  public async detectExternalWallets(): Promise<ExternalWalletChoice[]> {
    const mod = await this.loadWalletMod();
    return mod.detectInstalledWallets().map((w) => ({ id: w.id, name: w.name }));
  }

  /**
   * Lazily connect Phantom, Backpack, or Solflare via dynamic `import("../wallet/solanaWallet")`.
   * Reuses the cached module when already detected so `provider.connect()` runs inside the click gesture.
   */
  public async connectExternalWallet(
    brandId?: "phantom" | "backpack" | "solflare",
    opts?: { onlyIfTrusted?: boolean }
  ): Promise<WalletSessionSnapshot> {
    const mod = this.walletModCache ?? (await this.loadWalletMod());
    const installed = mod.detectInstalledWallets();
    const target = brandId ? installed.find((w) => w.id === brandId) : installed[0];
    if (!target) {
      throw new Error(
        "No Solana browser wallet detected (Phantom, Backpack, or Solflare). Unlock your extension and refresh."
      );
    }
    const connected = await mod.connectWallet(target.provider, opts);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem("meridian_last_wallet_brand", target.id);
      } catch {
        // ignore storage restrictions
      }
    }
    const walletSigner = mod.createMeridianWalletSigner(target.provider, connected.publicKey);
    await this.disconnectExternalIfNeeded();
    const onAccountChanged = (newPkRaw: unknown) => {
      try {
        if (!newPkRaw) {
          this.pubkey = null;
          this.subaccountId = 0;
          this.externalHandle?.cleanupListeners?.();
          this.externalHandle = null;
          this.emitSessionChange();
          return;
        }
        const b58 =
          typeof newPkRaw === "string"
            ? newPkRaw
            : typeof (newPkRaw as { toBase58?: () => string }).toBase58 === "function"
              ? (newPkRaw as { toBase58: () => string }).toBase58()
              : null;
        if (!b58) return;
        const nextSigner = mod.createMeridianWalletSigner(target.provider, b58);
        this.pubkey = nextSigner.publicKey;
        this.subaccountId = 0;
        if (this.externalHandle) {
          this.externalHandle.walletSigner = nextSigner;
          this.externalHandle.signMessage = nextSigner.signMessage;
        }
        this.emitSessionChange();
      } catch {
        // ignore malformed provider event
      }
    };
    const onDisconnect = () => {
      this.pubkey = null;
      this.subaccountId = 0;
      this.externalHandle?.cleanupListeners?.();
      this.externalHandle = null;
      if (typeof window !== "undefined") {
        try {
          window.localStorage.removeItem("meridian_last_wallet_brand");
        } catch {
          // ignore
        }
      }
      this.emitSessionChange();
    };
    target.provider.on?.("accountChanged", onAccountChanged);
    target.provider.on?.("disconnect", onDisconnect);
    const cleanupListeners = () => {
      target.provider.off?.("accountChanged", onAccountChanged);
      target.provider.off?.("disconnect", onDisconnect);
      target.provider.removeListener?.("accountChanged", onAccountChanged);
      target.provider.removeListener?.("disconnect", onDisconnect);
    };
    this.externalHandle = {
      brandName: target.name,
      disconnect: () => mod.disconnectWallet(target.provider),
      cleanupListeners,
      signMessage: walletSigner.signMessage,
      walletSigner,
    };
    this.pubkey = connected.publicKey;
    this.subaccountId = 0;
    this.emitSessionChange();
    return this.getSnapshot();
  }

  public async disconnectExternalWallet(): Promise<WalletSessionSnapshot> {
    await this.disconnectExternalIfNeeded();
    this.pubkey = null;
    this.subaccountId = 0;
    this.emitSessionChange();
    return this.getSnapshot();
  }

  private async disconnectExternalIfNeeded(): Promise<void> {
    if (this.externalHandle) {
      const handle = this.externalHandle;
      this.externalHandle = null;
      handle.cleanupListeners?.();
      await handle.disconnect().catch(() => {});
    }
  }

  /**
   * Sign and submit one or more `TransactionInstruction`s directly to Solana Devnet RPC (`v0` + ALT).
   */
  public async sendInstructions(
    instructions: readonly TransactionInstruction[],
    opts?: { aceOrdered?: boolean; computeUnitLimit?: number; priorityFeeMicroLamports?: number }
  ): Promise<GatewayTxResponse> {
    if (!this.pubkey || !this.externalHandle) {
      throw new Error("Connect Phantom, Backpack, or Solflare to sign Solana Devnet transactions.");
    }

    const [{ MeridianClient }, { createPublicKey }] = await Promise.all([
      import("@meridian/sdk/client"),
      import("./solanaPrimitives"),
    ]);
    const rpcClient = new MeridianClient({
      mode: "rpc",
      rpcUrl: this.rpcUrl,
      lookupTableAddresses: this.lookupTableAddressStr
        ? [createPublicKey(this.lookupTableAddressStr)]
        : [],
    });
    return rpcClient.sendInstructions([...instructions], {
      walletSigner: this.externalHandle.walletSigner,
      aceOrdered: opts?.aceOrdered ?? true,
      computeUnitLimit: opts?.computeUnitLimit ?? 400_000,
      priorityFeeMicroLamports: opts?.priorityFeeMicroLamports ?? 5_000,
    });
  }

  /**
   * Fetch connected wallet's live Solana Devnet SOL balance in lamports (lazy RPC connection).
   */
  public async getWalletSolLamports(): Promise<bigint> {
    if (!this.pubkey) return 0n;
    const { MeridianClient } = await import("@meridian/sdk/client");
    const rpcClient = new MeridianClient({
      mode: "rpc",
      rpcUrl: this.rpcUrl,
    });
    if (!rpcClient.connection) return 0n;
    const bal = await rpcClient.connection.getBalance(this.pubkey, "confirmed");
    return BigInt(bal);
  }

  /**
   * V6.2 Resumable Single-Popup Permissionless Market Deployer (`signAllTransactions` via `@meridian/sdk`).
   */
  public async deployPermissionlessMarket(
    params: Omit<DeployPermissionlessMarketParams, "creator">,
    opts?: {
      programId?: string;
      onProgress?: (evt: BatchProgressEvent) => void;
    }
  ): Promise<DeployPermissionlessMarketResult> {
    if (!this.pubkey || !this.externalHandle) {
      throw new Error("Connect Phantom, Backpack, or Solflare to deploy markets on Solana Devnet.");
    }
    const [{ MeridianClient }, { createPublicKey }] = await Promise.all([
      import("@meridian/sdk/client"),
      import("./solanaPrimitives"),
    ]);
    const rpcClient = new MeridianClient({
      mode: "rpc",
      rpcUrl: this.rpcUrl,
      programId: opts?.programId ? createPublicKey(opts.programId) : undefined,
      lookupTableAddresses: this.lookupTableAddressStr
        ? [createPublicKey(this.lookupTableAddressStr)]
        : [],
    });
    return rpcClient.deployPermissionlessMarket(
      {
        ...params,
        creator: this.pubkey,
      },
      {
        walletSigner: this.externalHandle.walletSigner,
        onProgress: opts?.onProgress,
      }
    );
  }

  /**
   * Optional simulation hook (delegates to gateway when supported).
   */
  public async simulateInstructions(
    instructions?: readonly TransactionInstruction[],
    opts?: {
      spotShockBpsByGroup?: Record<string, number>;
      nowTsS?: number;
      marginPubkey?: string;
    }
  ): Promise<SimulateTxResponse> {
    if (!this.pubkey) {
      throw new Error("Connect Phantom, Backpack, or Solflare before simulating.");
    }
    const req: SimulateTxRequest = {
      owner: this.pubkey.toBase58(),
      subaccountId: this.subaccountId,
      marginPubkey: opts?.marginPubkey,
      spotShockBpsByGroup: opts?.spotShockBpsByGroup,
      nowTsS: opts?.nowTsS,
    };
    if (instructions && instructions.length > 0) {
      req.instructions = instructions.map(serializeIxDto);
    }
    return this.api.simulateTx(req);
  }
}
