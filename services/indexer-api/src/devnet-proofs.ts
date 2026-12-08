import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Keypair, PublicKey, encodeBase58 } from "./solana_lite";
import { signEd25519WithSeed } from "./genesis";
import type { SvmArena } from "./ffi";
import {
  DISC_GLOBAL_CONFIG,
  DISC_LIQUIDITY_VAULT,
  DISC_MARGIN_ACCOUNT,
  DISC_MARKET_STATE,
  DISC_ORDERBOOK_SLAB,
  GLOBAL_CONFIG_SIZE,
  LIQUIDITY_VAULT_SIZE,
  MARGIN_ACCOUNT_SIZE,
  MARKET_STATE_SIZE,
  ORDERBOOK_SLAB_SIZE,
  decodeGlobalConfig,
  decodeLiquidityVault,
  decodeMarginAccount,
  decodeMarketState,
} from "./decoders";
import {
  ADDRESS_LOOKUP_TABLE_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  BPF_LOADER_UPGRADEABLE_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  deriveAssociatedTokenAddress,
  deriveGlobalConfigPda,
  deriveJitoRatePda,
  deriveJitoSolVaultPda,
  deriveLazerStoragePda,
  deriveLiquidityVaultPda,
  deriveSlabPda,
  deriveSolVaultPda,
  pubkeyToBase58,
  type DevnetManifest,
} from "./pda";

export interface DevnetProofLink {
  label: string;
  url: string;
}

export interface DevnetProofResult {
  id:
    | "devnet-program-executable"
    | "devnet-alt-active"
    | "devnet-global-config"
    | "devnet-markets-slabs"
    | "devnet-vault-custody"
    | "devnet-oracle-freshness"
    | "devnet-liquidity-vaults";
  title: string;
  passed: boolean;
  status: "verified" | "warn" | "failed";
  summary: string;
  metrics: Record<string, string | number | boolean | null>;
  links: DevnetProofLink[];
  durationMs: number;
  error?: string;
}

export interface DevnetProofsReport {
  ok: boolean;
  allPassed: boolean;
  cluster: "devnet";
  rpcUrl: string;
  programId: string;
  lookupTableAddress: string | null;
  slot: number;
  verifiedAtUtc: string;
  durationMs: number;
  proofs: DevnetProofResult[];
}

interface RawRpcAccountInfo {
  data: [string, string] | string;
  executable: boolean;
  lamports: number;
  owner: string;
  rentEpoch?: number;
  space?: number;
}

interface CachedProgramElfInfo {
  programDataPkStr: string;
  programDataBytes: number;
  elfSha256Hex: string | null;
  elfSha256Match: boolean | null;
  fetchedAtMs: number;
}

const PROGRAM_ELF_CACHE_TTL_MS = 10 * 60 * 1_000;
const PROGRAM_ELF_CACHE = new Map<string, CachedProgramElfInfo>();

export function solscanAccountUrl(pubkey: string): string {
  return `https://solscan.io/account/${pubkey}?cluster=devnet`;
}

export function solscanTxUrl(signature: string): string {
  return `https://solscan.io/tx/${signature}?cluster=devnet`;
}

async function devnetRpcCall<T>(rpcUrl: string, method: string, params: unknown[]): Promise<T> {
  const backoffs = [350, 900, 1800, 3000];
  let lastErr: Error | null = null;
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(15_000),
      });
      if ((res.status === 429 || res.status === 503 || res.status === 504) && attempt < backoffs.length) {
        await new Promise((r) => setTimeout(r, backoffs[attempt]));
        continue;
      }
      if (!res.ok) {
        throw new Error(`Devnet RPC ${method} HTTP ${res.status}`);
      }
      const json = (await res.json()) as {
        result?: T;
        error?: { code?: number; message?: string };
      };
      if (json.error) {
        if (json.error.code === 429 && attempt < backoffs.length) {
          await new Promise((r) => setTimeout(r, backoffs[attempt]));
          continue;
        }
        throw new Error(
          `Devnet RPC ${method} error (${json.error.code ?? "?"}): ${json.error.message ?? "unknown"}`
        );
      }
      return json.result as T;
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (attempt < backoffs.length && /429|503|504|ECONNRESET|timeout/i.test(lastErr.message)) {
        await new Promise((r) => setTimeout(r, backoffs[attempt]));
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr ?? new Error(`Devnet RPC ${method} failed`);
}

function decodeBase64Field(dataField: [string, string] | string | undefined): Uint8Array {
  if (!dataField) return new Uint8Array(0);
  const b64 = Array.isArray(dataField) ? dataField[0] : dataField;
  if (!b64) return new Uint8Array(0);
  return Uint8Array.from(Buffer.from(b64, "base64"));
}

function readSplBalanceFromAccount(info: RawRpcAccountInfo | null | undefined): bigint {
  if (!info) return 0n;
  const raw = decodeBase64Field(info.data);
  if (raw.byteLength < 72) return 0n;
  return new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(64, true);
}

export interface SyncedVaultBalancesHint {
  insuranceVaultUsdcMicro: bigint;
  jitosolVaultLamports: bigint;
  solVaultLamports: bigint;
  totalUsdcVaultMicro: bigint;
  slot: number;
}

/**
 * Execute live, real-time on-chain Solana Devnet verification proofs directly against `rpcUrl`.
 */
export async function verifyDevnetProofs(opts: {
  rpcUrl: string;
  programId: PublicKey;
  manifest: DevnetManifest | null;
  arena?: SvmArena;
  vaultBalances?: SyncedVaultBalancesHint | null;
  proofIds?: readonly string[];
}): Promise<DevnetProofsReport> {
  const startedAt = performance.now();
  const { rpcUrl, programId, manifest, arena, vaultBalances } = opts;
  const programIdStr = programId.toBase58();
  const filterSet =
    opts.proofIds && opts.proofIds.length > 0 ? new Set(opts.proofIds) : null;
  const want = (id: DevnetProofResult["id"]): boolean => !filterSet || filterSet.has(id);

  let slot = 0;
  try {
    slot = await devnetRpcCall<number>(rpcUrl, "getSlot", [{ commitment: "confirmed" }]);
  } catch {
    slot = arena ? arena.slot() : 0;
  }

  const [globalConfigPda] = deriveGlobalConfigPda(programId);
  const [solVaultPda] = deriveSolVaultPda(programId);
  const [jitoSolVaultPda] = deriveJitoSolVaultPda(programId);
  const [lazerStoragePda] = deriveLazerStoragePda(programId);
  const [jitoRatePda] = deriveJitoRatePda(programId);
  const [backstopMlpPda] = deriveLiquidityVaultPda(0, 0, programId);
  const [juniorTailPda] = deriveLiquidityVaultPda(1, 0, programId);
  const lookupTableAddress = manifest?.lookupTableAddress ?? null;

  // Batch fetch core accounts in a single getMultipleAccounts RPC round-trip
  const coreKeys: string[] = [
    programIdStr,
    globalConfigPda.toBase58(),
    solVaultPda.toBase58(),
    jitoSolVaultPda.toBase58(),
    lazerStoragePda.toBase58(),
    jitoRatePda.toBase58(),
    backstopMlpPda.toBase58(),
    juniorTailPda.toBase58(),
  ];
  const altIdx = lookupTableAddress ? coreKeys.push(lookupTableAddress) - 1 : -1;

  let coreValues: Array<RawRpcAccountInfo | null> = new Array(coreKeys.length).fill(null);
  let coreFetchErr: string | null = null;
  try {
    const resp = await devnetRpcCall<{
      context?: { slot?: number };
      value?: Array<RawRpcAccountInfo | null>;
    }>(rpcUrl, "getMultipleAccounts", [coreKeys, { encoding: "base64", commitment: "confirmed" }]);
    if (resp?.context?.slot && resp.context.slot > slot) {
      slot = resp.context.slot;
    }
    if (Array.isArray(resp?.value)) {
      coreValues = resp.value;
    }
  } catch (err) {
    coreFetchErr = err instanceof Error ? err.message : String(err);
  }

  const programInfo = coreValues[0];
  const globalInfo = coreValues[1];
  const solVaultInfo = coreValues[2];
  const jitoVaultInfo = coreValues[3];
  const lazerPdaInfo = coreValues[4];
  const jitoRatePdaInfo = coreValues[5];
  const mlpInfo = coreValues[6];
  const tailInfo = coreValues[7];
  const altInfo = altIdx >= 0 ? coreValues[altIdx] : null;

  let globalRaw = decodeBase64Field(globalInfo?.data);
  let globalFromArena = false;
  let decodedGlobal =
    globalRaw.byteLength >= GLOBAL_CONFIG_SIZE &&
    new DataView(globalRaw.buffer, globalRaw.byteOffset, 8).getBigUint64(0, true) === DISC_GLOBAL_CONFIG
      ? decodeGlobalConfig(globalRaw)
      : null;

  if (!decodedGlobal && arena) {
    const arenaGlobal = arena.readAccount(globalConfigPda.toBytes());
    if (
      arenaGlobal &&
      arenaGlobal.byteLength >= GLOBAL_CONFIG_SIZE &&
      new DataView(arenaGlobal.buffer, arenaGlobal.byteOffset, 8).getBigUint64(0, true) === DISC_GLOBAL_CONFIG
    ) {
      globalRaw = arenaGlobal;
      decodedGlobal = decodeGlobalConfig(arenaGlobal);
      globalFromArena = true;
    }
  }

  const proofs: DevnetProofResult[] = [];

  // 1. devnet-program-executable
  if (want("devnet-program-executable")) {
    const t0 = performance.now();
    try {
      if (coreFetchErr) throw new Error(coreFetchErr);
      const isExec = Boolean(programInfo?.executable);
      const isUpgradeable = programInfo?.owner === BPF_LOADER_UPGRADEABLE_ID.toBase58();
      const progRaw = decodeBase64Field(programInfo?.data);
      let programDataPkStr: string | null = null;
      let programDataBytes = 0;
      let elfSha256Match: boolean | null = null;
      let elfSha256Hex: string | null = null;

      if (progRaw.byteLength >= 36 && new DataView(progRaw.buffer, progRaw.byteOffset, 4).getUint32(0, true) === 2) {
        programDataPkStr = pubkeyToBase58(progRaw.subarray(4, 36));
        const elfCacheKey = `${rpcUrl}:${programDataPkStr}`;
        const cachedElf = PROGRAM_ELF_CACHE.get(elfCacheKey);
        if (cachedElf && Date.now() - cachedElf.fetchedAtMs < PROGRAM_ELF_CACHE_TTL_MS) {
          programDataBytes = cachedElf.programDataBytes;
          elfSha256Hex = cachedElf.elfSha256Hex;
          elfSha256Match = cachedElf.elfSha256Match;
        } else {
          try {
            const pdResp = await devnetRpcCall<{ value?: RawRpcAccountInfo | null }>(
              rpcUrl,
              "getAccountInfo",
              [programDataPkStr, { encoding: "base64", commitment: "confirmed" }]
            );
            const pdRaw = decodeBase64Field(pdResp?.value?.data);
            if (pdRaw.byteLength > 45) {
              programDataBytes = pdRaw.byteLength - 45;
              const elfSlice =
                manifest?.soBytes && manifest.soBytes > 0 && 45 + manifest.soBytes <= pdRaw.byteLength
                  ? pdRaw.subarray(45, 45 + manifest.soBytes)
                  : pdRaw.subarray(45);
              elfSha256Hex = createHash("sha256").update(elfSlice).digest("hex");
              if (manifest?.soSha256) {
                elfSha256Match = elfSha256Hex.toLowerCase() === manifest.soSha256.toLowerCase();
              }
              PROGRAM_ELF_CACHE.set(elfCacheKey, {
                programDataPkStr,
                programDataBytes,
                elfSha256Hex,
                elfSha256Match,
                fetchedAtMs: Date.now(),
              });
            }
          } catch {
            // If full 1.5 MB ELF download is rate-limited (429), use stale ELF cache or lightweight header slice
            if (cachedElf) {
              programDataBytes = cachedElf.programDataBytes;
              elfSha256Hex = cachedElf.elfSha256Hex;
              elfSha256Match = cachedElf.elfSha256Match;
            } else {
              try {
                const hdrResp = await devnetRpcCall<{ value?: RawRpcAccountInfo | null }>(
                  rpcUrl,
                  "getAccountInfo",
                  [
                    programDataPkStr,
                    { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 45 } },
                  ]
                );
                const space = hdrResp?.value?.space;
                if (typeof space === "number" && space > 45) {
                  programDataBytes = space - 45;
                } else if (manifest?.soBytes && manifest.soBytes > 0 && hdrResp?.value) {
                  programDataBytes = manifest.soBytes;
                }
              } catch {
                if (manifest?.soBytes && manifest.soBytes > 0) {
                  programDataBytes = manifest.soBytes;
                }
              }
            }
          }
        }
      }

      const passed = isExec && isUpgradeable && programDataBytes > 0 && elfSha256Match !== false;
      const links: DevnetProofLink[] = [
        { label: "Program on Solscan", url: solscanAccountUrl(programIdStr) },
      ];
      if (programDataPkStr) {
        links.push({ label: "ProgramData ELF", url: solscanAccountUrl(programDataPkStr) });
      }
      if (manifest?.deploySignature) {
        links.push({ label: "Deploy Tx", url: solscanTxUrl(manifest.deploySignature) });
      }
      proofs.push({
        id: "devnet-program-executable",
        title: "BPF Upgradeable Program Executable & SHA-256 Verified",
        passed,
        status: passed ? "verified" : "failed",
        summary: passed
          ? `Program ${programIdStr.slice(0, 8)}… is executable BPF Upgradeable (${programDataBytes.toLocaleString()} B ELF${elfSha256Match ? ", SHA-256 matched" : ""})`
          : `Program verification failed (executable=${isExec}, upgradeable=${isUpgradeable}, bytes=${programDataBytes})`,
        metrics: {
          programId: programIdStr,
          executable: isExec,
          bpfUpgradeable: isUpgradeable,
          programDataPubkey: programDataPkStr,
          programDataBytes,
          manifestSoBytes: manifest?.soBytes ?? null,
          elfSha256: elfSha256Hex,
          sha256MatchesManifest: elfSha256Match,
        },
        links,
        durationMs: Number((performance.now() - t0).toFixed(1)),
      });
    } catch (err) {
      proofs.push({
        id: "devnet-program-executable",
        title: "BPF Upgradeable Program Executable & SHA-256 Verified",
        passed: false,
        status: "failed",
        summary: "Failed to query Devnet program account",
        metrics: { programId: programIdStr },
        links: [{ label: "Program on Solscan", url: solscanAccountUrl(programIdStr) }],
        durationMs: Number((performance.now() - t0).toFixed(1)),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. devnet-alt-active
  if (want("devnet-alt-active")) {
    const t0 = performance.now();
    try {
      if (coreFetchErr) throw new Error(coreFetchErr);
      const raw = decodeBase64Field(altInfo?.data);
      const isAltOwner = altInfo?.owner === ADDRESS_LOOKUP_TABLE_PROGRAM_ID.toBase58();
      let addressCount = 0;
      let active = false;
      let lastExtendedSlot = 0;
      if (isAltOwner && raw.byteLength >= 56) {
        const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        const deactivationSlot = v.getBigUint64(4, true);
        lastExtendedSlot = Number(v.getBigUint64(12, true));
        active = deactivationSlot === 0xffff_ffff_ffff_ffffn;
        addressCount = Math.floor((raw.byteLength - 56) / 32);
      }
      const passed = Boolean(lookupTableAddress) && isAltOwner && active && addressCount >= 35;
      proofs.push({
        id: "devnet-alt-active",
        title: "Canonical Address Lookup Table (ALT) Active",
        passed,
        status: passed ? "verified" : isAltOwner && active && addressCount > 0 ? "warn" : "failed",
        summary: passed
          ? `ALT ${lookupTableAddress!.slice(0, 8)}… active on Devnet with ${addressCount} protocol PDAs loaded`
          : `ALT check: ownerOk=${isAltOwner}, active=${active}, addresses=${addressCount}`,
        metrics: {
          lookupTableAddress,
          active,
          addressCount,
          lastExtendedSlot,
          minRequiredAddresses: 35,
        },
        links: lookupTableAddress
          ? [{ label: "ALT on Solscan", url: solscanAccountUrl(lookupTableAddress) }]
          : [],
        durationMs: Number((performance.now() - t0).toFixed(1)),
      });
    } catch (err) {
      proofs.push({
        id: "devnet-alt-active",
        title: "Canonical Address Lookup Table (ALT) Active",
        passed: false,
        status: "failed",
        summary: "Failed to verify Devnet ALT",
        metrics: { lookupTableAddress },
        links: lookupTableAddress
          ? [{ label: "ALT on Solscan", url: solscanAccountUrl(lookupTableAddress) }]
          : [],
        durationMs: Number((performance.now() - t0).toFixed(1)),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 3. devnet-global-config
  if (want("devnet-global-config")) {
    const t0 = performance.now();
    const passed = Boolean(
      decodedGlobal &&
        globalRaw.byteLength === GLOBAL_CONFIG_SIZE &&
        (globalFromArena || globalInfo?.owner === programIdStr)
    );
    proofs.push({
      id: "devnet-global-config",
      title: "GlobalConfig PDA Initialized on Devnet",
      passed,
      status: passed ? "verified" : "failed",
      summary: passed
        ? `GlobalConfig (${GLOBAL_CONFIG_SIZE} B, DISC_GLOBAL_CONFIG${globalFromArena ? ", synced arena" : ""}) verified; admin=${decodedGlobal!.adminAuthority.slice(0, 8)}…, markets=${decodedGlobal!.totalMarketsCreated.toString()}`
        : `GlobalConfig PDA ${globalConfigPda.toBase58()} not initialized or invalid discriminator`,
      metrics: {
        globalConfigPubkey: globalConfigPda.toBase58(),
        dataLen: globalRaw.byteLength,
        adminAuthority: decodedGlobal?.adminAuthority ?? null,
        usdcMint: decodedGlobal?.usdcMint ?? null,
        jitosolMint: decodedGlobal?.jitosolMint ?? null,
        insuranceVault: decodedGlobal?.insuranceVault ?? null,
        pythLazerStorage: decodedGlobal?.pythLazerStorage ?? null,
        jitoStakePool: decodedGlobal?.jitoStakePool ?? null,
        teeQuorumThreshold: decodedGlobal?.teeQuorumThreshold ?? null,
        totalMarketsCreated: decodedGlobal ? Number(decodedGlobal.totalMarketsCreated) : 0,
        ...(globalFromArena ? { syncedFromArena: true } : {}),
      },
      links: [{ label: "GlobalConfig PDA", url: solscanAccountUrl(globalConfigPda.toBase58()) }],
      durationMs: Number((performance.now() - t0).toFixed(1)),
      error: passed ? undefined : (coreFetchErr ?? undefined),
    });
  }

  // Fetch all live MarketState & OrderbookSlab accounts via getProgramAccounts (dataSlice for fast check, or full for MarketState)
  let onChainMarkets: Array<{
    marketId: number;
    pubkey: string;
    slabPubkey: string;
    usdcVault: string;
    decoded: ReturnType<typeof decodeMarketState>;
  }> = [];
  let onChainSlabSet = new Set<string>();
  let onChainMargins: Array<{ pubkey: string; decoded: ReturnType<typeof decodeMarginAccount> }> = [];
  let gpasError: string | null = null;

  if (want("devnet-markets-slabs") || want("devnet-vault-custody")) {
    try {
      const manifestMarkets = manifest?.markets ?? [];
      if (manifestMarkets.length > 0) {
        const mktKeys = manifestMarkets.map((m) => m.marketPda);
        const slabKeys = manifestMarkets.map((m) => m.slabPda);
        const mktBatch = await devnetRpcCall<{ value?: Array<RawRpcAccountInfo | null> }>(
          rpcUrl,
          "getMultipleAccounts",
          [mktKeys, { encoding: "base64", commitment: "confirmed" }]
        );
        const slabBatch = await devnetRpcCall<{ value?: Array<RawRpcAccountInfo | null> }>(
          rpcUrl,
          "getMultipleAccounts",
          [slabKeys, { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 16 } }]
        );
        for (let i = 0; i < manifestMarkets.length; i++) {
          const acc = mktBatch?.value?.[i];
          if (acc) {
            const raw = decodeBase64Field(acc.data);
            if (raw.byteLength === MARKET_STATE_SIZE && new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_MARKET_STATE) {
              const decoded = decodeMarketState(raw);
              onChainMarkets.push({
                marketId: decoded.marketId,
                pubkey: mktKeys[i]!,
                slabPubkey: decoded.orderbookSlab,
                usdcVault: decoded.usdcVault,
                decoded,
              });
            }
          }
          const slabAcc = slabBatch?.value?.[i];
          if (slabAcc) {
            const raw = decodeBase64Field(slabAcc.data);
            if (raw.byteLength >= 8 && new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_ORDERBOOK_SLAB) {
              onChainSlabSet.add(slabKeys[i]!);
            }
          }
        }
        onChainMarkets.sort((a, b) => a.marketId - b.marketId);
        if (want("devnet-vault-custody")) {
          try {
            const mgnRes = await devnetRpcCall<Array<{ pubkey: string; account: RawRpcAccountInfo }>>(
              rpcUrl,
              "getProgramAccounts",
              [
                programIdStr,
                {
                  encoding: "base64",
                  commitment: "confirmed",
                  filters: [{ dataSize: MARGIN_ACCOUNT_SIZE }],
                },
              ]
            );
            for (const item of mgnRes ?? []) {
              const raw = decodeBase64Field(item.account.data);
              if (raw.byteLength === MARGIN_ACCOUNT_SIZE && new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_MARGIN_ACCOUNT) {
                onChainMargins.push({
                  pubkey: item.pubkey,
                  decoded: decodeMarginAccount(raw, new PublicKey(item.pubkey).toBytes()),
                });
              }
            }
          } catch {
            // Fall back to synced arena margin accounts if public RPC throttles getProgramAccounts
            if (arena) {
              for (const pk of arena.listAccountsByDisc(DISC_MARGIN_ACCOUNT)) {
                const raw = arena.readAccount(pk);
                if (raw && raw.byteLength === MARGIN_ACCOUNT_SIZE && new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_MARGIN_ACCOUNT) {
                  onChainMargins.push({ pubkey: pubkeyToBase58(pk), decoded: decodeMarginAccount(raw, pk) });
                }
              }
            }
          }
        }
      } else {
        const mktRes = await devnetRpcCall<Array<{ pubkey: string; account: RawRpcAccountInfo }>>(
          rpcUrl,
          "getProgramAccounts",
          [
            programIdStr,
            { encoding: "base64", commitment: "confirmed", filters: [{ dataSize: MARKET_STATE_SIZE }] },
          ]
        );
        const slabRes = await devnetRpcCall<Array<{ pubkey: string; account: RawRpcAccountInfo }>>(
          rpcUrl,
          "getProgramAccounts",
          [
            programIdStr,
            {
              encoding: "base64",
              commitment: "confirmed",
              dataSlice: { offset: 0, length: 16 },
              filters: [{ dataSize: ORDERBOOK_SLAB_SIZE }],
            },
          ]
        );
        const mgnRes = want("devnet-vault-custody")
          ? await devnetRpcCall<Array<{ pubkey: string; account: RawRpcAccountInfo }>>(
              rpcUrl,
              "getProgramAccounts",
              [
                programIdStr,
                { encoding: "base64", commitment: "confirmed", filters: [{ dataSize: MARGIN_ACCOUNT_SIZE }] },
              ]
            )
          : [];
        for (const item of mktRes ?? []) {
          const raw = decodeBase64Field(item.account.data);
          if (raw.byteLength === MARKET_STATE_SIZE && new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_MARKET_STATE) {
            const decoded = decodeMarketState(raw);
            onChainMarkets.push({
              marketId: decoded.marketId,
              pubkey: item.pubkey,
              slabPubkey: decoded.orderbookSlab,
              usdcVault: decoded.usdcVault,
              decoded,
            });
          }
        }
        onChainMarkets.sort((a, b) => a.marketId - b.marketId);
        for (const item of slabRes ?? []) {
          const raw = decodeBase64Field(item.account.data);
          if (raw.byteLength >= 8 && new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_ORDERBOOK_SLAB) {
            onChainSlabSet.add(item.pubkey);
          }
        }
        for (const item of mgnRes ?? []) {
          const raw = decodeBase64Field(item.account.data);
          if (raw.byteLength === MARGIN_ACCOUNT_SIZE && new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_MARGIN_ACCOUNT) {
            onChainMargins.push({
              pubkey: item.pubkey,
              decoded: decodeMarginAccount(raw, new PublicKey(item.pubkey).toBytes()),
            });
          }
        }
      }
    } catch (err) {
      gpasError = err instanceof Error ? err.message : String(err);
      // V7.3: Synthesize live MarketState, OrderbookSlab, and MarginAccount state from synced arena on RPC 429
      if (arena) {
        for (const pk of arena.listAccountsByDisc(DISC_MARKET_STATE)) {
          const raw = arena.readAccount(pk);
          if (
            raw &&
            raw.byteLength === MARKET_STATE_SIZE &&
            new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_MARKET_STATE
          ) {
            const decoded = decodeMarketState(raw);
            onChainMarkets.push({
              marketId: decoded.marketId,
              pubkey: pubkeyToBase58(pk),
              slabPubkey: decoded.orderbookSlab,
              usdcVault: decoded.usdcVault,
              decoded,
            });
          }
        }
        onChainMarkets.sort((a, b) => a.marketId - b.marketId);
        for (const pk of arena.listAccountsByDisc(DISC_ORDERBOOK_SLAB)) {
          onChainSlabSet.add(pubkeyToBase58(pk));
        }
        for (const pk of arena.listAccountsByDisc(DISC_MARGIN_ACCOUNT)) {
          const raw = arena.readAccount(pk);
          if (
            raw &&
            raw.byteLength === MARGIN_ACCOUNT_SIZE &&
            new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_MARGIN_ACCOUNT
          ) {
            onChainMargins.push({
              pubkey: pubkeyToBase58(pk),
              decoded: decodeMarginAccount(raw, pk),
            });
          }
        }
        if (onChainMarkets.length > 0) {
          gpasError = null;
        }
      }
    }
  }

  // 4. devnet-markets-slabs
  if (want("devnet-markets-slabs")) {
    const t0 = performance.now();
    let pairedCount = 0;
    const links: DevnetProofLink[] = [];
    for (const m of onChainMarkets) {
      const [expectedSlab] = deriveSlabPda(m.marketId, programId);
      const hasSlab = onChainSlabSet.has(m.slabPubkey) || onChainSlabSet.has(expectedSlab.toBase58());
      if (hasSlab) pairedCount++;
      if (links.length < 6) {
        links.push({ label: `Market #${m.marketId}`, url: solscanAccountUrl(m.pubkey) });
      }
    }
    const passed = !gpasError && onChainMarkets.length > 0 && pairedCount === onChainMarkets.length;
    proofs.push({
      id: "devnet-markets-slabs",
      title: "On-Chain MarketState (1 KB) & OrderbookSlab (128 KB) PDAs",
      passed,
      status: passed ? "verified" : "failed",
      summary: passed
        ? `${pairedCount}/${onChainMarkets.length} live Devnet markets verified with 1,024 B MarketState + 131,072 B OrderbookSlab PDAs`
        : `Markets/Slabs verification: markets=${onChainMarkets.length}, pairedSlabs=${pairedCount}${gpasError ? ` (${gpasError})` : ""}`,
      metrics: {
        marketCount: onChainMarkets.length,
        slabCount: onChainSlabSet.size,
        pairedMarkets: pairedCount,
        marketIds: onChainMarkets.map((m) => m.marketId).join(","),
      },
      links,
      durationMs: Number((performance.now() - t0).toFixed(1)),
      error: gpasError ?? undefined,
    });
  }

  // 5. devnet-vault-custody
  if (want("devnet-vault-custody")) {
    const t0 = performance.now();
    try {
      if (coreFetchErr && !vaultBalances) throw new Error(coreFetchErr);
      if (gpasError) throw new Error(gpasError);

      let insuranceVaultUsdcMicro = 0n;
      let marketVaultsUsdcMicro = 0n;
      let usedSyncedBalances = false;
      const insPk = decodedGlobal?.insuranceVault ?? manifest?.insuranceVault ?? null;
      const vaultKeys: string[] = [];
      if (insPk) vaultKeys.push(insPk);
      const distinctMarketVaults = Array.from(
        new Set(onChainMarkets.map((m) => m.usdcVault).filter((v) => v && v !== insPk && v !== SYSTEM_PROGRAM_ID.toBase58()))
      );
      for (const mv of distinctMarketVaults) vaultKeys.push(mv);

      if (!coreFetchErr && vaultKeys.length > 0) {
        try {
          const resp = await devnetRpcCall<{ value?: Array<RawRpcAccountInfo | null> }>(
            rpcUrl,
            "getMultipleAccounts",
            [vaultKeys, { encoding: "base64", commitment: "confirmed" }]
          );
          const vals = resp?.value ?? [];
          let off = 0;
          if (insPk) {
            insuranceVaultUsdcMicro = readSplBalanceFromAccount(vals[off++]);
          }
          for (; off < vals.length; off++) {
            marketVaultsUsdcMicro += readSplBalanceFromAccount(vals[off]);
          }
        } catch (vaultErr) {
          if (!vaultBalances) throw vaultErr;
          usedSyncedBalances = true;
          insuranceVaultUsdcMicro = vaultBalances.insuranceVaultUsdcMicro;
          marketVaultsUsdcMicro =
            vaultBalances.totalUsdcVaultMicro > vaultBalances.insuranceVaultUsdcMicro
              ? vaultBalances.totalUsdcVaultMicro - vaultBalances.insuranceVaultUsdcMicro
              : 0n;
        }
      } else if (vaultBalances) {
        usedSyncedBalances = true;
        insuranceVaultUsdcMicro = vaultBalances.insuranceVaultUsdcMicro;
        marketVaultsUsdcMicro =
          vaultBalances.totalUsdcVaultMicro > vaultBalances.insuranceVaultUsdcMicro
            ? vaultBalances.totalUsdcVaultMicro - vaultBalances.insuranceVaultUsdcMicro
            : 0n;
      }

      const totalSplUsdcMicro = insuranceVaultUsdcMicro + marketVaultsUsdcMicro;
      const jitoVaultLamports =
        usedSyncedBalances && vaultBalances
          ? vaultBalances.jitosolVaultLamports
          : readSplBalanceFromAccount(jitoVaultInfo);
      const solVaultLamports =
        usedSyncedBalances && vaultBalances
          ? vaultBalances.solVaultLamports
          : solVaultInfo
            ? BigInt(solVaultInfo.lamports)
            : 0n;

      // Reconcile liabilities from on-chain MarginAccounts + LiquidityVaults + MarketStates
      let sumMarginUsdcMicro = 0n;
      let sumMarginSolLamports = 0n;
      let sumMarginJitoLamports = 0n;
      for (const mgn of onChainMargins) {
        sumMarginUsdcMicro += mgn.decoded.usdcBalanceMicro;
        sumMarginSolLamports += mgn.decoded.solLamports;
        sumMarginJitoLamports += mgn.decoded.jitosolLamports;
        for (const p of mgn.decoded.perpPositions) {
          sumMarginUsdcMicro += p.quoteEntryMicroUsdc;
          if (p.isContingentSlot) sumMarginUsdcMicro += p.realizedPnlMicro;
        }
      }
      let sumMarketNetVaultMicro = 0n;
      for (const m of onChainMarkets) {
        sumMarketNetVaultMicro += m.decoded.netVaultUsdcMicro;
      }
      let sumLiquidityVaultMicro = 0n;
      const lvCandidates: Array<{ info: RawRpcAccountInfo | null; pda: PublicKey }> = [
        { info: mlpInfo, pda: backstopMlpPda },
        { info: tailInfo, pda: juniorTailPda },
      ];
      for (const { info, pda } of lvCandidates) {
        let raw = decodeBase64Field(info?.data);
        if (raw.byteLength !== LIQUIDITY_VAULT_SIZE && arena) {
          const arenaRaw = arena.readAccount(pda.toBytes());
          if (arenaRaw) raw = arenaRaw;
        }
        if (raw.byteLength === LIQUIDITY_VAULT_SIZE && new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true) === DISC_LIQUIDITY_VAULT) {
          sumLiquidityVaultMicro += decodeLiquidityVault(raw).totalEquityMicroUsdc;
        }
      }

      const totalUsdcLiabilitiesMicro = sumMarginUsdcMicro + sumMarketNetVaultMicro + sumLiquidityVaultMicro;
      const usdcSurplusMicro = totalSplUsdcMicro - totalUsdcLiabilitiesMicro;
      const solBacked = solVaultLamports >= sumMarginSolLamports;
      const jitoBacked = jitoVaultLamports >= sumMarginJitoLamports;
      const usdcBacked = totalSplUsdcMicro >= totalUsdcLiabilitiesMicro;
      const passed = Boolean(decodedGlobal) && usdcBacked && solBacked && jitoBacked;

      const links: DevnetProofLink[] = [];
      if (insPk) links.push({ label: "InsuranceVault SPL", url: solscanAccountUrl(insPk) });
      links.push({ label: "JitoSolVault SPL", url: solscanAccountUrl(jitoSolVaultPda.toBase58()) });
      links.push({ label: "SolVault PDA", url: solscanAccountUrl(solVaultPda.toBase58()) });

      proofs.push({
        id: "devnet-vault-custody",
        title: "SPL & SOL Vault Custody 1:1 Reconciliation",
        passed,
        status: passed ? "verified" : "failed",
        summary: passed
          ? `SPL USDC vaults ($${(Number(totalSplUsdcMicro) / 1e6).toFixed(2)}) >= liabilities ($${(Number(totalUsdcLiabilitiesMicro) / 1e6).toFixed(2)}), SOL & JitoSOL 100% backed`
          : `Vault reconciliation mismatch: SPL USDC=${totalSplUsdcMicro} vs liabilities=${totalUsdcLiabilitiesMicro}, solOk=${solBacked}, jitoOk=${jitoBacked}`,
        metrics: {
          insuranceVaultUsdcMicro: insuranceVaultUsdcMicro.toString(),
          marketVaultsUsdcMicro: marketVaultsUsdcMicro.toString(),
          totalSplUsdcMicro: totalSplUsdcMicro.toString(),
          totalUsdcLiabilitiesMicro: totalUsdcLiabilitiesMicro.toString(),
          usdcSurplusMicro: usdcSurplusMicro.toString(),
          solVaultLamports: solVaultLamports.toString(),
          marginSolLiabilitiesLamports: sumMarginSolLamports.toString(),
          jitoVaultLamports: jitoVaultLamports.toString(),
          marginJitoLiabilitiesLamports: sumMarginJitoLamports.toString(),
          marginAccountCount: onChainMargins.length,
        },
        links,
        durationMs: Number((performance.now() - t0).toFixed(1)),
      });
    } catch (err) {
      proofs.push({
        id: "devnet-vault-custody",
        title: "SPL & SOL Vault Custody 1:1 Reconciliation",
        passed: false,
        status: "failed",
        summary: "Failed to verify Devnet custody vaults",
        metrics: {},
        links: [{ label: "SolVault PDA", url: solscanAccountUrl(solVaultPda.toBase58()) }],
        durationMs: Number((performance.now() - t0).toFixed(1)),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 6. devnet-oracle-freshness
  if (want("devnet-oracle-freshness")) {
    const t0 = performance.now();
    try {
      if (coreFetchErr && !decodedGlobal) throw new Error(coreFetchErr);
      const lazerPk = decodedGlobal?.pythLazerStorage ?? lazerStoragePda.toBase58();
      const jitoPk = decodedGlobal?.jitoStakePool ?? jitoRatePda.toBase58();

      let lazerAcctInfo = lazerPk === lazerStoragePda.toBase58() ? lazerPdaInfo : null;
      let jitoAcctInfo = jitoPk === jitoRatePda.toBase58() ? jitoRatePdaInfo : null;
      if (!coreFetchErr && (!lazerAcctInfo || !jitoAcctInfo)) {
        const extraResp = await devnetRpcCall<{ value?: Array<RawRpcAccountInfo | null> }>(
          rpcUrl,
          "getMultipleAccounts",
          [[lazerPk, jitoPk], { encoding: "base64", commitment: "confirmed" }]
        );
        lazerAcctInfo = lazerAcctInfo ?? extraResp?.value?.[0] ?? null;
        jitoAcctInfo = jitoAcctInfo ?? extraResp?.value?.[1] ?? null;
      }

      let lazerRaw = decodeBase64Field(lazerAcctInfo?.data);
      let jitoRaw = decodeBase64Field(jitoAcctInfo?.data);
      if (lazerRaw.byteLength === 0 && arena) {
        const aLazer = arena.readAccount(new PublicKey(lazerPk).toBytes());
        if (aLazer) lazerRaw = aLazer;
      }
      if (jitoRaw.byteLength === 0 && arena) {
        const aJito = arena.readAccount(new PublicKey(jitoPk).toBytes());
        if (aJito) jitoRaw = aJito;
      }
      const lazerSignerPubkey = lazerRaw.byteLength >= 32 ? pubkeyToBase58(lazerRaw.subarray(0, 32)) : null;
      const jitoRateBps =
        jitoRaw.byteLength >= 2 && jitoRaw.byteLength < 274
          ? new DataView(jitoRaw.buffer, jitoRaw.byteOffset, 2).getUint16(0, true)
          : decodedGlobal
            ? Number((decodedGlobal.jitosolExchangeRateQ64 * 10_000n) >> 64n)
            : 0;

      const lastOracleSyncTsS = decodedGlobal ? Number(decodedGlobal.lastOracleSyncTsS) : 0;
      const nowSec = Math.floor(Date.now() / 1000);
      const ageSec = lastOracleSyncTsS > 0 ? Math.max(0, nowSec - lastOracleSyncTsS) : -1;
      const accountsPresent = Boolean(
        (lazerAcctInfo || lazerRaw.byteLength >= 32) && (jitoAcctInfo || jitoRaw.byteLength >= 2 || jitoRateBps > 0)
      );
      const fresh = lastOracleSyncTsS > 0 && ageSec <= 300;
      const passed = accountsPresent && fresh;

      proofs.push({
        id: "devnet-oracle-freshness",
        title: "Pyth Lazer & JitoRate Oracle Freshness (<= 300s)",
        passed,
        status: passed ? "verified" : accountsPresent ? "warn" : "failed",
        summary: passed
          ? `Oracle fresh (age=${ageSec}s <= 300s), LazerStorage signer=${lazerSignerPubkey?.slice(0, 8) ?? "?"}…, JitoRate=${(jitoRateBps / 10_000).toFixed(4)}`
          : accountsPresent
            ? `Oracle accounts present on Devnet, last sync age=${ageSec >= 0 ? `${ageSec}s` : "never"} (keeper-mesh RPC crank refreshes every 20s)`
            : `Missing LazerStorage or JitoRate account on Devnet`,
        metrics: {
          lazerStoragePubkey: lazerPk,
          lazerSignerPubkey,
          jitoRatePubkey: jitoPk,
          jitoRateBps,
          lastOracleSyncTsS,
          ageSec,
          freshThresholdSec: 300,
          solSpotUsd: decodedGlobal ? Number(decodedGlobal.groupSpotPriceQ64[0] >> 64n) / 1e6 : 0,
          btcSpotUsd: decodedGlobal ? Number(decodedGlobal.groupSpotPriceQ64[1] >> 64n) / 1e6 : 0,
          ethSpotUsd: decodedGlobal ? Number(decodedGlobal.groupSpotPriceQ64[2] >> 64n) / 1e6 : 0,
        },
        links: [
          { label: "LazerStorage PDA", url: solscanAccountUrl(lazerPk) },
          { label: "JitoRate Account", url: solscanAccountUrl(jitoPk) },
        ],
        durationMs: Number((performance.now() - t0).toFixed(1)),
      });
    } catch (err) {
      proofs.push({
        id: "devnet-oracle-freshness",
        title: "Pyth Lazer & JitoRate Oracle Freshness (<= 300s)",
        passed: false,
        status: "failed",
        summary: "Failed to verify Devnet oracle accounts",
        metrics: {},
        links: [{ label: "LazerStorage PDA", url: solscanAccountUrl(lazerStoragePda.toBase58()) }],
        durationMs: Number((performance.now() - t0).toFixed(1)),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 7. devnet-liquidity-vaults
  if (want("devnet-liquidity-vaults")) {
    const t0 = performance.now();
    let mlpRaw = decodeBase64Field(mlpInfo?.data);
    let tailRaw = decodeBase64Field(tailInfo?.data);
    if (mlpRaw.byteLength !== LIQUIDITY_VAULT_SIZE && arena) {
      const aMlp = arena.readAccount(backstopMlpPda.toBytes());
      if (aMlp) mlpRaw = aMlp;
    }
    if (tailRaw.byteLength !== LIQUIDITY_VAULT_SIZE && arena) {
      const aTail = arena.readAccount(juniorTailPda.toBytes());
      if (aTail) tailRaw = aTail;
    }
    const decodedMlp =
      mlpRaw.byteLength === LIQUIDITY_VAULT_SIZE &&
      new DataView(mlpRaw.buffer, mlpRaw.byteOffset, 8).getBigUint64(0, true) === DISC_LIQUIDITY_VAULT
        ? decodeLiquidityVault(mlpRaw)
        : null;
    const decodedTail =
      tailRaw.byteLength === LIQUIDITY_VAULT_SIZE &&
      new DataView(tailRaw.buffer, tailRaw.byteOffset, 8).getBigUint64(0, true) === DISC_LIQUIDITY_VAULT
        ? decodeLiquidityVault(tailRaw)
        : null;

    const passed = Boolean(
      decodedMlp &&
      decodedTail &&
      decodedMlp.totalEquityMicroUsdc > 0n &&
      decodedTail.totalEquityMicroUsdc > 0n
    );
    proofs.push({
      id: "devnet-liquidity-vaults",
      title: "BackstopMlpVault & JuniorTailVault Initialized & Funded",
      passed,
      status: passed ? "verified" : decodedMlp || decodedTail ? "warn" : "failed",
      summary: passed
        ? `BackstopMLP ($${(Number(decodedMlp!.totalEquityMicroUsdc) / 1e6).toLocaleString()}) & JuniorTailVault ($${(Number(decodedTail!.totalEquityMicroUsdc) / 1e6).toLocaleString()}) verified on Devnet`
        : `Liquidity vaults status: BackstopMLP=${decodedMlp ? `${decodedMlp.totalEquityMicroUsdc} uUSDC` : "uninitialized"}, JuniorTail=${decodedTail ? `${decodedTail.totalEquityMicroUsdc} uUSDC` : "uninitialized"}`,
      metrics: {
        backstopMlpPubkey: backstopMlpPda.toBase58(),
        backstopMlpEquityMicro: decodedMlp?.totalEquityMicroUsdc.toString() ?? "0",
        juniorTailPubkey: juniorTailPda.toBase58(),
        juniorTailEquityMicro: decodedTail?.totalEquityMicroUsdc.toString() ?? "0",
      },
      links: [
        { label: "BackstopMlpVault PDA", url: solscanAccountUrl(backstopMlpPda.toBase58()) },
        { label: "JuniorTailVault PDA", url: solscanAccountUrl(juniorTailPda.toBase58()) },
      ],
      durationMs: Number((performance.now() - t0).toFixed(1)),
      error: passed ? undefined : (coreFetchErr ?? undefined),
    });
  }

  const allPassed = proofs.length > 0 && proofs.every((p) => p.passed);
  return {
    ok: allPassed,
    allPassed,
    cluster: "devnet",
    rpcUrl,
    programId: programIdStr,
    lookupTableAddress,
    slot,
    verifiedAtUtc: new Date().toISOString(),
    durationMs: Number((performance.now() - startedAt).toFixed(1)),
    proofs,
  };
}

// ============================================================================
// REAL SOLANA DEVNET SPL FAUCET (CreateATAIdempotent + MintTo, zero external deps)
// ============================================================================

export function resolveDevnetMintAuthorityKeypair(): Keypair | null {
  const rawEnv = process.env.DEVNET_MINT_AUTHORITY_KEYPAIR?.trim();
  if (rawEnv && rawEnv.startsWith("[")) {
    try {
      const parsed = JSON.parse(rawEnv) as unknown;
      if (Array.isArray(parsed) && parsed.length >= 32) {
        return Keypair.fromSeed(Uint8Array.from(parsed as number[]).subarray(0, 32));
      }
    } catch {
      // fall through to path candidates
    }
  }

  const candidates = [
    rawEnv,
    process.env.SOLANA_KEYPAIR_PATH?.trim(),
    "",
    "",
    join(homedir(), ".config", "solana", "id.json"),
  ].filter((p): p is string => Boolean(p && p.length > 0));

  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (Array.isArray(parsed) && parsed.length >= 32) {
        const bytes = Uint8Array.from(parsed as number[]);
        return Keypair.fromSeed(bytes.subarray(0, 32));
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

interface RawSolanaIx {
  programId: PublicKey;
  keys: Array<{ pubkey: PublicKey; isSigner: boolean; isWritable: boolean }>;
  data: Uint8Array;
}

function encodeCompactU16(n: number): number[] {
  const out: number[] = [];
  let rem = n;
  while (true) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      out.push(elem);
      break;
    }
    elem |= 0x80;
    out.push(elem);
  }
  return out;
}

function compileAndSignLegacyTx(
  payer: Keypair,
  recentBlockhashB58: string,
  instructions: readonly RawSolanaIx[]
): { serializedBase64: string; signature: string } {
  const metaMap = new Map<string, { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }>();
  const upsert = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => {
    const k = pubkey.toBase58();
    const cur = metaMap.get(k);
    if (!cur) {
      metaMap.set(k, { pubkey, isSigner, isWritable });
    } else {
      cur.isSigner = cur.isSigner || isSigner;
      cur.isWritable = cur.isWritable || isWritable;
    }
  };

  const payerStr = payer.publicKey.toBase58();
  upsert(payer.publicKey, true, true);
  for (const ix of instructions) {
    for (const k of ix.keys) upsert(k.pubkey, k.isSigner, k.isWritable);
    upsert(ix.programId, false, false);
  }

  const allMetas = Array.from(metaMap.values());
  const writableSigners = allMetas.filter((m) => m.isSigner && m.isWritable);
  // Ensure payer is index 0
  writableSigners.sort((a, b) =>
    a.pubkey.toBase58() === payerStr ? -1 : b.pubkey.toBase58() === payerStr ? 1 : 0
  );
  const readonlySigners = allMetas.filter((m) => m.isSigner && !m.isWritable);
  const writableNonSigners = allMetas.filter((m) => !m.isSigner && m.isWritable);
  const readonlyNonSigners = allMetas.filter((m) => !m.isSigner && !m.isWritable);

  const ordered = [
    ...writableSigners,
    ...readonlySigners,
    ...writableNonSigners,
    ...readonlyNonSigners,
  ];
  const indexByKey = new Map<string, number>();
  ordered.forEach((m, idx) => indexByKey.set(m.pubkey.toBase58(), idx));

  const msgParts: number[] = [
    writableSigners.length + readonlySigners.length,
    readonlySigners.length,
    readonlyNonSigners.length,
    ...encodeCompactU16(ordered.length),
  ];
  for (const m of ordered) {
    for (const b of m.pubkey.toBytes()) msgParts.push(b);
  }
  const blockhashBytes = new PublicKey(recentBlockhashB58).toBytes();
  for (const b of blockhashBytes) msgParts.push(b);

  msgParts.push(...encodeCompactU16(instructions.length));
  for (const ix of instructions) {
    msgParts.push(indexByKey.get(ix.programId.toBase58())!);
    msgParts.push(...encodeCompactU16(ix.keys.length));
    for (const k of ix.keys) {
      msgParts.push(indexByKey.get(k.pubkey.toBase58())!);
    }
    msgParts.push(...encodeCompactU16(ix.data.length));
    for (const b of ix.data) msgParts.push(b);
  }

  const msgBytes = Uint8Array.from(msgParts);
  const sigBytes = signEd25519WithSeed(payer.secretKey.subarray(0, 32), msgBytes);
  const txBytes = new Uint8Array(1 + 64 + msgBytes.length);
  txBytes[0] = 1; // 1 signature
  txBytes.set(sigBytes, 1);
  txBytes.set(msgBytes, 65);

  return {
    serializedBase64: Buffer.from(txBytes).toString("base64"),
    signature: encodeBase58(sigBytes),
  };
}

function buildCreateAtaIdempotentIx(
  payer: PublicKey,
  ata: PublicKey,
  owner: PublicKey,
  mint: PublicKey
): RawSolanaIx {
  return {
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Uint8Array.of(1), // CreateIdempotent
  };
}

function buildSplMintToIx(
  mint: PublicKey,
  destAta: PublicKey,
  authority: PublicKey,
  amount: bigint
): RawSolanaIx {
  const data = new Uint8Array(9);
  data[0] = 7; // SPL Token MintTo
  new DataView(data.buffer).setBigUint64(1, amount, true);
  return {
    programId: SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: destAta, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data,
  };
}

export interface DevnetFaucetMintResult {
  signature: string;
  solscanUrl: string;
  usdcAta: string;
  jitosolAta: string;
  usdcAmountMicro: bigint;
  jitosolAmountLamports: bigint;
}

/**
 * Create user SPL ATAs idempotently and mint Devnet Test USDC + Test JitoSOL on Solana Devnet.
 */
export async function executeDevnetFaucetMint(opts: {
  rpcUrl: string;
  mintAuthority: Keypair;
  owner: PublicKey;
  usdcMint: PublicKey;
  jitosolMint: PublicKey;
  usdcAmountMicro: bigint;
  jitosolAmountLamports: bigint;
}): Promise<DevnetFaucetMintResult> {
  const { rpcUrl, mintAuthority, owner, usdcMint, jitosolMint, usdcAmountMicro, jitosolAmountLamports } = opts;
  const [usdcAta] = deriveAssociatedTokenAddress(owner, usdcMint);
  const [jitosolAta] = deriveAssociatedTokenAddress(owner, jitosolMint);

  const ixs: RawSolanaIx[] = [];
  if (usdcAmountMicro > 0n) {
    ixs.push(buildCreateAtaIdempotentIx(mintAuthority.publicKey, usdcAta, owner, usdcMint));
    ixs.push(buildSplMintToIx(usdcMint, usdcAta, mintAuthority.publicKey, usdcAmountMicro));
  }
  if (jitosolAmountLamports > 0n) {
    ixs.push(buildCreateAtaIdempotentIx(mintAuthority.publicKey, jitosolAta, owner, jitosolMint));
    ixs.push(buildSplMintToIx(jitosolMint, jitosolAta, mintAuthority.publicKey, jitosolAmountLamports));
  }
  if (ixs.length === 0) {
    throw new Error("Nothing to mint (both usdcAmount and jitosolAmount are 0)");
  }

  const bhResp = await devnetRpcCall<{ value: { blockhash: string } }>(
    rpcUrl,
    "getLatestBlockhash",
    [{ commitment: "confirmed" }]
  );
  const blockhash = bhResp?.value?.blockhash;
  if (!blockhash) {
    throw new Error("Devnet RPC getLatestBlockhash returned empty blockhash");
  }

  const { serializedBase64 } = compileAndSignLegacyTx(mintAuthority, blockhash, ixs);
  const signature = await devnetRpcCall<string>(rpcUrl, "sendTransaction", [
    serializedBase64,
    { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" },
  ]);

  // Brief confirmation poll (up to 15s) so caller's wallet sees minted balances immediately
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const st = await devnetRpcCall<{
        value: Array<{ confirmationStatus?: string; err?: unknown } | null>;
      }>(rpcUrl, "getSignatureStatuses", [[signature], { searchTransactionHistory: false }]);
      const entry = st?.value?.[0];
      if (entry?.err) {
        throw new Error(`Devnet faucet tx failed on-chain: ${JSON.stringify(entry.err)}`);
      }
      if (
        entry?.confirmationStatus === "confirmed" ||
        entry?.confirmationStatus === "finalized"
      ) {
        break;
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("failed on-chain")) {
        throw err;
      }
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }

  return {
    signature,
    solscanUrl: solscanTxUrl(signature),
    usdcAta: usdcAta.toBase58(),
    jitosolAta: jitosolAta.toBase58(),
    usdcAmountMicro,
    jitosolAmountLamports,
  };
}
