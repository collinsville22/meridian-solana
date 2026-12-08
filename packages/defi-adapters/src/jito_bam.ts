/**
 * Jito BAM / ACE Execution Tiering & Bundle Submitter for Project MERIDIAN v2.
 *
 * Parity target:
 * - `crates/meridian-core/src/state.rs` (`BAM_FLAG_*`, `GovernanceTimelock::bam_ace_min_tip_lamports_k`)
 * - `crates/meridian-core/src/governance.rs` (`GOV_ACTION_SET_BAM_ACE_CONFIG`)
 *
 * Supports 3 execution tiers:
 * - `"STANDARD_RPC"`: standard Solana RPC `sendRawTransaction`
 * - `"ACE_PRIORITY"`: priority-fee RPC submission aligned with on-chain BAM/ACE flags
 * - `"JITO_BAM_BUNDLE"`: Jito Block Engine `sendBundle` JSON-RPC. On `mainnet-beta`, automatic
 *   RPC fallback is strictly limited to single-transaction bundles after an explicit pre-ingestion
 *   rejection (HTTP `429`/`503` or JSON-RPC `-32097`/`-32098`/`-32005`); multi-tx atomic bundles
 *   and ambiguous post-dispatch failures (timeout, `AbortError`, network/socket errors, HTTP
 *   `408`/`500`/`502`/`504`) ALWAYS throw `NonRetryableJitoError` so bundles never leak MEV,
 *   duplicate-broadcast, or split `[swapTx, tipTx]`. Devnet/localnet retain clean RPC fallback.
 */

import { PublicKey, SystemProgram } from "@solana/web3.js";
import type { TransactionInstruction } from "@solana/web3.js";
import { bytesToBase58 } from "@meridian/sdk";
import { BPS_DENOM, mulDivCeil } from "./constants.js";
import type { MeridianCluster } from "./constants.js";

// ============================================================================
// ON-CHAIN BAM / ACE CONSTANTS (1-TO-1 WITH `crates/meridian-core/src/state.rs`)
// ============================================================================

export const BAM_FLAG_ENABLED = 1 << 0;
export const BAM_FLAG_PRIORITY_REBATE = 1 << 1;
export const BAM_FLAG_REQUIRE_TIP_FLOOR = 1 << 2;
export const BAM_VALID_FLAGS_MASK =
  BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE | BAM_FLAG_REQUIRE_TIP_FLOOR;

/** Hard safety rail: maximum Jito BAM/ACE tip is strictly `<= 50_000_000` lamports (`0.05 SOL`). */
export const BAM_ACE_MAX_TIP_LAMPORTS = 50_000_000n;
/** Default minimum baseline tip for `JITO_BAM_BUNDLE` when no higher on-chain floor is set (`10_000` lamports). */
export const BAM_ACE_DEFAULT_BUNDLE_TIP_LAMPORTS = 10_000n;
/** Default minimum tip for `ACE_PRIORITY` tier (`1_000` lamports). */
export const BAM_ACE_DEFAULT_ACE_TIP_LAMPORTS = 1_000n;

export type BamAceExecutionTier =
  | "STANDARD_RPC"
  | "ACE_PRIORITY"
  | "JITO_BAM_BUNDLE";

export type JitoRegion =
  | "global"
  | "ny"
  | "amsterdam"
  | "frankfurt"
  | "tokyo"
  | "slc"
  | "dallas";

// ============================================================================
// OFFICIAL JITO MAINNET & DEVNET/TESTNET ENDPOINTS + TIP ACCOUNTS
// ============================================================================

export const JITO_MAINNET_BLOCK_ENGINE_URLS: Readonly<
  Record<"global" | "ny" | "amsterdam" | "frankfurt" | "tokyo" | "slc", string>
> = {
  global: "https://mainnet.block-engine.jito.wtf/api/v1/bundles",
  ny: "https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles",
  amsterdam: "https://amsterdam.mainnet.block-engine.jito.wtf/api/v1/bundles",
  frankfurt: "https://frankfurt.mainnet.block-engine.jito.wtf/api/v1/bundles",
  tokyo: "https://tokyo.mainnet.block-engine.jito.wtf/api/v1/bundles",
  slc: "https://slc.mainnet.block-engine.jito.wtf/api/v1/bundles",
};

/**
 * Official Jito Testnet/Devnet Block Engine endpoints.
 * Note: Jito does not guarantee persistent public Solana Devnet bundle infrastructure,
 * so `submitWithBamAceTiering` always supports automatic clean fallback to Solana RPC.
 */
export const JITO_DEVNET_BLOCK_ENGINE_URLS: Readonly<
  Record<"global" | "dallas" | "ny", string>
> = {
  global: "https://testnet.block-engine.jito.wtf/api/v1/bundles",
  dallas: "https://dallas.testnet.block-engine.jito.wtf/api/v1/bundles",
  ny: "https://ny.testnet.block-engine.jito.wtf/api/v1/bundles",
};

/** 8 Official Jito Foundation Mainnet Tip Accounts (`getTipAccounts`). */
export const JITO_MAINNET_TIP_ACCOUNTS: readonly string[] = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
];

/** 8 Official Jito Foundation Testnet / Devnet Tip Accounts (`getTipAccounts`). */
export const JITO_DEVNET_TIP_ACCOUNTS: readonly string[] = [
  "BkMx5bRzQeP6tUZgzEs3xeDWJfQiLYvNDqSgmGZKYJDq",
  "CwWZzvRgmxj9WLLhdoWUVrHZ1J8db3w2iptKuAitHqoC",
  "4uRnem4BfVpZBv7kShVxUYtcipscgZMSHi3B9CSL6gAA",
  "AzfhMPcx3qjbvCK3UUy868qmc5L451W341cpFqdL3EBe",
  "84DrGKhycCUGfLzw8hXsUYX9SnWdh2wW3ozsTPrC5xyg",
  "7aewvu8fMf1DK4fKoMXKfs3h3wpAQ7r7D8T1C71LmMF",
  "G2d63CEgKBdgtpYT2BuheYQ9HFuFCenuHLNyKVpqAuSD",
  "F7ThiQUBYiEcyaxpmMuUeACdoiSLKg4SZZ8JSfpFNwAf",
];

export interface JitoClusterConfig {
  readonly cluster: MeridianCluster;
  readonly blockEngineUrl: string;
  readonly tipAccounts: readonly string[];
  readonly fallbackToRpcOnUnavailable: boolean;
}

export function getJitoClusterConfig(
  cluster: MeridianCluster,
  region: JitoRegion = "global"
): JitoClusterConfig {
  if (cluster === "mainnet-beta") {
    const url =
      region === "ny" ||
      region === "amsterdam" ||
      region === "frankfurt" ||
      region === "tokyo" ||
      region === "slc"
        ? JITO_MAINNET_BLOCK_ENGINE_URLS[region]
        : JITO_MAINNET_BLOCK_ENGINE_URLS.global;
    return {
      cluster,
      blockEngineUrl: url,
      tipAccounts: JITO_MAINNET_TIP_ACCOUNTS,
      fallbackToRpcOnUnavailable: true,
    };
  }
  const devUrl =
    region === "dallas" || region === "ny"
      ? JITO_DEVNET_BLOCK_ENGINE_URLS[region]
      : JITO_DEVNET_BLOCK_ENGINE_URLS.global;
  return {
    cluster,
    blockEngineUrl: devUrl,
    tipAccounts: JITO_DEVNET_TIP_ACCOUNTS,
    fallbackToRpcOnUnavailable: true,
  };
}

/**
 * Decode packed on-chain `GovernanceTimelock::_reserved[0]` BAM/ACE configuration word.
 */
export interface DecodedOnChainBamAceConfig {
  readonly tierFlags: number;
  readonly enabled: boolean;
  readonly priorityRebate: boolean;
  readonly requireTipFloor: boolean;
  readonly makerRebateBoostBps: number;
  readonly bamAceMinTipLamportsK: number;
  readonly minTipLamports: bigint;
}

export function decodeOnChainBamAceConfigWord(
  packedWord: bigint
): DecodedOnChainBamAceConfig {
  const tierFlags = Number(packedWord & 0xffn);
  const makerRebateBoostBps = Number((packedWord >> 8n) & 0xffn);
  const bamAceMinTipLamportsK = Number((packedWord >> 16n) & 0xffffn);
  return {
    tierFlags,
    enabled: (tierFlags & BAM_FLAG_ENABLED) !== 0,
    priorityRebate: (tierFlags & BAM_FLAG_PRIORITY_REBATE) !== 0,
    requireTipFloor: (tierFlags & BAM_FLAG_REQUIRE_TIP_FLOOR) !== 0,
    makerRebateBoostBps,
    bamAceMinTipLamportsK,
    minTipLamports: BigInt(bamAceMinTipLamportsK) * 1_000n,
  };
}

// ============================================================================
// TIP CALCULATION & VALIDATED SYSTEM TRANSFER INSTRUCTION BUILDER
// ============================================================================

export interface ComputeBamAceTipParams {
  readonly tier: BamAceExecutionTier;
  /** On-chain `GovernanceTimelock.bam_ace_min_tip_lamports_k` (`u16`, units of `1_000` lamports). */
  readonly bamAceMinTipLamportsK?: number;
  /** Optional caller base tip in lamports (defaults to tier baseline). */
  readonly baseTipLamports?: bigint;
  /**
   * Urgency multiplier in bps (`10_000` = `1.00x`, `15_000` = `1.50x`, `25_000` = `2.50x`).
   * Integer-only — zero floats.
   */
  readonly urgencyMultiplierBps?: number;
  /** Optional caller cap in lamports (still strictly capped at `BAM_ACE_MAX_TIP_LAMPORTS = 50_000_000n`). */
  readonly maxTipLamports?: bigint;
}

/**
 * Compute deterministic BAM/ACE tip in lamports using pure integer math:
 * - Returns `0n` for `"STANDARD_RPC"` (unless caller explicitly wants non-zero tip floor? No — standard RPC carries `0n` Jito tip!).
 * - Strictly honors the on-chain floor `bamAceMinTipLamportsK * 1_000n`.
 * - Applies exact integer urgency multiplier (`ceil(base * urgencyMultiplierBps / 10_000)`).
 * - Hard-clamps to `<= 50_000_000n` lamports (`0.05 SOL`) safety rail!
 */
export function computeBamAceTipLamports(
  params: ComputeBamAceTipParams
): bigint {
  if (params.tier === "STANDARD_RPC") {
    return 0n;
  }

  const minTipK = params.bamAceMinTipLamportsK ?? 0;
  if (!Number.isInteger(minTipK) || minTipK < 0 || minTipK > 0xffff) {
    throw new RangeError(
      `Invalid bamAceMinTipLamportsK (must be u16): ${minTipK}`
    );
  }
  const onChainFloor = BigInt(minTipK) * 1_000n;

  const defaultBase =
    params.tier === "JITO_BAM_BUNDLE"
      ? BAM_ACE_DEFAULT_BUNDLE_TIP_LAMPORTS
      : BAM_ACE_DEFAULT_ACE_TIP_LAMPORTS;
  const callerBase =
    params.baseTipLamports !== undefined && params.baseTipLamports >= 0n
      ? params.baseTipLamports
      : defaultBase;

  const baseWithFloor = callerBase > onChainFloor ? callerBase : onChainFloor;

  const urgencyBps = params.urgencyMultiplierBps ?? 10_000;
  if (!Number.isInteger(urgencyBps) || urgencyBps < 10_000 || urgencyBps > 500_000) {
    throw new RangeError(
      `Invalid urgencyMultiplierBps (must be integer in 10_000..=500_000): ${urgencyBps}`
    );
  }

  const scaled = mulDivCeil(baseWithFloor, BigInt(urgencyBps), BPS_DENOM);
  const withFloor = scaled > onChainFloor ? scaled : onChainFloor;

  if (
    params.maxTipLamports !== undefined &&
    params.maxTipLamports > 0n &&
    params.maxTipLamports < onChainFloor
  ) {
    throw new RangeError(
      `Invalid maxTipLamports (${params.maxTipLamports.toString()}): below on-chain BAM/ACE tip floor ${onChainFloor.toString()}`
    );
  }

  const effectiveCap =
    params.maxTipLamports !== undefined &&
    params.maxTipLamports > 0n &&
    params.maxTipLamports < BAM_ACE_MAX_TIP_LAMPORTS
      ? params.maxTipLamports
      : BAM_ACE_MAX_TIP_LAMPORTS;

  // On-chain floor can never push above the hard 0.05 SOL safety rail.
  return withFloor > effectiveCap ? effectiveCap : withFloor;
}

/** Validate that a pubkey string is an official Jito tip account for the given cluster (or custom allowlist). */
export function isOfficialJitoTipAccount(
  tipAccount: string | PublicKey,
  cluster: MeridianCluster,
  customAllowlist?: readonly string[]
): boolean {
  const keyStr =
    typeof tipAccount === "string" ? tipAccount : tipAccount.toBase58();
  const list =
    customAllowlist ??
    (cluster === "mainnet-beta"
      ? JITO_MAINNET_TIP_ACCOUNTS
      : JITO_DEVNET_TIP_ACCOUNTS);
  return list.includes(keyStr);
}

/** Deterministically pick a validated Jito tip account by index (e.g. slot or nonce mod 8). */
export function selectJitoTipAccount(
  cluster: MeridianCluster,
  selectorIndex = 0
): PublicKey {
  const list =
    cluster === "mainnet-beta"
      ? JITO_MAINNET_TIP_ACCOUNTS
      : JITO_DEVNET_TIP_ACCOUNTS;
  const idx =
    ((Math.trunc(selectorIndex) % list.length) + list.length) % list.length;
  return new PublicKey(list[idx]!);
}

export interface BuildJitoTipInstructionParams {
  readonly payer: PublicKey;
  readonly tipLamports: bigint;
  readonly cluster?: MeridianCluster;
  /** Optional explicit Jito tip account (validated against official list unless `customTipAllowlist` provided). */
  readonly tipAccount?: PublicKey;
  /** Optional deterministic index `0..7` when `tipAccount` is omitted. */
  readonly tipAccountIndex?: number;
  readonly customTipAllowlist?: readonly string[];
}

/**
 * Build a validated `SystemProgram.transfer` instruction to an official Jito tip account.
 * Rejects non-positive tips, tips exceeding `50_000_000n` lamports (`0.05 SOL`), or unvalidated tip accounts.
 */
export function buildJitoTipInstruction(
  params: BuildJitoTipInstructionParams
): TransactionInstruction {
  const cluster = params.cluster ?? "mainnet-beta";
  if (params.tipLamports <= 0n) {
    throw new RangeError(
      `Invalid Jito tipLamports (must be > 0): ${params.tipLamports.toString()}`
    );
  }
  if (params.tipLamports > BAM_ACE_MAX_TIP_LAMPORTS) {
    throw new RangeError(
      `Jito tipLamports ${params.tipLamports.toString()} exceeds hard safety rail ${BAM_ACE_MAX_TIP_LAMPORTS.toString()}`
    );
  }

  const targetTipAccount =
    params.tipAccount ??
    selectJitoTipAccount(cluster, params.tipAccountIndex ?? 0);

  if (
    !isOfficialJitoTipAccount(
      targetTipAccount,
      cluster,
      params.customTipAllowlist
    )
  ) {
    throw new Error(
      `UnvalidatedJitoTipAccount: ${targetTipAccount.toBase58()} is not in official ${cluster} Jito tip account set`
    );
  }

  return SystemProgram.transfer({
    fromPubkey: params.payer,
    toPubkey: targetTipAccount,
    lamports: Number(params.tipLamports),
  });
}

// ============================================================================
// BAM / ACE TIERED BUNDLE & RPC SUBMITTER (WITH INJECTABLE TRANSPORT)
// ============================================================================

/**
 * Thrown for non-retryable or ambiguous Jito Block Engine responses (e.g. invalid JSON
 * or missing `bundleId` after HTTP 200, non-rate-limited mainnet JSON-RPC errors, or
 * non-retryable mainnet HTTP 4xx) so private MEV bundles NEVER silently leak to public
 * RPC or duplicate-broadcast.
 */
export class NonRetryableJitoError extends Error {
  public readonly statusCode?: number;
  public readonly rpcErrorCode?: number;

  public constructor(
    message: string,
    options?: { readonly statusCode?: number; readonly rpcErrorCode?: number }
  ) {
    super(message);
    this.name = "NonRetryableJitoError";
    this.statusCode = options?.statusCode;
    this.rpcErrorCode = options?.rpcErrorCode;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface JitoHttpResponse {
  readonly status: number;
  readonly body: string;
}

export interface BamAceTransport {
  /** Execute an HTTP POST JSON-RPC call to the Jito Block Engine `sendBundle` endpoint. */
  postJsonRpc(
    url: string,
    payload: string,
    timeoutMs: number
  ): Promise<JitoHttpResponse>;
  /** Submit a single raw signed transaction via standard Solana RPC `sendRawTransaction`. */
  sendRawTransaction(
    rawTransaction: Uint8Array,
    options?: { readonly skipPreflight?: boolean; readonly maxRetries?: number }
  ): Promise<string>;
}

export interface SubmitWithBamAceTieringParams {
  readonly tier: BamAceExecutionTier;
  readonly cluster: MeridianCluster;
  readonly region?: JitoRegion;
  /** Ordered serialized signed transaction(s). For bundles, `[tx1, tx2, ...]`; for RPC fallback, submitted sequentially. */
  readonly signedTransactions: readonly Uint8Array[];
  /** Optional custom Jito Block Engine URL override. */
  readonly blockEngineUrlOverride?: string;
  /** Optional timeout in milliseconds for Jito HTTP calls (default `5_000` ms). */
  readonly timeoutMs?: number;
  /** Optional standard Solana RPC endpoint URL used by default transport when `transport` is omitted. */
  readonly rpcUrl?: string;
  readonly skipPreflight?: boolean;
  readonly maxRetries?: number;
  /** Injectable transport for deterministic offline testing or custom RPC clients. */
  readonly transport?: BamAceTransport;
  /** When `true` (default), HTTP 429/503/timeout/network errors cleanly fall back to standard RPC. */
  readonly allowRpcFallback?: boolean;
  /**
   * On `"devnet"` / `"localnet"`, set `true` to force skipping Jito Block Engine and directly
   * fallback to standard RPC without making an external Jito call. Defaults to `false` so
   * explicit Devnet Block Engine / mock transport tests exercise the Jito path + fallback.
   */
  readonly skipJitoOnDevnet?: boolean;
}

export interface SubmitWithBamAceTieringResult {
  readonly requestedTier: BamAceExecutionTier;
  readonly executedTier: BamAceExecutionTier;
  readonly usedFallback: boolean;
  readonly fallbackReason?: string;
  readonly bundleId?: string;
  readonly signatures: readonly string[];
  readonly blockEngineUrl?: string;
}

interface JsonRpcResponseShape {
  readonly result?: unknown;
  readonly error?: {
    readonly code?: number;
    readonly message?: string;
  };
}

function encodeTxBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function createDefaultBamAceTransport(rpcUrl: string): BamAceTransport {
  return {
    async postJsonRpc(
      url: string,
      payload: string,
      timeoutMs: number
    ): Promise<JitoHttpResponse> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
          signal: controller.signal,
        });
        const body = await res.text();
        return { status: res.status, body };
      } finally {
        clearTimeout(timer);
      }
    },
    async sendRawTransaction(
      rawTransaction: Uint8Array,
      options?: { readonly skipPreflight?: boolean; readonly maxRetries?: number }
    ): Promise<string> {
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "sendTransaction",
        params: [
          encodeTxBase64(rawTransaction),
          {
            encoding: "base64",
            skipPreflight: options?.skipPreflight ?? false,
            maxRetries: options?.maxRetries ?? 3,
          },
        ],
      });
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      });
      const text = await res.text();
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Solana RPC sendTransaction HTTP ${res.status}: ${text}`);
      }
      const parsed = JSON.parse(text) as JsonRpcResponseShape;
      if (parsed.error) {
        throw new Error(
          `Solana RPC sendTransaction error (${parsed.error.code ?? -1}): ${parsed.error.message ?? "unknown"}`
        );
      }
      if (typeof parsed.result !== "string") {
        throw new Error("Solana RPC sendTransaction returned non-string signature");
      }
      return parsed.result;
    },
  };
}

/**
 * Explicit pre-ingestion HTTP rejection statuses safe for single-tx `mainnet-beta` RPC fallback.
 * Ambiguous statuses (`408`, `500`, `502`, `504`) are intentionally excluded on mainnet!
 */
function isMainnetPreIngestionRejectHttpStatus(status: number): boolean {
  return status === 429 || status === 503;
}

/**
 * Explicit pre-ingestion Jito JSON-RPC error codes (`rate-limited` / `service unavailable`)
 * safe for single-tx `mainnet-beta` RPC fallback.
 */
function isMainnetPreIngestionRejectRpcError(code: number): boolean {
  return code === -32097 || code === -32098 || code === -32005;
}

async function submitViaStandardRpc(
  transport: BamAceTransport,
  signedTransactions: readonly Uint8Array[],
  options: { readonly skipPreflight?: boolean; readonly maxRetries?: number }
): Promise<string[]> {
  const sigs: string[] = [];
  for (const tx of signedTransactions) {
    const sig = await transport.sendRawTransaction(tx, options);
    sigs.push(sig);
  }
  return sigs;
}

/**
 * Submit signed transaction(s) using MERIDIAN's 3-tier BAM/ACE execution pipeline:
 * - `"STANDARD_RPC"`: sends directly via `sendRawTransaction`.
 * - `"ACE_PRIORITY"`: sends directly via priority-fee `sendRawTransaction`.
 * - `"JITO_BAM_BUNDLE"`: submits a base58-encoded Jito `sendBundle` JSON-RPC request to the
 *   configured Mainnet/Devnet Block Engine URL, with automatic clean fallback to standard
 *   Solana RPC on HTTP 429/503/timeout/network failure/Devnet unavailability.
 */
export async function submitWithBamAceTiering(
  params: SubmitWithBamAceTieringParams
): Promise<SubmitWithBamAceTieringResult> {
  if (params.signedTransactions.length === 0) {
    throw new Error("EmptyTransactionList: signedTransactions must not be empty");
  }
  if (params.signedTransactions.length > 5 && params.tier === "JITO_BAM_BUNDLE") {
    throw new Error(
      `JitoBundleTooLarge: Jito bundles support at most 5 transactions, got ${params.signedTransactions.length}`
    );
  }

  const clusterCfg = getJitoClusterConfig(params.cluster, params.region);
  const blockEngineUrl =
    params.blockEngineUrlOverride ?? clusterCfg.blockEngineUrl;
  const timeoutMs = params.timeoutMs ?? 5_000;
  const allowFallback = params.allowRpcFallback ?? true;

  const transport =
    params.transport ??
    (() => {
      if (!params.rpcUrl) {
        throw new Error(
          "MissingTransport: provide either `transport` or `rpcUrl` to submitWithBamAceTiering"
        );
      }
      return createDefaultBamAceTransport(params.rpcUrl);
    })();

  const rpcOpts = {
    skipPreflight: params.skipPreflight,
    maxRetries: params.maxRetries,
  };

  if (params.tier === "STANDARD_RPC" || params.tier === "ACE_PRIORITY") {
    const signatures = await submitViaStandardRpc(
      transport,
      params.signedTransactions,
      rpcOpts
    );
    return {
      requestedTier: params.tier,
      executedTier: params.tier,
      usedFallback: false,
      signatures,
    };
  }

  // `JITO_BAM_BUNDLE` path
  if (
    params.skipJitoOnDevnet === true &&
    (params.cluster === "devnet" || params.cluster === "localnet")
  ) {
    const signatures = await submitViaStandardRpc(
      transport,
      params.signedTransactions,
      rpcOpts
    );
    return {
      requestedTier: "JITO_BAM_BUNDLE",
      executedTier: "STANDARD_RPC",
      usedFallback: true,
      fallbackReason: "DEVNET_JITO_SKIPPED",
      signatures,
      blockEngineUrl,
    };
  }

  const encodedTxs = params.signedTransactions.map((tx) => bytesToBase58(tx));
  const rpcPayload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "sendBundle",
    params: [encodedTxs],
  });

  const isMainnet = params.cluster === "mainnet-beta";
  const isMultiTxBundle = params.signedTransactions.length > 1;
  const canFallbackOnMainnet = allowFallback && !isMultiTxBundle;

  let fallbackReason: string | undefined;

  try {
    const response = await transport.postJsonRpc(
      blockEngineUrl,
      rpcPayload,
      timeoutMs
    );

    if (response.status >= 200 && response.status < 300) {
      let parsed: JsonRpcResponseShape;
      try {
        parsed = JSON.parse(response.body) as JsonRpcResponseShape;
      } catch {
        throw new NonRetryableJitoError(
          `JitoInvalidJsonResponse: ${response.body}`,
          { statusCode: response.status }
        );
      }
      if (parsed.error) {
        const msg = parsed.error.message ?? "Jito JSON-RPC error";
        const code = parsed.error.code ?? -32000;
        if (!isMainnet) {
          if (allowFallback) {
            fallbackReason = `JITO_RPC_ERROR_${code}: ${msg}`;
          } else {
            throw new NonRetryableJitoError(
              `JitoSendBundleError (${code}): ${msg}`,
              { statusCode: response.status, rpcErrorCode: code }
            );
          }
        } else if (
          canFallbackOnMainnet &&
          isMainnetPreIngestionRejectRpcError(code)
        ) {
          fallbackReason = `JITO_RPC_ERROR_${code}: ${msg}`;
        } else {
          throw new NonRetryableJitoError(
            isMultiTxBundle
              ? `JitoMultiTxMainnetNoFallback (${code}): ${msg}`
              : `JitoSendBundleError (${code}): ${msg}`,
            { statusCode: response.status, rpcErrorCode: code }
          );
        }
      } else if (typeof parsed.result === "string" && parsed.result.length > 0) {
        return {
          requestedTier: "JITO_BAM_BUNDLE",
          executedTier: "JITO_BAM_BUNDLE",
          usedFallback: false,
          bundleId: parsed.result,
          signatures: [],
          blockEngineUrl,
        };
      } else {
        throw new NonRetryableJitoError(
          "JitoSendBundleError: missing string bundleId in response",
          { statusCode: response.status }
        );
      }
    } else if (!isMainnet && allowFallback) {
      fallbackReason = `JITO_HTTP_${response.status}`;
    } else if (
      isMainnet &&
      canFallbackOnMainnet &&
      isMainnetPreIngestionRejectHttpStatus(response.status)
    ) {
      fallbackReason = `JITO_HTTP_${response.status}`;
    } else {
      throw new NonRetryableJitoError(
        isMainnet && isMultiTxBundle
          ? `JitoMultiTxMainnetNoFallback (HTTP ${response.status}): ${response.body}`
          : `JitoSendBundleHttpError (${response.status}): ${response.body}`,
        { statusCode: response.status }
      );
    }
  } catch (err: unknown) {
    if (err instanceof NonRetryableJitoError) {
      throw err;
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    // On mainnet-beta, ANY post-dispatch transport/timeout/AbortError/socket failure is ambiguous
    // (the bundle may already have been ingested by Jito Block Engine), so NEVER leak to public RPC!
    if (isMainnet) {
      throw new NonRetryableJitoError(
        `JitoAmbiguousMainnetTransportError: ${errMsg}`
      );
    }
    if (!allowFallback) {
      throw err;
    }
    fallbackReason = `JITO_TRANSPORT_ERROR: ${errMsg}`;
  }

  // Defense-in-depth: multi-tx atomic bundles must NEVER split sequentially on mainnet-beta.
  if (isMainnet && isMultiTxBundle) {
    throw new NonRetryableJitoError(
      "JitoMultiTxMainnetNoFallback: multi-transaction bundles cannot fall back to sequential RPC on mainnet-beta"
    );
  }

  const signatures = await submitViaStandardRpc(
    transport,
    params.signedTransactions,
    rpcOpts
  );
  return {
    requestedTier: "JITO_BAM_BUNDLE",
    executedTier: "STANDARD_RPC",
    usedFallback: true,
    fallbackReason,
    signatures,
    blockEngineUrl,
  };
}
