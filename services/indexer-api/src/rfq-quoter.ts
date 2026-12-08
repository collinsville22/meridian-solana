import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import type { SvmArena } from "./ffi";
import { Keypair } from "./solana_lite";
import {
  ED25519_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID,
  MERIDIAN_STRUCTURED_PROGRAM_ID,
  MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
  deriveGlobalConfigPda,
  deriveOpAmmPoolPda,
  deriveSeriesPoolBindingPda,
  deriveStructuredSeriesPda,
  parsePubkeyBytes,
  pubkeyToBase58,
} from "./pda";
import {
  DISC_OP_AMM_POOL_STATE,
  DISC_SERIES_POOL_BINDING,
  DISC_STRUCTURED_NOTE_SERIES,
  GLOBAL_CONFIG_SIZE,
  LEG_FLAG_EXTINGUISHED,
  OP_AMM_POOL_STATE_SIZE,
  RECEIPT_POOL_FLAG_BOUND,
  SERIES_POOL_BINDING_SIZE,
  STRUCTURED_NOTE_SERIES_SIZE,
  STRUCTURED_TEMPLATE_NAMES,
  type DecodedOpAmmPoolState,
  type DecodedSeriesPoolBinding,
  type DecodedStructuredLeg,
  decodeGlobalConfig,
  decodeOpAmmPoolState,
  decodeSeriesPoolBinding,
  decodeStructuredNoteSeries,
} from "./decoders";

export const RFQ_DOMAIN_PREFIX = Buffer.from("MERIDIAN_RFQ_V1\0", "ascii");
export const RFQ_QUOTE_MSG_LEN = 184;
export const SELF_INSTRUCTION_INDEX = 0xffff;
export const MAX_RFQ_NONCE_JUMP = 1_000_000n;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const MAX_VALID_RFQ_NONCE = U64_MAX - 1n;

export const LEG_KIND_SPOT = 0;
export const LEG_KIND_PERP = 1;
export const LEG_KIND_OPTION = 2;
export const LEG_KIND_DIGITAL_SIMPLEX = 3;
export const LEG_KIND_FIXED_YIELD = 4;

function divCeilBig(num: bigint, den: bigint): bigint {
  if (num <= 0n || den <= 0n) return 0n;
  return (num + den - 1n) / den;
}

/**
 * Exact integer parity with `crates/meridian-structured-svm/src/notes_handlers.rs` (`base_fee_micro`):
 * computes the minimum legal Maker RFQ spread floor (`>= base_fee_micro`) across all 14 structured
 * product templates (`0..=13`) so Maker RFQ quotes never violate `InvalidRfqQuote` (`7017`).
 */
export function computeSeriesRfqBaseFeeFloorMicro(
  legs: ReadonlyArray<DecodedStructuredLeg>,
  shares: bigint,
  spotMicro: bigint
): bigint {
  if (shares <= 0n || spotMicro <= 0n) return 1n;
  let totalBaseFeeMicro = 0n;
  for (const leg of legs) {
    if ((leg.flags & LEG_FLAG_EXTINGUISHED) !== 0 || leg.survivalWeightBps === 0) continue;
    const rawQty = BigInt(leg.qtyPerShareE6);
    const absQty = rawQty < 0n ? -rawQty : rawQty;
    if (absQty === 0n) continue;
    const surv = BigInt(leg.survivalWeightBps);
    const baseBps = BigInt(leg.baseSpreadBps);
    if (baseBps === 0n) continue;

    let notionalMicro: bigint;
    if (
      leg.legKind === LEG_KIND_SPOT ||
      leg.legKind === LEG_KIND_PERP ||
      leg.legKind === LEG_KIND_OPTION
    ) {
      // eff_qty * spot_usd in micro-USDC = absQty * shares * surv * spotMicro / (1e12 * 1e4)
      notionalMicro = divCeilBig(absQty * shares * surv * spotMicro, 10_000_000_000_000_000n);
    } else {
      // FIXED_YIELD & DIGITAL_SIMPLEX: qty_per_share_e6 is USD micro per 1e6 share
      notionalMicro = divCeilBig(absQty * shares * surv, 10_000_000_000n);
    }
    totalBaseFeeMicro += divCeilBig(notionalMicro * baseBps, 10_000n);
  }
  // +2 micro-USDC safety margin above Q64.64 ceil rounding boundary
  return totalBaseFeeMicro > 0n ? totalBaseFeeMicro + 2n : 1n;
}

export interface StructuredRfqQuoteParams {
  programId?: Uint8Array;
  seriesPubkey: Uint8Array;
  makerPubkey: Uint8Array;
  takerPubkey?: Uint8Array;
  side: 0 | 1;
  shares: bigint;
  quoteSpreadMicro: bigint;
  expiryTsS: bigint;
  nonce: bigint;
}

export interface RfqQuoteRequest {
  seriesId?: string | number;
  seriesPubkey?: string;
  poolId?: number;
  side?: 0 | 1;
  shares: string | number;
  takerPubkey?: string;
  ttlSeconds?: number;
  maxQuoteSpreadMicro?: string;
}

export interface RfqQuoteResponseDto {
  makerPubkey: string;
  seriesPubkey: string;
  poolId: number;
  side: 0 | 1;
  shares: string;
  quoteSpreadMicro: string;
  opAmmSpreadMicro: string;
  winningSpreadMicro: string;
  winningSource: "MAKER_RFQ" | "OP_AMM";
  expiryTsS: number;
  nonce: string;
  messageHex: string;
  signatureHex: string;
  ed25519VerifyIx: {
    programId: string;
    keys: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
    dataBase64: string;
  };
  expiresAtMs: number;
  templateKind?: number;
  templateName?: string;
  baseFeeFloorMicro?: string;
}

export function encodeStructuredRfqQuoteMsg(params: StructuredRfqQuoteParams): Uint8Array {
  if (params.seriesPubkey.length !== 32) {
    throw new Error(`Invalid seriesPubkey length: ${params.seriesPubkey.length}`);
  }
  if (params.makerPubkey.length !== 32) {
    throw new Error(`Invalid makerPubkey length: ${params.makerPubkey.length}`);
  }
  const taker = params.takerPubkey ?? new Uint8Array(32);
  if (taker.length !== 32) {
    throw new Error(`Invalid takerPubkey length: ${taker.length}`);
  }
  const programId = params.programId ?? MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES;
  if (programId.length !== 32) {
    throw new Error(`Invalid programId length: ${programId.length}`);
  }
  if (params.side !== 0 && params.side !== 1) throw new Error(`Invalid RFQ side: ${params.side}`);
  if (params.shares < 0n || params.shares > U64_MAX) throw new Error("Invalid RFQ shares: out of u64 range");
  if (params.quoteSpreadMicro < 0n || params.quoteSpreadMicro > U64_MAX) throw new Error("Invalid RFQ quoteSpreadMicro: out of u64 range");
  if (params.expiryTsS < I64_MIN || params.expiryTsS > I64_MAX) throw new Error("Invalid RFQ expiryTsS: out of i64 range");
  if (params.nonce < 0n || params.nonce > U64_MAX) throw new Error("Invalid RFQ nonce: out of u64 range");

  const out = new Uint8Array(RFQ_QUOTE_MSG_LEN);
  const view = new DataView(out.buffer);
  out.set(RFQ_DOMAIN_PREFIX, 0);
  out.set(programId, 16);
  out.set(params.seriesPubkey, 48);
  out.set(params.makerPubkey, 80);
  out.set(taker, 112);
  out[144] = params.side;
  // bytes 145..152 remain zero (_pad)
  view.setBigUint64(152, params.shares, true);
  view.setBigUint64(160, params.quoteSpreadMicro, true);
  view.setBigInt64(168, params.expiryTsS, true);
  view.setBigUint64(176, params.nonce, true);
  return out;
}

export function buildEd25519VerifyIxData(
  signers: Uint8Array[],
  signatures: Uint8Array[],
  message: Uint8Array,
  ixIndex: number = SELF_INSTRUCTION_INDEX
): Uint8Array {
  if (signers.length === 0 || signers.length !== signatures.length || signers.length > 8) {
    throw new Error("Invalid Ed25519 signer/signature array lengths");
  }
  const n = signers.length;
  const headersLen = 2 + n * 14;
  const pksOffset = headersLen;
  const sigsOffset = pksOffset + n * 32;
  const msgOffset = sigsOffset + n * 64;
  const out = new Uint8Array(msgOffset + message.length);
  const v = new DataView(out.buffer);
  out[0] = n;
  out[1] = 0;
  for (let i = 0; i < n; i++) {
    const hPos = 2 + i * 14;
    const pkOff = pksOffset + i * 32;
    const sigOff = sigsOffset + i * 64;
    v.setUint16(hPos + 0, sigOff, true);
    v.setUint16(hPos + 2, ixIndex, true);
    v.setUint16(hPos + 4, pkOff, true);
    v.setUint16(hPos + 6, ixIndex, true);
    v.setUint16(hPos + 8, msgOffset, true);
    v.setUint16(hPos + 10, message.length, true);
    v.setUint16(hPos + 12, ixIndex, true);
    out.set(signers[i]!, pkOff);
    out.set(signatures[i]!, sigOff);
  }
  out.set(message, msgOffset);
  return out;
}

// Deterministic reference Maker private key derived strictly for local reference quoting
// (no mainnet/devnet custody; overridden via ReferenceMakerRfqQuoter constructor if needed).
const DEFAULT_REFERENCE_MAKER_SEED = Uint8Array.from([
  0x4d, 0x45, 0x52, 0x49, 0x44, 0x49, 0x41, 0x4e,
  0x5f, 0x52, 0x46, 0x51, 0x5f, 0x4d, 0x41, 0x4b,
  0x45, 0x52, 0x5f, 0x56, 0x31, 0x5f, 0x4b, 0x45,
  0x59, 0x5f, 0x30, 0x30, 0x30, 0x30, 0x30, 0x31,
]);

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export class ReferenceMakerRfqQuoter {
  readonly makerSecretKey: Uint8Array;
  readonly makerPubkeyBytes: Uint8Array;
  readonly makerPubkeyB58: string;
  private readonly makerPrivKeyObj: ReturnType<typeof createPrivateKey>;
  private readonly lastNonceByPool = new Map<number, bigint>();

  constructor(makerSecretKey: Uint8Array = DEFAULT_REFERENCE_MAKER_SEED) {
    if (makerSecretKey.length !== 32) {
      throw new Error(`Maker secret key must be 32 bytes, got ${makerSecretKey.length}`);
    }
    this.makerSecretKey = new Uint8Array(makerSecretKey);
    const kp = Keypair.fromSeed(this.makerSecretKey);
    this.makerPubkeyBytes = kp.publicKey.toBytes();
    this.makerPubkeyB58 = pubkeyToBase58(this.makerPubkeyBytes);
    this.makerPrivKeyObj = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(this.makerSecretKey)]),
      format: "der",
      type: "pkcs8",
    });
  }

  quote(
    arena: SvmArena,
    req: RfqQuoteRequest,
    opts?: {
      clearingProgramId?: typeof MERIDIAN_PROGRAM_ID;
      structuredProgramId?: typeof MERIDIAN_STRUCTURED_PROGRAM_ID;
      poolId?: number;
      nowMs?: number;
      forcedSpreadMicro?: bigint;
    }
  ): RfqQuoteResponseDto {
    const clearingProgramId = opts?.clearingProgramId ?? MERIDIAN_PROGRAM_ID;
    const structuredProgramId = opts?.structuredProgramId ?? MERIDIAN_STRUCTURED_PROGRAM_ID;
    if (req.side !== undefined && req.side !== 0 && req.side !== 1) {
      throw new Error(`Invalid RFQ side: ${String(req.side)}`);
    }
    const side: 0 | 1 = req.side === 1 ? 1 : 0;

    let sharesBig: bigint;
    try {
      sharesBig = BigInt(req.shares);
    } catch {
      throw new Error("Invalid shares quantity");
    }
    if (sharesBig <= 0n || sharesBig > U64_MAX) {
      throw new Error("Invalid shares: must be in 1..=u64::MAX");
    }

    if (
      req.poolId !== undefined &&
      (!Number.isInteger(req.poolId) || req.poolId < 0 || req.poolId > 0xffff)
    ) {
      throw new Error("Invalid poolId: must be an integer in 0..=65535");
    }
    if (
      opts?.poolId !== undefined &&
      (!Number.isInteger(opts.poolId) || opts.poolId < 0 || opts.poolId > 0xffff)
    ) {
      throw new Error("Invalid poolId: must be an integer in 0..=65535");
    }

    let seriesPkBytes: Uint8Array;
    if (req.seriesPubkey && req.seriesPubkey.trim().length > 0) {
      seriesPkBytes = parsePubkeyBytes(req.seriesPubkey.trim());
    } else if (req.seriesId !== undefined && req.seriesId !== null) {
      const [pda] = deriveStructuredSeriesPda(BigInt(req.seriesId), structuredProgramId);
      seriesPkBytes = pda.toBytes();
    } else {
      throw new Error("Missing seriesPubkey or seriesId");
    }
    const seriesPubkeyB58 = pubkeyToBase58(seriesPkBytes);

    const seriesRaw = arena.readSmallIntoScratch(seriesPkBytes, STRUCTURED_NOTE_SERIES_SIZE);
    if (!seriesRaw || seriesRaw.byteLength < STRUCTURED_NOTE_SERIES_SIZE) {
      throw new Error(`StructuredNoteSeries not found at ${seriesPubkeyB58}`);
    }
    const sView = new DataView(seriesRaw.buffer, seriesRaw.byteOffset, 8);
    if (sView.getBigUint64(0, true) !== DISC_STRUCTURED_NOTE_SERIES) {
      throw new Error(`Account ${seriesPubkeyB58} is not a StructuredNoteSeries`);
    }
    const series = decodeStructuredNoteSeries(seriesRaw, seriesPubkeyB58);
    if (side === 0 && series.status !== 1) {
      throw new Error(`Structured series #${series.seriesId} is not active (status=${series.status})`);
    }

    const [bindingPk] = deriveSeriesPoolBindingPda(seriesPkBytes, structuredProgramId);
    const bindingRaw = arena.readSmallIntoScratch(bindingPk.toBytes(), SERIES_POOL_BINDING_SIZE);
    let binding: DecodedSeriesPoolBinding | null = null;
    if (bindingRaw && bindingRaw.byteLength >= SERIES_POOL_BINDING_SIZE) {
      try {
        const bView = new DataView(bindingRaw.buffer, bindingRaw.byteOffset, 8);
        if (bView.getBigUint64(0, true) === DISC_SERIES_POOL_BINDING) {
          binding = decodeSeriesPoolBinding(bindingRaw, bindingPk.toBase58());
        }
      } catch {
        binding = null;
      }
    }
    const bindingIsBound = Boolean(binding && (binding.flags & RECEIPT_POOL_FLAG_BOUND) !== 0);
    const activeShares = BigInt(series.totalSharesMinted || "0");
    const bindingActivePrincipal = binding ? BigInt(binding.activePrincipalMicro || "0") : 0n;
    const isActivelySeriesBound = Boolean(
      series.seriesPoolBound && (activeShares > 0n || bindingActivePrincipal > 0n)
    );
    const requiresUncappedPool = activeShares > 0n && !series.seriesPoolCapTracked;
    const navPerShareMicro = BigInt(series.navPerShareMicro || "1000000") || 1_000_000n;
    const estPrincipal = divCeilBig(sharesBig * navPerShareMicro, 1_000_000n);

    const requestedPoolId = opts?.poolId !== undefined ? opts.poolId : req.poolId;

    const loadAndValidatePool = (
      targetPoolId: number,
      isBoundTarget: boolean
    ): { pkBytes: Uint8Array; state: DecodedOpAmmPoolState } => {
      const [poolPk] = deriveOpAmmPoolPda(targetPoolId, structuredProgramId);
      const pkBytes = poolPk.toBytes();
      const poolRaw = arena.readSmallIntoScratch(pkBytes, OP_AMM_POOL_STATE_SIZE);
      if (!poolRaw || poolRaw.byteLength < OP_AMM_POOL_STATE_SIZE) {
        throw new Error(
          isBoundTarget
            ? `Bound OP-AMM pool #${targetPoolId} not found`
            : `OpAmmPoolState #${targetPoolId} not found`
        );
      }
      const state = decodeOpAmmPoolState(poolRaw, poolPk.toBase58());
      if (state.riskGroupId !== series.riskGroupId) {
        throw new Error(
          `OP-AMM pool #${targetPoolId} risk group ${state.riskGroupId} does not match series risk group ${series.riskGroupId}`
        );
      }
      if (state.isPaused) {
        throw new Error(
          `OP-AMM pool #${targetPoolId} for risk group ${series.riskGroupId} is paused`
        );
      }
      if (BigInt(state.eMlpMicro || "0") <= 0n) {
        throw new Error(
          `OP-AMM pool #${targetPoolId} for risk group ${series.riskGroupId} has zero mLP equity`
        );
      }
      if (side === 0) {
        const maxCapMicro = BigInt(state.maxPoolTvlCapMicro || "0");
        if (maxCapMicro > 0n && requiresUncappedPool) {
          throw new Error(
            isBoundTarget
              ? `Bound OP-AMM pool #${targetPoolId} was retroactively capped while uncapped shares remain active`
              : `OP-AMM pool #${targetPoolId} is capped; uncapped OP-AMM pool required for active uncapped series`
          );
        }
        const activePrincipalMicro = BigInt(state.activeUnderwrittenPrincipalMicro || "0");
        if (maxCapMicro > 0n && activePrincipalMicro + estPrincipal > maxCapMicro) {
          throw new Error(
            `OP-AMM pool #${targetPoolId} TVL cap exceeded (${activePrincipalMicro + estPrincipal} > ${maxCapMicro})`
          );
        }
      }
      return { pkBytes, state };
    };

    let poolPkBytes: Uint8Array;
    let pool: DecodedOpAmmPoolState;
    if (isActivelySeriesBound) {
      if (!bindingIsBound || !binding) {
        throw new Error("Bound OP-AMM pool telemetry unavailable");
      }
      if (requestedPoolId !== undefined && requestedPoolId !== binding.boundPoolId) {
        throw new Error("Series is actively bound to a different OP-AMM pool");
      }
      const loaded = loadAndValidatePool(binding.boundPoolId, true);
      poolPkBytes = loaded.pkBytes;
      pool = loaded.state;
    } else if (requestedPoolId !== undefined) {
      const loaded = loadAndValidatePool(requestedPoolId, false);
      poolPkBytes = loaded.pkBytes;
      pool = loaded.state;
    } else {
      const candidates: Array<{ pkBytes: Uint8Array; state: DecodedOpAmmPoolState }> = [];
      for (const candidatePk of arena.listAccountsByDisc(DISC_OP_AMM_POOL_STATE)) {
        const raw = arena.readSmallIntoScratch(candidatePk, OP_AMM_POOL_STATE_SIZE);
        if (!raw || raw.byteLength < OP_AMM_POOL_STATE_SIZE) continue;
        try {
          candidates.push({
            pkBytes: new Uint8Array(candidatePk),
            state: decodeOpAmmPoolState(raw, pubkeyToBase58(candidatePk)),
          });
        } catch {
          // skip malformed pool
        }
      }
      if (candidates.length === 0) {
        const [poolPk] = deriveOpAmmPoolPda(0, structuredProgramId);
        const fallbackPkBytes = poolPk.toBytes();
        const poolRaw = arena.readSmallIntoScratch(fallbackPkBytes, OP_AMM_POOL_STATE_SIZE);
        if (poolRaw && poolRaw.byteLength >= OP_AMM_POOL_STATE_SIZE) {
          try {
            candidates.push({
              pkBytes: fallbackPkBytes,
              state: decodeOpAmmPoolState(poolRaw, poolPk.toBase58()),
            });
          } catch {
            // skip malformed fallback pool
          }
        }
      }
      candidates.sort((a, b) => a.state.poolId - b.state.poolId);
      const matchingGroup = candidates.filter((c) => c.state.riskGroupId === series.riskGroupId);
      if (matchingGroup.length === 0) {
        throw new Error(`No OP-AMM pool found for risk group ${series.riskGroupId}`);
      }
      const unpausedGroup = matchingGroup.filter((c) => !c.state.isPaused);
      if (unpausedGroup.length === 0) {
        throw new Error(`OP-AMM pool for risk group ${series.riskGroupId} is paused`);
      }
      const fundedGroup = unpausedGroup.filter((c) => BigInt(c.state.eMlpMicro || "0") > 0n);
      if (fundedGroup.length === 0) {
        throw new Error(`OP-AMM pool for risk group ${series.riskGroupId} has zero mLP equity`);
      }
      const capCompatGroup =
        side === 0 && requiresUncappedPool
          ? fundedGroup.filter((c) => BigInt(c.state.maxPoolTvlCapMicro || "0") === 0n)
          : fundedGroup;
      if (capCompatGroup.length === 0) {
        throw new Error(
          `Uncapped OP-AMM pool required for active uncapped series in risk group ${series.riskGroupId}`
        );
      }
      const activePool =
        side === 0
          ? capCompatGroup.find((c) => {
              const cap = BigInt(c.state.maxPoolTvlCapMicro || "0");
              if (cap === 0n) return true;
              const active = BigInt(c.state.activeUnderwrittenPrincipalMicro || "0");
              return active + estPrincipal <= cap;
            })
          : capCompatGroup[0];
      if (!activePool) {
        throw new Error(
          `All eligible OP-AMM pools for risk group ${series.riskGroupId} exceeded TVL cap`
        );
      }
      poolPkBytes = activePool.pkBytes;
      pool = activePool.state;
    }

    // Resolve live oracle spot price using GlobalConfig (same hierarchy as on-chain 0x82)
    let spotMicro = BigInt(series.strikePriceMicro);
    let globalTsS = 1_700_000_000n;
    const [globalPk] = deriveGlobalConfigPda(clearingProgramId);
    const globalRaw = arena.readSmallIntoScratch(globalPk.toBytes(), GLOBAL_CONFIG_SIZE);
    if (globalRaw && globalRaw.byteLength >= GLOBAL_CONFIG_SIZE) {
      const g = decodeGlobalConfig(globalRaw);
      const grp = Math.min(2, Math.max(0, series.riskGroupId));
      const gSpot = g.groupSpotPriceQ64[grp] >> 64n;
      if (gSpot > 0n) {
        spotMicro = gSpot;
      }
      if (g.lastOracleSyncTsS > 0n) {
        globalTsS = g.lastOracleSyncTsS;
      }
    }
    if (spotMicro <= 0n) {
      spotMicro = 150_000_000n;
    }

    const opAmmSpreadMicro = arena.quoteStructuredOpAmm(
      seriesPkBytes,
      poolPkBytes,
      sharesBig,
      spotMicro
    );
    if (opAmmSpreadMicro === null) {
      throw new Error(`Failed to compute OP-AMM spread quote for series ${seriesPubkeyB58}`);
    }

    // Compute exact on-chain base fee floor (`notes_handlers.rs` `base_fee_micro`) across all 14 templates (`0..=13`)
    const baseFeeFloorMicro = computeSeriesRfqBaseFeeFloorMicro(series.legs, sharesBig, spotMicro);

    // Maker competitive spread: tight institutional spread improvement (~15% tighter than OP-AMM),
    // floored at max(baseFeeFloorMicro, 5 bps of notional), unless caller forces override.
    if (
      opts?.forcedSpreadMicro !== undefined &&
      (opts.forcedSpreadMicro <= 0n || opts.forcedSpreadMicro > U64_MAX)
    ) {
      throw new Error("Invalid forcedSpreadMicro: must be in 1..=u64::MAX");
    }
    let quoteSpreadMicro: bigint;
    if (opts?.forcedSpreadMicro !== undefined) {
      quoteSpreadMicro = opts.forcedSpreadMicro;
    } else {
      const notionalMicro = (sharesBig * BigInt(series.navPerShareMicro)) / 1_000_000n;
      const minMakerEdge = (notionalMicro * 5n) / 10_000n;
      const targetCompetitive = (opAmmSpreadMicro * 85n) / 100n;
      const floorSpread = baseFeeFloorMicro > minMakerEdge ? baseFeeFloorMicro : minMakerEdge;
      quoteSpreadMicro = targetCompetitive > floorSpread ? targetCompetitive : floorSpread;
      // Keep quote competitive against OP-AMM when OP-AMM spread is strictly above base fee floor
      if (quoteSpreadMicro >= opAmmSpreadMicro && opAmmSpreadMicro > baseFeeFloorMicro) {
        quoteSpreadMicro = opAmmSpreadMicro - 1n;
      }
      if (quoteSpreadMicro < baseFeeFloorMicro) {
        quoteSpreadMicro = baseFeeFloorMicro;
      }
      if (quoteSpreadMicro <= 0n) {
        quoteSpreadMicro = 1n;
      }
    }
    if (baseFeeFloorMicro > U64_MAX || quoteSpreadMicro <= 0n || quoteSpreadMicro > U64_MAX) {
      throw new Error("Computed RFQ spread exceeds u64::MAX");
    }

    const winningSource: "MAKER_RFQ" | "OP_AMM" =
      quoteSpreadMicro < opAmmSpreadMicro ? "MAKER_RFQ" : "OP_AMM";
    const winningSpreadMicro =
      winningSource === "MAKER_RFQ" ? quoteSpreadMicro : opAmmSpreadMicro;

    // Monotonic per-pool replay-protected nonce strictly within `(poolEpoch, min(poolEpoch + MAX_RFQ_NONCE_JUMP, MAX_VALID_RFQ_NONCE)]`
    const poolEpoch = BigInt(pool.rfqReplayNonceEpoch || "0");
    if (poolEpoch >= MAX_VALID_RFQ_NONCE) {
      throw new Error(`OP-AMM pool #${pool.poolId} RFQ nonce epoch exhausted`);
    }
    const maxAllowedNonce =
      poolEpoch + MAX_RFQ_NONCE_JUMP < MAX_VALID_RFQ_NONCE
        ? poolEpoch + MAX_RFQ_NONCE_JUMP
        : MAX_VALID_RFQ_NONCE;
    const prevPoolNonce = this.lastNonceByPool.get(pool.poolId) ?? 0n;
    let baseNonce = prevPoolNonce > poolEpoch ? prevPoolNonce : poolEpoch;
    if (baseNonce + 1n > maxAllowedNonce) {
      baseNonce = poolEpoch;
    }
    const nonce = baseNonce + 1n;
    this.lastNonceByPool.set(pool.poolId, nonce);

    const nowMs = opts?.nowMs ?? Date.now();
    const wallTsS = BigInt(Math.floor(nowMs / 1000));
    const ttlSec = BigInt(Math.max(5, Math.min(120, Math.floor(req.ttlSeconds ?? 20))));
    const activeClockBase = globalTsS > wallTsS ? globalTsS : wallTsS;
    const expiryTsS = activeClockBase + ttlSec;
    const expiresAtMs = nowMs + Number(ttlSec) * 1000;

    const takerBytes = req.takerPubkey?.trim()
      ? parsePubkeyBytes(req.takerPubkey.trim())
      : new Uint8Array(32);

    const msgBytes = encodeStructuredRfqQuoteMsg({
      programId: structuredProgramId.toBytes(),
      seriesPubkey: seriesPkBytes,
      makerPubkey: this.makerPubkeyBytes,
      takerPubkey: takerBytes,
      side,
      shares: sharesBig,
      quoteSpreadMicro,
      expiryTsS,
      nonce,
    });

    const sigBytes = new Uint8Array(cryptoSign(null, Buffer.from(msgBytes), this.makerPrivKeyObj));
    const ixData = buildEd25519VerifyIxData(
      [this.makerPubkeyBytes],
      [sigBytes],
      msgBytes,
      SELF_INSTRUCTION_INDEX
    );

    return {
      makerPubkey: this.makerPubkeyB58,
      seriesPubkey: seriesPubkeyB58,
      poolId: pool.poolId,
      side,
      shares: sharesBig.toString(),
      quoteSpreadMicro: quoteSpreadMicro.toString(),
      opAmmSpreadMicro: opAmmSpreadMicro.toString(),
      winningSpreadMicro: winningSpreadMicro.toString(),
      winningSource,
      expiryTsS: Number(expiryTsS),
      nonce: nonce.toString(),
      messageHex: Buffer.from(msgBytes).toString("hex"),
      signatureHex: Buffer.from(sigBytes).toString("hex"),
      ed25519VerifyIx: {
        programId: ED25519_PROGRAM_ID.toBase58(),
        keys: [],
        dataBase64: Buffer.from(ixData).toString("base64"),
      },
      expiresAtMs,
      templateKind: series.templateKind,
      templateName: STRUCTURED_TEMPLATE_NAMES[series.templateKind] ?? `Template-${series.templateKind}`,
      baseFeeFloorMicro: baseFeeFloorMicro.toString(),
    };
  }
}
