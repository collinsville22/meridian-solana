import { dlopen, FFIType, ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export const ONE_Q64 = 1n << 64n;

export interface ConservationReport {
  slot: number;
  totalSystemUsdcMicro: bigint;
  expectedSystemUsdcMicro: bigint;
  driftMicroUsdc: bigint;
  sumTraderUsdcMicro: bigint;
  sumMarketVaultUsdcMicro: bigint;
  sumLiquidityVaultUsdcMicro: bigint;
  sumTraderLockedUsdcMicro: bigint;
  sumRestingBidCollateralMicro: bigint;
  sumPerpBaseLots: bigint;
  sumSolLamports: bigint;
  expectedSolLamports: bigint;
  sumJitoLamports: bigint;
  expectedJitoLamports: bigint;
  marketCount: number;
  marginCount: number;
  vaultCount: number;
  pmAmmSolvencyOk: boolean;
  slabIntegrityOk: boolean;
  conservationOk: boolean;
}

export interface SpanEvalReport {
  healthInitBps: number;
  healthMaintBps: number;
  equityMicro: bigint;
  weightedCollInitMicro: bigint;
  weightedCollMaintMicro: bigint;
  unrealizedPnlMicro: bigint;
  totalInitReqMicro: bigint;
  totalMaintReqMicro: bigint;
  groupInitReqs: [bigint, bigint, bigint];
  groupMaintReqs: [bigint, bigint, bigint];
  groupSpotMicro: [bigint, bigint, bigint];
  groupWorstNodeIdx: [number, number, number];
  groupNodeCounts: [number, number, number];
  scenarioPnlNodesMicro: [bigint[], bigint[], bigint[]];
  scenarioNodeSpotsMicro: [bigint[], bigint[], bigint[]];
}

export interface PmAmmCurveSample {
  ammAskEffBps: number;
  ammBidEffBps: number;
  ammProbBps: number;
  ammDynFeeBps: number;
  askCumulativeLots: bigint[];
  bidCumulativeLots: bigint[];
  askBucketLots: bigint[];
  bidBucketLots: bigint[];
}

export interface ArenaAccountMeta {
  pubkey: Uint8Array;
  isSigner: boolean;
  isWritable: boolean;
}

export interface ArenaInstruction {
  programId: Uint8Array;
  accounts: ArenaAccountMeta[];
  data: Uint8Array;
}

function resolveBridgeLibPath(): string {
  if (process.env.MERIDIAN_SVM_BRIDGE_PATH && existsSync(process.env.MERIDIAN_SVM_BRIDGE_PATH)) {
    return process.env.MERIDIAN_SVM_BRIDGE_PATH;
  }
  const ext = process.platform === "win32" ? "dll" : process.platform === "darwin" ? "dylib" : "so";
  const filename = process.platform === "win32" ? `meridian_svm_bridge.${ext}` : `libmeridian_svm_bridge.${ext}`;
  const candidates = [
    resolve(import.meta.dir, "..", "svm-bridge", "target", "release", filename),
    process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR, 'release', filename) : '',
    process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR, 'debug', filename) : '',
    resolve(import.meta.dir, "..", "..", "..", "target", "release", filename),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) {
      return c;
    }
  }
  throw new Error(`Could not locate ${filename}. Checked:\n${candidates.join("\n")}`);
}

const libPath = resolveBridgeLibPath();

const bridge = dlopen(libPath, {
  meridian_program_id: {
    args: [FFIType.ptr],
    returns: FFIType.i32,
  },
  meridian_structured_program_id: {
    args: [FFIType.ptr],
    returns: FFIType.i32,
  },
  meridian_structured_quote_op_amm: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  meridian_arena_create: {
    args: [],
    returns: FFIType.ptr,
  },
  meridian_arena_destroy: {
    args: [FFIType.ptr],
    returns: FFIType.void,
  },
  meridian_arena_slot: {
    args: [FFIType.ptr],
    returns: FFIType.u64,
  },
  meridian_arena_set_clock: {
    args: [FFIType.ptr, FFIType.u64, FFIType.i64],
    returns: FFIType.i32,
  },
  meridian_arena_reset: {
    args: [FFIType.ptr],
    returns: FFIType.i32,
  },
  meridian_arena_last_error: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.u64],
    returns: FFIType.u64,
  },
  meridian_arena_upsert_account: {
    args: [
      FFIType.ptr,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u64,
      FFIType.u8,
      FFIType.u8,
      FFIType.ptr,
      FFIType.u64,
    ],
    returns: FFIType.i32,
  },
  meridian_arena_upsert_spl_token: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u8],
    returns: FFIType.i32,
  },
  meridian_arena_remove_account: {
    args: [FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  meridian_arena_get_account_len: {
    args: [FFIType.ptr, FFIType.ptr],
    returns: FFIType.i64,
  },
  meridian_arena_get_account_lamports: {
    args: [FFIType.ptr, FFIType.ptr],
    returns: FFIType.i64,
  },
  meridian_arena_get_account_owner: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  meridian_arena_read_account: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
    returns: FFIType.i64,
  },
  meridian_arena_list_accounts_by_disc: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64],
    returns: FFIType.u64,
  },
  meridian_arena_exec_tx: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.u64],
    returns: FFIType.i32,
  },
  meridian_arena_verify_conservation: {
    args: [FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  meridian_arena_sync_market_decay: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.i64],
    returns: FFIType.i32,
  },
  meridian_arena_eval_span_health: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.i64, FFIType.ptr],
    returns: FFIType.i32,
  },
  meridian_math_sample_pm_amm_curve: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.i64, FFIType.ptr],
    returns: FFIType.i32,
  },
  meridian_math_prob_cone_bps: {
    args: [FFIType.u64, FFIType.i64, FFIType.i64, FFIType.i64, FFIType.ptr],
    returns: FFIType.i32,
  },
  meridian_math_normal_cdf_bps: {
    args: [FFIType.u64, FFIType.i64],
    returns: FFIType.u16,
  },
  meridian_math_normal_ppf_q64: {
    args: [FFIType.u16, FFIType.ptr],
    returns: FFIType.i32,
  },
});

export function getKernelProgramIdBytes(): Uint8Array {
  const buf = new Uint8Array(32);
  const rc = bridge.symbols.meridian_program_id(ptr(buf));
  if (rc !== 0) throw new Error("meridian_program_id failed");
  return buf;
}

export function getStructuredProgramIdBytes(): Uint8Array {
  const buf = new Uint8Array(32);
  const rc = bridge.symbols.meridian_structured_program_id(ptr(buf));
  if (rc !== 0) throw new Error("meridian_structured_program_id failed");
  return buf;
}

export function encodeTxBuffer(ixs: ArenaInstruction[]): Uint8Array {
  if (ixs.length === 0 || ixs.length > 16) {
    throw new Error(`Invalid instruction count: ${ixs.length} (must be 1..16)`);
  }
  let totalSize = 1;
  for (const ix of ixs) {
    if (ix.programId.length !== 32) {
      throw new Error(`Invalid programId length: ${ix.programId.length}`);
    }
    if (ix.accounts.length > 64) {
      throw new Error(`Too many accounts in instruction: ${ix.accounts.length} (max 64)`);
    }
    if (ix.data.length > 0xffff) {
      throw new Error(`Instruction data too large: ${ix.data.length} (max 65535)`);
    }
    for (const meta of ix.accounts) {
      if (meta.pubkey.length !== 32) {
        throw new Error(`Invalid account pubkey length: ${meta.pubkey.length}`);
      }
    }
    totalSize += 32 + 1 + ix.accounts.length * 34 + 2 + ix.data.length;
  }
  const buf = new Uint8Array(totalSize);
  const view = new DataView(buf.buffer);
  let pos = 0;
  buf[pos++] = ixs.length;
  for (const ix of ixs) {
    buf.set(ix.programId, pos);
    pos += 32;
    buf[pos++] = ix.accounts.length;
    for (const meta of ix.accounts) {
      buf.set(meta.pubkey, pos);
      pos += 32;
      buf[pos++] = meta.isSigner ? 1 : 0;
      buf[pos++] = meta.isWritable ? 1 : 0;
    }
    view.setUint16(pos, ix.data.length, true);
    pos += 2;
    buf.set(ix.data, pos);
    pos += ix.data.length;
  }
  return buf;
}

export class SvmArena {
  private handle: Pointer;
  // Reusable scratch buffers to eliminate per-tick GC allocations
  private readonly conservationScratch = new Uint8Array(128);
  private readonly conservationView = new DataView(this.conservationScratch.buffer);
  private readonly spanScratch = new Uint8Array(576);
  private readonly spanView = new DataView(this.spanScratch.buffer);
  private readonly curveScratch = new Uint8Array(8 + 4 * 100 * 8);
  private readonly curveView = new DataView(this.curveScratch.buffer);
  private readonly slabScratch = new Uint8Array(131_072);
  private readonly smallAcctScratch = new Uint8Array(16_384);
  private readonly maxListAccounts = 8_192;
  private readonly listPubkeyScratch = new Uint8Array(8_192 * 32);
  private readonly errScratch = new Uint8Array(256);
  private readonly conePointsScratch = new Uint16Array(5);

  constructor() {
    const h = bridge.symbols.meridian_arena_create();
    if (!h) throw new Error("Failed to allocate native SvmArena");
    this.handle = h as Pointer;
  }

  destroy(): void {
    if (this.handle) {
      bridge.symbols.meridian_arena_destroy(this.handle);
      this.handle = 0 as unknown as Pointer;
    }
  }

  slot(): number {
    return Number(bridge.symbols.meridian_arena_slot(this.handle));
  }

  setClock(slot: bigint, unixTsS: bigint): void {
    const rc = bridge.symbols.meridian_arena_set_clock(this.handle, slot, unixTsS);
    if (rc !== 0) {
      throw new Error(`meridian_arena_set_clock failed: ${rc}`);
    }
  }

  reset(): void {
    const rc = bridge.symbols.meridian_arena_reset(this.handle);
    if (rc !== 0) {
      throw new Error(`meridian_arena_reset failed: ${rc}`);
    }
  }

  lastError(): string {
    const n = Number(
      bridge.symbols.meridian_arena_last_error(this.handle, ptr(this.errScratch), this.errScratch.length)
    );
    return new TextDecoder().decode(this.errScratch.subarray(0, n));
  }

  upsertAccount(
    pubkey: Uint8Array,
    owner: Uint8Array,
    lamports: bigint,
    isSigner: boolean,
    isWritable: boolean,
    data: Uint8Array
  ): void {
    const dataPtr = data.length > 0 ? ptr(data) : (0 as unknown as Pointer);
    const rc = bridge.symbols.meridian_arena_upsert_account(
      this.handle,
      ptr(pubkey),
      ptr(owner),
      lamports,
      isSigner ? 1 : 0,
      isWritable ? 1 : 0,
      dataPtr,
      data.length
    );
    if (rc !== 0) {
      throw new Error(`meridian_arena_upsert_account failed: ${rc}`);
    }
  }

  upsertSplToken(
    pubkey: Uint8Array,
    mint: Uint8Array,
    tokenOwner: Uint8Array,
    amount: bigint,
    isWritable = true
  ): void {
    const rc = bridge.symbols.meridian_arena_upsert_spl_token(
      this.handle,
      ptr(pubkey),
      ptr(mint),
      ptr(tokenOwner),
      amount,
      isWritable ? 1 : 0
    );
    if (rc !== 0) {
      throw new Error(`meridian_arena_upsert_spl_token failed: ${rc}`);
    }
  }

  removeAccount(pubkey: Uint8Array): boolean {
    const rc = bridge.symbols.meridian_arena_remove_account(this.handle, ptr(pubkey));
    return rc > 0;
  }

  hasAccount(pubkey: Uint8Array): boolean {
    const len = Number(bridge.symbols.meridian_arena_get_account_len(this.handle, ptr(pubkey)));
    return len >= 0;
  }

  getAccountLen(pubkey: Uint8Array): number {
    return Number(bridge.symbols.meridian_arena_get_account_len(this.handle, ptr(pubkey)));
  }

  getAccountLamports(pubkey: Uint8Array): bigint | null {
    const raw = BigInt(bridge.symbols.meridian_arena_get_account_lamports(this.handle, ptr(pubkey)));
    return raw >= 0n ? raw : null;
  }

  getAccountOwner(pubkey: Uint8Array): Uint8Array | null {
    const out = new Uint8Array(32);
    const rc = bridge.symbols.meridian_arena_get_account_owner(this.handle, ptr(pubkey), ptr(out));
    return rc === 0 ? out : null;
  }

  readAccount(pubkey: Uint8Array): Uint8Array | null {
    const len = this.getAccountLen(pubkey);
    if (len < 0) return null;
    if (len === 0) return new Uint8Array(0);
    const out = new Uint8Array(len);
    const copied = Number(bridge.symbols.meridian_arena_read_account(this.handle, ptr(pubkey), ptr(out), len));
    if (copied < 0) return null;
    return out;
  }

  readAccountInto(pubkey: Uint8Array, target: Uint8Array): number {
    return Number(bridge.symbols.meridian_arena_read_account(this.handle, ptr(pubkey), ptr(target), target.length));
  }

  readSlabIntoScratch(pubkey: Uint8Array): Uint8Array | null {
    const n = this.readAccountInto(pubkey, this.slabScratch);
    if (n !== 131_072) return null;
    return this.slabScratch;
  }

  readSmallIntoScratch(pubkey: Uint8Array, expectedSize: number): Uint8Array | null {
    const n = this.readAccountInto(pubkey, this.smallAcctScratch);
    if (n !== expectedSize) return null;
    return this.smallAcctScratch.subarray(0, expectedSize);
  }

  listAccountsByDisc(disc: bigint): Uint8Array[] {
    const count = Number(
      bridge.symbols.meridian_arena_list_accounts_by_disc(
        this.handle,
        disc,
        ptr(this.listPubkeyScratch),
        this.maxListAccounts
      )
    );
    const out: Uint8Array[] = new Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = this.listPubkeyScratch.slice(i * 32, (i + 1) * 32);
    }
    return out;
  }

  execTx(ixs: ArenaInstruction[]): { ok: true; slot: number } | { ok: false; code: number; error: string } {
    const buf = encodeTxBuffer(ixs);
    const rc = bridge.symbols.meridian_arena_exec_tx(this.handle, ptr(buf), buf.length);
    if (rc === 0) {
      return { ok: true, slot: this.slot() };
    }
    return {
      ok: false,
      code: -rc,
      error: this.lastError() || `SVM error code ${-rc}`,
    };
  }

  verifyConservation(): ConservationReport {
    bridge.symbols.meridian_arena_verify_conservation(this.handle, ptr(this.conservationScratch));
    const v = this.conservationView;
    // Exact #[repr(C)] field layout of ConservationReport:
    // 0: slot (u64)
    // 8: total_system_usdc_micro (i64)
    // 16: expected_system_usdc_micro (i64)
    // 24: drift_micro_usdc (i64)
    // 32: sum_trader_usdc_micro (i64)
    // 40: sum_market_vault_usdc_micro (i64)
    // 48: sum_liquidity_vault_usdc_micro (i64)
    // 56: sum_trader_locked_usdc_micro (i64)
    // 64: sum_resting_bid_collateral_micro (i64)
    // 72: sum_perp_base_lots (i64)
    // 80: sum_sol_lamports (u64)
    // 88: expected_sol_lamports (u64)
    // 96: sum_jito_lamports (u64)
    // 104: expected_jito_lamports (u64)
    // 112: market_count (u32)
    // 116: margin_count (u32)
    // 120: vault_count (u32)
    // 124: pm_amm_solvency_ok (u8)
    // 125: slab_integrity_ok (u8)
    // 126: conservation_ok (u8)
    return {
      slot: Number(v.getBigUint64(0, true)),
      totalSystemUsdcMicro: v.getBigInt64(8, true),
      expectedSystemUsdcMicro: v.getBigInt64(16, true),
      driftMicroUsdc: v.getBigInt64(24, true),
      sumTraderUsdcMicro: v.getBigInt64(32, true),
      sumMarketVaultUsdcMicro: v.getBigInt64(40, true),
      sumLiquidityVaultUsdcMicro: v.getBigInt64(48, true),
      sumTraderLockedUsdcMicro: v.getBigInt64(56, true),
      sumRestingBidCollateralMicro: v.getBigInt64(64, true),
      sumPerpBaseLots: v.getBigInt64(72, true),
      sumSolLamports: v.getBigUint64(80, true),
      expectedSolLamports: v.getBigUint64(88, true),
      sumJitoLamports: v.getBigUint64(96, true),
      expectedJitoLamports: v.getBigUint64(104, true),
      marketCount: v.getUint32(112, true),
      marginCount: v.getUint32(116, true),
      vaultCount: v.getUint32(120, true),
      pmAmmSolvencyOk: v.getUint8(124) !== 0,
      slabIntegrityOk: v.getUint8(125) !== 0,
      conservationOk: v.getUint8(126) !== 0,
    };
  }

  syncMarketDecay(marketPubkey: Uint8Array, nowTsS: bigint): void {
    bridge.symbols.meridian_arena_sync_market_decay(this.handle, ptr(marketPubkey), nowTsS);
  }

  evalSpanHealth(globalPubkey: Uint8Array, marginPubkey: Uint8Array, nowTsS: bigint): SpanEvalReport | null {
    const rc = bridge.symbols.meridian_arena_eval_span_health(
      this.handle,
      ptr(globalPubkey),
      ptr(marginPubkey),
      nowTsS,
      ptr(this.spanScratch)
    );
    if (rc !== 0) return null;
    const v = this.spanView;
    const scenarioPnlNodesMicro: [bigint[], bigint[], bigint[]] = [[], [], []];
    const scenarioNodeSpotsMicro: [bigint[], bigint[], bigint[]] = [[], [], []];
    const groupNodeCounts: [number, number, number] = [
      v.getUint8(139),
      v.getUint8(140),
      v.getUint8(141),
    ];
    // offset 0..144 header, then 144..360 scenario_pnl_nodes_micro [[i64;9];3], 360..576 scenario_node_spots_micro [[i64;9];3]
    for (let g = 0; g < 3; g++) {
      const cnt = groupNodeCounts[g];
      for (let n = 0; n < cnt; n++) {
        scenarioPnlNodesMicro[g].push(v.getBigInt64(144 + (g * 9 + n) * 8, true));
        scenarioNodeSpotsMicro[g].push(v.getBigInt64(360 + (g * 9 + n) * 8, true));
      }
    }
    return {
      healthInitBps: Number(v.getBigInt64(0, true)),
      healthMaintBps: Number(v.getBigInt64(8, true)),
      equityMicro: v.getBigInt64(16, true),
      weightedCollInitMicro: v.getBigInt64(24, true),
      weightedCollMaintMicro: v.getBigInt64(32, true),
      unrealizedPnlMicro: v.getBigInt64(40, true),
      totalInitReqMicro: v.getBigInt64(48, true),
      totalMaintReqMicro: v.getBigInt64(56, true),
      groupInitReqs: [v.getBigInt64(64, true), v.getBigInt64(72, true), v.getBigInt64(80, true)],
      groupMaintReqs: [v.getBigInt64(88, true), v.getBigInt64(96, true), v.getBigInt64(104, true)],
      groupSpotMicro: [v.getBigInt64(112, true), v.getBigInt64(120, true), v.getBigInt64(128, true)],
      groupWorstNodeIdx: [v.getUint8(136), v.getUint8(137), v.getUint8(138)],
      groupNodeCounts,
      scenarioPnlNodesMicro,
      scenarioNodeSpotsMicro,
    };
  }

  samplePmAmmCurve(marketPubkey: Uint8Array, nowTsS: bigint): PmAmmCurveSample | null {
    const rc = bridge.symbols.meridian_math_sample_pm_amm_curve(
      this.handle,
      ptr(marketPubkey),
      nowTsS,
      ptr(this.curveScratch)
    );
    if (rc !== 0) return null;
    const v = this.curveView;
    const askCumulativeLots: bigint[] = new Array(100);
    const bidCumulativeLots: bigint[] = new Array(100);
    const askBucketLots: bigint[] = new Array(100);
    const bidBucketLots: bigint[] = new Array(100);
    for (let i = 0; i < 100; i++) {
      askCumulativeLots[i] = v.getBigUint64(8 + i * 8, true);
      bidCumulativeLots[i] = v.getBigUint64(808 + i * 8, true);
      askBucketLots[i] = v.getBigUint64(1608 + i * 8, true);
      bidBucketLots[i] = v.getBigUint64(2408 + i * 8, true);
    }
    return {
      ammAskEffBps: v.getUint16(0, true),
      ammBidEffBps: v.getUint16(2, true),
      ammProbBps: v.getUint16(4, true),
      ammDynFeeBps: v.getUint16(6, true),
      askCumulativeLots,
      bidCumulativeLots,
      askBucketLots,
      bidBucketLots,
    };
  }

  probConePoints(zQ64: bigint, tauRemS: bigint, horizonS: bigint): {
    medianBps: number;
    upper1SigmaBps: number;
    lower1SigmaBps: number;
    upper2SigmaBps: number;
    lower2SigmaBps: number;
  } {
    const lo = BigInt.asUintN(64, zQ64);
    const hi = BigInt.asIntN(64, zQ64 >> 64n);
    bridge.symbols.meridian_math_prob_cone_bps(lo, hi, tauRemS, horizonS, ptr(this.conePointsScratch));
    return {
      medianBps: this.conePointsScratch[0],
      upper1SigmaBps: this.conePointsScratch[1],
      lower1SigmaBps: this.conePointsScratch[2],
      upper2SigmaBps: this.conePointsScratch[3],
      lower2SigmaBps: this.conePointsScratch[4],
    };
  }

  normalCdfBps(zQ64: bigint): number {
    const lo = BigInt.asUintN(64, zQ64);
    const hi = BigInt.asIntN(64, zQ64 >> 64n);
    return bridge.symbols.meridian_math_normal_cdf_bps(lo, hi);
  }

  normalPpfQ64(probBps: number): bigint {
    const buf = new Uint8Array(16);
    bridge.symbols.meridian_math_normal_ppf_q64(probBps, ptr(buf));
    const v = new DataView(buf.buffer);
    return (v.getBigInt64(8, true) << 64n) + v.getBigUint64(0, true);
  }

  quoteStructuredOpAmm(
    seriesPubkey: Uint8Array,
    poolPubkey: Uint8Array,
    shares: bigint,
    spotMicro: bigint
  ): bigint | null {
    const out = new BigUint64Array(1);
    const rc = bridge.symbols.meridian_structured_quote_op_amm(
      this.handle,
      ptr(seriesPubkey),
      ptr(poolPubkey),
      shares,
      spotMicro,
      ptr(out)
    );
    return rc === 0 ? out[0]! : null;
  }
}

export { toArrayBuffer };
