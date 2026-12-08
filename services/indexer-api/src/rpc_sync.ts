import { PublicKey } from "./solana_lite";
import type { SvmArena } from "./ffi";
import {
  DISC_GLOBAL_CONFIG,
  DISC_MARKET_STATE,
  GLOBAL_CONFIG_SIZE,
  MARKET_STATE_SIZE,
  decodeGlobalConfig,
  decodeMarketState,
} from "./decoders";
import {
  MERIDIAN_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  deriveJitoSolVaultPda,
  deriveSolVaultPda,
} from "./pda";

export interface DevnetVaultBalances {
  slot: number;
  updatedAtMs: number;
  insuranceVaultPubkey: string | null;
  insuranceVaultUsdcMicro: bigint;
  jitosolVaultPubkey: string;
  jitosolVaultLamports: bigint;
  solVaultPubkey: string;
  solVaultLamports: bigint;
  marketVaultUsdcByMarketId: Record<number, { pubkey: string; amountMicro: bigint }>;
  totalUsdcVaultMicro: bigint;
}

export interface RpcSyncOptions {
  rpcUrl: string;
  wsUrl?: string;
  programId?: PublicKey;
  arena: SvmArena;
  pollIntervalMs?: number;
  onAccountUpdated?: (pubkey: string, data: Uint8Array, lamports: bigint, owner: string) => void;
  onSlotUpdated?: (slot: number) => void;
  onVaultBalancesUpdated?: (balances: DevnetVaultBalances) => void;
}

interface RpcAccountValue {
  data: [string, string] | string;
  lamports: number;
  owner: string;
  executable?: boolean;
}

let cachedZstdSupport: boolean | null = null;

async function isZstdSupported(): Promise<boolean> {
  if (cachedZstdSupport !== null) return cachedZstdSupport;
  const bunAny = Bun as unknown as { zstdDecompressSync?: (buf: Uint8Array) => Uint8Array };
  if (typeof bunAny.zstdDecompressSync === "function") {
    cachedZstdSupport = true;
    return true;
  }
  try {
    const zlib = await import("node:zlib");
    const zlibAny = zlib as unknown as { zstdDecompressSync?: (buf: Uint8Array) => Buffer };
    cachedZstdSupport = typeof zlibAny.zstdDecompressSync === "function";
    return cachedZstdSupport;
  } catch {
    cachedZstdSupport = false;
    return false;
  }
}

/**
 * Solana Devnet / Mainnet `programSubscribe` (`base64+zstd` with automatic `base64` fallback)
 * Zero-Copy Sync Client.
 * Fetches live accounts owned by the real deployed `programId`, subscribes to WebSocket updates,
 * and periodically polls Devnet `getSlot()` + SPL/SOL custody vault balances.
 */
export class SolanaProgramSync {
  public readonly programId: PublicKey;
  private readonly programIdBytes: Uint8Array;
  private readonly programIdStr: string;
  private ws: WebSocket | null = null;
  private closed = false;
  private subId: number | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollingInFlight = false;
  private latestSlot = 0;
  private latestVaultBalances: DevnetVaultBalances | null = null;
  private insuranceVaultPk: string | null = null;
  private readonly marketVaultPks = new Map<number, string>();
  private readonly syncedProgramKeys = new Set<string>();

  constructor(private readonly opts: RpcSyncOptions) {
    this.programId = opts.programId ?? MERIDIAN_PROGRAM_ID;
    this.programIdBytes = this.programId.toBytes();
    this.programIdStr = this.programId.toBase58();
  }

  getLatestSlot(): number {
    return this.latestSlot;
  }

  getLatestVaultBalances(): DevnetVaultBalances | null {
    return this.latestVaultBalances;
  }

  private deriveWsUrl(): string {
    if (this.opts.wsUrl) return this.opts.wsUrl;
    return this.opts.rpcUrl.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
  }

  private async rpcCall<T>(method: string, params: unknown[]): Promise<T> {
    const res = await fetch(this.opts.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      throw new Error(`RPC ${method} HTTP ${res.status}`);
    }
    const json = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
    if (json.error) {
      throw new Error(`RPC ${method} error (${json.error.code ?? "?"}): ${json.error.message ?? "unknown"}`);
    }
    return json.result as T;
  }

  private trackCustodyFromAccount(data: Uint8Array): void {
    if (data.byteLength < 8) return;
    const disc = new DataView(data.buffer, data.byteOffset, 8).getBigUint64(0, true);
    if (disc === DISC_GLOBAL_CONFIG && data.byteLength >= GLOBAL_CONFIG_SIZE) {
      try {
        const g = decodeGlobalConfig(data);
        this.insuranceVaultPk = g.insuranceVault;
      } catch {
        // ignore decode error
      }
    } else if (disc === DISC_MARKET_STATE && data.byteLength >= MARKET_STATE_SIZE) {
      try {
        const m = decodeMarketState(data);
        if (m.usdcVault && m.usdcVault !== SYSTEM_PROGRAM_ID.toBase58()) {
          this.marketVaultPks.set(m.marketId, m.usdcVault);
        }
      } catch {
        // ignore decode error
      }
    }
  }

  async fetchSlot(): Promise<number> {
    const slot = await this.rpcCall<number>("getSlot", [{ commitment: "confirmed" }]);
    if (typeof slot === "number" && Number.isFinite(slot) && slot > 0) {
      this.latestSlot = slot;
      this.opts.arena.setClock(BigInt(slot), BigInt(Math.floor(Date.now() / 1000)));
      this.opts.onSlotUpdated?.(slot);
    }
    return this.latestSlot;
  }

  async fetchVaultBalances(): Promise<DevnetVaultBalances> {
    const [solVaultPk] = deriveSolVaultPda(this.programId);
    const [jitoVaultPk] = deriveJitoSolVaultPda(this.programId);
    const solVaultStr = solVaultPk.toBase58();
    const jitoVaultStr = jitoVaultPk.toBase58();

    const keysToFetch: string[] = [solVaultStr, jitoVaultStr];
    const insIdx = this.insuranceVaultPk ? keysToFetch.push(this.insuranceVaultPk) - 1 : -1;
    const marketVaultEntries = Array.from(this.marketVaultPks.entries());
    const mktIdxStart = keysToFetch.length;
    for (const [, vPk] of marketVaultEntries) {
      keysToFetch.push(vPk);
    }

    // Solana RPC caps `getMultipleAccounts` at 100 pubkeys per request (`P0-9`).
    // Chunk into batches of <= 100 so 97+ markets never crash vault balance polling.
    const MAX_BATCH = 100;
    const values: Array<RpcAccountValue | null> = [];
    let maxSlot = this.latestSlot;
    for (let start = 0; start < keysToFetch.length; start += MAX_BATCH) {
      const batchKeys = keysToFetch.slice(start, start + MAX_BATCH);
      const resp = await this.rpcCall<{
        context?: { slot?: number };
        value?: Array<RpcAccountValue | null>;
      }>("getMultipleAccounts", [batchKeys, { encoding: "base64", commitment: "confirmed" }]);
      const batchSlot = resp?.context?.slot ?? 0;
      if (batchSlot > maxSlot) maxSlot = batchSlot;
      const batchVals = resp?.value ?? [];
      for (let i = 0; i < batchKeys.length; i += 1) {
        values.push(batchVals[i] ?? null);
      }
    }

    const slot = maxSlot;
    if (slot > this.latestSlot) {
      this.latestSlot = slot;
      this.opts.arena.setClock(BigInt(slot), BigInt(Math.floor(Date.now() / 1000)));
      this.opts.onSlotUpdated?.(slot);
    }

    const decodeSplAmount = (val: RpcAccountValue | null | undefined): { amount: bigint; raw: Uint8Array | null } => {
      if (!val) return { amount: 0n, raw: null };
      const b64 = Array.isArray(val.data) ? val.data[0] : val.data;
      if (!b64) return { amount: 0n, raw: null };
      const raw = Uint8Array.from(Buffer.from(b64, "base64"));
      if (raw.byteLength < 72) return { amount: 0n, raw };
      const amt = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(64, true);
      return { amount: amt, raw };
    };

    const solInfo = values[0];
    const solVaultLamports = solInfo ? BigInt(solInfo.lamports) : 0n;
    if (solInfo) {
      this.opts.arena.upsertAccount(
        solVaultPk.toBytes(),
        new PublicKey(solInfo.owner || SYSTEM_PROGRAM_ID.toBase58()).toBytes(),
        solVaultLamports,
        false,
        true,
        new Uint8Array(0)
      );
    }

    const jitoInfo = values[1];
    const jitoDecoded = decodeSplAmount(jitoInfo);
    if (jitoInfo && jitoDecoded.raw && jitoDecoded.raw.byteLength >= 72) {
      this.opts.arena.upsertAccount(
        jitoVaultPk.toBytes(),
        new PublicKey(jitoInfo.owner || SPL_TOKEN_PROGRAM_ID.toBase58()).toBytes(),
        BigInt(jitoInfo.lamports),
        false,
        true,
        jitoDecoded.raw
      );
    }

    let insuranceVaultUsdcMicro = 0n;
    if (insIdx >= 0 && this.insuranceVaultPk) {
      const insInfo = values[insIdx];
      const insDecoded = decodeSplAmount(insInfo);
      insuranceVaultUsdcMicro = insDecoded.amount;
      if (insInfo && insDecoded.raw && insDecoded.raw.byteLength >= 72) {
        this.opts.arena.upsertAccount(
          new PublicKey(this.insuranceVaultPk).toBytes(),
          new PublicKey(insInfo.owner || SPL_TOKEN_PROGRAM_ID.toBase58()).toBytes(),
          BigInt(insInfo.lamports),
          false,
          true,
          insDecoded.raw
        );
      }
    }

    const marketVaultUsdcByMarketId: Record<number, { pubkey: string; amountMicro: bigint }> = {};
    let totalUsdcVaultMicro = insuranceVaultUsdcMicro;
    for (let i = 0; i < marketVaultEntries.length; i++) {
      const [marketId, vaultPkStr] = marketVaultEntries[i]!;
      const mvInfo = values[mktIdxStart + i];
      const mvDecoded = decodeSplAmount(mvInfo);
      marketVaultUsdcByMarketId[marketId] = { pubkey: vaultPkStr, amountMicro: mvDecoded.amount };
      if (vaultPkStr !== this.insuranceVaultPk) {
        totalUsdcVaultMicro += mvDecoded.amount;
      }
      if (mvInfo && mvDecoded.raw && mvDecoded.raw.byteLength >= 72) {
        this.opts.arena.upsertAccount(
          new PublicKey(vaultPkStr).toBytes(),
          new PublicKey(mvInfo.owner || SPL_TOKEN_PROGRAM_ID.toBase58()).toBytes(),
          BigInt(mvInfo.lamports),
          false,
          true,
          mvDecoded.raw
        );
      }
    }

    const balances: DevnetVaultBalances = {
      slot: this.latestSlot,
      updatedAtMs: Date.now(),
      insuranceVaultPubkey: this.insuranceVaultPk,
      insuranceVaultUsdcMicro,
      jitosolVaultPubkey: jitoVaultStr,
      jitosolVaultLamports: jitoDecoded.amount,
      solVaultPubkey: solVaultStr,
      solVaultLamports,
      marketVaultUsdcByMarketId,
      totalUsdcVaultMicro,
    };
    this.latestVaultBalances = balances;
    this.opts.onVaultBalancesUpdated?.(balances);
    return balances;
  }

  async bootstrapSnapshot(): Promise<number> {
    await this.fetchSlot().catch(() => 0);

    const zstdOk = await isZstdSupported();
    const preferredEncoding: "base64+zstd" | "base64" = zstdOk ? "base64+zstd" : "base64";
    // `[P1-8]`: Default strictly to explicit `dataSize`-filtered `getProgramAccounts` queries across
    // all canonical MERIDIAN PDA classes (avoids unfiltered RPC bans and scales cleanly on Mainnet).
    const dataSizes = [512, 1_024, 1_280, 128, 4_096, 1_152, 9_264, 256, 131_072];
    const items: Array<{
      pubkey: string;
      account: { data: [string, string] | string; lamports: number; owner?: string };
    }> = [];
    let anyOk = false;
    let allClassesSucceeded = true;
    let lastErr: unknown = null;
    for (const sz of dataSizes) {
      let fetched = false;
      for (const encoding of preferredEncoding === "base64+zstd"
        ? (["base64+zstd", "base64"] as const)
        : (["base64"] as const)) {
        try {
          const part = await this.rpcCall<typeof items>("getProgramAccounts", [
            this.programIdStr,
            {
              encoding,
              commitment: "confirmed",
              filters: [{ dataSize: sz }],
            },
          ]);
          if (Array.isArray(part)) items.push(...part);
          anyOk = true;
          fetched = true;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!fetched) {
        allClassesSucceeded = false;
      }
    }
    if (!anyOk && lastErr) {
      throw lastErr;
    }

    let count = 0;
    const seenKeys = new Set<string>();
    // Upsert GlobalConfig first so MarketState callbacks can resolve GlobalConfig immediately
    const decodedItems: Array<{ pubkey: string; data: Uint8Array; lamports: bigint; owner: string; isGlobal: boolean }> = [];
    for (const item of items ?? []) {
      seenKeys.add(item.pubkey);
      const dataField: [string, string] = Array.isArray(item.account.data)
        ? item.account.data
        : [item.account.data, "base64"];
      const data = await decodeAccountData(dataField);
      const isGlobal =
        data.byteLength >= GLOBAL_CONFIG_SIZE &&
        new DataView(data.buffer, data.byteOffset, 8).getBigUint64(0, true) === DISC_GLOBAL_CONFIG;
      decodedItems.push({
        pubkey: item.pubkey,
        data,
        lamports: BigInt(item.account.lamports),
        owner: item.account.owner ?? this.programIdStr,
        isGlobal,
      });
    }
    decodedItems.sort((a, b) => Number(b.isGlobal) - Number(a.isGlobal));

    // `[P1-8]`: Prune closed PDAs that were previously synced but disappeared after `0x09 CloseAccountRent`!
    // Strictly require `allClassesSucceeded === true` so a transient RPC failure (e.g. HTTP 429 on one
    // `dataSize` class) can NEVER mass-prune live accounts out of the arena!
    if (allClassesSucceeded) {
      for (const prevKey of Array.from(this.syncedProgramKeys)) {
        if (!seenKeys.has(prevKey)) {
          this.opts.arena.removeAccount(new PublicKey(prevKey).toBytes());
          this.syncedProgramKeys.delete(prevKey);
        }
      }
    }

    for (const entry of decodedItems) {
      const pkBytes = new PublicKey(entry.pubkey).toBytes();
      const ownerBytes = entry.owner === this.programIdStr
        ? this.programIdBytes
        : new PublicKey(entry.owner).toBytes();
      if (entry.lamports === 0n || entry.data.byteLength === 0) {
        this.opts.arena.removeAccount(pkBytes);
        this.syncedProgramKeys.delete(entry.pubkey);
        continue;
      }
      this.opts.arena.upsertAccount(
        pkBytes,
        ownerBytes,
        entry.lamports,
        false,
        true,
        entry.data
      );
      this.syncedProgramKeys.add(entry.pubkey);
      this.trackCustodyFromAccount(entry.data);
      this.opts.onAccountUpdated?.(entry.pubkey, entry.data, entry.lamports, entry.owner);
      count++;
    }

    // Hydrate SPL & SOL vault balances right after program accounts snapshot
    await this.fetchVaultBalances().catch(() => undefined);
    return count;
  }

  start(): void {
    if (this.closed) return;
    this.startPolling();
    void this.connectWs();
  }

  private startPolling(): void {
    if (this.pollTimer || this.closed) return;
    const intervalMs = Math.max(2_000, this.opts.pollIntervalMs ?? 8_000);
    this.pollTimer = setInterval(() => {
      if (this.closed || this.pollingInFlight) return;
      this.pollingInFlight = true;
      void this.fetchVaultBalances()
        .catch(() => undefined)
        .finally(() => {
          this.pollingInFlight = false;
        });
    }, intervalMs);
  }

  private async connectWs(): Promise<void> {
    if (this.closed) return;
    const zstdOk = await isZstdSupported();
    const encoding = zstdOk ? "base64+zstd" : "base64";
    const wsUrl = this.deriveWsUrl();
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "programSubscribe",
          params: [
            this.programIdStr,
            { encoding, commitment: "confirmed" },
          ],
        })
      );
    };

    ws.onmessage = async (evt) => {
      try {
        const msg = JSON.parse(String(evt.data)) as {
          id?: number;
          result?: number;
          method?: string;
          params?: {
            result?: {
              context?: { slot?: number };
              value?: {
                pubkey: string;
                account: { data: [string, string] | string; lamports: number; owner?: string };
              };
            };
          };
        };
        if (msg.id === 1 && typeof msg.result === "number") {
          this.subId = msg.result;
          return;
        }
        const ctxSlot = msg.params?.result?.context?.slot;
        if (typeof ctxSlot === "number" && ctxSlot > this.latestSlot) {
          this.latestSlot = ctxSlot;
          this.opts.arena.setClock(BigInt(ctxSlot), BigInt(Math.floor(Date.now() / 1000)));
          this.opts.onSlotUpdated?.(ctxSlot);
        }
        const val = msg.params?.result?.value;
        if (!val) return;
        const dataField: [string, string] = Array.isArray(val.account.data)
          ? val.account.data
          : [val.account.data, "base64"];
        const rawBytes = await decodeAccountData(dataField);
        const pkBytes = new PublicKey(val.pubkey).toBytes();
        const ownerStr = val.account.owner ?? this.programIdStr;
        const ownerBytes =
          ownerStr === this.programIdStr
            ? this.programIdBytes
            : new PublicKey(ownerStr).toBytes();
        const lamports = BigInt(val.account.lamports);
        // `[P1-8]`: Prune closed PDAs (`lamports == 0` or zero-length data after `0x09 CloseAccountRent`)!
        if (lamports === 0n || rawBytes.byteLength === 0) {
          this.opts.arena.removeAccount(pkBytes);
          this.syncedProgramKeys.delete(val.pubkey);
          return;
        }
        this.opts.arena.upsertAccount(
          pkBytes,
          ownerBytes,
          lamports,
          false,
          true,
          rawBytes
        );
        this.syncedProgramKeys.add(val.pubkey);
        this.trackCustodyFromAccount(rawBytes);
        this.opts.onAccountUpdated?.(val.pubkey, rawBytes, lamports, ownerStr);
      } catch {
        // Ignore malformed frames
      }
    };

    ws.onclose = () => {
      this.ws = null;
      this.subId = null;
      if (!this.closed) {
        this.reconnectTimer = setTimeout(() => {
          void this.connectWs();
        }, 2_000);
      }
    };

    ws.onerror = () => {
      // Handled by onclose reconnect
    };
  }

  stop(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.ws) {
      if (this.subId !== null && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "programUnsubscribe",
              params: [this.subId],
            })
          );
        } catch {
          // ignore
        }
      }
      this.ws.close();
      this.ws = null;
    }
  }
}

export async function decodeAccountData(dataField: [string, string]): Promise<Uint8Array> {
  const [b64, encoding] = dataField;
  const compressed = Uint8Array.from(Buffer.from(b64, "base64"));
  if (encoding === "base64+zstd") {
    const bunAny = Bun as unknown as {
      zstdDecompressSync?: (buf: Uint8Array) => Uint8Array;
    };
    if (typeof bunAny.zstdDecompressSync === "function") {
      return new Uint8Array(bunAny.zstdDecompressSync(compressed));
    }
    const zlib = await import("node:zlib");
    const zlibAny = zlib as unknown as { zstdDecompressSync?: (buf: Uint8Array) => Buffer };
    if (typeof zlibAny.zstdDecompressSync === "function") {
      return new Uint8Array(zlibAny.zstdDecompressSync(compressed));
    }
    throw new Error("base64+zstd received but no zstd decompressor available");
  }
  return compressed;
}
