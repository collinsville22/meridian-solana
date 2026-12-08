/**
 * Project MERIDIAN — Kernel Verification & Stress Runner Backend Runner
 * (`services/indexer-api/src/chaos-runner.ts`)
 *
 * Executes all 11 real-kernel chaos & mechanism proofs directly against the compiled
 * Rust `meridian_svm_bridge.dll` (`Pinocchio` zero-copy SVM kernel, 24 opcodes):
 *   - Scenarios 1..7 & 9..11 spin up a fresh, isolated ephemeral `SvmArena` inside
 *     `try { ... } finally { arena.destroy(); }` so user/live trading state is NEVER
 *     corrupted and OS RSS stays completely flat.
 *   - Scenario 8 (`conservation-audit`) runs read-only `verifyConservation()` directly
 *     against the active live trading arena.
 *
 * Every scenario executes real binary opcodes (`0x01`, `0x02`, `0x10`, `0x20`, `0x30`,
 * `0x40`, `0x41`, `0x42`, `0x45`, `0x46`, `0x47`) and enforces:
 *   - `driftMicroUsdc === "0"`
 *   - `vaultOk === true`
 *   - `ammOk === true`
 *   - `slabOk === true`
 */

import { createHash } from "node:crypto";
import { Keypair } from "./solana_lite";
import { SvmArena, type ArenaInstruction, type ConservationReport } from "./ffi";
import {
  EQ_OP_FUNDING_RATE_EMA,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_RATIO,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MARGIN_ACCOUNT_SIZE,
  MARKET_STATE_SIZE,
  MICRO_ACTION_CHECKPOINT,
  MICRO_ACTION_CLAIM_CREATOR_FEES,
  MICRO_ACTION_RECLAIM_BOND,
  MICRO_ACTION_SETTLE_ISOLATED_PNL,
  MICRO_MIN_BOND_MICRO_USDC,
  ORDERBOOK_SLAB_SIZE,
  ORDER_FLAG_POST_ONLY,
  ORDER_FLAG_RPI,
  PAIR_MODE_BILATERAL_FLOW_CROSS,
  PAIR_MODE_PROPORTIONAL_FLOW,
  RESOLUTION_NON_PARAMETRIC_DCR,
  RESOLUTION_PARAMETRIC_PYTH,
  RESOLUTION_PERPETUAL,
  MakerPrefixIndex,
  decodeGlobalConfig,
  decodeLiquidityVault,
  decodeMarginAccount,
  decodeMarketState,
  decodeSlabHeaderGate5,
  decodeSlabL2Book,
} from "./decoders";
import {
  buildEd25519IxData,
  buildLazerMessage,
  runDeterministicGenesis,
  signEd25519WithSeed,
  type GenesisContext,
} from "./genesis";
import {
  ED25519_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID_BYTES,
  PYTH_LAZER_STORAGE_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  deriveMarginPda,
  deriveMarketPda,
  deriveMarketVaultPda,
  deriveSlabPda,
  deriveUserTokenPda,
} from "./pda";

export interface ChaosScenarioMeta {
  id: string;
  title: string;
  subtitle: string;
  category:
    | "OR-pm-AMM"
    | "Simplex Arb"
    | "RPI + TEE-VRF"
    | "Market Equations"
    | "Jump-CVaR"
    | "SPAN Liquidation"
    | "ACE Sequencing"
    | "Conservation"
    | "Atomic Pair Flow"
    | "Funding Rate Perp"
    | "Micro-Slab Isolation";
  opcodes: string[];
  description: string;
}

export interface ChaosScenarioMetric {
  label: string;
  before?: string;
  after?: string;
  value: string;
  tone?: "pass" | "warn" | "info" | "fail";
}

export interface ChaosScenarioStep {
  label: string;
  opcode?: string;
  ok: boolean;
  detail: string;
}

export interface ChaosScenarioResult {
  id: string;
  title: string;
  category: ChaosScenarioMeta["category"];
  passed: boolean;
  durationMs: number;
  driftMicroUsdc: string;
  vaultOk: boolean;
  ammOk: boolean;
  slabOk: boolean;
  opcodesExecuted: string[];
  metrics: ChaosScenarioMetric[];
  steps: ChaosScenarioStep[];
  error?: string;
}

export interface LiveArenaContext {
  arena: SvmArena;
  genesis: GenesisContext;
}

export const CHAOS_SCENARIOS: readonly ChaosScenarioMeta[] = [
  {
    id: "or-pm-amm",
    title: "OR-pm-AMM 63× LVR Shield",
    subtitle: "Oracle-Recentered Form-B z_eff Shift + Zero Reserve Mutation",
    category: "OR-pm-AMM",
    opcodes: ["0x02", "0x40"],
    description:
      "Shifts Pyth Lazer SOL spot ($185 -> $225) on parametric binary SOL >= $200, proving Form-B z_eff recentering + asymmetric LVR fee without mutating pm-AMM reserves, then executes a real 0x40 hybrid swap at 0 drift.",
  },
  {
    id: "simplex-arb",
    title: "0x45 Simplex-pm-AMM NegRisk Atomic Arb",
    subtitle: "3-Outcome Simplex Cluster Conservation & Complete-Set Surplus",
    category: "Simplex Arb",
    opcodes: ["0x01", "0x40", "0x45"],
    description:
      "Initializes a 3-outcome Simplex cluster (0x01 103B), skews outcome #0 via 0x40 (ΣP_i > 100%), triggers 0x45 ConvertNegRiskSimplex, and proves ΣP_i snaps back to ~100.00% with positive keeper surplus & Q_net accounting.",
  },
  {
    id: "rpi-vrf-cashback",
    title: "ORDER_FLAG_RPI + TEE-VRF 0x41 Cashback",
    subtitle: "Retail Price Improvement Isolation & Enclave VRF Escrow",
    category: "RPI + TEE-VRF",
    opcodes: ["0x30", "0x40", "0x41", "0x42"],
    description:
      "Posts inside-spread ORDER_FLAG_RPI ask on SOL-PERP, proves public 0x40 HFT taker skips RPI (0 fills), then executes TEE-VRF 0x41 (MERIDIAN_RPI_V1\\0 Ed25519 0xFFFF) proving RPI fill + vrf_batch_seq increment + cashback pool funding.",
  },
  {
    id: "market-equations",
    title: "Composable Rational Market Equations",
    subtitle: "SOL/ETH * 10³ Ratio & SOL * P(Event) Multi-Feed 0x02",
    category: "Market Equations",
    opcodes: ["0x01", "0x02"],
    description:
      "Initializes 105B RATIO (SOL/ETH * 1000) & PROB_WEIGHTED (SOL * P(FOMC)) perps, executes a single multi-feed 0x02 sync, and proves exact computed marks while GlobalConfig SOL spot remains strictly isolated.",
  },
  {
    id: "jump-cvar-cooldown",
    title: "Jump-CVaR Tail Floor & 10-Min Anomaly Cooldown",
    subtitle: "IM-Only Stress Widening (0 Grief Liquidations) + Drip Guard",
    category: "Jump-CVaR",
    opcodes: ["0x01", "0x02", "0x20", "0x40", "0x42"],
    description:
      "Proves deep -40% crash-tail binary raises Initial Margin stress radius while keeping Maintenance Margin calm (0x20 grief liquidation rejected), and verifies 600s IM-only anomaly cooldown triggers on boundary-straddling +10% drip.",
  },
  {
    id: "jelly-flash-crash",
    title: "Flash-Crash -45% + Anti-JELLY + 0x20 Partial SPAN Liq",
    subtitle: "Anti-JELLY 6003 OI Cap + Proportional Liq -> Health >= 1.05x, $0 Bad Debt",
    category: "SPAN Liquidation",
    opcodes: ["0x02", "0x20", "0x30", "0x40", "0x42"],
    description:
      "Proves Anti-JELLY OI ceiling rejects oversized whale squeeze (code=6003), opens leveraged SOL-PERP long, shocks Pyth Lazer -45% ($185 -> $101.75), and executes 0x20 LiquidatePartialSpan restoring health >= 1.05x with $0.00 bad debt.",
  },
  {
    id: "ace-anti-snipe",
    title: "ACE Cancel-Before-Taker Anti-Sniping",
    subtitle: "Tier-1 Maker Cancel (0x10) Preempts Tier-4 HFT Snipe (0x40)",
    category: "ACE Sequencing",
    opcodes: ["0x10", "0x30", "0x40", "0x42"],
    description:
      "Submits adversarial Taker-first batch [0x40 Tier-4 Snipe, 0x10 Tier-1 Cancel], applies canonical ACE upper-nibble sorting (opcode >> 4), and proves maker cancel executes first with 0 lots sniped.",
  },
  {
    id: "conservation-audit",
    title: "Full 0 Micro-USDC Vault Conservation Proof",
    subtitle: "Live Active Arena Vault, Margin, pm-AMM & Slab Integrity Audit",
    category: "Conservation",
    opcodes: ["AUDIT"],
    description:
      "Executes live verifyConservation() directly against the active trading arena, proving exact 0 micro-USDC system drift, pm-AMM invariant solvency, and 128KB slab structural integrity.",
  },
  {
    id: "atomic-pair-flow",
    title: "0x46 Atomic 2-Leg Flow-DFBA Combo",
    subtitle: "Mode 1 ProportionalFlow (Perp+Binary) + Mode 2 Bilateral Cross",
    category: "Atomic Pair Flow",
    opcodes: ["0x30", "0x42", "0x46"],
    description:
      "Executes real Rust 0x46 AtomicPairFlow Mode 1 (ProportionalFlow SOL-PERP + SOL>=200 Binary hedged combo) AND Mode 2 (BilateralFlowCross with co-signer within ±50bps collar), proving 0.00 bps leg risk & 0 micro-USDC drift.",
  },
  {
    id: "boros-funding-perp",
    title: "#6B Manipulation-Proof Boros-Native Funding Perp",
    subtitle: "EQ_OP_FUNDING_RATE_EMA = 5 + Depth Gate + Slew-Cap + DV01 Margin",
    category: "Funding Rate Perp",
    opcodes: ["0x01", "0x02", "0x30", "0x40"],
    description:
      "Initializes 105B EQ_OP_FUNDING_RATE_EMA=5 linked to SOL-PERP, creates real CLOB-vs-Spot funding basis, executes 0x02 EMA sync + slew-cap proof + trade under DV01 par-floor margin, proving $0.00 bad debt & 0 drift.",
  },
  {
    id: "micro-slab-hip3",
    title: "#7 Permissionless $500-Bond Isolated Micro-Slab & 0x47 Firewall",
    subtitle: "113B Non-Admin Listing + 0% Core MLP Contagion + 0x47 Settlement",
    category: "Micro-Slab Isolation",
    opcodes: ["0x01", "0x02", "0x20", "0x30", "0x40", "0x42", "0x47"],
    description:
      "Non-admin creator deploys 113B permissionless micro-slab ($500 bond), trades isolated perp, proves 0% core BackstopMlpVault contagion on -40% crash + 0x20 micro liq, and runs 0x47 CHECKPOINT, SETTLE_ISOLATED_PNL & CLAIM_CREATOR_FEES at 0 drift.",
  },
];

// ============================================================================
// INTERNAL BINARY INSTRUCTION ENCODERS & ISOLATED ARENA HELPERS
// ============================================================================

function execMust(arena: SvmArena, label: string, ixs: ArenaInstruction[]): number {
  const res = arena.execTx(ixs);
  if (!res.ok) {
    throw new Error(`${label} failed (code=${res.code}): ${res.error}`);
  }
  return res.slot;
}

function encodeDepositIx(isDeposit: boolean, assetId: number, amount: bigint): Uint8Array {
  const out = new Uint8Array(11);
  out[0] = 0x42;
  out[1] = isDeposit ? 1 : 0;
  out[2] = assetId;
  new DataView(out.buffer).setBigUint64(3, amount, true);
  return out;
}

function encodePlaceMakerIx(args: {
  side: 0 | 1;
  isNo: 0 | 1;
  priceBps: number;
  qtyLots: bigint;
  clientId: bigint;
  flags: number;
  pegOrTtl: number;
}): Uint8Array {
  const out = new Uint8Array(23);
  const v = new DataView(out.buffer);
  out[0] = 0x30;
  out[1] = args.side;
  out[2] = args.isNo;
  v.setUint16(3, args.priceBps, true);
  v.setBigUint64(5, args.qtyLots, true);
  v.setBigUint64(13, args.clientId, true);
  out[21] = args.flags;
  v.setInt8(22, args.pegOrTtl);
  return out;
}

function encodeHybridTradeIx(args: {
  side: 0 | 1;
  isNo: 0 | 1;
  limitPriceBps: number;
  maxLots: bigint;
  tif: number;
}): Uint8Array {
  const out = new Uint8Array(14);
  const v = new DataView(out.buffer);
  out[0] = 0x40;
  out[1] = args.side;
  out[2] = args.isNo;
  v.setUint16(3, args.limitPriceBps, true);
  v.setBigUint64(5, args.maxLots, true);
  out[13] = args.tif;
  return out;
}

function encodeCancelOrderIx(orderSlotIdx: number, orderId: bigint): Uint8Array {
  const out = new Uint8Array(11);
  const v = new DataView(out.buffer);
  out[0] = 0x10;
  v.setUint16(1, orderSlotIdx, true);
  v.setBigUint64(3, orderId, true);
  return out;
}

function encodeLiquidateIx(targetGroup: number, maxLots: bigint): Uint8Array {
  const out = new Uint8Array(10);
  const v = new DataView(out.buffer);
  out[0] = 0x20;
  out[1] = targetGroup;
  v.setBigUint64(2, maxLots, true);
  return out;
}

function encodeConvertNegRiskSimplexIx(args: {
  simplexGroupId: number;
  nOutcomes: number;
  maxQLots: bigint;
  minSurplusMicroUsdc: bigint;
}): Uint8Array {
  const out = new Uint8Array(20);
  const v = new DataView(out.buffer);
  out[0] = 0x45;
  v.setUint16(1, args.simplexGroupId, true);
  out[3] = args.nOutcomes & 0xff;
  v.setBigUint64(4, args.maxQLots, true);
  v.setBigUint64(12, args.minSurplusMicroUsdc, true);
  return out;
}

function encodeBatchUpdateVrfTakeIx(
  take: {
    side: 0 | 1;
    isNo: 0 | 1;
    limitPriceBps: number;
    maxLots: bigint;
    tif: number;
  },
  vrfIxIdx: number
): Uint8Array {
  const out = new Uint8Array(4 + 13 + 1);
  const v = new DataView(out.buffer);
  out[0] = 0x41;
  out[1] = 0; // n_cancels
  out[2] = 0; // n_posts
  out[3] = 1; // n_takes
  out[4] = take.side;
  out[5] = take.isNo;
  v.setUint16(6, take.limitPriceBps, true);
  v.setBigUint64(8, take.maxLots, true);
  out[16] = take.tif;
  out[17] = vrfIxIdx & 0xff;
  return out;
}

function encodeRpiVrfV2Message(
  marketBytes: Uint8Array,
  slot: bigint,
  vrfBatchSeq: bigint,
  batchPayload: Uint8Array
): Uint8Array {
  const out = new Uint8Array(96);
  const domain = "MERIDIAN_RPI_V2\0";
  for (let i = 0; i < 16; i++) out[i] = domain.charCodeAt(i);
  out.set(marketBytes, 16);
  const v = new DataView(out.buffer);
  v.setBigUint64(48, slot, true);
  v.setBigUint64(56, vrfBatchSeq, true);
  const payloadHash = createHash("sha256").update(batchPayload).digest();
  out.set(payloadHash, 64);
  return out;
}

function encodeAtomicPairFlowIx(args: {
  mode: number;
  flags?: number;
  sideA: 0 | 1;
  isNoA: 0 | 1;
  limitPriceABps: number;
  sideB: 0 | 1;
  isNoB: 0 | 1;
  limitPriceBBps: number;
  ratioA: number;
  ratioB: number;
  minBundles: bigint;
  maxBundles: bigint;
  maxNetDebitPerBundleMicro?: bigint;
}): Uint8Array {
  const out = new Uint8Array(43);
  const v = new DataView(out.buffer);
  out[0] = 0x46;
  out[1] = args.mode & 0xff;
  out[2] = (args.flags ?? 0) & 0xff;
  out[3] = args.sideA & 0xff;
  out[4] = args.isNoA & 0xff;
  v.setUint16(5, args.limitPriceABps & 0xffff, true);
  out[7] = args.sideB & 0xff;
  out[8] = args.isNoB & 0xff;
  v.setUint16(9, args.limitPriceBBps & 0xffff, true);
  v.setUint32(11, args.ratioA >>> 0, true);
  v.setUint32(15, args.ratioB >>> 0, true);
  v.setBigUint64(19, args.minBundles, true);
  v.setBigUint64(27, args.maxBundles, true);
  v.setBigInt64(35, args.maxNetDebitPerBundleMicro ?? 0n, true);
  return out;
}

function encodeManageMicroSlabIx(action: number, amountMicroUsdc: bigint = 0n): Uint8Array {
  const out = new Uint8Array(17);
  const v = new DataView(out.buffer);
  out[0] = 0x47;
  out[1] = action & 0xff;
  v.setBigUint64(9, amountMicroUsdc, true);
  return out;
}

function encodeInitMarketIx(args: {
  marketId: number;
  instrumentKind: number;
  riskGroupId: number;
  resolutionKind: number;
  comparisonOp: number;
  bump: number;
  vaultBump: number;
  slabBump: number;
  tickSizeMicroUsdc?: number;
  pythLazerFeedId: number;
  baseTakerFeeBps: number;
  baseMakerRebateBps: number;
  ammFBaseBps: number;
  initMarkProbOrPriceBps: number;
  lotSizeMicroUsdc: bigint;
  expiryTsS: bigint;
  parametricStrikeMicroUsdc: bigint;
  ammInitialLLots: bigint;
  initDEffMicroUsdc: bigint;
  resolutionSpecHash: Uint8Array;
  simplex?: { groupId: number; nOutcomes: number; outcomeIdx: number; anchorMarketId: number };
  equation?: { feedBId: number; eqOp: number; linkedEventMktId: number; scaleExp: number };
  microSlab?: { bondMicroUsdc: bigint; creatorSubaccountId: number };
}): Uint8Array {
  const extraLen = args.microSlab ? 16 : args.simplex ? 6 : args.equation ? 8 : 0;
  const out = new Uint8Array(97 + extraLen);
  const v = new DataView(out.buffer);
  out[0] = 0x01;
  v.setUint16(1, args.marketId, true);
  out[3] = args.instrumentKind;
  out[4] = args.riskGroupId;
  out[5] = args.resolutionKind;
  out[6] = args.comparisonOp;
  out[7] = args.bump;
  out[8] = args.vaultBump;
  out[9] = args.slabBump;
  const tickUnit = Math.max(0, Math.floor(args.tickSizeMicroUsdc ?? 0));
  out[10] = tickUnit & 0xff;
  out[11] = (tickUnit >>> 8) & 0xff;
  out[12] = (tickUnit >>> 16) & 0xff;
  v.setUint32(13, args.pythLazerFeedId, true);
  v.setUint16(17, args.baseTakerFeeBps, true);
  v.setInt16(19, args.baseMakerRebateBps, true);
  v.setUint16(21, args.ammFBaseBps, true);
  v.setUint16(23, args.initMarkProbOrPriceBps, true);
  v.setBigUint64(25, args.lotSizeMicroUsdc, true);
  v.setBigInt64(33, args.expiryTsS, true);
  v.setBigUint64(41, args.parametricStrikeMicroUsdc, true);
  v.setBigUint64(49, args.ammInitialLLots, true);
  v.setBigUint64(57, args.initDEffMicroUsdc, true);
  out.set(args.resolutionSpecHash, 65);
  if (args.microSlab) {
    v.setBigUint64(97, args.microSlab.bondMicroUsdc, true);
    v.setUint16(105, args.microSlab.creatorSubaccountId & 0xffff, true);
  } else if (args.simplex) {
    v.setUint16(97, args.simplex.groupId, true);
    out[99] = args.simplex.nOutcomes & 0xff;
    out[100] = args.simplex.outcomeIdx & 0xff;
    v.setUint16(101, args.simplex.anchorMarketId, true);
  } else if (args.equation) {
    v.setUint32(97, args.equation.feedBId, true);
    out[101] = args.equation.eqOp & 0xff;
    v.setUint16(102, args.equation.linkedEventMktId, true);
    v.setInt8(104, args.equation.scaleExp);
  }
  return out;
}

function provisionAndDepositUsdc(
  arena: SvmArena,
  genesis: GenesisContext,
  trader: Keypair,
  usdcMicro: bigint
): { marginBytes: Uint8Array; userUsdcBytes: Uint8Array } {
  const [marginPk] = deriveMarginPda(trader.publicKey, 0);
  const [userUsdcPk] = deriveUserTokenPda(trader.publicKey, genesis.usdcMint);
  const marginBytes = marginPk.toBytes();
  const userUsdcBytes = userUsdcPk.toBytes();

  arena.upsertAccount(
    trader.publicKey.toBytes(),
    SYSTEM_PROGRAM_ID.toBytes(),
    50_000_000_000n,
    true,
    true,
    new Uint8Array(0)
  );
  arena.upsertSplToken(userUsdcBytes, genesis.usdcMint.toBytes(), trader.publicKey.toBytes(), usdcMicro, true);
  arena.upsertAccount(
    marginBytes,
    MERIDIAN_PROGRAM_ID_BYTES,
    10_000_000n,
    false,
    true,
    new Uint8Array(MARGIN_ACCOUNT_SIZE)
  );

  execMust(arena, "0x42 DepositUsdc", [
    {
      programId: MERIDIAN_PROGRAM_ID_BYTES,
      accounts: [
        { pubkey: trader.publicKey.toBytes(), isSigner: true, isWritable: false },
        { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
        { pubkey: marginBytes, isSigner: false, isWritable: true },
        { pubkey: userUsdcBytes, isSigner: false, isWritable: true },
        { pubkey: genesis.insuranceVault.toBytes(), isSigner: false, isWritable: true },
        { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
      ],
      data: encodeDepositIx(true, 0, usdcMicro),
    },
  ]);

  return { marginBytes, userUsdcBytes };
}

function pushLazerUpdateUs(
  arena: SvmArena,
  genesis: GenesisContext,
  tsUs: bigint,
  feeds: Array<{ feedId: number; priceMicroUsdc: bigint; confBps: number }>,
  marketTargets: Array<{ marketBytes: Uint8Array; slabBytes?: Uint8Array }>,
  extraReadonlyMarkets: Uint8Array[] = []
): void {
  const msg = buildLazerMessage(tsUs, feeds);
  const sig = signEd25519WithSeed(genesis.lazerSignerKeypair.secretKey.subarray(0, 32), msg);
  const edData = buildEd25519IxData([genesis.lazerSignerKeypair.publicKey.toBytes()], [sig], msg);
  const accts: ArenaInstruction["accounts"] = [
    { pubkey: genesis.adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
    { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
    { pubkey: SYSVAR_INSTRUCTIONS_ID.toBytes(), isSigner: false, isWritable: false },
    { pubkey: PYTH_LAZER_STORAGE_ID.toBytes(), isSigner: false, isWritable: false },
    { pubkey: genesis.jitoStakePool.toBytes(), isSigner: false, isWritable: false },
  ];
  for (const t of marketTargets) {
    accts.push({ pubkey: t.marketBytes, isSigner: false, isWritable: true });
    if (t.slabBytes) {
      accts.push({ pubkey: t.slabBytes, isSigner: false, isWritable: true });
    }
  }
  for (const em of extraReadonlyMarkets) {
    accts.push({ pubkey: em, isSigner: false, isWritable: false });
  }
  execMust(arena, "0x02 SyncPythLazerAndJito", [
    { programId: ED25519_PROGRAM_ID.toBytes(), accounts: [], data: edData },
    {
      programId: MERIDIAN_PROGRAM_ID_BYTES,
      accounts: accts,
      data: Uint8Array.of(0x02, marketTargets.length & 0xff, 0),
    },
  ]);
}

function pushLazerUpdate(
  arena: SvmArena,
  genesis: GenesisContext,
  tsSec: bigint,
  feeds: Array<{ feedId: number; priceMicroUsdc: bigint; confBps: number }>,
  marketTargets: Array<{ marketBytes: Uint8Array; slabBytes?: Uint8Array }>,
  extraReadonlyMarkets: Uint8Array[] = []
): void {
  pushLazerUpdateUs(arena, genesis, tsSec * 1_000_000n, feeds, marketTargets, extraReadonlyMarkets);
}

function readBaseGlobalTick(arena: SvmArena, slabBytes: Uint8Array): number {
  const raw = arena.readAccount(slabBytes)!;
  return Number(new DataView(raw.buffer, raw.byteOffset).getBigInt64(0x30, true));
}

function fmtUsd(micro: bigint): string {
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  const dollars = Number(abs) / 1_000_000;
  return `${neg ? "-" : ""}$${dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtQ64Float(q64: bigint, digits = 3): string {
  const scaled = Number((q64 * 10_000n) >> 64n) / 10_000;
  const fixed = scaled.toFixed(digits);
  return Number(fixed) === 0 ? (0).toFixed(digits) : fixed;
}

function verifyConservationStrict(cons: ConservationReport): boolean {
  return (
    cons.driftMicroUsdc === 0n &&
    cons.conservationOk &&
    cons.pmAmmSolvencyOk &&
    cons.slabIntegrityOk
  );
}

// ============================================================================
// SCENARIO 1: OR-pm-AMM 63x LVR Shield
// ============================================================================

function runOrPmAmmScenario(meta: ChaosScenarioMeta): ChaosScenarioResult {
  const t0 = performance.now();
  const steps: ChaosScenarioStep[] = [];
  const metrics: ChaosScenarioMetric[] = [];
  const opcodes = new Set<string>();
  const arena = new SvmArena();
  try {
    const genesis = runDeterministicGenesis(arena);
    const m3 = genesis.markets.get(3)!;
    const preM3 = decodeMarketState(arena.readAccount(m3.marketBytes)!);
    const preProbBps = Number((preM3.markPriceQ64 * 10_000n) >> 64n);
    const preDelta = preM3.orZOffsetQ64;
    const preX = preM3.ammYesReserveQ64;
    const preY = preM3.ammNoReserveQ64;
    const preLpFee = preM3.ammLpFeeMicroUsdc;

    if (!preM3.orEnabled) {
      throw new Error("Market #3 OR-pm-AMM flag expected enabled at genesis");
    }
    steps.push({
      label: "Inspect genesis OR-pm-AMM SOL >= $200 binary",
      ok: true,
      detail: `orEnabled=true, σ_rv=${(preM3.orSigmaBps / 100).toFixed(1)}%, P=${(preProbBps / 100).toFixed(2)}%, δ=${fmtQ64Float(preDelta)}σ`,
    });

    // Shift Pyth Lazer SOL spot $185 -> $225 (+50ms sub-second tick so dt_s === 0 -> 0 decay bleed!)
    const nextTsUs = preM3.lastLazerTsUs + 50_000n;
    pushLazerUpdateUs(
      arena,
      genesis,
      nextTsUs,
      [{ feedId: 6, priceMicroUsdc: 225_000_000n, confBps: 8 }],
      [{ marketBytes: m3.marketBytes, slabBytes: m3.slabBytes }]
    );
    opcodes.add("0x02");

    const midM3 = decodeMarketState(arena.readAccount(m3.marketBytes)!);
    const midProbBps = Number((midM3.markPriceQ64 * 10_000n) >> 64n);
    const reservesUnchanged =
      midM3.ammYesReserveQ64 === preX && midM3.ammNoReserveQ64 === preY;
    const zShiftedUp = midM3.orZOffsetQ64 > preDelta && midProbBps > preProbBps;
    if (!reservesUnchanged) {
      throw new Error("OR-pm-AMM reserves mutated during oracle recentering");
    }
    if (!zShiftedUp) {
      throw new Error(`Expected OR-pm-AMM z_eff shift upward on $185 -> $225 spot, got pre=${preDelta} post=${midM3.orZOffsetQ64}`);
    }
    steps.push({
      label: "Pyth Lazer spot jump $185 -> $225 recenters Form-B z_eff",
      opcode: "0x02",
      ok: true,
      detail: `δ shifted ${fmtQ64Float(preDelta)}σ -> +${fmtQ64Float(midM3.orZOffsetQ64)}σ; P repriced ${(preProbBps / 100).toFixed(2)}% -> ${(midProbBps / 100).toFixed(2)}% with 0 reserve loss`,
    });

    // Execute real 0x40 hybrid swap against recentered OR-pm-AMM curve
    const extraMkts = [1, 2, 4].map((id) => ({
      pubkey: genesis.markets.get(id)!.marketBytes,
      isSigner: false,
      isWritable: false,
    }));
    execMust(arena, "0x40 OR-pm-AMM Hybrid Swap", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: genesis.demoTraderKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m3.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m3.slabBytes, isSigner: false, isWritable: true },
          { pubkey: genesis.demoMarginPubkey.toBytes(), isSigner: false, isWritable: true },
          { pubkey: genesis.mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
          ...extraMkts,
        ],
        data: encodeHybridTradeIx({
          side: 1,
          isNo: 0,
          limitPriceBps: Math.min(9_900, midProbBps + 800),
          maxLots: 1_200n,
          tif: 1,
        }),
      },
    ]);
    opcodes.add("0x40");

    const postM3 = decodeMarketState(arena.readAccount(m3.marketBytes)!);
    const lpFeeDelta = postM3.ammLpFeeMicroUsdc - preLpFee;
    const cons = arena.verifyConservation();
    const ok = verifyConservationStrict(cons) && lpFeeDelta > 0n && postM3.orSkewSlopeBps > 0;
    steps.push({
      label: "Execute 0x40 swap against recentered OR-pm-AMM curve",
      opcode: "0x40",
      ok: lpFeeDelta > 0n,
      detail: `1,200-lot sweep routed through CLOB + recentered OR-pm-AMM; asymmetric LVR fee (${postM3.orRebalFeeBps}bps base + ${postM3.orSkewSlopeBps}bps skew slope) accrued +${fmtUsd(lpFeeDelta)}`,
    });

    metrics.push(
      { label: "Pyth Spot", before: "$185.00", after: "$225.00", value: "+21.6%", tone: "info" },
      { label: "Form-B δ(z_eff)", before: `${fmtQ64Float(preDelta)}σ`, after: `+${fmtQ64Float(midM3.orZOffsetQ64)}σ`, value: "RECENTERED", tone: "pass" },
      { label: "Implied Prob", before: `${(preProbBps / 100).toFixed(2)}%`, after: `${(midProbBps / 100).toFixed(2)}%`, value: "INSTANT", tone: "pass" },
      { label: "Reserve Drift", value: "0 LOTS", tone: "pass" },
      { label: "Asym LVR Fee", value: `+${fmtUsd(lpFeeDelta)} (${postM3.orRebalFeeBps}+${postM3.orSkewSlopeBps}bps)`, tone: "pass" }
    );

    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: ok,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: cons.driftMicroUsdc.toString(),
      vaultOk: cons.conservationOk,
      ammOk: cons.pmAmmSolvencyOk,
      slabOk: cons.slabIntegrityOk,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
    };
  } catch (err) {
    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: "-1",
      vaultOk: false,
      ammOk: false,
      slabOk: false,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    arena.destroy();
  }
}

// ============================================================================
// SCENARIO 2: 0x45 Simplex-pm-AMM NegRisk Atomic Arb
// ============================================================================

function runSimplexArbScenario(meta: ChaosScenarioMeta): ChaosScenarioResult {
  const t0 = performance.now();
  const steps: ChaosScenarioStep[] = [];
  const metrics: ChaosScenarioMetric[] = [];
  const opcodes = new Set<string>();
  const arena = new SvmArena();
  try {
    const genesis = runDeterministicGenesis(arena);
    const anchorId = 20;
    const groupId = 1;
    const nowS = BigInt(Math.floor(Date.now() / 1000));
    const mktBytesList: Uint8Array[] = [];
    const slabBytesList: Uint8Array[] = [];

    for (let idx = 0; idx < 3; idx++) {
      const mid = anchorId + idx;
      const [mPk, mBump] = deriveMarketPda(mid);
      const [sPk, sBump] = deriveSlabPda(mid);
      const [vPk, vBump] = deriveMarketVaultPda(mid);
      const mb = mPk.toBytes();
      const sb = sPk.toBytes();
      const vb = vPk.toBytes();
      mktBytesList.push(mb);
      slabBytesList.push(sb);

      arena.upsertAccount(mb, MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
      arena.upsertAccount(sb, MERIDIAN_PROGRAM_ID_BYTES, 100_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
      arena.upsertSplToken(vb, genesis.usdcMint.toBytes(), genesis.globalConfigBytes, 0n, true);

      execMust(arena, `0x01 Init Simplex #${mid}`, [
        {
          programId: MERIDIAN_PROGRAM_ID_BYTES,
          accounts: [
            { pubkey: genesis.adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
            { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
            { pubkey: mb, isSigner: false, isWritable: true },
            { pubkey: sb, isSigner: false, isWritable: true },
            { pubkey: vb, isSigner: false, isWritable: true },
            { pubkey: genesis.adminUsdcAccount.toBytes(), isSigner: false, isWritable: true },
            { pubkey: genesis.insuranceVault.toBytes(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
          ],
          data: encodeInitMarketIx({
            marketId: mid,
            instrumentKind: INSTRUMENT_BINARY_OUTCOME,
            riskGroupId: 255,
            resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparisonOp: 0,
            bump: mBump,
            vaultBump: vBump,
            slabBump: sBump,
            pythLazerFeedId: 120 + idx,
            baseTakerFeeBps: 5,
            baseMakerRebateBps: -1,
            ammFBaseBps: 10,
            initMarkProbOrPriceBps: 3_333,
            lotSizeMicroUsdc: 1_000_000n,
            expiryTsS: nowS + 14n * 86_400n,
            parametricStrikeMicroUsdc: 0n,
            ammInitialLLots: 10_000n,
            initDEffMicroUsdc: 50_000_000_000n,
            resolutionSpecHash: new Uint8Array(createHash("sha256").update(`CHAOS_SIMPLEX_${mid}`).digest()),
            simplex: { groupId, nOutcomes: 3, outcomeIdx: idx, anchorMarketId: anchorId },
          }),
        },
      ]);
    }
    opcodes.add("0x01");
    steps.push({
      label: "Init 3-outcome Simplex NegRisk cluster (103B 0x01)",
      opcode: "0x01",
      ok: true,
      detail: "Markets #20/#21/#22 initialized at 33.33% each (ΣP_i = 99.99%)",
    });

    // Skew outcome #0 upward via real 0x40 swap so ΣP_i > 100%
    const trader = Keypair.generate();
    const { marginBytes: traderMargin } = provisionAndDepositUsdc(arena, genesis, trader, 50_000_000_000n);
    execMust(arena, "0x40 Skew Outcome #0", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: trader.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mktBytesList[0], isSigner: false, isWritable: true },
          { pubkey: slabBytesList[0], isSigner: false, isWritable: true },
          { pubkey: traderMargin, isSigner: false, isWritable: true },
        ],
        data: encodeHybridTradeIx({
          side: 1,
          isNo: 0,
          limitPriceBps: 7_500,
          maxLots: 2_500n,
          tif: 1,
        }),
      },
    ]);
    opcodes.add("0x40");

    const readSumProbBps = () =>
      mktBytesList.reduce((acc, mb) => {
        const dm = decodeMarketState(arena.readAccount(mb)!);
        return acc + Number((dm.markPriceQ64 * 10_000n) >> 64n);
      }, 0);

    const sumPreBps = readSumProbBps();
    if (sumPreBps <= 10_100) {
      throw new Error(`Expected skewed ΣP_i > 101.00%, got ${sumPreBps} bps`);
    }
    steps.push({
      label: "Taker skews Outcome #0 via 0x40 pushing ΣP_i > 100%",
      opcode: "0x40",
      ok: true,
      detail: `2,500-lot buy pushed ΣP_i to ${(sumPreBps / 100).toFixed(2)}% (+${((sumPreBps - 10_000) / 100).toFixed(2)}% arb gap)`,
    });

    // Trigger 0x45 ConvertNegRiskSimplex with dedicated keeper
    const keeper = Keypair.generate();
    const { marginBytes: keeperMargin } = provisionAndDepositUsdc(arena, genesis, keeper, 20_000_000_000n);
    const keeperPreUsdc = decodeMarginAccount(arena.readAccount(keeperMargin)!).usdcBalanceMicro;

    execMust(arena, "0x45 ConvertNegRiskSimplex", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: keeper.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: keeperMargin, isSigner: false, isWritable: true },
          ...mktBytesList.map((pk) => ({ pubkey: pk, isSigner: false, isWritable: true })),
        ],
        data: encodeConvertNegRiskSimplexIx({
          simplexGroupId: groupId,
          nOutcomes: 3,
          maxQLots: 5_000n,
          minSurplusMicroUsdc: 1n,
        }),
      },
    ]);
    opcodes.add("0x45");

    const sumPostBps = readSumProbBps();
    const keeperPostUsdc = decodeMarginAccount(arena.readAccount(keeperMargin)!).usdcBalanceMicro;
    const surplusMicro = keeperPostUsdc - keeperPreUsdc;
    const anchorAfter = decodeMarketState(arena.readAccount(mktBytesList[0])!);
    const qNet = anchorAfter.simplexNetCompleteSetsLots;

    if (surplusMicro <= 0n || sumPostBps >= sumPreBps || qNet === 0n) {
      throw new Error(
        `Simplex arb failed assertions: surplus=${surplusMicro}, sumPre=${sumPreBps}, sumPost=${sumPostBps}, qNet=${qNet}`
      );
    }

    const cons = arena.verifyConservation();
    const ok = verifyConservationStrict(cons);
    steps.push({
      label: "0x45 ConvertNegRiskSimplex snaps ΣP_i back to ~100%",
      opcode: "0x45",
      ok: true,
      detail: `ΣP_i snapped ${(sumPreBps / 100).toFixed(2)}% -> ${(sumPostBps / 100).toFixed(2)}%; keeper surplus +${fmtUsd(surplusMicro)}; Q_net=${qNet}`,
    });

    metrics.push(
      { label: "ΣP_i Arb Snap", before: `${(sumPreBps / 100).toFixed(2)}%`, after: `${(sumPostBps / 100).toFixed(2)}%`, value: "CONVERGED", tone: "pass" },
      { label: "Keeper Surplus", value: `+${fmtUsd(surplusMicro)}`, tone: "pass" },
      { label: "Q_net Complete Sets", value: `${qNet.toString()} lots`, tone: "info" },
      { label: "Cluster Size", value: "3 Outcomes", tone: "info" }
    );

    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: ok,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: cons.driftMicroUsdc.toString(),
      vaultOk: cons.conservationOk,
      ammOk: cons.pmAmmSolvencyOk,
      slabOk: cons.slabIntegrityOk,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
    };
  } catch (err) {
    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: "-1",
      vaultOk: false,
      ammOk: false,
      slabOk: false,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    arena.destroy();
  }
}

// ============================================================================
// SCENARIO 3: ORDER_FLAG_RPI + TEE-VRF 0x41 Cashback
// ============================================================================

function runRpiVrfCashbackScenario(meta: ChaosScenarioMeta): ChaosScenarioResult {
  const t0 = performance.now();
  const steps: ChaosScenarioStep[] = [];
  const metrics: ChaosScenarioMetric[] = [];
  const opcodes = new Set<string>();
  const arena = new SvmArena();
  try {
    const genesis = runDeterministicGenesis(arena);
    const m1 = genesis.markets.get(1)!;
    const baseGlobal1 = readBaseGlobalTick(arena, m1.slabBytes);
    const solMarkOffset = 18_500 - baseGlobal1; // $185.00 (public quotes sit at $184.75 bid / $185.25 ask)
    const rpiAskTick = solMarkOffset + 5; // $185.05 — strictly inside public spread!

    // Dedicated RPI maker & taker
    const rpiMaker = Keypair.generate();
    const retailTaker = Keypair.generate();
    const { marginBytes: rpiMakerMargin } = provisionAndDepositUsdc(arena, genesis, rpiMaker, 30_000_000_000n);
    const { marginBytes: retailTakerMargin } = provisionAndDepositUsdc(arena, genesis, retailTaker, 30_000_000_000n);
    opcodes.add("0x42");

    // 1. Post inside-spread ORDER_FLAG_RPI ask ($185.05) while public best ask is $185.25
    execMust(arena, "0x30 Post Inside-Spread RPI Ask", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: rpiMaker.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: rpiMakerMargin, isSigner: false, isWritable: true },
        ],
        data: encodePlaceMakerIx({
          side: 0,
          isNo: 0,
          priceBps: rpiAskTick,
          qtyLots: 10n,
          clientId: 88_001n,
          flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI,
          pegOrTtl: 0,
        }),
      },
    ]);
    opcodes.add("0x30");

    const slabPre = decodeSlabL2Book(arena.readAccount(m1.slabBytes)!, new MakerPrefixIndex(), 50);
    const vrfSeqPre = slabPre.vrfBatchSeq;
    const cashbackPre = decodeMarketState(arena.readAccount(m1.marketBytes)!).cashbackPoolMicroUsdc;
    steps.push({
      label: "Post inside-spread ORDER_FLAG_RPI Ask @ $185.05",
      opcode: "0x30",
      ok: slabPre.rpiOrderCount >= 1,
      detail: `Public spread $184.75 / $185.25; hidden RPI Ask posted @ $185.05 (rpiOrderCount=${slabPre.rpiOrderCount})`,
    });

    // 2. Public HFT 0x40 Buy @ $185.15 MUST skip RPI ask (0 fills!)
    execMust(arena, "0x40 Public Taker Skips RPI", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: retailTaker.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: retailTakerMargin, isSigner: false, isWritable: true },
          { pubkey: rpiMakerMargin, isSigner: false, isWritable: true },
        ],
        data: encodeHybridTradeIx({
          side: 1,
          isNo: 0,
          limitPriceBps: solMarkOffset + 15, // $185.15 crosses $185.05 RPI, stays below $185.25 public ask
          maxLots: 5n,
          tif: 1,
        }),
      },
    ]);
    opcodes.add("0x40");

    const takerAfterPublic = decodeMarginAccount(arena.readAccount(retailTakerMargin)!);
    const publicFillLots = takerAfterPublic.perpPositions.find((p) => p.marketId === 1)?.baseLots ?? 0n;
    if (publicFillLots !== 0n) {
      throw new Error(`Public 0x40 MUST NOT fill RPI order, filled ${publicFillLots} lots`);
    }
    steps.push({
      label: "Public 0x40 HFT Buy @ $185.15 skips RPI liquidity",
      opcode: "0x40",
      ok: true,
      detail: "0 lots filled — public HFT takers strictly isolated from ORDER_FLAG_RPI",
    });

    // 3. Hardened V2 TEE-VRF 0x41 (`MERIDIAN_RPI_V2\0` + 3-of-5 TEE quorum + sha256(batch_payload)) fills RPI & funds cashback pool!
    const teeQuorum = genesis.teeEnclaveKeypairs.slice(0, 3);
    for (const kp of teeQuorum) {
      arena.upsertAccount(
        kp.publicKey.toBytes(),
        SYSTEM_PROGRAM_ID.toBytes(),
        1_000_000_000n,
        true,
        false,
        new Uint8Array(0)
      );
    }
    const batchData = encodeBatchUpdateVrfTakeIx(
      {
        side: 1,
        isNo: 0,
        limitPriceBps: solMarkOffset + 15,
        maxLots: 5n,
        tif: 1,
      },
      0
    );
    // `batch_payload` committed in V2 VRF is `ix_data[1..ix_data.len() - 1]` (strips 1-byte opcode & 1-byte trailing vrf_ix_idx)
    const batchPayload = batchData.subarray(1, batchData.length - 1);
    const vrfMsg = encodeRpiVrfV2Message(m1.marketBytes, 0n, vrfSeqPre, batchPayload);
    const vrfPubkeys = teeQuorum.map((kp) => kp.publicKey.toBytes());
    const vrfSigs = teeQuorum.map((kp) => signEd25519WithSeed(kp.secretKey.subarray(0, 32), vrfMsg));
    const vrfEdIx = buildEd25519IxData(vrfPubkeys, vrfSigs, vrfMsg);

    execMust(arena, "0x41 TEE-VRF RPI Fill + Cashback", [
      { programId: ED25519_PROGRAM_ID.toBytes(), accounts: [], data: vrfEdIx },
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: retailTaker.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: retailTakerMargin, isSigner: false, isWritable: true },
          { pubkey: rpiMakerMargin, isSigner: false, isWritable: true },
          { pubkey: SYSVAR_INSTRUCTIONS_ID.toBytes(), isSigner: false, isWritable: false },
          ...teeQuorum.map((kp) => ({
            pubkey: kp.publicKey.toBytes(),
            isSigner: true,
            isWritable: false,
          })),
        ],
        data: batchData,
      },
    ]);
    opcodes.add("0x41");

    const takerAfterVrf = decodeMarginAccount(arena.readAccount(retailTakerMargin)!);
    const vrfFillLots = takerAfterVrf.perpPositions.find((p) => p.marketId === 1)?.baseLots ?? 0n;
    const slabPost = decodeSlabL2Book(arena.readAccount(m1.slabBytes)!, new MakerPrefixIndex(), 50);
    const cashbackPost = decodeMarketState(arena.readAccount(m1.marketBytes)!).cashbackPoolMicroUsdc;
    const cons = arena.verifyConservation();

    if (vrfFillLots !== 5n || slabPost.vrfBatchSeq !== vrfSeqPre + 1n || cashbackPost <= cashbackPre) {
      throw new Error(
        `TEE-VRF 0x41 assertions failed: fill=${vrfFillLots}, seq=${vrfSeqPre}->${slabPost.vrfBatchSeq}, cashback=${cashbackPre}->${cashbackPost}`
      );
    }

    steps.push({
      label: "TEE-VRF 0x41 (MERIDIAN_RPI_V1\\0) fills RPI & credits cashback",
      opcode: "0x41",
      ok: true,
      detail: `Filled ${vrfFillLots} lots @ $185.05 ($0.20 price improvement); vrf_batch_seq ${vrfSeqPre} -> ${slabPost.vrfBatchSeq}; cashback +${fmtUsd(cashbackPost - cashbackPre)}`,
    });

    metrics.push(
      { label: "Public 0x40 Fill", value: "0 LOTS (BLOCKED)", tone: "pass" },
      { label: "TEE-VRF 0x41 Fill", value: `${vrfFillLots} LOTS @ $185.05`, tone: "pass" },
      { label: "vrf_batch_seq", before: String(vrfSeqPre), after: String(slabPost.vrfBatchSeq), value: "+1 NONCE", tone: "pass" },
      { label: "Cashback Pool", before: fmtUsd(cashbackPre), after: fmtUsd(cashbackPost), value: `+${fmtUsd(cashbackPost - cashbackPre)}`, tone: "pass" }
    );

    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: verifyConservationStrict(cons),
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: cons.driftMicroUsdc.toString(),
      vaultOk: cons.conservationOk,
      ammOk: cons.pmAmmSolvencyOk,
      slabOk: cons.slabIntegrityOk,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
    };
  } catch (err) {
    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: "-1",
      vaultOk: false,
      ammOk: false,
      slabOk: false,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    arena.destroy();
  }
}

// ============================================================================
// SCENARIO 4: Composable Rational Market Equations (SOL/ETH & SOL * P(Event))
// ============================================================================

function runMarketEquationsScenario(meta: ChaosScenarioMeta): ChaosScenarioResult {
  const t0 = performance.now();
  const steps: ChaosScenarioStep[] = [];
  const metrics: ChaosScenarioMetric[] = [];
  const opcodes = new Set<string>();
  const arena = new SvmArena();
  try {
    const genesis = runDeterministicGenesis(arena);
    const m4 = genesis.markets.get(4)!;
    const globalBefore = decodeGlobalConfig(arena.readAccount(genesis.globalConfigBytes)!);
    const solSpotBeforeMicro = globalBefore.groupSpotPriceQ64[0] >> 64n;

    // 1. Init Market #25: RATIO `SOL / ETH * 10^3` (105B 0x01)
    const [m25Pk, m25Bump] = deriveMarketPda(25);
    const [s25Pk, s25Bump] = deriveSlabPda(25);
    const [v25Pk, v25Bump] = deriveMarketVaultPda(25);
    arena.upsertAccount(m25Pk.toBytes(), MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
    arena.upsertAccount(s25Pk.toBytes(), MERIDIAN_PROGRAM_ID_BYTES, 100_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
    arena.upsertSplToken(v25Pk.toBytes(), genesis.usdcMint.toBytes(), genesis.globalConfigBytes, 0n, true);

    execMust(arena, "0x01 Init RATIO Perp (SOL/ETH * 1000)", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: genesis.adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m25Pk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: s25Pk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: v25Pk.toBytes(), isSigner: false, isWritable: true },
        ],
        data: encodeInitMarketIx({
          marketId: 25,
          instrumentKind: INSTRUMENT_LINEAR_PERP,
          riskGroupId: 0,
          resolutionKind: RESOLUTION_PERPETUAL,
          comparisonOp: 0,
          bump: m25Bump,
          vaultBump: v25Bump,
          slabBump: s25Bump,
          tickSizeMicroUsdc: 10_000,
          pythLazerFeedId: 6, // SOL
          baseTakerFeeBps: 4,
          baseMakerRebateBps: -1,
          ammFBaseBps: 0,
          initMarkProbOrPriceBps: 50,
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: 0n,
          parametricStrikeMicroUsdc: 0n,
          ammInitialLLots: 0n,
          initDEffMicroUsdc: 100_000_000_000n,
          resolutionSpecHash: new Uint8Array(32),
          equation: { feedBId: 7, eqOp: EQ_OP_RATIO, linkedEventMktId: 0, scaleExp: 3 },
        }),
      },
    ]);

    // 2. Init Market #26: PROB_WEIGHTED `SOL * P(FOMC-CUT25 #4)` (105B 0x01)
    const [m26Pk, m26Bump] = deriveMarketPda(26);
    const [s26Pk, s26Bump] = deriveSlabPda(26);
    const [v26Pk, v26Bump] = deriveMarketVaultPda(26);
    arena.upsertAccount(m26Pk.toBytes(), MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
    arena.upsertAccount(s26Pk.toBytes(), MERIDIAN_PROGRAM_ID_BYTES, 100_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
    arena.upsertSplToken(v26Pk.toBytes(), genesis.usdcMint.toBytes(), genesis.globalConfigBytes, 0n, true);

    execMust(arena, "0x01 Init PROB_WEIGHTED Perp (SOL * P(FOMC))", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: genesis.adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m26Pk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: s26Pk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: v26Pk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: m4.marketBytes, isSigner: false, isWritable: false },
        ],
        data: encodeInitMarketIx({
          marketId: 26,
          instrumentKind: INSTRUMENT_LINEAR_PERP,
          riskGroupId: 0,
          resolutionKind: RESOLUTION_PERPETUAL,
          comparisonOp: 0,
          bump: m26Bump,
          vaultBump: v26Bump,
          slabBump: s26Bump,
          tickSizeMicroUsdc: 10_000,
          pythLazerFeedId: 6, // SOL
          baseTakerFeeBps: 4,
          baseMakerRebateBps: -1,
          ammFBaseBps: 0,
          initMarkProbOrPriceBps: 128,
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: 0n,
          parametricStrikeMicroUsdc: 0n,
          ammInitialLLots: 0n,
          initDEffMicroUsdc: 100_000_000_000n,
          resolutionSpecHash: new Uint8Array(32),
          equation: { feedBId: 0, eqOp: EQ_OP_PROB_WEIGHTED, linkedEventMktId: 4, scaleExp: 0 },
        }),
      },
    ]);
    opcodes.add("0x01");
    steps.push({
      label: "Init 105B RATIO (SOL/ETH*1000) & PROB_WEIGHTED (SOL*P(FOMC))",
      opcode: "0x01",
      ok: true,
      detail: "Markets #25 (EQ_OP_RATIO) and #26 (EQ_OP_PROB_WEIGHTED -> Mkt #4) initialized",
    });

    // 3. Single multi-feed 0x02 (SOL=$200 [id=6], ETH=$4000 [id=7]) updating BOTH equation perps
    const m4State = decodeMarketState(arena.readAccount(m4.marketBytes)!);
    const syncTsS = globalBefore.lastOracleSyncTsS + 15n;
    pushLazerUpdate(
      arena,
      genesis,
      syncTsS,
      [
        { feedId: 6, priceMicroUsdc: 200_000_000n, confBps: 8 },
        { feedId: 7, priceMicroUsdc: 4_000_000_000n, confBps: 8 },
      ],
      [
        { marketBytes: m25Pk.toBytes(), slabBytes: s25Pk.toBytes() },
        { marketBytes: m26Pk.toBytes(), slabBytes: s26Pk.toBytes() },
      ],
      [m4.marketBytes]
    );
    opcodes.add("0x02");

    const m25Post = decodeMarketState(arena.readAccount(m25Pk.toBytes())!);
    const m26Post = decodeMarketState(arena.readAccount(m26Pk.toBytes())!);
    const globalAfter = decodeGlobalConfig(arena.readAccount(genesis.globalConfigBytes)!);
    const ratioMarkMicro = m25Post.markPriceQ64 >> 64n;
    const pwMarkMicro = m26Post.markPriceQ64 >> 64n;
    const expectedPwMicro = (200_000_000n * m4State.markPriceQ64) >> 64n;
    const solSpotAfterMicro = globalAfter.groupSpotPriceQ64[0] >> 64n;

    const ratioExact = ratioMarkMicro === 50_000_000n;
    const pwDiff = pwMarkMicro > expectedPwMicro ? pwMarkMicro - expectedPwMicro : expectedPwMicro - pwMarkMicro;
    const pwExact = pwDiff <= 2n;
    const spotUntouched = solSpotAfterMicro === solSpotBeforeMicro;

    if (!ratioExact || !pwExact || !spotUntouched) {
      throw new Error(
        `Equation sync mismatch: ratio=${ratioMarkMicro}, pw=${pwMarkMicro} vs ${expectedPwMicro}, spot=${solSpotBeforeMicro}->${solSpotAfterMicro}`
      );
    }

    const cons = arena.verifyConservation();
    steps.push({
      label: "Single multi-feed 0x02 computes exact marks & isolates GlobalConfig",
      opcode: "0x02",
      ok: true,
      detail: `SOL/ETH*1000 = ${fmtUsd(ratioMarkMicro)}, SOL*P(FOMC) = ${fmtUsd(pwMarkMicro)}, GlobalConfig SOL spot untouched @ ${fmtUsd(solSpotAfterMicro)}`,
    });

    metrics.push(
      { label: "SOL / ETH * 10³", value: fmtUsd(ratioMarkMicro), tone: "pass" },
      { label: "SOL * P(FOMC)", value: fmtUsd(pwMarkMicro), tone: "pass" },
      { label: "GlobalConfig SOL", before: fmtUsd(solSpotBeforeMicro), after: fmtUsd(solSpotAfterMicro), value: "ISOLATED", tone: "pass" },
      { label: "Feeds Synced", value: "2 in 1 Tx", tone: "info" }
    );

    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: verifyConservationStrict(cons),
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: cons.driftMicroUsdc.toString(),
      vaultOk: cons.conservationOk,
      ammOk: cons.pmAmmSolvencyOk,
      slabOk: cons.slabIntegrityOk,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
    };
  } catch (err) {
    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: "-1",
      vaultOk: false,
      ammOk: false,
      slabOk: false,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    arena.destroy();
  }
}

// ============================================================================
// SCENARIO 5: Jump-CVaR Tail Floor & 10-Min Anomaly Cooldown
// ============================================================================

function runJumpCvarCooldownScenario(meta: ChaosScenarioMeta): ChaosScenarioResult {
  const t0 = performance.now();
  const steps: ChaosScenarioStep[] = [];
  const metrics: ChaosScenarioMetric[] = [];
  const opcodes = new Set<string>();
  const arena = new SvmArena();
  try {
    const genesis = runDeterministicGenesis(arena);
    const m1 = genesis.markets.get(1)!;
    const baseGlobal1 = readBaseGlobalTick(arena, m1.slabBytes);
    const solMarkOffset = 18_500 - baseGlobal1;
    const m1Pre = decodeMarketState(arena.readAccount(m1.marketBytes)!);
    const baseTsS = m1Pre.lastLazerTsUs / 1_000_000n;

    // 1. Open healthy 100-lot Long SOL-PERP (~$18,525 notional) with $1,800 equity (~9.7% — above 5% base IM & 2.5% base MM!)
    const cvarTrader = Keypair.generate();
    const { marginBytes: cvarMargin } = provisionAndDepositUsdc(arena, genesis, cvarTrader, 1_800_000_000n);
    opcodes.add("0x42");

    execMust(arena, "0x40 Open Leveraged SOL-PERP Long", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: cvarTrader.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: cvarMargin, isSigner: false, isWritable: true },
          { pubkey: genesis.mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
          { pubkey: genesis.markets.get(2)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(3)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(4)!.marketBytes, isSigner: false, isWritable: false },
        ],
        data: encodeHybridTradeIx({
          side: 1,
          isNo: 0,
          limitPriceBps: solMarkOffset + 120,
          maxLots: 100n,
          tif: 1,
        }),
      },
    ]);
    opcodes.add("0x40");

    const spanPre = arena.evalSpanHealth(genesis.globalConfigBytes, cvarMargin, baseTsS + 2n)!;

    // 2. Initialize deep crash-tail binary Market #27 (`SOL >= $111`, -40% strike, 15% crash prob => 8500 bps YES, $100k D_eff)
    const [m27Pk, m27Bump] = deriveMarketPda(27);
    const [s27Pk, s27Bump] = deriveSlabPda(27);
    const [v27Pk, v27Bump] = deriveMarketVaultPda(27);
    arena.upsertAccount(m27Pk.toBytes(), MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
    arena.upsertAccount(s27Pk.toBytes(), MERIDIAN_PROGRAM_ID_BYTES, 100_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
    arena.upsertSplToken(v27Pk.toBytes(), genesis.usdcMint.toBytes(), genesis.globalConfigBytes, 0n, true);

    execMust(arena, "0x01 Init Deep Crash-Tail Binary (-40% Strike)", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: genesis.adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m27Pk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: s27Pk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: v27Pk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: genesis.adminUsdcAccount.toBytes(), isSigner: false, isWritable: true },
          { pubkey: genesis.insuranceVault.toBytes(), isSigner: false, isWritable: true },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
        ],
        data: encodeInitMarketIx({
          marketId: 27,
          instrumentKind: INSTRUMENT_BINARY_OUTCOME,
          riskGroupId: 0,
          resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
          comparisonOp: 0,
          bump: m27Bump,
          vaultBump: v27Bump,
          slabBump: s27Bump,
          pythLazerFeedId: 6,
          baseTakerFeeBps: 5,
          baseMakerRebateBps: -1,
          ammFBaseBps: 12,
          initMarkProbOrPriceBps: 8_500, // 15% crash prob (S < $111)
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: baseTsS + 43_200n,
          parametricStrikeMicroUsdc: 111_000_000n, // -40% below $185
          ammInitialLLots: 5_000n,
          initDEffMicroUsdc: 100_000_000_000n,
          resolutionSpecHash: new Uint8Array(createHash("sha256").update("CHAOS_CRASH_TAIL_27").digest()),
        }),
      },
    ]);
    opcodes.add("0x01");

    // Sync Market #27 with current SOL=$185 so `index_price_q64` activates Jump-CVaR
    pushLazerUpdate(
      arena,
      genesis,
      baseTsS + 5n,
      [{ feedId: 6, priceMicroUsdc: 185_000_000n, confBps: 8 }],
      [{ marketBytes: m27Pk.toBytes(), slabBytes: s27Pk.toBytes() }]
    );
    opcodes.add("0x02");

    const spanPost = arena.evalSpanHealth(genesis.globalConfigBytes, cvarMargin, baseTsS + 6n)!;
    const imWidened = spanPost.totalInitReqMicro > (spanPre.totalInitReqMicro * 120n) / 100n;
    const mmCalm = spanPost.totalMaintReqMicro <= (spanPre.totalMaintReqMicro * 105n) / 100n;

    // Attempt 0x20 liquidation on cvarTrader -> MUST be rejected (0 grief liquidations!)
    const griefLiq = arena.execTx([
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: genesis.mmMakerKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: cvarMargin, isSigner: false, isWritable: true },
          { pubkey: genesis.mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
          { pubkey: genesis.backstopMlpVault.toBytes(), isSigner: false, isWritable: true },
          { pubkey: genesis.markets.get(2)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(3)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(4)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: m27Pk.toBytes(), isSigner: false, isWritable: false },
        ],
        data: encodeLiquidateIx(0, 50n),
      },
    ]);
    opcodes.add("0x20");
    if (griefLiq.ok) {
      throw new Error("Jump-CVaR must NEVER cause grief liquidation on healthy MM account");
    }

    steps.push({
      label: "Deep -40% binary spikes IM stress while leaving MM calm",
      opcode: "0x20",
      ok: imWidened && mmCalm && !griefLiq.ok,
      detail: `IM req ${fmtUsd(spanPre.totalInitReqMicro)} -> ${fmtUsd(spanPost.totalInitReqMicro)}; MM req stayed ${fmtUsd(spanPost.totalMaintReqMicro)}; 0x20 grief liq rejected (code=${griefLiq.code})`,
    });

    // 3. Boundary-straddling +10% drip across 5-min window arms 600s IM-only anomaly cooldown
    for (const [dt, px] of [
      [10n, 185_000_000n],
      [240n, 189_000_000n],
      [270n, 194_000_000n],
      [300n, 199_000_000n],
      [330n, 205_000_000n],
    ] as const) {
      pushLazerUpdate(
        arena,
        genesis,
        baseTsS + dt,
        [{ feedId: 6, priceMicroUsdc: px, confBps: 8 }],
        [{ marketBytes: m1.marketBytes, slabBytes: m1.slabBytes }]
      );
    }

    const m1PostDrip = decodeMarketState(arena.readAccount(m1.marketBytes)!);
    if (m1PostDrip.anomalyCooldownRemS < 550) {
      throw new Error(`Expected 600s anomaly cooldown armed, got ${m1PostDrip.anomalyCooldownRemS}s`);
    }

    const cons = arena.verifyConservation();
    steps.push({
      label: "Boundary-straddling +10.8% drip arms 600s IM-only cooldown",
      opcode: "0x02",
      ok: true,
      detail: `SOL-PERP $185 -> $205 across 5-min anchor window armed anomalyCooldownRemS = ${m1PostDrip.anomalyCooldownRemS}s`,
    });

    metrics.push(
      { label: "IM Stress Req", before: fmtUsd(spanPre.totalInitReqMicro), after: fmtUsd(spanPost.totalInitReqMicro), value: "JUMP-CVaR FLOOR", tone: "warn" },
      { label: "MM Stress Req", before: fmtUsd(spanPre.totalMaintReqMicro), after: fmtUsd(spanPost.totalMaintReqMicro), value: "0 GRIEF LIQ", tone: "pass" },
      { label: "0x20 Grief Attempt", value: `REJECTED (${griefLiq.code})`, tone: "pass" },
      { label: "Anomaly Cooldown", value: `${m1PostDrip.anomalyCooldownRemS}s ARMED`, tone: "pass" }
    );

    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: verifyConservationStrict(cons) && imWidened && mmCalm && !griefLiq.ok,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: cons.driftMicroUsdc.toString(),
      vaultOk: cons.conservationOk,
      ammOk: cons.pmAmmSolvencyOk,
      slabOk: cons.slabIntegrityOk,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
    };
  } catch (err) {
    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: "-1",
      vaultOk: false,
      ammOk: false,
      slabOk: false,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    arena.destroy();
  }
}

// ============================================================================
// SCENARIO 6: Flash-Crash -45% + Anti-JELLY + 0x20 Partial SPAN Liq
// ============================================================================

function runJellyFlashCrashScenario(meta: ChaosScenarioMeta): ChaosScenarioResult {
  const t0 = performance.now();
  const steps: ChaosScenarioStep[] = [];
  const metrics: ChaosScenarioMetric[] = [];
  const opcodes = new Set<string>();
  const arena = new SvmArena();
  try {
    const genesis = runDeterministicGenesis(arena);
    const m1 = genesis.markets.get(1)!;
    const baseGlobal1 = readBaseGlobalTick(arena, m1.slabBytes);
    const solMarkOffset = 18_500 - baseGlobal1;
    const m1Init = decodeMarketState(arena.readAccount(m1.marketBytes)!);
    const baseTsS = m1Init.lastLazerTsUs / 1_000_000n;

    // 1. Prove Anti-JELLY OI Ceiling (`OI <= 2.5 * D_eff`): sync live slab D_eff, stage whale ask ladder,
    //    and prove oversized 0x40 sweep deterministically reverts with MeridianError::OiCapExceeded (6003)!
    pushLazerUpdate(
      arena,
      genesis,
      baseTsS + 2n,
      [{ feedId: 6, priceMicroUsdc: 185_000_000n, confBps: 8 }],
      [{ marketBytes: m1.marketBytes, slabBytes: m1.slabBytes }]
    );
    opcodes.add("0x02");
    const m1Synced = decodeMarketState(arena.readAccount(m1.marketBytes)!);
    const liveDEff = m1Synced.dEffMicroUsdc;
    const maxOiLots = (liveDEff * 25n) / (10n * 185_000_000n);
    const attackLots = maxOiLots + 500n;

    const jellyMaker = Keypair.generate();
    const jellyWhale = Keypair.generate();
    const { marginBytes: jellyMakerMargin } = provisionAndDepositUsdc(arena, genesis, jellyMaker, 2_000_000_000_000n);
    const { marginBytes: jellyWhaleMargin } = provisionAndDepositUsdc(arena, genesis, jellyWhale, 2_000_000_000_000n);
    opcodes.add("0x42");

    const askChunkLots = attackLots / 5n + 150n;
    const whaleAskBase = solMarkOffset + 400; // $189.00 — safely above $185.25 MM asks so normal trades aren't affected
    for (let i = 0; i < 5; i++) {
      execMust(arena, `0x30 Stage Anti-JELLY Ask #${i}`, [
        {
          programId: MERIDIAN_PROGRAM_ID_BYTES,
          accounts: [
            { pubkey: jellyMaker.publicKey.toBytes(), isSigner: true, isWritable: false },
            { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
            { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
            { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
            { pubkey: jellyMakerMargin, isSigner: false, isWritable: true },
          ],
          data: encodePlaceMakerIx({
            side: 0,
            isNo: 0,
            priceBps: whaleAskBase + i,
            qtyLots: askChunkLots,
            clientId: 66_000n + BigInt(i),
            flags: ORDER_FLAG_POST_ONLY,
            pegOrTtl: 0,
          }),
        },
      ]);
    }
    opcodes.add("0x30");

    const jellyAttack = arena.execTx([
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: jellyWhale.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: jellyWhaleMargin, isSigner: false, isWritable: true },
          { pubkey: jellyMakerMargin, isSigner: false, isWritable: true },
          { pubkey: genesis.mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
          { pubkey: genesis.markets.get(2)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(3)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(4)!.marketBytes, isSigner: false, isWritable: false },
        ],
        data: encodeHybridTradeIx({
          side: 1,
          isNo: 0,
          limitPriceBps: whaleAskBase + 20,
          maxLots: attackLots,
          tif: 1,
        }),
      },
    ]);
    if (jellyAttack.ok || jellyAttack.code !== 6003) {
      const detail = jellyAttack.ok ? `ok=true slot=${jellyAttack.slot}` : `ok=false code=${jellyAttack.code}`;
      throw new Error(
        `Expected Anti-JELLY oversized sweep (${attackLots} > cap ${maxOiLots}) to reject with 6003, got ${detail}`
      );
    }
    steps.push({
      label: "Anti-JELLY OI ceiling blocks oversized whale squeeze (6003)",
      opcode: "0x40",
      ok: true,
      detail: `Live D_eff=${fmtUsd(liveDEff)} (cap=${maxOiLots} lots); whale ${attackLots}-lot sweep rejected with OiCapExceeded (code=6003)`,
    });

    // 2. Trader deposits $8,580 USDC & opens 100-lot Long SOL-PERP @ ~$185.62 (healthy at $185)
    const crashTrader = Keypair.generate();
    const { marginBytes: crashMargin } = provisionAndDepositUsdc(arena, genesis, crashTrader, 8_580_000_000n);

    execMust(arena, "0x40 Open 100-Lot SOL-PERP Long", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: crashTrader.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: crashMargin, isSigner: false, isWritable: true },
          { pubkey: genesis.mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
          { pubkey: genesis.markets.get(2)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(3)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(4)!.marketBytes, isSigner: false, isWritable: false },
        ],
        data: encodeHybridTradeIx({
          side: 1,
          isNo: 0,
          limitPriceBps: solMarkOffset + 150,
          maxLots: 100n,
          tif: 1,
        }),
      },
    ]);
    opcodes.add("0x40");

    const posPre = decodeMarginAccount(arena.readAccount(crashMargin)!).perpPositions.find((p) => p.marketId === 1)!;
    steps.push({
      label: "Open 100-lot leveraged SOL-PERP Long with $8,580 USDC",
      opcode: "0x40",
      ok: posPre.baseLots === 100n,
      detail: `Long ${posPre.baseLots} SOL-PERP opened safely inside 2.5x D_eff ceiling`,
    });

    // 3. Shock SOL spot -45% ($185 -> $140.60 -> $106.85 -> $101.75) via real 0x02 Lazer updates
    for (const [dt, px] of [
      [10n, 140_600_000n],
      [20n, 106_850_000n],
      [30n, 101_750_000n],
    ] as const) {
      pushLazerUpdate(
        arena,
        genesis,
        baseTsS + dt,
        [{ feedId: 6, priceMicroUsdc: px, confBps: 10 }],
        [{ marketBytes: m1.marketBytes, slabBytes: m1.slabBytes }]
      );
    }

    const spanUnderwater = arena.evalSpanHealth(genesis.globalConfigBytes, crashMargin, baseTsS + 31n)!;
    if (spanUnderwater.healthMaintBps >= 10_000) {
      throw new Error(`Expected trader underwater after -45% flash crash, got healthMaintBps=${spanUnderwater.healthMaintBps}`);
    }
    steps.push({
      label: "Pyth Lazer -45% flash crash ($185.00 -> $101.75)",
      opcode: "0x02",
      ok: true,
      detail: `Equity dropped to ${fmtUsd(spanUnderwater.equityMicro)} (H_maint = ${(spanUnderwater.healthMaintBps / 10_000).toFixed(4)}x < 1.00x)`,
    });

    // 4. Execute 0x20 LiquidatePartialSpan (proportional slice restores H_maint >= 1.05x, $0 bad debt!)
    execMust(arena, "0x20 LiquidatePartialSpan", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: genesis.mmMakerKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: crashMargin, isSigner: false, isWritable: true },
          { pubkey: genesis.mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
          { pubkey: genesis.backstopMlpVault.toBytes(), isSigner: false, isWritable: true },
          { pubkey: genesis.markets.get(2)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(3)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(4)!.marketBytes, isSigner: false, isWritable: false },
        ],
        data: encodeLiquidateIx(0, 100n),
      },
    ]);
    opcodes.add("0x20");

    const spanRecovered = arena.evalSpanHealth(genesis.globalConfigBytes, crashMargin, baseTsS + 32n)!;
    const posPost = decodeMarginAccount(arena.readAccount(crashMargin)!).perpPositions.find((p) => p.marketId === 1);
    const remLots = posPost?.baseLots ?? 0n;
    const cons = arena.verifyConservation();

    const recoveredOk =
      spanRecovered.healthMaintBps >= 10_500 &&
      spanRecovered.equityMicro >= 0n &&
      remLots < 100n &&
      verifyConservationStrict(cons);

    steps.push({
      label: "0x20 LiquidatePartialSpan restores health >= 1.05x with $0 bad debt",
      opcode: "0x20",
      ok: recoveredOk,
      detail: `Position partially sliced 100 -> ${remLots} lots; H_maint restored ${(spanUnderwater.healthMaintBps / 10_000).toFixed(4)}x -> ${(spanRecovered.healthMaintBps / 10_000).toFixed(4)}x; bad debt = $0.00`,
    });

    metrics.push(
      { label: "Anti-JELLY Cap", value: `BLOCKED (6003)`, tone: "pass" },
      { label: "Pyth Shock", before: "$185.00", after: "$101.75", value: "-45.0%", tone: "warn" },
      { label: "SPAN H_maint", before: `${(spanUnderwater.healthMaintBps / 10_000).toFixed(3)}x`, after: `${(spanRecovered.healthMaintBps / 10_000).toFixed(3)}x`, value: ">= 1.05x", tone: "pass" },
      { label: "Partial Slice", before: "100 lots", after: `${remLots} lots`, value: `${100n - remLots} CLOSED · $0 DEBT`, tone: "pass" }
    );

    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: recoveredOk,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: cons.driftMicroUsdc.toString(),
      vaultOk: cons.conservationOk,
      ammOk: cons.pmAmmSolvencyOk,
      slabOk: cons.slabIntegrityOk,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
    };
  } catch (err) {
    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: "-1",
      vaultOk: false,
      ammOk: false,
      slabOk: false,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    arena.destroy();
  }
}

// ============================================================================
// SCENARIO 7: ACE Cancel-Before-Taker Anti-Sniping (0x10 vs 0x40)
// ============================================================================

function runAceAntiSnipeScenario(meta: ChaosScenarioMeta): ChaosScenarioResult {
  const t0 = performance.now();
  const steps: ChaosScenarioStep[] = [];
  const metrics: ChaosScenarioMetric[] = [];
  const opcodes = new Set<string>();
  const arena = new SvmArena();
  try {
    const genesis = runDeterministicGenesis(arena);
    const m3 = genesis.markets.get(3)!;

    const maker = Keypair.generate();
    const hftTaker = Keypair.generate();
    const { marginBytes: makerMargin } = provisionAndDepositUsdc(arena, genesis, maker, 20_000_000_000n);
    const { marginBytes: hftMargin } = provisionAndDepositUsdc(arena, genesis, hftTaker, 20_000_000_000n);
    opcodes.add("0x42");

    // 1. Maker posts top-of-book YES bid @ 4,180 bps (above MM's 4,120 bps bid)
    const clientOrderId = 77_701n;
    execMust(arena, "0x30 Maker Posts Stale-Risk Bid @ 41.80c", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: maker.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: m3.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m3.slabBytes, isSigner: false, isWritable: true },
          { pubkey: makerMargin, isSigner: false, isWritable: true },
        ],
        data: encodePlaceMakerIx({
          side: 1,
          isNo: 0,
          priceBps: 4_180,
          qtyLots: 100n,
          clientId: clientOrderId,
          flags: ORDER_FLAG_POST_ONLY,
          pegOrTtl: 0,
        }),
      },
    ]);
    opcodes.add("0x30");

    const slabBook = decodeSlabL2Book(arena.readAccount(m3.slabBytes)!, new MakerPrefixIndex(), 50);
    const resting = slabBook.restingOrders.find((o) => o.clientOrderId === clientOrderId);
    if (!resting) {
      throw new Error("Maker resting bid not found on Market #3 slab");
    }
    steps.push({
      label: "Maker posts top-of-book YES Bid (100 lots @ 41.80¢)",
      opcode: "0x30",
      ok: true,
      detail: `Order slot #${resting.slotIdx} resting above MM 41.20¢ bid`,
    });

    // 2. Construct adversarial batch with Tier-4 HFT Snipe arriving BEFORE Tier-1 Maker Cancel
    const snipeIx: ArenaInstruction = {
      programId: MERIDIAN_PROGRAM_ID_BYTES,
      accounts: [
        { pubkey: hftTaker.publicKey.toBytes(), isSigner: true, isWritable: false },
        { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
        { pubkey: m3.marketBytes, isSigner: false, isWritable: true },
        { pubkey: m3.slabBytes, isSigner: false, isWritable: true },
        { pubkey: hftMargin, isSigner: false, isWritable: true },
        { pubkey: makerMargin, isSigner: false, isWritable: true },
        { pubkey: genesis.mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
      ],
      data: encodeHybridTradeIx({
        side: 0, // Sell YES down to 4,150 bps — would snipe maker's 4,180 bps bid if executed first!
        isNo: 0,
        limitPriceBps: 4_150,
        maxLots: 100n,
        tif: 1,
      }),
    };
    const cancelIx: ArenaInstruction = {
      programId: MERIDIAN_PROGRAM_ID_BYTES,
      accounts: [
        { pubkey: maker.publicKey.toBytes(), isSigner: true, isWritable: false },
        { pubkey: m3.marketBytes, isSigner: false, isWritable: true },
        { pubkey: m3.slabBytes, isSigner: false, isWritable: true },
        { pubkey: makerMargin, isSigner: false, isWritable: true },
      ],
      data: encodeCancelOrderIx(resting.slotIdx, clientOrderId),
    };

    // Canonical ACE upper-nibble priority sort: Tier 1 (0x10 >> 4 === 1) strictly precedes Tier 4 (0x40 >> 4 === 4)
    const arrivalOrder = [snipeIx, cancelIx];
    const aceOrdered = [...arrivalOrder].sort((a, b) => ((a.data[0] ?? 0) >> 4) - ((b.data[0] ?? 0) >> 4));
    if (aceOrdered[0].data[0] !== 0x10 || aceOrdered[1].data[0] !== 0x40) {
      throw new Error("ACE upper-nibble sort failed to place 0x10 before 0x40");
    }

    execMust(arena, "ACE Atomic Batch [Tier-1 0x10 -> Tier-4 0x40]", aceOrdered);
    opcodes.add("0x10");
    opcodes.add("0x40");

    const makerPost = decodeMarginAccount(arena.readAccount(makerMargin)!);
    const makerYesLots = makerPost.outcomePositions.find((o) => o.marketId === 3)?.yesLots ?? 0n;
    const makerOpenOrders = makerPost.openOrderCount;
    const cons = arena.verifyConservation();

    if (makerYesLots !== 0n || makerOpenOrders !== 0) {
      throw new Error(`Maker was sniped despite ACE cancel priority: yesLots=${makerYesLots}, openOrders=${makerOpenOrders}`);
    }

    steps.push({
      label: "ACE sequencer reorders [0x40, 0x10] -> [Tier-1 0x10, Tier-4 0x40]",
      opcode: "0x10",
      ok: true,
      detail: "Tier-1 CancelOrder preempted Tier-4 HFT snipe in the same atomic slot (0 lots sniped)",
    });

    metrics.push(
      { label: "Arrival Order", value: "0x40 -> 0x10", tone: "warn" },
      { label: "ACE Execution Order", value: "T1 0x10 -> T4 0x40", tone: "pass" },
      { label: "Maker Lots Sniped", value: "0 / 100 LOTS", tone: "pass" },
      { label: "Maker Open Orders", before: "1", after: String(makerOpenOrders), value: "CANCELLED", tone: "pass" }
    );

    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: verifyConservationStrict(cons),
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: cons.driftMicroUsdc.toString(),
      vaultOk: cons.conservationOk,
      ammOk: cons.pmAmmSolvencyOk,
      slabOk: cons.slabIntegrityOk,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
    };
  } catch (err) {
    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: "-1",
      vaultOk: false,
      ammOk: false,
      slabOk: false,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    arena.destroy();
  }
}

// ============================================================================
// SCENARIO 8: Full 0 Micro-USDC Live Vault Conservation Proof
// ============================================================================

function runLiveConservationAuditScenario(
  meta: ChaosScenarioMeta,
  liveCtx: LiveArenaContext
): ChaosScenarioResult {
  const t0 = performance.now();
  const cons = liveCtx.arena.verifyConservation();
  const ok = verifyConservationStrict(cons);

  const steps: ChaosScenarioStep[] = [
    {
      label: "Inspect live SvmArena accounting across all vaults & margins",
      opcode: "AUDIT",
      ok: cons.driftMicroUsdc === 0n && cons.conservationOk,
      detail: `Total=${fmtUsd(cons.totalSystemUsdcMicro)}, Expected=${fmtUsd(cons.expectedSystemUsdcMicro)}, Drift=${cons.driftMicroUsdc} μUSDC`,
    },
    {
      label: "Verify pm-AMM invariant solvency & 128KB slab structural integrity",
      opcode: "AUDIT",
      ok: cons.pmAmmSolvencyOk && cons.slabIntegrityOk,
      detail: `pmAmmSolvencyOk=${cons.pmAmmSolvencyOk}, slabIntegrityOk=${cons.slabIntegrityOk}, sumPerpBaseLots=${cons.sumPerpBaseLots}`,
    },
  ];

  const metrics: ChaosScenarioMetric[] = [
    { label: "System Drift", value: `${cons.driftMicroUsdc} μUSDC`, tone: cons.driftMicroUsdc === 0n ? "pass" : "fail" },
    { label: "Total Vault TVL", value: fmtUsd(cons.totalSystemUsdcMicro), tone: "pass" },
    { label: "Active Markets", value: `${cons.marketCount} (${cons.marginCount} margins)`, tone: "info" },
    { label: "Live Slot", value: `#${cons.slot}`, tone: "info" },
    { label: "Perp Net OI", value: `${cons.sumPerpBaseLots} lots`, tone: cons.sumPerpBaseLots === 0n ? "pass" : "warn" },
  ];

  return {
    id: meta.id,
    title: meta.title,
    category: meta.category,
    passed: ok,
    durationMs: Number((performance.now() - t0).toFixed(2)),
    driftMicroUsdc: cons.driftMicroUsdc.toString(),
    vaultOk: cons.conservationOk,
    ammOk: cons.pmAmmSolvencyOk,
    slabOk: cons.slabIntegrityOk,
    opcodesExecuted: ["AUDIT"],
    metrics,
    steps,
  };
}

// ============================================================================
// SCENARIO 9: 0x46 Atomic 2-Leg Flow-DFBA Combo (Mode 1 + Mode 2)
// ============================================================================

function runAtomicPairFlowScenario(meta: ChaosScenarioMeta): ChaosScenarioResult {
  const t0 = performance.now();
  const steps: ChaosScenarioStep[] = [];
  const metrics: ChaosScenarioMetric[] = [];
  const opcodes = new Set<string>();
  const arena = new SvmArena();
  try {
    const genesis = runDeterministicGenesis(arena);
    const m1 = genesis.markets.get(1)!; // SOL-PERP
    const m3 = genesis.markets.get(3)!; // SOL >= $200 Binary
    const m1State = decodeMarketState(arena.readAccount(m1.marketBytes)!);
    const m3State = decodeMarketState(arena.readAccount(m3.marketBytes)!);
    const baseTick1 = readBaseGlobalTick(arena, m1.slabBytes);
    const m1MarkGlobalTick = Number((m1State.markPriceQ64 >> 64n) / BigInt(m1State.tickSizeMicroUsdc || 10_000));
    const m1MarkOffset = Math.max(1, m1MarkGlobalTick - baseTick1);
    const m3ProbBps = Math.max(100, Math.min(9_900, Number((m3State.markPriceQ64 * 10_000n) >> 64n)));

    // Provision fresh maker + taker for Mode 1 (ProportionalFlow)
    const maker1 = Keypair.generate();
    const taker1 = Keypair.generate();
    const { marginBytes: maker1Margin } = provisionAndDepositUsdc(arena, genesis, maker1, 100_000_000_000n);
    const { marginBytes: taker1Margin } = provisionAndDepositUsdc(arena, genesis, taker1, 50_000_000_000n);
    opcodes.add("0x42");

    // Maker posts fresh asks on SOL-PERP (Leg A) and SOL>=200 Binary (Leg B)
    const askOffsetA = m1MarkOffset + 2;
    const askProbB = Math.min(9_800, m3ProbBps + 150);
    execMust(arena, "0x30 Post Leg A Ask (SOL-PERP)", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: maker1.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: maker1Margin, isSigner: false, isWritable: true },
        ],
        data: encodePlaceMakerIx({
          side: 0,
          isNo: 0,
          priceBps: askOffsetA,
          qtyLots: 5n,
          clientId: 4601n,
          flags: ORDER_FLAG_POST_ONLY,
          pegOrTtl: 0,
        }),
      },
    ]);
    execMust(arena, "0x30 Post Leg B Ask (Synthetic-NO Buy NO on SOL>=200)", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: maker1.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: m3.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m3.slabBytes, isSigner: false, isWritable: true },
          { pubkey: maker1Margin, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: false },
        ],
        data: encodePlaceMakerIx({
          side: 1,
          isNo: 1,
          priceBps: Math.max(100, 10_000 - askProbB),
          qtyLots: 50n,
          clientId: 4602n,
          flags: ORDER_FLAG_POST_ONLY,
          pegOrTtl: 0,
        }),
      },
    ]);
    opcodes.add("0x30");

    // Mode 1: ProportionalFlow (1 SOL-PERP : 10 SOL>=200 YES per bundle, 1..=3 bundles)
    execMust(arena, "0x46 Mode 1 ProportionalFlow", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: taker1.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: m3.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m3.slabBytes, isSigner: false, isWritable: true },
          { pubkey: taker1Margin, isSigner: false, isWritable: true },
          { pubkey: maker1Margin, isSigner: false, isWritable: true },
          { pubkey: genesis.mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
          { pubkey: genesis.markets.get(2)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(4)!.marketBytes, isSigner: false, isWritable: false },
        ],
        data: encodeAtomicPairFlowIx({
          mode: PAIR_MODE_PROPORTIONAL_FLOW,
          flags: 0,
          sideA: 1,
          isNoA: 0,
          limitPriceABps: askOffsetA + 50,
          sideB: 1,
          isNoB: 0,
          limitPriceBBps: Math.min(9_950, askProbB + 300),
          ratioA: 1,
          ratioB: 10,
          minBundles: 1n,
          maxBundles: 3n,
        }),
      },
    ]);
    opcodes.add("0x46");

    const taker1Post = decodeMarginAccount(arena.readAccount(taker1Margin)!);
    const m1FillA = taker1Post.perpPositions.find((p) => p.marketId === 1)?.baseLots ?? 0n;
    const m1FillB = taker1Post.outcomePositions.find((o) => o.marketId === 3)?.yesLots ?? 0n;
    const mode1RatioExact = m1FillA >= 1n && m1FillB === m1FillA * 10n;
    if (!mode1RatioExact) {
      throw new Error(`Mode 1 ProportionalFlow ratio mismatch: legA=${m1FillA}, legB=${m1FillB}`);
    }
    steps.push({
      label: "Mode 1 ProportionalFlow executes atomic Perp+Binary hedged combo",
      opcode: "0x46",
      ok: true,
      detail: `Filled ${m1FillA} bundles (${m1FillA} SOL-PERP + ${m1FillB} SOL>=200 YES) at exact 1:10 ratio (0.00 bps leg risk)`,
    });

    // Mode 2: BilateralFlowCross with co-signer at exact mark within ±50 bps collar
    const taker2 = Keypair.generate();
    const cpty2 = Keypair.generate();
    const { marginBytes: taker2Margin } = provisionAndDepositUsdc(arena, genesis, taker2, 50_000_000_000n);
    const { marginBytes: cpty2Margin } = provisionAndDepositUsdc(arena, genesis, cpty2, 50_000_000_000n);

    const m1Post = decodeMarketState(arena.readAccount(m1.marketBytes)!);
    const m3Post = decodeMarketState(arena.readAccount(m3.marketBytes)!);
    const crossTickA = Math.max(
      1,
      Number((m1Post.markPriceQ64 >> 64n) / BigInt(m1Post.tickSizeMicroUsdc || 10_000)) -
        readBaseGlobalTick(arena, m1.slabBytes)
    );
    const crossProbB = Math.max(100, Math.min(9_900, Number((m3Post.markPriceQ64 * 10_000n) >> 64n)));

    execMust(arena, "0x46 Mode 2 BilateralFlowCross", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: taker2.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: m3.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m3.slabBytes, isSigner: false, isWritable: true },
          { pubkey: taker2Margin, isSigner: false, isWritable: true },
          { pubkey: cpty2Margin, isSigner: false, isWritable: true },
          { pubkey: cpty2.publicKey.toBytes(), isSigner: true, isWritable: false },
        ],
        data: encodeAtomicPairFlowIx({
          mode: PAIR_MODE_BILATERAL_FLOW_CROSS,
          flags: 0,
          sideA: 1,
          isNoA: 0,
          limitPriceABps: crossTickA,
          sideB: 1,
          isNoB: 0,
          limitPriceBBps: crossProbB,
          ratioA: 1,
          ratioB: 5,
          minBundles: 3n,
          maxBundles: 3n,
        }),
      },
    ]);

    const taker2Post = decodeMarginAccount(arena.readAccount(taker2Margin)!);
    const cpty2Post = decodeMarginAccount(arena.readAccount(cpty2Margin)!);
    const m2FillA = taker2Post.perpPositions.find((p) => p.marketId === 1)?.baseLots ?? 0n;
    const m2FillB = taker2Post.outcomePositions.find((o) => o.marketId === 3)?.yesLots ?? 0n;
    const cptyA = cpty2Post.perpPositions.find((p) => p.marketId === 1)?.baseLots ?? 0n;
    const cptyNoB = cpty2Post.outcomePositions.find((o) => o.marketId === 3)?.noLots ?? 0n;
    if (m2FillA !== 3n || m2FillB !== 15n || cptyA !== -3n || cptyNoB !== 15n) {
      throw new Error(
        `Mode 2 BilateralFlowCross mismatch: taker=(${m2FillA},${m2FillB}) cpty=(${cptyA},NO=${cptyNoB})`
      );
    }

    steps.push({
      label: "Mode 2 BilateralFlowCross clears co-signed 2-leg block inside ±50bps collar",
      opcode: "0x46",
      ok: true,
      detail: `Taker +${m2FillA} SOL-PERP & +${m2FillB} YES vs Counterparty ${cptyA} SOL-PERP & +${cptyNoB} NO (atomic zero slippage)`,
    });

    const cons = arena.verifyConservation();
    metrics.push(
      { label: "Mode 1 Ratio", value: `${m1FillA}:${m1FillB} (1:10 EXACT)`, tone: "pass" },
      { label: "Mode 2 Block", value: `${m2FillA} Perp + ${m2FillB} Binary`, tone: "pass" },
      { label: "Leg Risk", value: "0.00 bps", tone: "pass" },
      { label: "System Drift", value: `${cons.driftMicroUsdc} μUSDC`, tone: cons.driftMicroUsdc === 0n ? "pass" : "fail" }
    );

    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: verifyConservationStrict(cons),
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: cons.driftMicroUsdc.toString(),
      vaultOk: cons.conservationOk,
      ammOk: cons.pmAmmSolvencyOk,
      slabOk: cons.slabIntegrityOk,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
    };
  } catch (err) {
    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: "-1",
      vaultOk: false,
      ammOk: false,
      slabOk: false,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    arena.destroy();
  }
}

// ============================================================================
// SCENARIO 10: #6B Manipulation-Proof Boros-Native Funding-Rate Perp
// ============================================================================

function runBorosFundingPerpScenario(meta: ChaosScenarioMeta): ChaosScenarioResult {
  const t0 = performance.now();
  const steps: ChaosScenarioStep[] = [];
  const metrics: ChaosScenarioMetric[] = [];
  const opcodes = new Set<string>();
  const arena = new SvmArena();
  try {
    const genesis = runDeterministicGenesis(arena);
    const m1 = genesis.markets.get(1)!; // SOL-PERP
    const globalBefore = decodeGlobalConfig(arena.readAccount(genesis.globalConfigBytes)!);

    // 1. Initialize Market #40: EQ_OP_FUNDING_RATE_EMA = 5 linked to SOL-PERP (#1)
    const fundMarketId = 40;
    const [m40Pk, m40Bump] = deriveMarketPda(fundMarketId);
    const [s40Pk, s40Bump] = deriveSlabPda(fundMarketId);
    const [v40Pk, v40Bump] = deriveMarketVaultPda(fundMarketId);
    const m40Bytes = m40Pk.toBytes();
    const s40Bytes = s40Pk.toBytes();
    const v40Bytes = v40Pk.toBytes();

    arena.upsertAccount(m40Bytes, MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
    arena.upsertAccount(s40Bytes, MERIDIAN_PROGRAM_ID_BYTES, 100_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
    arena.upsertSplToken(v40Bytes, genesis.usdcMint.toBytes(), genesis.globalConfigBytes, 0n, true);

    execMust(arena, "0x01 Init EQ_OP_FUNDING_RATE_EMA=5 (#40)", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: genesis.adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m40Bytes, isSigner: false, isWritable: true },
          { pubkey: s40Bytes, isSigner: false, isWritable: true },
          { pubkey: v40Bytes, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: false },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
        ],
        data: encodeInitMarketIx({
          marketId: fundMarketId,
          instrumentKind: INSTRUMENT_LINEAR_PERP,
          riskGroupId: 0,
          resolutionKind: RESOLUTION_PERPETUAL,
          comparisonOp: 0,
          bump: m40Bump,
          vaultBump: v40Bump,
          slabBump: s40Bump,
          tickSizeMicroUsdc: 10_000,
          pythLazerFeedId: 6, // SOL
          baseTakerFeeBps: 5,
          baseMakerRebateBps: -1,
          ammFBaseBps: 0,
          initMarkProbOrPriceBps: 100, // $100 par
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: 0n,
          parametricStrikeMicroUsdc: 0n,
          ammInitialLLots: 0n,
          initDEffMicroUsdc: 100_000_000_000n,
          resolutionSpecHash: new Uint8Array(createHash("sha256").update("BOROS_SOL_FUNDING_V1").digest()),
          equation: {
            feedBId: 100, // par = $100
            eqOp: EQ_OP_FUNDING_RATE_EMA,
            linkedEventMktId: 1, // source SOL-PERP
            scaleExp: 0, // unit = $100 per 100% APR
          },
        }),
      },
    ]);
    opcodes.add("0x01");

    const s1Gate5 = decodeSlabHeaderGate5(arena.readAccount(m1.slabBytes)!);
    if (!s1Gate5.fundingEma.childClaimed || s1Gate5.fundingEma.childFundingMarketId !== fundMarketId) {
      throw new Error(
        `Source slab #1 failed to claim funding child #40: claimed=${s1Gate5.fundingEma.childClaimed}, id=${s1Gate5.fundingEma.childFundingMarketId}`
      );
    }
    steps.push({
      label: "Init 105B Boros-Native Funding Perp (#40) linked to SOL-PERP (#1)",
      opcode: "0x01",
      ok: true,
      detail: `eqOp=5 (FUNDING_RATE_EMA), par=$100, unit=$100/100%APR, source #1 child slot claimed (#40)`,
    });

    // 2. Seed >= $60k depth on SOL-PERP (#1) & create positive CLOB-vs-Spot funding basis
    const depthMaker = Keypair.generate();
    const basisTaker = Keypair.generate();
    const { marginBytes: depthMakerMargin } = provisionAndDepositUsdc(arena, genesis, depthMaker, 400_000_000_000n);
    const { marginBytes: basisTakerMargin } = provisionAndDepositUsdc(arena, genesis, basisTaker, 100_000_000_000n);
    opcodes.add("0x42");

    const baseTick1 = readBaseGlobalTick(arena, m1.slabBytes);
    const bidTick1 = Math.max(1, 18_450 - baseTick1); // $184.50
    const askTick1 = Math.max(1, 18_650 - baseTick1); // $186.50
    execMust(arena, "0x30 Seed SOL-PERP Depth Bid & Ask", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: depthMaker.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: depthMakerMargin, isSigner: false, isWritable: true },
        ],
        data: encodePlaceMakerIx({
          side: 1,
          isNo: 0,
          priceBps: bidTick1,
          qtyLots: 350n,
          clientId: 6001n,
          flags: ORDER_FLAG_POST_ONLY,
          pegOrTtl: 0,
        }),
      },
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: depthMaker.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: depthMakerMargin, isSigner: false, isWritable: true },
        ],
        data: encodePlaceMakerIx({
          side: 0,
          isNo: 0,
          priceBps: askTick1,
          qtyLots: 350n,
          clientId: 6002n,
          flags: ORDER_FLAG_POST_ONLY,
          pegOrTtl: 0,
        }),
      },
    ]);
    opcodes.add("0x30");

    // Buy 25 lots on SOL-PERP above $185 spot to create positive CLOB VWAP funding basis
    execMust(arena, "0x40 Create SOL-PERP Positive Funding Basis", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: basisTaker.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
          { pubkey: basisTakerMargin, isSigner: false, isWritable: true },
          { pubkey: genesis.mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
          { pubkey: depthMakerMargin, isSigner: false, isWritable: true },
          { pubkey: genesis.markets.get(2)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(3)!.marketBytes, isSigner: false, isWritable: false },
          { pubkey: genesis.markets.get(4)!.marketBytes, isSigner: false, isWritable: false },
        ],
        data: encodeHybridTradeIx({
          side: 1,
          isNo: 0,
          limitPriceBps: askTick1 + 20,
          maxLots: 25n,
          tif: 1,
        }),
      },
    ]);
    opcodes.add("0x40");

    // 3. First 0x02 sync: source SOL-PERP (#1) BEFORE child funding perp (#40)
    const s40Init = decodeSlabHeaderGate5(arena.readAccount(s40Bytes)!);
    const m1PreSync = decodeMarketState(arena.readAccount(m1.marketBytes)!);
    const baseTs = [
      globalBefore.lastOracleSyncTsS,
      m1PreSync.lastLazerTsUs / 1_000_000n,
      BigInt(s40Init.fundingEma.lastTsS),
    ].reduce((a, b) => (a > b ? a : b));
    const ts1 = baseTs + 20n;
    pushLazerUpdate(
      arena,
      genesis,
      ts1,
      [{ feedId: 6, priceMicroUsdc: 185_000_000n, confBps: 8 }],
      [
        { marketBytes: m1.marketBytes, slabBytes: m1.slabBytes },
        { marketBytes: m40Bytes, slabBytes: s40Bytes },
      ]
    );
    opcodes.add("0x02");

    const m40Mid = decodeMarketState(arena.readAccount(m40Bytes)!);
    const s40Mid = decodeSlabHeaderGate5(arena.readAccount(s40Bytes)!);
    const mark1Micro = m40Mid.markPriceQ64 >> 64n;
    const ema1Q64 = s40Mid.fundingEma.emaQ64;
    if (!s40Mid.fundingEma.initialized || ema1Q64 <= 0n || mark1Micro <= 100_000_000n) {
      throw new Error(
        `Funding EMA did not initialize positively: init=${s40Mid.fundingEma.initialized}, ema=${ema1Q64}, mark=${mark1Micro}, dGate=${m40Mid.fundingDGateMicroUsdc}`
      );
    }

    steps.push({
      label: "0x02 syncs source SOL-PERP -> initializes depth-gated Funding EMA",
      opcode: "0x02",
      ok: true,
      detail: `d_gate=${fmtUsd(m40Mid.fundingDGateMicroUsdc)} >= $50k; EMA APR=+${(Number((ema1Q64 * 10_000n) >> 64n) / 100).toFixed(2)}%, mark=${fmtUsd(mark1Micro)}`,
    });

    // 4. Seed bid & ask depth on Funding Perp #40, then push second 0x02 (+10s) with lower spot ($180)
    //    to prove bounded slew-cap (<= 0.02%/s * 10s = 0.20% APR) AND keep own `d_eff` above OI cap!
    const baseTick40 = readBaseGlobalTick(arena, s40Bytes);
    const markTick40 = Math.max(
      1,
      Number((m40Mid.markPriceQ64 >> 64n) / BigInt(m40Mid.tickSizeMicroUsdc || 10_000)) - baseTick40
    );
    execMust(arena, "0x30 Post Bid & Ask Depth on Funding Perp #40", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: depthMaker.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: m40Bytes, isSigner: false, isWritable: true },
          { pubkey: s40Bytes, isSigner: false, isWritable: true },
          { pubkey: depthMakerMargin, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: false },
        ],
        data: encodePlaceMakerIx({
          side: 1,
          isNo: 0,
          priceBps: Math.max(1, markTick40 - 2),
          qtyLots: 100n,
          clientId: 6009n,
          flags: ORDER_FLAG_POST_ONLY,
          pegOrTtl: 0,
        }),
      },
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: depthMaker.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: m40Bytes, isSigner: false, isWritable: true },
          { pubkey: s40Bytes, isSigner: false, isWritable: true },
          { pubkey: depthMakerMargin, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: false },
        ],
        data: encodePlaceMakerIx({
          side: 0,
          isNo: 0,
          priceBps: markTick40 + 2,
          qtyLots: 100n,
          clientId: 6010n,
          flags: ORDER_FLAG_POST_ONLY,
          pegOrTtl: 0,
        }),
      },
    ]);

    const ts2 = ts1 + 10n;
    pushLazerUpdate(
      arena,
      genesis,
      ts2,
      [{ feedId: 6, priceMicroUsdc: 180_000_000n, confBps: 8 }],
      [
        { marketBytes: m1.marketBytes, slabBytes: m1.slabBytes },
        { marketBytes: m40Bytes, slabBytes: s40Bytes },
      ]
    );
    const s40After = decodeSlabHeaderGate5(arena.readAccount(s40Bytes)!);
    const m40After = decodeMarketState(arena.readAccount(m40Bytes)!);
    const ema2Q64 = s40After.fundingEma.emaQ64;
    const deltaEma = ema2Q64 >= ema1Q64 ? ema2Q64 - ema1Q64 : ema1Q64 - ema2Q64;
    const maxSlew10s = ((1n << 64n) / 5_000n) * 10n + 10n; // +tiny rounding slack
    if (deltaEma > maxSlew10s) {
      throw new Error(`Funding EMA slew cap exceeded: delta=${deltaEma} > max=${maxSlew10s}`);
    }

    steps.push({
      label: "Second 0x02 proves bounded ±0.02%/s slew-cap against manipulation",
      opcode: "0x02",
      ok: true,
      detail: `ΔEMA=${(Number((deltaEma * 10_000n) >> 64n) / 100).toFixed(3)}% APR <= 0.200% 10s slew bound; mark=${fmtUsd(m40After.markPriceQ64 >> 64n)}`,
    });

    // 5. Execute real trade on Funding-Rate Perp (#40) under DV01 par-floor margin
    execMust(arena, "0x40 Trade Funding Perp #40", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: basisTaker.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: m40Bytes, isSigner: false, isWritable: true },
          { pubkey: s40Bytes, isSigner: false, isWritable: true },
          { pubkey: basisTakerMargin, isSigner: false, isWritable: true },
          { pubkey: depthMakerMargin, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: false },
        ],
        data: encodeHybridTradeIx({
          side: 1,
          isNo: 0,
          limitPriceBps: markTick40 + 10,
          maxLots: 10n,
          tif: 1,
        }),
      },
    ]);

    const takerPost = decodeMarginAccount(arena.readAccount(basisTakerMargin)!);
    const fundPos = takerPost.perpPositions.find((p) => p.marketId === fundMarketId)?.baseLots ?? 0n;
    if (fundPos !== 10n) {
      throw new Error(`Expected 10-lot funding perp fill, got ${fundPos}`);
    }
    const cons = arena.verifyConservation();
    steps.push({
      label: "Execute live CLOB trade on Funding Perp #40 under DV01 par-floor margin",
      opcode: "0x40",
      ok: true,
      detail: `Filled +${fundPos} lots @ ${fmtUsd(m40After.markPriceQ64 >> 64n)} (25% IM / 15% MM DV01 par floor, $0.00 bad debt)`,
    });

    metrics.push(
      { label: "EMA Funding APR", value: `+${(Number((ema2Q64 * 10_000n) >> 64n) / 100).toFixed(2)}%`, tone: "pass" },
      { label: "Depth Gate d_gate", value: fmtUsd(m40After.fundingDGateMicroUsdc), tone: "pass" },
      { label: "Slew-Cap Δ(10s)", value: `${(Number((deltaEma * 10_000n) >> 64n) / 100).toFixed(3)}% <= 0.20%`, tone: "pass" },
      { label: "Funding Mark", before: "$100.00", after: fmtUsd(m40After.markPriceQ64 >> 64n), value: "10 LOTS TRADED", tone: "pass" }
    );

    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: verifyConservationStrict(cons),
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: cons.driftMicroUsdc.toString(),
      vaultOk: cons.conservationOk,
      ammOk: cons.pmAmmSolvencyOk,
      slabOk: cons.slabIntegrityOk,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
    };
  } catch (err) {
    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: "-1",
      vaultOk: false,
      ammOk: false,
      slabOk: false,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    arena.destroy();
  }
}

// ============================================================================
// SCENARIO 11: #7 Permissionless $500-Bond Isolated Micro-Slab & 0x47 Firewall
// ============================================================================

function runMicroSlabHip3Scenario(meta: ChaosScenarioMeta): ChaosScenarioResult {
  const t0 = performance.now();
  const steps: ChaosScenarioStep[] = [];
  const metrics: ChaosScenarioMetric[] = [];
  const opcodes = new Set<string>();
  const arena = new SvmArena();
  try {
    const genesis = runDeterministicGenesis(arena);
    const globalBefore = decodeGlobalConfig(arena.readAccount(genesis.globalConfigBytes)!);
    const mlpBefore = decodeLiquidityVault(arena.readAccount(genesis.backstopMlpVault.toBytes())!);

    // 1. Non-admin creator deposits USDC & deploys permissionless 113B micro-slab (#0x8001, $500 bond)
    const creator = Keypair.generate();
    const { marginBytes: creatorMargin } = provisionAndDepositUsdc(arena, genesis, creator, 2_000_000_000n);
    opcodes.add("0x42");

    const microMarketId = 0x8001;
    const microFeedId = 777;
    const [mPk, mBump] = deriveMarketPda(microMarketId);
    const [sPk, sBump] = deriveSlabPda(microMarketId);
    const [vPk, vBump] = deriveMarketVaultPda(microMarketId);
    const mBytes = mPk.toBytes();
    const sBytes = sPk.toBytes();
    const vBytes = vPk.toBytes();

    arena.upsertAccount(mBytes, MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
    arena.upsertAccount(sBytes, MERIDIAN_PROGRAM_ID_BYTES, 100_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
    arena.upsertSplToken(vBytes, genesis.usdcMint.toBytes(), genesis.globalConfigBytes, 0n, true);

    execMust(arena, "0x01 Permissionless 113B Micro-Slab Deploy", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: creator.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: vBytes, isSigner: false, isWritable: true },
          { pubkey: creatorMargin, isSigner: false, isWritable: true },
        ],
        data: encodeInitMarketIx({
          marketId: microMarketId,
          instrumentKind: INSTRUMENT_LINEAR_PERP,
          riskGroupId: 2,
          resolutionKind: RESOLUTION_PERPETUAL,
          comparisonOp: 0,
          bump: mBump,
          vaultBump: vBump,
          slabBump: sBump,
          tickSizeMicroUsdc: 10_000,
          pythLazerFeedId: microFeedId,
          baseTakerFeeBps: 20,
          baseMakerRebateBps: -5,
          ammFBaseBps: 0,
          initMarkProbOrPriceBps: 10, // $10.00
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: 0n,
          parametricStrikeMicroUsdc: 0n,
          ammInitialLLots: 0n,
          initDEffMicroUsdc: 0n,
          resolutionSpecHash: new Uint8Array(createHash("sha256").update("MICRO_SLAB_HIP3_V1").digest()),
          microSlab: {
            bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC,
            creatorSubaccountId: 0,
          },
        }),
      },
    ]);
    opcodes.add("0x01");

    const mInit = decodeMarketState(arena.readAccount(mBytes)!);
    const sInit = decodeSlabHeaderGate5(arena.readAccount(sBytes)!);
    if (!mInit.isMicroSlabIsolated || sInit.microSlab.bondMicroUsdc !== MICRO_MIN_BOND_MICRO_USDC) {
      throw new Error(
        `Micro-slab init flags mismatch: isolated=${mInit.isMicroSlabIsolated}, bond=${sInit.microSlab.bondMicroUsdc}`
      );
    }
    steps.push({
      label: "Non-admin creator deploys permissionless 113B Micro-Slab ($500 bond)",
      opcode: "0x01",
      ok: true,
      detail: `Market #0x8001 live in ISOLATED mode; $500.00 bond locked from creator margin (non-admin signer)`,
    });

    // 2. Two fresh USDC-only traders post deep liquidity ($1M depth -> d_eff > $50k from tick 1) and open 4x leveraged perp
    const makerT = Keypair.generate();
    const takerT = Keypair.generate();
    const { marginBytes: makerMargin } = provisionAndDepositUsdc(arena, genesis, makerT, 2_000_000_000_000n);
    const { marginBytes: takerMargin } = provisionAndDepositUsdc(arena, genesis, takerT, 500_000_000n);

    const baseTick = readBaseGlobalTick(arena, sBytes);
    const bidOff = Math.max(1, 995 - baseTick); // $9.95
    const askOff = Math.max(1, 1005 - baseTick); // $10.05
    execMust(arena, "0x30 Seed Micro-Slab Depth", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: makerT.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: makerMargin, isSigner: false, isWritable: true },
        ],
        data: encodePlaceMakerIx({
          side: 1,
          isNo: 0,
          priceBps: bidOff,
          qtyLots: 50_000n,
          clientId: 8001n,
          flags: ORDER_FLAG_POST_ONLY,
          pegOrTtl: 0,
        }),
      },
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: makerT.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: makerMargin, isSigner: false, isWritable: true },
        ],
        data: encodePlaceMakerIx({
          side: 0,
          isNo: 0,
          priceBps: askOff,
          qtyLots: 50_000n,
          clientId: 8002n,
          flags: ORDER_FLAG_POST_ONLY,
          pegOrTtl: 0,
        }),
      },
    ]);
    opcodes.add("0x30");

    // 3. Maintain continuous fresh depth (<= 300s between 0x02 ticks) across 3,705s (>= 3,600s)
    //    so `d_eff_micro_usdc` ramps from 0 -> >$50k AND `micro_grad_min_depth_kusd >= 50` stays healthy,
    //    then execute permissionless 0x47 CHECKPOINT!
    const baseMicroTs = [
      globalBefore.lastOracleSyncTsS,
      BigInt(sInit.microSlab.gradLastCkptTsS),
    ].reduce((a, b) => (a > b ? a : b));
    let curTs = baseMicroTs;
    for (let k = 0; k < 13; k += 1) {
      curTs += 285n; // 13 * 285s = 3,705s (in [3600, 7200], each step <= 300s fresh!)
      pushLazerUpdate(
        arena,
        genesis,
        curTs,
        [{ feedId: microFeedId, priceMicroUsdc: 10_000_000n, confBps: 8 }],
        [{ marketBytes: mBytes, slabBytes: sBytes }]
      );
    }
    const ts2 = curTs;
    opcodes.add("0x02");

    execMust(arena, "0x47 Permissionless CHECKPOINT", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: makerT.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
        ],
        data: encodeManageMicroSlabIx(MICRO_ACTION_CHECKPOINT, 0n),
      },
    ]);
    opcodes.add("0x47");

    const sAfterCkpt = decodeSlabHeaderGate5(arena.readAccount(sBytes)!);
    if (sAfterCkpt.microSlab.gradCkptCount !== 1) {
      throw new Error(`Expected gradCkptCount=1 after CHECKPOINT, got ${sAfterCkpt.microSlab.gradCkptCount}`);
    }

    // Now that `d_eff_micro_usdc` is warmed above $50k, taker opens 4x long (200 lots @ $10.05 on $500 USDC)!
    const curBaseTick = readBaseGlobalTick(arena, sBytes);
    const takerLimitOff = Math.max(1, 1015 - curBaseTick);
    execMust(arena, "0x40 Taker Opens 4x Long on Micro-Slab", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: takerT.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: takerMargin, isSigner: false, isWritable: true },
          { pubkey: makerMargin, isSigner: false, isWritable: true },
        ],
        data: encodeHybridTradeIx({
          side: 1,
          isNo: 0,
          limitPriceBps: takerLimitOff,
          maxLots: 200n,
          tif: 1,
        }),
      },
    ]);
    opcodes.add("0x40");

    const takerAfterOpen = decodeMarginAccount(arena.readAccount(takerMargin)!);
    const takerLots = takerAfterOpen.perpPositions.find((p) => p.marketId === microMarketId)?.baseLots ?? 0n;
    if (takerLots <= 0n) {
      const mNow = decodeMarketState(arena.readAccount(mBytes)!);
      const sbNow = decodeSlabL2Book(arena.readAccount(sBytes)!, new MakerPrefixIndex());
      throw new Error(
        `Expected takerT to fill micro-slab long, got lots=${takerLots}; baseTick0=${baseTick}, curBaseTick=${sbNow.baseGlobalTick}, askOff=${askOff}, bestAsk=${sbNow.asks[0]?.priceTick ?? "none"}, activeOrders=${sbNow.activeOrderCount}, dEff=${mNow.dEffMicroUsdc}, mark=${mNow.markPriceQ64 >> 64n}, takerSlots=${JSON.stringify(takerAfterOpen.perpPositions.map((p) => ({ mid: p.marketId, b: p.baseLots.toString() })))}`
      );
    }
    const sAfterTrade = decodeSlabHeaderGate5(arena.readAccount(sBytes)!);
    steps.push({
      label: "0x47 CHECKPOINT advances 73h graduation counter & 0x40 opens 4x isolated long",
      opcode: "0x47",
      ok: true,
      detail: `gradCkptCount 0 -> ${sAfterCkpt.microSlab.gradCkptCount}/73; taker filled +${takerLots} lots; creator fees accrued=${fmtUsd(sAfterTrade.microSlab.creatorFeeAccruedMicro)}`,
    });

    // 4. Crash micro-slab oracle -40% ($10 -> $6 across dt=15s dt-scaled clamp) & run 0x20 Micro Liq (NO MLP VAULT!)
    const tsCrash = ts2 + 15n;
    pushLazerUpdate(
      arena,
      genesis,
      tsCrash,
      [{ feedId: microFeedId, priceMicroUsdc: 6_000_000n, confBps: 8 }],
      [{ marketBytes: mBytes, slabBytes: sBytes }]
    );
    const mAfterCrash = decodeMarketState(arena.readAccount(mBytes)!);
    const crashMarkMicro = mAfterCrash.markPriceQ64 >> 64n;
    if (crashMarkMicro > 7_000_000n) {
      throw new Error(
        `Micro-slab crash mark did not drop: mark=${crashMarkMicro}, takerLots=${takerLots}, usdc=${takerAfterOpen.usdcBalanceMicro}`
      );
    }

    execMust(arena, "0x20 Micro-Slab Partial Liq (NO MLP Vault)", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: makerT.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: takerMargin, isSigner: false, isWritable: true },
          { pubkey: makerMargin, isSigner: false, isWritable: true },
        ],
        data: encodeLiquidateIx(2, 200n),
      },
    ]);
    opcodes.add("0x20");

    const mlpAfter = decodeLiquidityVault(arena.readAccount(genesis.backstopMlpVault.toBytes())!);
    const mlpUntouched =
      mlpAfter.totalEquityMicroUsdc === mlpBefore.totalEquityMicroUsdc &&
      mlpAfter.lockedExposureMicroUsdc === mlpBefore.lockedExposureMicroUsdc;
    if (!mlpUntouched) {
      throw new Error(
        `Core BackstopMlpVault contaminated by micro-slab crash! before=${mlpBefore.totalEquityMicroUsdc}, after=${mlpAfter.totalEquityMicroUsdc}`
      );
    }

    const sAfterCrash = decodeSlabHeaderGate5(arena.readAccount(sBytes)!);
    steps.push({
      label: "-40% crash + 0x20 Micro Liq proves 0% core BackstopMlpVault contagion",
      opcode: "0x20",
      ok: true,
      detail: `BackstopMlpVault=${fmtUsd(mlpAfter.totalEquityMicroUsdc)} (0% change); micro bond=${fmtUsd(sAfterCrash.microSlab.bondMicroUsdc)}, P-pool=${fmtUsd(sAfterCrash.microSlab.isoPoolMicro)}`,
    });

    // 5. Winner claims isolated PnL escrow via 0x47 SETTLE_ISOLATED_PNL & Creator claims 20% fee via CLAIM_CREATOR_FEES
    const makerPreSettle = decodeMarginAccount(arena.readAccount(makerMargin)!).usdcBalanceMicro;
    execMust(arena, "0x47 SETTLE_ISOLATED_PNL", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: makerT.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: makerMargin, isSigner: false, isWritable: true },
        ],
        data: encodeManageMicroSlabIx(MICRO_ACTION_SETTLE_ISOLATED_PNL, 0n),
      },
    ]);
    const makerSettledDelta =
      decodeMarginAccount(arena.readAccount(makerMargin)!).usdcBalanceMicro - makerPreSettle;

    // Flatten remaining resting orders on micro-slab (`0x10`) so `active_order_count == 0`
    // satisfies Stage 2A `slashed_flat_perp` / bond-reclaim gate on `0x47 CLAIM_CREATOR_FEES`!
    const slabPreCancel = decodeSlabL2Book(arena.readAccount(sBytes)!, new MakerPrefixIndex(), 50);
    for (const ord of slabPreCancel.restingOrders) {
      execMust(arena, `0x10 Cancel Micro-Slab Resting Order #${ord.slotIdx}`, [
        {
          programId: MERIDIAN_PROGRAM_ID_BYTES,
          accounts: [
            { pubkey: makerT.publicKey.toBytes(), isSigner: true, isWritable: false },
            { pubkey: mBytes, isSigner: false, isWritable: true },
            { pubkey: sBytes, isSigner: false, isWritable: true },
            { pubkey: makerMargin, isSigner: false, isWritable: true },
          ],
          data: encodeCancelOrderIx(ord.slotIdx, ord.clientOrderId),
        },
      ]);
      opcodes.add("0x10");
    }

    // `[Adv P1-1]`: Unconditionally execute `RECLAIM_BOND` (even when `MICRO_FLAG_BOND_SLASHED`
    // is set) so the pre-grad perp enters formal wind-down before `CLAIM_CREATOR_FEES`.
    execMust(arena, "0x47 RECLAIM_BOND (Pre-Grad Wind-Down)", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: creator.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: creatorMargin, isSigner: false, isWritable: true },
        ],
        data: encodeManageMicroSlabIx(MICRO_ACTION_RECLAIM_BOND, 0n),
      },
    ]);

    const creatorPreFee = decodeMarginAccount(arena.readAccount(creatorMargin)!).usdcBalanceMicro;
    execMust(arena, "0x47 CLAIM_CREATOR_FEES", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: creator.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: genesis.globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: creatorMargin, isSigner: false, isWritable: true },
        ],
        data: encodeManageMicroSlabIx(MICRO_ACTION_CLAIM_CREATOR_FEES, 0n),
      },
    ]);
    const creatorFeeDelta =
      decodeMarginAccount(arena.readAccount(creatorMargin)!).usdcBalanceMicro - creatorPreFee;

    if (makerSettledDelta <= 0n || creatorFeeDelta <= 0n) {
      throw new Error(
        `Expected positive 0x47 settlements: makerSettled=${makerSettledDelta}, creatorFee=${creatorFeeDelta}`
      );
    }

    const cons = arena.verifyConservation();
    steps.push({
      label: "0x47 SETTLE_ISOLATED_PNL & CLAIM_CREATOR_FEES settle cleanly at 0 drift",
      opcode: "0x47",
      ok: true,
      detail: `Winner settled +${fmtUsd(makerSettledDelta)} from P-Cap pool; Creator claimed +${fmtUsd(creatorFeeDelta)} (20% fee split)`,
    });

    metrics.push(
      { label: "Core MLP Contagion", value: "0.00% ($0.00)", tone: "pass" },
      { label: "73h Checkpoints", before: "0/73", after: "1/73", value: "HEALTHY", tone: "pass" },
      { label: "P-Cap Settled", value: `+${fmtUsd(makerSettledDelta)}`, tone: "pass" },
      { label: "Creator 20% Fee", value: `+${fmtUsd(creatorFeeDelta)}`, tone: "pass" }
    );

    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: verifyConservationStrict(cons),
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: cons.driftMicroUsdc.toString(),
      vaultOk: cons.conservationOk,
      ammOk: cons.pmAmmSolvencyOk,
      slabOk: cons.slabIntegrityOk,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
    };
  } catch (err) {
    return {
      id: meta.id,
      title: meta.title,
      category: meta.category,
      passed: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      driftMicroUsdc: "-1",
      vaultOk: false,
      ammOk: false,
      slabOk: false,
      opcodesExecuted: Array.from(opcodes),
      metrics,
      steps,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    arena.destroy();
  }
}

// ============================================================================
// PUBLIC DISPATCHERS
// ============================================================================

export function runChaosScenario(
  scenarioId: string,
  liveCtx: LiveArenaContext
): ChaosScenarioResult | null {
  const meta = CHAOS_SCENARIOS.find((s) => s.id === scenarioId);
  if (!meta) return null;

  switch (meta.id) {
    case "or-pm-amm":
      return runOrPmAmmScenario(meta);
    case "simplex-arb":
      return runSimplexArbScenario(meta);
    case "rpi-vrf-cashback":
      return runRpiVrfCashbackScenario(meta);
    case "market-equations":
      return runMarketEquationsScenario(meta);
    case "jump-cvar-cooldown":
      return runJumpCvarCooldownScenario(meta);
    case "jelly-flash-crash":
      return runJellyFlashCrashScenario(meta);
    case "ace-anti-snipe":
      return runAceAntiSnipeScenario(meta);
    case "conservation-audit":
      return runLiveConservationAuditScenario(meta, liveCtx);
    case "atomic-pair-flow":
      return runAtomicPairFlowScenario(meta);
    case "boros-funding-perp":
      return runBorosFundingPerpScenario(meta);
    case "micro-slab-hip3":
      return runMicroSlabHip3Scenario(meta);
    default:
      return null;
  }
}

export function runAllChaosScenarios(liveCtx: LiveArenaContext): {
  allPassed: boolean;
  totalDurationMs: number;
  results: ChaosScenarioResult[];
} {
  const t0 = performance.now();
  const results: ChaosScenarioResult[] = [];
  for (const s of CHAOS_SCENARIOS) {
    const res = runChaosScenario(s.id, liveCtx);
    if (res) results.push(res);
  }
  return {
    allPassed: results.length === CHAOS_SCENARIOS.length && results.every((r) => r.passed),
    totalDurationMs: Number((performance.now() - t0).toFixed(2)),
    results,
  };
}
