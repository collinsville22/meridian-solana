import { createHash, createPrivateKey, sign as cryptoSign } from "node:crypto";
import { Keypair, PublicKey } from "./solana_lite";
import { SvmArena, type ArenaInstruction } from "./ffi";
import {
  ED25519_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID_BYTES,
  MERIDIAN_STRUCTURED_PROGRAM_ID,
  MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
  PYTH_LAZER_STORAGE_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  deriveAuctionAuthPda,
  deriveCorrelationClusterPda,
  deriveFairGenesisPda,
  deriveGenesisBidPda,
  deriveGenesisTokenVaultPda,
  deriveGenesisUsdcVaultPda,
  deriveGlobalConfigPda,
  deriveJitoSolVaultPda,
  deriveLiquidityVaultPda,
  deriveLpPositionPda,
  deriveMarginPda,
  deriveMarketPda,
  deriveMarketRiskLedgerPda,
  deriveMarketVaultPda,
  deriveNoteReceiptPda,
  deriveOpAmmPoolPda,
  deriveSeriesAuthPda,
  deriveSeriesMarginPda,
  deriveSeriesReceiptMintPda,
  deriveSeriesUsdcVaultPda,
  deriveSlabPda,
  deriveSolVaultPda,
  deriveStructuredSeriesPda,
  deriveTrancheQueueEscrowPda,
  deriveTrancheReceiptMintPda,
  deriveTrancheUsdcVaultPda,
  deriveTrancheVaultPda,
  deriveUserTokenPda,
} from "./pda";
import {
  CORRELATION_CLUSTER_SIZE,
  EQ_OP_FUNDING_RATE_EMA,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_RATIO,
  FAIR_GENESIS_AUCTION_SIZE,
  GENESIS_BID_RECEIPT_SIZE,
  GLOBAL_CONFIG_SIZE,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  LIQUIDITY_VAULT_SIZE,
  LP_POSITION_SIZE,
  MARGIN_ACCOUNT_SIZE,
  MARKET_RISK_LEDGER_SIZE,
  MARKET_STATE_SIZE,
  MICRO_MIN_BOND_MICRO_USDC,
  NOTE_RECEIPT_ACCOUNT_SIZE,
  OP_AMM_POOL_STATE_SIZE,
  ORDERBOOK_SLAB_SIZE,
  ORDER_FLAG_ORACLE_PEGGED,
  ORDER_FLAG_POST_ONLY,
  ORDER_FLAG_RPI,
  RESOLUTION_NON_PARAMETRIC_DCR,
  RESOLUTION_PARAMETRIC_PYTH,
  RESOLUTION_PERPETUAL,
  STRUCTURED_NOTE_SERIES_SIZE,
  TRANCHE_VAULT_SIZE,
  decodeFairGenesisAuction,
  decodeGlobalConfig,
  decodeMarketState,
} from "./decoders";
import {
  computeCoreFundingHourlyBps,
  getOrCreateMarketSessionTracker,
  resolveLiveMarketMarkMicro,
  type ActivityEventDto,
  type CandleTickDto,
  type OracleSourceKind,
  type TradeFillDto,
} from "./projector";

export const PYTH_LAZER_MAGIC = 0x97a6_27c9;
export const PYTH_LAZER_OFFICIAL_MAGIC = 0x93c7_d375;
export const LAZER_PROP_PRICE = 0;
export const LAZER_PROP_EXPONENT = 4;
export const LAZER_PROP_CONFIDENCE = 5;
export const LAZER_PROP_EMA_PRICE = 10;
export const SELF_INSTRUCTION_INDEX = 0xffff;

export interface ResolutionSpecV1 {
  version: "ResolutionSpecV1" | "ResolutionSpecV2";
  marketId: number;
  symbol: string;
  question: string;
  sourceUrl: string;
  sources?: string[];
  selector: string;
  cutoffTsS: number;
  cutoffUtcIso?: string;
  comparisonOp: string;
  thresholdBpsOrValue: string;
  yesCriteria?: string;
  noCriteria?: string;
  tooEarlyRule?: string;
  ambiguousRule?: string;
  voidCondition: string;
  quorumRule: string;
  rulesHashHex?: string;
  promptTemplateHashHex?: string;
  resolverPanel?: "verdict-tdx-nras-v1" | "switchboard-tee-v1" | "pyth-lazer-v1";
  clusterType?: "binary" | "categorical_simplex" | "range_simplex";
  candidateIndex?: number;
  candidateCount?: number;
  candidateLabel?: string;
  allCandidates?: string[];
}

export interface GenesisMarketMeta {
  marketId: number;
  symbol: string;
  title: string;
  question?: string;
  slug?: string;
  category?: string;
  isCommunity?: boolean;
  creatorPubkey?: string;
  clusterHeading?: string;
  outcomeLabel?: string;
  imageUrl?: string;
  imageSha256?: string;
  imageAttribution?: string;
  resolutionSummary?: string;
  linkedMarketId?: number | null;
  oracleSource?: OracleSourceKind;
  marketPubkey: PublicKey;
  marketBytes: Uint8Array;
  slabPubkey: PublicKey;
  slabBytes: Uint8Array;
  vaultPubkey: PublicKey;
  vaultBytes: Uint8Array;
  instrumentKind: number;
  riskGroupId: number;
  resolutionKind: number;
  resolutionSpec?: ResolutionSpecV1;
  resolutionSpecCanonicalJson?: string;
  resolutionSpecHash: Uint8Array;
}

export interface GenesisOptions {
  /**
   * When true (`MERIDIAN_RICH_DEMO=1`), executes real Rust transactions to boot:
   *  1. All 11 live markets (`#1..#10` + permissionless micro-slab `0x8001` MEME-PERP) with dynamic boot-spot strikes,
   *  2. Deep 12-14 level initial books across dedicated MM maker subaccounts (`sub0`, `sub1`, isolated `0x8001`),
   *  3. 45 real timestamp-stepped warmup SVM cycles (`0x02` + `0x40`, populating funding rates, fills, candles & activity),
   *  4. Calibrated hedged cross-margin `demoTrader` (`2.0x <= healthMaint <= 8.0x`, `crossMarginSaved >= $200`).
   * Always verified at exact `0` micro-USDC drift!
   */
  richDemo?: boolean;
  /** Optional boot SOL spot USD for dynamic strike & Simplex edge derivation in `richDemo: true` (defaults to 196). */
  bootSolSpotUsd?: number;
  /** Optional boot BTC spot USD (defaults to 95000). */
  bootBtcSpotUsd?: number;
  /** Optional boot ETH spot USD (defaults to 3200). */
  bootEthSpotUsd?: number;
  /** Optional initial oracle source label propagated to MarketSummaryExtendedDto. */
  oracleSource?: OracleSourceKind;
}

export interface GenesisContext {
  adminKeypair: Keypair;
  lazerSignerKeypair: Keypair;
  teeEnclaveKeypairs: Keypair[];
  mmMakerKeypair: Keypair;
  mmMarginPubkey: PublicKey;
  mmSub1MarginPubkey?: PublicKey;
  mmMicroMarginPubkey?: PublicKey;
  demoTraderKeypair: Keypair;
  demoMarginPubkey: PublicKey;
  globalConfigPubkey: PublicKey;
  globalConfigBytes: Uint8Array;
  usdcMint: PublicKey;
  jitosolMint: PublicKey;
  jitoStakePool: PublicKey;
  insuranceVault: PublicKey;
  adminUsdcAccount: PublicKey;
  solVaultPubkey: PublicKey;
  jitosolVaultPubkey: PublicKey;
  backstopMlpVault: PublicKey;
  juniorTailVault: PublicKey;
  markets: Map<number, GenesisMarketMeta>;
  bootSolSpotUsd: number;
  dynamicSolStrikeUsd: number;
  simplexEdgesUsd?: [number, number];
  warmupFills?: TradeFillDto[];
  warmupCandlesByMarket?: Map<number, CandleTickDto[]>;
  warmupActivities?: ActivityEventDto[];
  warmupVolumeByMarket?: Map<number, bigint>;
}

function detKeypair(label: string): Keypair {
  const seed = createHash("sha256").update(`MERIDIAN_GENESIS_V1:${label}`).digest();
  return Keypair.fromSeed(new Uint8Array(seed));
}

function keypairFromHexOrDet(secretHex: string | undefined, fallbackLabel: string): Keypair {
  if (secretHex && secretHex.trim().length > 0) {
    const clean = secretHex.trim().replace(/^0x/i, "");
    const raw = new Uint8Array(Buffer.from(clean, "hex"));
    if (raw.length >= 32) {
      return Keypair.fromSeed(raw.subarray(0, 32));
    }
  }
  return detKeypair(fallbackLabel);
}

export function signEd25519WithSeed(seed32: Uint8Array, message: Uint8Array): Uint8Array {
  // PKCS#8 Ed25519 private key ASN.1 DER header (16 bytes) + 32-byte seed
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const keyObj = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, Buffer.from(seed32)]),
    format: "der",
    type: "pkcs8",
  });
  return new Uint8Array(cryptoSign(null, Buffer.from(message), keyObj));
}

export function buildEd25519IxData(
  signers: Uint8Array[],
  signatures: Uint8Array[],
  message: Uint8Array,
  ixIndex = SELF_INSTRUCTION_INDEX
): Uint8Array {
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
    out.set(signers[i], pkOff);
    out.set(signatures[i], sigOff);
  }
  out.set(message, msgOffset);
  return out;
}

export interface OfficialLazerFeedInput {
  feedId: number;
  priceMicroUsdc: bigint;
  confBps: number;
  emaPriceMicroUsdc?: bigint;
}

/**
 * Encode an official Mainnet/Devnet Pyth Lazer `PayloadData` (`magic = 0x93C7_D375` LE)
 * with per-feed property tags `LAZER_PROP_PRICE (0)`, `LAZER_PROP_EXPONENT (4, -6)`,
 * `LAZER_PROP_CONFIDENCE (5)`, and `LAZER_PROP_EMA_PRICE (10)`.
 * Byte-for-byte parity with `crates/meridian-svm/src/ed25519.rs::parse_official_pyth_lazer_payload`.
 */
export function buildOfficialLazerMessage(
  timestampUs: bigint,
  feeds: ReadonlyArray<OfficialLazerFeedInput>
): Uint8Array {
  if (feeds.length === 0 || feeds.length > 16) {
    throw new Error(`Official Pyth Lazer payload requires 1..=16 feeds, got ${feeds.length}`);
  }
  const FEED_STRIDE = 35; // 4 B feedId + 1 B numProps(4) + (1+8) + (1+2) + (1+8) + (1+8)
  const out = new Uint8Array(14 + feeds.length * FEED_STRIDE);
  const v = new DataView(out.buffer);
  v.setUint32(0, PYTH_LAZER_OFFICIAL_MAGIC, true);
  v.setBigUint64(4, timestampUs, true);
  out[12] = 1; // FixedRate200ms channel
  out[13] = feeds.length;
  for (let i = 0; i < feeds.length; i++) {
    const f = feeds[i]!;
    const price = f.priceMicroUsdc > 0n ? f.priceMicroUsdc : 1n;
    const ema =
      f.emaPriceMicroUsdc !== undefined && f.emaPriceMicroUsdc > 0n
        ? f.emaPriceMicroUsdc
        : price;
    const clampedConfBps = Math.max(0, Math.min(10_000, Math.trunc(f.confBps)));
    const rawConfCalc =
      clampedConfBps > 0 ? (price * BigInt(clampedConfBps) + 9_999n) / 10_000n : 1n;
    const rawConf = rawConfCalc > 0n ? rawConfCalc : 1n;

    const off = 14 + i * FEED_STRIDE;
    v.setUint32(off + 0, f.feedId >>> 0, true);
    out[off + 4] = 4; // num_props
    out[off + 5] = LAZER_PROP_PRICE;
    v.setBigInt64(off + 6, price, true);
    out[off + 14] = LAZER_PROP_EXPONENT;
    v.setInt16(off + 15, -6, true);
    out[off + 17] = LAZER_PROP_CONFIDENCE;
    v.setBigInt64(off + 18, rawConf, true);
    out[off + 26] = LAZER_PROP_EMA_PRICE;
    v.setBigInt64(off + 27, ema, true);
  }
  return out;
}

export function buildLazerMessage(
  timestampUs: bigint,
  feeds: Array<{ feedId: number; priceMicroUsdc: bigint; confBps: number }>
): Uint8Array {
  const out = new Uint8Array(14 + feeds.length * 14);
  const v = new DataView(out.buffer);
  v.setUint32(0, PYTH_LAZER_MAGIC, true);
  v.setBigUint64(4, timestampUs, true);
  out[12] = 1; // channel
  out[13] = feeds.length;
  for (let i = 0; i < feeds.length; i++) {
    const off = 14 + i * 14;
    v.setUint32(off, feeds[i].feedId, true);
    v.setBigUint64(off + 4, feeds[i].priceMicroUsdc, true);
    v.setUint16(off + 12, feeds[i].confBps, true);
  }
  return out;
}

function encodeInitGlobalConfig(args: {
  usdcMint: Uint8Array;
  jitosolMint: Uint8Array;
  jitoStakePool: Uint8Array;
  insuranceVault: Uint8Array;
  pythLazerStorage: Uint8Array;
  dcrCouncilMerkleRoot: Uint8Array;
  groupSpotMicroUsdc: [bigint, bigint, bigint];
  groupMaintRadiusBps: [number, number, number];
  groupInitRadiusBps: [number, number, number];
  solLazerFeedId: number;
  solMaintWeightBps: number;
  solInitWeightBps: number;
  jitosolMaintWeightBps: number;
  jitosolInitWeightBps: number;
  teeQuorumThreshold: number;
  bump: number;
  teeSigners: Uint8Array[];
}): Uint8Array {
  // 1 + 248 + 160 = 409 bytes (trailing 160 bytes pass 5 TEE enclave keys directly)
  const out = new Uint8Array(1 + 248 + 160);
  const v = new DataView(out.buffer);
  out[0] = 0x00;
  let off = 1;
  out.set(args.usdcMint, off); off += 32;
  out.set(args.jitosolMint, off); off += 32;
  out.set(args.jitoStakePool, off); off += 32;
  out.set(args.insuranceVault, off); off += 32;
  out.set(args.pythLazerStorage, off); off += 32;
  out.set(args.dcrCouncilMerkleRoot, off); off += 32;
  for (let i = 0; i < 3; i++) {
    v.setBigUint64(off, args.groupSpotMicroUsdc[i], true);
    off += 8;
  }
  for (let i = 0; i < 3; i++) {
    v.setUint16(off, args.groupMaintRadiusBps[i], true);
    off += 2;
  }
  for (let i = 0; i < 3; i++) {
    v.setUint16(off, args.groupInitRadiusBps[i], true);
    off += 2;
  }
  v.setUint32(off, args.solLazerFeedId, true); off += 4;
  v.setUint16(off, args.solMaintWeightBps, true); off += 2;
  v.setUint16(off, args.solInitWeightBps, true); off += 2;
  v.setUint16(off, args.jitosolMaintWeightBps, true); off += 2;
  v.setUint16(off, args.jitosolInitWeightBps, true); off += 2;
  out[off++] = args.teeQuorumThreshold;
  out[off++] = args.bump;
  off += 6; // _pad
  for (let i = 0; i < 5; i++) {
    out.set(args.teeSigners[i], off + i * 32);
  }
  return out;
}

function encodeInitMarketAndSlab(args: {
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
  const out = new Uint8Array(1 + 96 + extraLen);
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

function encodeSyncLazer(feedCount: number, ed25519IxIdx: number): Uint8Array {
  return Uint8Array.of(0x02, feedCount, ed25519IxIdx);
}

function encodeInitOrFundVault(args: {
  vaultKind: number;
  bump: number;
  marketId: number;
  maxSingleMarketCapBps: number;
  maxGroupCapBps: number;
  maxUtilizationBps: number;
  depositAmountMicroUsdc: bigint;
}): Uint8Array {
  const out = new Uint8Array(21);
  const v = new DataView(out.buffer);
  out[0] = 0x05;
  out[1] = args.vaultKind & 0xff;
  out[2] = args.bump & 0xff;
  v.setUint16(3, args.marketId, true);
  v.setUint16(5, args.maxSingleMarketCapBps, true);
  v.setUint16(7, args.maxGroupCapBps, true);
  v.setUint16(9, args.maxUtilizationBps, true);
  out[11] = 0;
  out[12] = 0;
  v.setBigUint64(13, args.depositAmountMicroUsdc, true);
  return out;
}

function encodeDepositOrWithdraw(
  isDeposit: boolean,
  assetId: number,
  amount: bigint,
  subaccountId?: number
): Uint8Array {
  const out = new Uint8Array(subaccountId !== undefined ? 13 : 11);
  const v = new DataView(out.buffer);
  out[0] = 0x42;
  out[1] = isDeposit ? 1 : 0;
  out[2] = assetId;
  v.setBigUint64(3, amount, true);
  if (subaccountId !== undefined) {
    v.setUint16(11, subaccountId & 0xffff, true);
  }
  return out;
}

function encodeProvidePmAmmLp(isDeposit: boolean, shareAmount: bigint): Uint8Array {
  const out = new Uint8Array(10);
  const v = new DataView(out.buffer);
  out[0] = 0x31;
  out[1] = isDeposit ? 1 : 0;
  v.setBigUint64(2, shareAmount, true);
  return out;
}

function encodePlaceMakerOrder(args: {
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

function encodeHybridTrade(args: {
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

function execOrThrow(arena: SvmArena, label: string, ixs: ArenaInstruction[]): void {
  const res = arena.execTx(ixs);
  if (!res.ok) {
    throw new Error(`Genesis step [${label}] failed (code=${res.code}): ${res.error}`);
  }
}

export function runDeterministicGenesis(arena: SvmArena, opts?: GenesisOptions): GenesisContext {
  // `[P1-7]`: Allow production/staging env secret overrides (`ADMIN_SECRET_HEX`, `LAZER_SIGNER_SECRET_HEX`, `TEE_ENCLAVE_SECRETS_HEX`)
  const adminKeypair = keypairFromHexOrDet(process.env.ADMIN_SECRET_HEX, "ADMIN_AUTHORITY");
  const lazerSignerKeypair = keypairFromHexOrDet(
    process.env.LAZER_SIGNER_SECRET_HEX,
    "PYTH_LAZER_TRUSTED_SIGNER"
  );
  const envTeeSecrets = process.env.TEE_ENCLAVE_SECRETS_HEX?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const teeEnclaveKeypairs = [0, 1, 2, 3, 4].map((i) =>
    keypairFromHexOrDet(
      envTeeSecrets && envTeeSecrets.length === 5 ? envTeeSecrets[i] : undefined,
      `TEE_ENCLAVE_${i}`
    )
  );
  const mmMakerKeypair = detKeypair("MM_GENESIS_MAKER");
  const demoTraderKeypair = detKeypair("DEMO_INSTITUTIONAL_TRADER");

  const usdcMint = detKeypair("USDC_MINT").publicKey;
  const jitosolMint = detKeypair("JITOSOL_MINT").publicKey;
  const jitoStakePool = detKeypair("JITO_STAKE_POOL").publicKey;
  const insuranceVault = detKeypair("INSURANCE_VAULT").publicKey;
  const adminUsdcToken = detKeypair("ADMIN_USDC_TREASURY").publicKey;
  const [solVaultPubkey] = deriveSolVaultPda();
  const [jitosolVaultPubkey] = deriveJitoSolVaultPda();

  const [globalConfigPubkey, globalBump] = deriveGlobalConfigPda();
  const globalConfigBytes = globalConfigPubkey.toBytes();

  const [backstopMlpVault, mlpBump] = deriveLiquidityVaultPda(0, 0);
  const [juniorTailVault, tailBump] = deriveLiquidityVaultPda(1, 0);

  const [mmMarginPubkey] = deriveMarginPda(mmMakerKeypair.publicKey, 0);
  const [demoMarginPubkey] = deriveMarginPda(demoTraderKeypair.publicKey, 0);

  // Provision foundational system/oracle/global/vault accounts in Arena
  arena.upsertAccount(
    adminKeypair.publicKey.toBytes(),
    SYSTEM_PROGRAM_ID.toBytes(),
    100_000_000_000n,
    true,
    true,
    new Uint8Array(0)
  );
  arena.upsertAccount(
    mmMakerKeypair.publicKey.toBytes(),
    SYSTEM_PROGRAM_ID.toBytes(),
    600_000_000_000n,
    true,
    true,
    new Uint8Array(0)
  );
  arena.upsertAccount(
    demoTraderKeypair.publicKey.toBytes(),
    SYSTEM_PROGRAM_ID.toBytes(),
    150_000_000_000n,
    true,
    true,
    new Uint8Array(0)
  );

  const [mmUsdcToken] = deriveUserTokenPda(mmMakerKeypair.publicKey, usdcMint);
  const [mmJitosolToken] = deriveUserTokenPda(mmMakerKeypair.publicKey, jitosolMint);
  const [demoUsdcToken] = deriveUserTokenPda(demoTraderKeypair.publicKey, usdcMint);
  const [demoJitosolToken] = deriveUserTokenPda(demoTraderKeypair.publicKey, jitosolMint);

  arena.upsertSplToken(
    mmUsdcToken.toBytes(),
    usdcMint.toBytes(),
    mmMakerKeypair.publicKey.toBytes(),
    5_000_000_000_000n,
    true
  );
  arena.upsertSplToken(
    mmJitosolToken.toBytes(),
    jitosolMint.toBytes(),
    mmMakerKeypair.publicKey.toBytes(),
    1_000_000_000_000n,
    true
  );
  arena.upsertSplToken(
    demoUsdcToken.toBytes(),
    usdcMint.toBytes(),
    demoTraderKeypair.publicKey.toBytes(),
    250_000_000_000n,
    true
  );
  arena.upsertSplToken(
    demoJitosolToken.toBytes(),
    jitosolMint.toBytes(),
    demoTraderKeypair.publicKey.toBytes(),
    200_000_000_000n,
    true
  );

  // Pyth Lazer Storage PDA holding trusted Ed25519 signer pubkey
  arena.upsertAccount(
    PYTH_LAZER_STORAGE_ID.toBytes(),
    SYSTEM_PROGRAM_ID.toBytes(),
    1_000_000n,
    false,
    false,
    lazerSignerKeypair.publicKey.toBytes()
  );

  // Canonical SPL Stake Pool layout (>= 274 bytes, `[P1-07]`):
  // `total_lamports` @ 258..266 = 11,850,000,000,000; `pool_token_supply` @ 266..274 = 10,000,000,000,000 => 11,850 bps
  const jitoPoolData = new Uint8Array(300);
  const jitoView = new DataView(jitoPoolData.buffer);
  jitoView.setBigUint64(258, 11_850_000_000_000n, true);
  jitoView.setBigUint64(266, 10_000_000_000_000n, true);
  arena.upsertAccount(jitoStakePool.toBytes(), SYSTEM_PROGRAM_ID.toBytes(), 1_000_000n, false, false, jitoPoolData);
  arena.upsertSplToken(insuranceVault.toBytes(), usdcMint.toBytes(), globalConfigBytes, 0n, true);
  arena.upsertSplToken(
    adminUsdcToken.toBytes(),
    usdcMint.toBytes(),
    adminKeypair.publicKey.toBytes(),
    5_000_000_000_000n,
    true
  );
  arena.upsertAccount(
    solVaultPubkey.toBytes(),
    SYSTEM_PROGRAM_ID.toBytes(),
    10_000_000_000n,
    false,
    true,
    new Uint8Array(0)
  );
  arena.upsertSplToken(
    jitosolVaultPubkey.toBytes(),
    jitosolMint.toBytes(),
    globalConfigBytes,
    0n,
    true
  );

  // GlobalConfig account (512 B) & zeroed LiquidityVault accounts (initialized via 0x05 `[P0-6]`)
  arena.upsertAccount(
    globalConfigBytes,
    MERIDIAN_PROGRAM_ID_BYTES,
    10_000_000n,
    false,
    true,
    new Uint8Array(GLOBAL_CONFIG_SIZE)
  );
  arena.upsertAccount(
    backstopMlpVault.toBytes(),
    MERIDIAN_PROGRAM_ID_BYTES,
    10_000_000n,
    false,
    true,
    new Uint8Array(LIQUIDITY_VAULT_SIZE)
  );
  arena.upsertAccount(
    juniorTailVault.toBytes(),
    MERIDIAN_PROGRAM_ID_BYTES,
    10_000_000n,
    false,
    true,
    new Uint8Array(LIQUIDITY_VAULT_SIZE)
  );

  const isRich = Boolean(opts?.richDemo);
  const solSpotUsd = isRich ? Math.max(20, opts?.bootSolSpotUsd ?? 196) : 185;
  const btcSpotUsd = isRich ? Math.max(1_000, opts?.bootBtcSpotUsd ?? 95_000) : 95_000;
  const ethSpotUsd = isRich ? Math.max(100, opts?.bootEthSpotUsd ?? 3_200) : 3_200;
  const memeSpotUsd = 4;

  // Dynamic Strike Derivation (`P0-2`): ALWAYS inside ±5% SPAN cliff regardless of live boot spot!
  const dynamicSolStrikeUsd = isRich
    ? Math.max(20, Math.round((solSpotUsd * 1.02) / 5) * 5)
    : 200;
  const simplexLowUsd = Math.max(10, Math.round((solSpotUsd * 0.925) / 5) * 5);
  const simplexHighUsd = Math.max(simplexLowUsd + 10, Math.round((solSpotUsd * 1.075) / 5) * 5);

  const solInitIntUsd = Math.max(1, Math.round(solSpotUsd));
  const solInitMicro = BigInt(Math.round(solSpotUsd * 1_000_000));
  const btcInitMicro = BigInt(Math.round(btcSpotUsd * 1_000_000));
  const ethInitMicro = BigInt(Math.round(ethSpotUsd * 1_000_000));
  const memeInitMicro = BigInt(Math.round(memeSpotUsd * 1_000_000));
  const solInitCentTick = Math.round(solSpotUsd * 100);
  const btcInitTick = Math.max(1_000, Math.round(btcSpotUsd));
  const defaultOracleSource: OracleSourceKind =
    opts?.oracleSource ?? (isRich ? "gbm-offline" : "svm-local");

  const tracker = getOrCreateMarketSessionTracker(arena);
  const recordJitoFromArena = () => {
    const rawG = arena.readAccount(globalConfigBytes);
    if (rawG && rawG.byteLength >= GLOBAL_CONFIG_SIZE) {
      const g = decodeGlobalConfig(rawG);
      if (g.lastOracleSyncTsS > 0n) {
        tracker.observeJitoRate(g.lastOracleSyncTsS, g.jitosolExchangeRateQ64);
      }
    }
  };

  // 1. Opcode 0x00: InitGlobalConfig
  // Real 1-leaf DCR council Merkle root (`sha256("MERIDIAN_COUNCIL_LEAF_V1" || admin)`)
  // so 0x23 FinalizeDcrResolution requires a genuine Merkle proof (no admin_authority bypass!).
  const dcrMerkleRoot = new Uint8Array(
    createHash("sha256")
      .update("MERIDIAN_COUNCIL_LEAF_V1")
      .update(adminKeypair.publicKey.toBytes())
      .digest()
  );
  execOrThrow(arena, "0x00 InitGlobalConfig", [
    {
      programId: MERIDIAN_PROGRAM_ID_BYTES,
      accounts: [
        { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
        { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
        { pubkey: SYSTEM_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
      ],
      data: encodeInitGlobalConfig({
        usdcMint: usdcMint.toBytes(),
        jitosolMint: jitosolMint.toBytes(),
        jitoStakePool: jitoStakePool.toBytes(),
        insuranceVault: insuranceVault.toBytes(),
        pythLazerStorage: PYTH_LAZER_STORAGE_ID.toBytes(),
        dcrCouncilMerkleRoot: dcrMerkleRoot,
        groupSpotMicroUsdc: [solInitMicro, btcInitMicro, ethInitMicro],
        groupMaintRadiusBps: [250, 250, 250],
        groupInitRadiusBps: [500, 500, 500],
        solLazerFeedId: 6,
        solMaintWeightBps: 9_250,
        solInitWeightBps: 8_500,
        jitosolMaintWeightBps: 9_000,
        jitosolInitWeightBps: 8_000,
        teeQuorumThreshold: 3,
        bump: globalBump,
        teeSigners: teeEnclaveKeypairs.map((k) => k.publicKey.toBytes()),
      }),
    },
  ]);

  // 1b. Opcode 0x05: InitOrFundLiquidityVault (`BackstopMlpVault` $500k + `JuniorTailVault` $250k, `[P0-6]`)
  for (const vCfg of [
    {
      label: "BackstopMlpVault",
      pubkey: backstopMlpVault.toBytes(),
      vaultKind: 0,
      bump: mlpBump,
      maxSingleBps: 200,
      maxGroupBps: 600,
      maxUtilBps: 8_000,
      depositMicro: 500_000_000_000n,
    },
    {
      label: "JuniorTailVault",
      pubkey: juniorTailVault.toBytes(),
      vaultKind: 1,
      bump: tailBump,
      maxSingleBps: 300,
      maxGroupBps: 900,
      maxUtilBps: 8_000,
      depositMicro: 250_000_000_000n,
    },
  ]) {
    execOrThrow(arena, `0x05 InitOrFundLiquidityVault (${vCfg.label})`, [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: vCfg.pubkey, isSigner: false, isWritable: true },
          { pubkey: adminUsdcToken.toBytes(), isSigner: false, isWritable: true },
          { pubkey: insuranceVault.toBytes(), isSigner: false, isWritable: true },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
        ],
        data: encodeInitOrFundVault({
          vaultKind: vCfg.vaultKind,
          bump: vCfg.bump,
          marketId: 0,
          maxSingleMarketCapBps: vCfg.maxSingleBps,
          maxGroupCapBps: vCfg.maxGroupBps,
          maxUtilizationBps: vCfg.maxUtilBps,
          depositAmountMicroUsdc: vCfg.depositMicro,
        }),
      },
    ]);
  }

  // Anchor genesis timestamps at real live UTC wall-clock (`Gate 2` / `[P0-11]`)
  const kernelNowS = BigInt(Math.floor(Date.now() / 1000));
  const WARMUP_CYCLES = 45;
  const WARMUP_STEP_S = 60n;
  const genesisAnchorS = isRich ? kernelNowS - BigInt(WARMUP_CYCLES) * WARMUP_STEP_S : kernelNowS;
  const markets = new Map<number, GenesisMarketMeta>();

  const fomcSpec: ResolutionSpecV1 = {
    version: "ResolutionSpecV1",
    marketId: 4,
    symbol: "FOMC-CUT25",
    question: "FOMC Cuts Target Rate >= 25bps at Next Policy Meeting",
    sourceUrl: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
    selector: "federalreserve.gov/fomc/target_range_change_bps <= -25",
    cutoffTsS: Number(kernelNowS + 7n * 86_400n),
    comparisonOp: "LTE",
    thresholdBpsOrValue: "-25bps",
    voidCondition: "Meeting cancelled or official statement unavailable 72h post-cutoff -> VOID_50_50",
    quorumRule: "3-of-5 Switchboard TEE Enclaves (5-of-5 required if |outcome - VWAP_300s| > 7500 bps)",
  };
  const fomcSpecJson = JSON.stringify(fomcSpec);
  const fomcSpecHash = new Uint8Array(createHash("sha256").update(fomcSpecJson).digest());

  const solBinarySymbol = `SOL-${dynamicSolStrikeUsd}-24H`;
  const solBinarySpec: ResolutionSpecV1 = {
    version: "ResolutionSpecV1",
    marketId: 3,
    symbol: solBinarySymbol,
    question: `SOL >= $${dynamicSolStrikeUsd}.00 USD (Parametric Pyth Lazer OR-pm-AMM)`,
    sourceUrl: "https://pyth.network/price-feeds/crypto-sol-usd",
    selector: `pyth_lazer.feed_id(6).price_micro_usdc >= ${dynamicSolStrikeUsd}_000_000`,
    cutoffTsS: Number(kernelNowS + 85n * 86_400n),
    comparisonOp: "GTE",
    thresholdBpsOrValue: `${dynamicSolStrikeUsd}.00 USD`,
    voidCondition: "Parametric deterministic settlement via Ed25519-verified Pyth Lazer feed",
    quorumRule: "100% Autonomous Pyth Lazer (<100ms post-expiry)",
  };
  const solBinarySpecJson = JSON.stringify(solBinarySpec);
  const solBinarySpecHash = new Uint8Array(createHash("sha256").update(solBinarySpecJson).digest());

  const marketConfigs = [
    {
      marketId: 1,
      symbol: "SOL-PERP",
      title: isRich ? "SOL Perpetual" : "SOL-PERP Perpetual Futures (20x)",
      resolutionSummary: "Continuous linear perpetual funded hourly against Pyth Lazer SOL/USD.",
      linkedMarketId: 3 as number | null,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      resolutionKind: RESOLUTION_PERPETUAL,
      comparisonOp: 0,
      tickSizeMicroUsdc: 10_000, // $0.01 sub-cent/cent ticks (`Gate 2`)
      pythLazerFeedId: 6,
      baseTakerFeeBps: 4,
      baseMakerRebateBps: -1,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: solInitIntUsd,
      expiryTsS: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      initDEffMicroUsdc: 500_000_000_000n,
      resolutionSpecHash: new Uint8Array(32),
    },
    {
      marketId: 2,
      symbol: "BTC-PERP",
      title: isRich ? "BTC Perpetual" : "BTC-PERP Perpetual Futures (20x)",
      resolutionSummary: "Continuous linear perpetual funded hourly against Pyth Lazer BTC/USD.",
      linkedMarketId: null as number | null,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 1,
      resolutionKind: RESOLUTION_PERPETUAL,
      comparisonOp: 0,
      pythLazerFeedId: 1,
      baseTakerFeeBps: 4,
      baseMakerRebateBps: -1,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: 50_000, // synced to btcInitMicro immediately below via 0x02
      expiryTsS: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      initDEffMicroUsdc: 1_000_000_000_000n,
      resolutionSpecHash: new Uint8Array(32),
    },
    {
      marketId: 3,
      symbol: solBinarySymbol,
      title: isRich ? `Will SOL close ≥ $${dynamicSolStrikeUsd}?` : `SOL >= $${dynamicSolStrikeUsd} (24h Parametric)`,
      resolutionSummary: `Settles YES ($1.00) if Pyth Lazer SOL/USD ≥ $${dynamicSolStrikeUsd} at expiry; otherwise NO ($0.00).`,
      linkedMarketId: 1 as number | null,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 0,
      resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
      comparisonOp: 0,
      pythLazerFeedId: 6,
      baseTakerFeeBps: 5,
      baseMakerRebateBps: -1,
      ammFBaseBps: 12,
      initMarkProbOrPriceBps: isRich ? 4_800 : 4_200,
      expiryTsS: kernelNowS + 85n * 86_400n,
      parametricStrikeMicroUsdc: BigInt(dynamicSolStrikeUsd) * 1_000_000n,
      ammInitialLLots: 25_000n,
      initDEffMicroUsdc: 250_000_000_000n,
      resolutionSpecHash: solBinarySpecHash,
      resolutionSpec: solBinarySpec,
      resolutionSpecCanonicalJson: solBinarySpecJson,
    },
    {
      marketId: 4,
      symbol: "FOMC-CUT25",
      title: isRich ? "Will the Fed cut ≥ 25 bps?" : "FOMC Cuts >= 25bps (4-Tier DCR)",
      resolutionSummary: "3-of-5 Switchboard TEE enclaves attest official FOMC target-rate cut ≥ 25 bps.",
      linkedMarketId: isRich ? 10 : (null as number | null),
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 255, // `[P0-2]`: Isolated macro corner group (`>= 3`) — exports `$0` fake free margin!
      resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
      comparisonOp: 0,
      pythLazerFeedId: 99,
      baseTakerFeeBps: 5,
      baseMakerRebateBps: -1,
      ammFBaseBps: 10,
      initMarkProbOrPriceBps: 6_400,
      expiryTsS: kernelNowS + 7n * 86_400n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 50_000n,
      initDEffMicroUsdc: 400_000_000_000n,
      resolutionSpecHash: fomcSpecHash,
      resolutionSpec: fomcSpec,
      resolutionSpecCanonicalJson: fomcSpecJson,
    },
  ];

  const initSingleMarket = (cfg: (typeof marketConfigs)[number]) => {
    const [mktPubkey, mktBump] = deriveMarketPda(cfg.marketId);
    const [slabPubkey, slabBump] = deriveSlabPda(cfg.marketId);
    const [vaultPubkey, vaultBump] = deriveMarketVaultPda(cfg.marketId);
    const mktBytes = mktPubkey.toBytes();
    const slabBytes = slabPubkey.toBytes();
    const vaultBytes = vaultPubkey.toBytes();

    arena.upsertAccount(mktBytes, MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
    arena.upsertAccount(slabBytes, MERIDIAN_PROGRAM_ID_BYTES, 100_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
    arena.upsertSplToken(vaultBytes, usdcMint.toBytes(), globalConfigBytes, 0n, true);

    const initAccounts = [
      { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
      { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
      { pubkey: mktBytes, isSigner: false, isWritable: true },
      { pubkey: slabBytes, isSigner: false, isWritable: true },
      { pubkey: vaultBytes, isSigner: false, isWritable: true },
    ];
    if (cfg.ammInitialLLots > 0n) {
      initAccounts.push(
        { pubkey: adminUsdcToken.toBytes(), isSigner: false, isWritable: true },
        { pubkey: insuranceVault.toBytes(), isSigner: false, isWritable: true },
        { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false }
      );
    }

    execOrThrow(arena, `0x01 InitMarketAndSlab #${cfg.marketId} (${cfg.symbol})`, [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: initAccounts,
        data: encodeInitMarketAndSlab({
          marketId: cfg.marketId,
          instrumentKind: cfg.instrumentKind,
          riskGroupId: cfg.riskGroupId,
          resolutionKind: cfg.resolutionKind,
          comparisonOp: cfg.comparisonOp,
          bump: mktBump,
          vaultBump,
          slabBump,
          tickSizeMicroUsdc: (cfg as { tickSizeMicroUsdc?: number }).tickSizeMicroUsdc,
          pythLazerFeedId: cfg.pythLazerFeedId,
          baseTakerFeeBps: cfg.baseTakerFeeBps,
          baseMakerRebateBps: cfg.baseMakerRebateBps,
          ammFBaseBps: cfg.ammFBaseBps,
          initMarkProbOrPriceBps: cfg.initMarkProbOrPriceBps,
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: cfg.expiryTsS,
          parametricStrikeMicroUsdc: cfg.parametricStrikeMicroUsdc,
          ammInitialLLots: cfg.ammInitialLLots,
          initDEffMicroUsdc: cfg.initDEffMicroUsdc,
          resolutionSpecHash: cfg.resolutionSpecHash,
        }),
      },
    ]);

    markets.set(cfg.marketId, {
      marketId: cfg.marketId,
      symbol: cfg.symbol,
      title: cfg.title,
      resolutionSummary: cfg.resolutionSummary,
      linkedMarketId: cfg.linkedMarketId,
      oracleSource: defaultOracleSource,
      marketPubkey: mktPubkey,
      marketBytes: mktBytes,
      slabPubkey,
      slabBytes,
      vaultPubkey,
      vaultBytes,
      instrumentKind: cfg.instrumentKind,
      riskGroupId: cfg.riskGroupId,
      resolutionKind: cfg.resolutionKind,
      resolutionSpec: cfg.resolutionSpec,
      resolutionSpecCanonicalJson: cfg.resolutionSpecCanonicalJson,
      resolutionSpecHash: cfg.resolutionSpecHash,
    });
  };

  // Helper to execute 0x02 SyncPythLazerAndJito cleanly
  const pushLazerSync = (
    label: string,
    tsSec: bigint,
    feeds: Array<{ feedId: number; priceMicroUsdc: bigint; confBps: number }>,
    marketTargets: Array<{ marketBytes: Uint8Array; slabBytes: Uint8Array }>,
    extraReadonlyMarkets: Uint8Array[] = []
  ) => {
    const msg = buildLazerMessage(tsSec * 1_000_000n, feeds);
    const sig = signEd25519WithSeed(lazerSignerKeypair.secretKey.subarray(0, 32), msg);
    const edData = buildEd25519IxData([lazerSignerKeypair.publicKey.toBytes()], [sig], msg);
    const accts: ArenaInstruction["accounts"] = [
      { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
      { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_INSTRUCTIONS_ID.toBytes(), isSigner: false, isWritable: false },
      { pubkey: PYTH_LAZER_STORAGE_ID.toBytes(), isSigner: false, isWritable: false },
      { pubkey: jitoStakePool.toBytes(), isSigner: false, isWritable: false },
    ];
    for (const t of marketTargets) {
      accts.push({ pubkey: t.marketBytes, isSigner: false, isWritable: true });
      accts.push({ pubkey: t.slabBytes, isSigner: false, isWritable: true });
    }
    for (const em of extraReadonlyMarkets) {
      accts.push({ pubkey: em, isSigner: false, isWritable: false });
    }
    execOrThrow(arena, label, [
      { programId: ED25519_PROGRAM_ID.toBytes(), accounts: [], data: edData },
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: accts,
        data: encodeSyncLazer(marketTargets.length, 0),
      },
    ]);
    recordJitoFromArena();
  };

  // 2a. Opcode 0x01: Init LinearPerp markets (#1 SOL-PERP, #2 BTC-PERP) first
  for (const cfg of marketConfigs.slice(0, 2)) {
    initSingleMarket(cfg);
  }
  const m1 = markets.get(1)!;
  const m2 = markets.get(2)!;

  // 2b. Anchor GlobalConfig UTC clock & recenter BTC-PERP at `genesisAnchorS - 200s`
  pushLazerSync(
    "0x02 SyncPythLazerAndJito (Perp UTC Clock Anchor)",
    genesisAnchorS - 200n,
    [
      { feedId: 6, priceMicroUsdc: solInitMicro, confBps: 8 },
      { feedId: 1, priceMicroUsdc: btcInitMicro, confBps: 6 },
    ],
    [
      { marketBytes: m1.marketBytes, slabBytes: m1.slabBytes },
      { marketBytes: m2.marketBytes, slabBytes: m2.slabBytes },
    ]
  );

  // 2c. Opcode 0x01: Init Binary pm-AMM markets (#3 SOL-K-24H, #4 FOMC-CUT25)
  for (const cfg of marketConfigs.slice(2)) {
    initSingleMarket(cfg);
  }
  const m3 = markets.get(3)!;
  const m4 = markets.get(4)!;

  // 3. Opcode 0x42: Seed MM Genesis Maker MarginAccount & Demo Institutional Trader MarginAccount
  arena.upsertAccount(
    mmMarginPubkey.toBytes(),
    MERIDIAN_PROGRAM_ID_BYTES,
    10_000_000n,
    false,
    true,
    new Uint8Array(MARGIN_ACCOUNT_SIZE)
  );
  arena.upsertAccount(
    demoMarginPubkey.toBytes(),
    MERIDIAN_PROGRAM_ID_BYTES,
    10_000_000n,
    false,
    true,
    new Uint8Array(MARGIN_ACCOUNT_SIZE)
  );

  // Fund MM Maker subaccount 0 ($2,000,000 USDC + 500 SOL + 500 JitoSOL)
  for (const [assetId, amt, userAcct, vaultAcct, progAcct, isSol] of [
    [0, 2_000_000_000_000n, mmUsdcToken.toBytes(), insuranceVault.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), false],
    [1, 500_000_000_000n, mmMakerKeypair.publicKey.toBytes(), solVaultPubkey.toBytes(), SYSTEM_PROGRAM_ID.toBytes(), true],
    [2, 500_000_000_000n, mmJitosolToken.toBytes(), jitosolVaultPubkey.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), false],
  ] as const) {
    execOrThrow(arena, `0x42 MM Deposit asset=${assetId}`, [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: mmMakerKeypair.publicKey.toBytes(), isSigner: true, isWritable: isSol },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
          { pubkey: userAcct, isSigner: isSol, isWritable: true },
          { pubkey: vaultAcct, isSigner: false, isWritable: true },
          { pubkey: progAcct, isSigner: false, isWritable: false },
        ],
        data: encodeDepositOrWithdraw(true, assetId, amt),
      },
    ]);
  }

  // Fund Demo Institutional Trader:
  // - `richDemo: false` (default unit tests): $100,000 USDC + 50 SOL + 50 JitoSOL (100% backward-compatible!)
  // - `richDemo: true` (V2 calibrated desk): $2,500 USDC + 4 JitoSOL (~$3,430 equity -> 2.0x..8.0x maint health!)
  const demoDeposits: ReadonlyArray<readonly [number, bigint, Uint8Array, Uint8Array, Uint8Array, boolean]> = isRich
    ? [
        [0, 2_500_000_000n, demoUsdcToken.toBytes(), insuranceVault.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), false],
        [2, 4_000_000_000n, demoJitosolToken.toBytes(), jitosolVaultPubkey.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), false],
      ]
    : [
        [0, 100_000_000_000n, demoUsdcToken.toBytes(), insuranceVault.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), false],
        [1, 50_000_000_000n, demoTraderKeypair.publicKey.toBytes(), solVaultPubkey.toBytes(), SYSTEM_PROGRAM_ID.toBytes(), true],
        [2, 50_000_000_000n, demoJitosolToken.toBytes(), jitosolVaultPubkey.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), false],
      ];

  for (const [assetId, amt, userAcct, vaultAcct, progAcct, isSol] of demoDeposits) {
    execOrThrow(arena, `0x42 Demo Trader Deposit asset=${assetId}`, [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: demoTraderKeypair.publicKey.toBytes(), isSigner: true, isWritable: isSol },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: demoMarginPubkey.toBytes(), isSigner: false, isWritable: true },
          { pubkey: userAcct, isSigner: isSol, isWritable: true },
          { pubkey: vaultAcct, isSigner: false, isWritable: true },
          { pubkey: progAcct, isSigner: false, isWritable: false },
        ],
        data: encodeDepositOrWithdraw(true, assetId, amt),
      },
    ]);
  }

  // 4. Opcode 0x31: MM Maker adds incremental pm-AMM LP liquidity on Market 3 & Market 4 (`[P1-4]`)
  const baseMarketMetas = Array.from(markets.values());
  for (const mktId of [3, 4]) {
    const mkt = markets.get(mktId)!;
    const [lpPosPubkey] = deriveLpPositionPda(mkt.marketPubkey, mmMakerKeypair.publicKey);
    arena.upsertAccount(
      lpPosPubkey.toBytes(),
      MERIDIAN_PROGRAM_ID_BYTES,
      5_000_000n,
      false,
      true,
      new Uint8Array(LP_POSITION_SIZE)
    );
    const extraMktAccounts = baseMarketMetas
      .filter((x) => x.marketId !== mktId)
      .map((x) => ({ pubkey: x.marketBytes, isSigner: false, isWritable: false }));
    execOrThrow(arena, `0x31 ProvidePmAmmLiquidity Mkt #${mktId}`, [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: mmMakerKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: mkt.marketBytes, isSigner: false, isWritable: true },
          { pubkey: mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
          { pubkey: lpPosPubkey.toBytes(), isSigner: false, isWritable: true },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          ...extraMktAccounts,
        ],
        data: encodeProvidePmAmmLp(true, 5_000n),
      },
    ]);
  }

  let clientSeq = 1000n;
  const readBaseTick = (slabBytes: Uint8Array): number => {
    const raw = arena.readAccount(slabBytes)!;
    return Number(new DataView(raw.buffer, raw.byteOffset).getBigInt64(0x30, true));
  };

  const placeQuoteWithMargin = (
    makerKp: Keypair,
    marginBytes: Uint8Array,
    mkt: GenesisMarketMeta,
    side: 0 | 1,
    isNo: 0 | 1,
    priceBps: number,
    qtyLots: bigint,
    flags: number,
    pegOrTtl = 0,
    isolated = false
  ) => {
    const extraMktAccounts = isolated
      ? []
      : Array.from(markets.values())
          .filter((x) => x.marketId !== mkt.marketId)
          .map((x) => ({ pubkey: x.marketBytes, isSigner: false, isWritable: false }));
    execOrThrow(arena, `0x30 PlaceMakerOrder Mkt #${mkt.marketId} @ ${priceBps}`, [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: makerKp.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: mkt.marketBytes, isSigner: false, isWritable: true },
          { pubkey: mkt.slabBytes, isSigner: false, isWritable: true },
          { pubkey: marginBytes, isSigner: false, isWritable: true },
          ...extraMktAccounts,
        ],
        data: encodePlaceMakerOrder({
          side,
          isNo,
          priceBps,
          qtyLots,
          clientId: clientSeq++,
          flags,
          pegOrTtl,
        }),
      },
    ]);
  };

  const placeQuote = (
    mkt: GenesisMarketMeta,
    side: 0 | 1,
    isNo: 0 | 1,
    priceBps: number,
    qtyLots: bigint,
    flags: number,
    pegOrTtl = 0
  ) => placeQuoteWithMargin(mmMakerKeypair, mmMarginPubkey.toBytes(), mkt, side, isNo, priceBps, qtyLots, flags, pegOrTtl);

  // ============================================================================
  // PATH A: Standard 4-Market Deterministic Genesis (`richDemo: false` — 100% unchanged!)
  // ============================================================================
  if (!isRich) {
    const solMarkOffset = solInitCentTick - readBaseTick(m1.slabBytes);
    placeQuote(m1, 1, 0, solMarkOffset - 25, 50n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, -25);
    placeQuote(m1, 1, 0, solMarkOffset - 100, 120n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, -100);
    placeQuote(m1, 1, 0, solMarkOffset - 120, 1_250n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, -120);
    placeQuote(m1, 0, 0, solMarkOffset + 25, 50n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, 25);
    placeQuote(m1, 0, 0, solMarkOffset + 100, 120n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, 100);
    placeQuote(m1, 0, 0, solMarkOffset + 120, 1_250n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, 120);

    const btcMarkOffset = btcInitTick - readBaseTick(m2.slabBytes);
    placeQuote(m2, 1, 0, btcMarkOffset - 2, 15n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, -2);
    placeQuote(m2, 1, 0, btcMarkOffset - 5, 35n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, -5);
    placeQuote(m2, 0, 0, btcMarkOffset + 2, 15n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, 2);
    placeQuote(m2, 0, 0, btcMarkOffset + 5, 35n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, 5);

    placeQuote(m3, 1, 0, 4_120, 250n, ORDER_FLAG_POST_ONLY);
    placeQuote(m3, 1, 0, 4_050, 500n, ORDER_FLAG_POST_ONLY);
    placeQuote(m3, 1, 1, 5_720, 250n, ORDER_FLAG_POST_ONLY);
    placeQuote(m3, 1, 1, 5_650, 450n, ORDER_FLAG_POST_ONLY);

    placeQuote(m4, 1, 0, 6_320, 400n, ORDER_FLAG_POST_ONLY);
    placeQuote(m4, 1, 0, 6_250, 800n, ORDER_FLAG_POST_ONLY);
    placeQuote(m4, 1, 1, 3_520, 400n, ORDER_FLAG_POST_ONLY);
    placeQuote(m4, 1, 1, 3_450, 750n, ORDER_FLAG_POST_ONLY);

    pushLazerSync(
      "0x02 SyncPythLazerAndJito (SOL=$185, BTC=$95k, Binary/DCR UTC clock)",
      kernelNowS,
      [
        { feedId: 6, priceMicroUsdc: solInitMicro, confBps: 8 },
        { feedId: 1, priceMicroUsdc: btcInitMicro, confBps: 6 },
        { feedId: 6, priceMicroUsdc: solInitMicro, confBps: 8 },
        { feedId: 99, priceMicroUsdc: 640_000n, confBps: 5 },
      ],
      [
        { marketBytes: m1.marketBytes, slabBytes: m1.slabBytes },
        { marketBytes: m2.marketBytes, slabBytes: m2.slabBytes },
        { marketBytes: m3.marketBytes, slabBytes: m3.slabBytes },
        { marketBytes: m4.marketBytes, slabBytes: m4.slabBytes },
      ]
    );

    const report = arena.verifyConservation();
    if (!report.conservationOk) {
      throw new Error(
        `Genesis conservation check FAILED: drift=${report.driftMicroUsdc} lockedDiff=${
          report.sumTraderLockedUsdcMicro - report.sumRestingBidCollateralMicro
        }`
      );
    }

    return {
      adminKeypair,
      lazerSignerKeypair,
      teeEnclaveKeypairs,
      mmMakerKeypair,
      mmMarginPubkey,
      demoTraderKeypair,
      demoMarginPubkey,
      globalConfigPubkey,
      globalConfigBytes,
      usdcMint,
      jitosolMint,
      jitoStakePool,
      insuranceVault,
      adminUsdcAccount: adminUsdcToken,
      solVaultPubkey,
      jitosolVaultPubkey,
      backstopMlpVault,
      juniorTailVault,
      markets,
      bootSolSpotUsd: solSpotUsd,
      dynamicSolStrikeUsd,
    };
  }

  // ============================================================================
  // PATH B: MERIDIAN V2 Rich Demo Genesis (`richDemo: true`)
  // All 11 Live Markets + Dynamic Strikes + Deep 12-14 Level Books + 45 Warmup Cycles + Calibrated Desk
  // ============================================================================
  const warmupActivities: ActivityEventDto[] = [];
  let warmupActivitySeq = 1;
  const pushWarmupActivity = (
    tsMs: number,
    marketId: number,
    marketSymbol: string,
    opcodeHex: string,
    actionName: string,
    signerRole: ActivityEventDto["signerRole"],
    summary: string,
    cuEstimate: number
  ) => {
    warmupActivities.push({
      seq: warmupActivitySeq++,
      tsMs,
      slot: arena.slot(),
      marketId,
      marketSymbol,
      opcodeHex,
      actionName,
      signerRole,
      summary,
      cuEstimate,
      driftMicroUsdc: "0",
    });
  };

  pushWarmupActivity(
    Number(genesisAnchorS - 200n) * 1_000,
    0,
    "GLOBAL",
    "0x00",
    "InitGlobalConfig",
    "admin",
    `Initialized MERIDIAN V2 core (SOL=$${solSpotUsd.toFixed(2)}, K=$${dynamicSolStrikeUsd})`,
    18_000
  );

  // Additional MM Maker subaccounts to respect MAX_PERP_SLOTS=4 & isolated micro-slab USDC-only firewall
  const [mmSub1MarginPubkey] = deriveMarginPda(mmMakerKeypair.publicKey, 1);
  const [mmMicroMarginPubkey] = deriveMarginPda(mmMakerKeypair.publicKey, 0x8001);
  arena.upsertAccount(
    mmSub1MarginPubkey.toBytes(),
    MERIDIAN_PROGRAM_ID_BYTES,
    10_000_000n,
    false,
    true,
    new Uint8Array(MARGIN_ACCOUNT_SIZE)
  );
  arena.upsertAccount(
    mmMicroMarginPubkey.toBytes(),
    MERIDIAN_PROGRAM_ID_BYTES,
    10_000_000n,
    false,
    true,
    new Uint8Array(MARGIN_ACCOUNT_SIZE)
  );
  for (const [subId, pdaBytes, depositMicro] of [
    [1, mmSub1MarginPubkey.toBytes(), 500_000_000_000n],
    [0x8001, mmMicroMarginPubkey.toBytes(), 500_000_000_000n],
  ] as const) {
    execOrThrow(arena, `0x42 MM Subaccount ${subId} USDC Deposit`, [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: mmMakerKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: pdaBytes, isSigner: false, isWritable: true },
          { pubkey: mmUsdcToken.toBytes(), isSigner: false, isWritable: true },
          { pubkey: insuranceVault.toBytes(), isSigner: false, isWritable: true },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
        ],
        data: encodeDepositOrWithdraw(true, 0, depositMicro, subId),
      },
    ]);
  }

  // 5a. Initialize 3-Outcome Dynamic SOL Range Simplex Cluster (#5, #6, #7; ΣP = 106% -> live 0x45 arb!)
  const simplexGroupId = 1;
  const simplexAnchorId = 5;
  const simplexDefs = [
    {
      marketId: 5,
      outcomeIdx: 0,
      symbol: `SOL-LT${simplexLowUsd}`,
      title: `SOL < $${simplexLowUsd}`,
      resolutionSummary: `Settles YES ($1.00) if SOL settles strictly below $${simplexLowUsd} at expiry (Simplex 1/3).`,
      initProbBps: 3_300,
    },
    {
      marketId: 6,
      outcomeIdx: 1,
      symbol: `SOL-${simplexLowUsd}-${simplexHighUsd}`,
      title: `$${simplexLowUsd} – $${simplexHighUsd}`,
      resolutionSummary: `Settles YES ($1.00) if SOL settles between $${simplexLowUsd} and $${simplexHighUsd} at expiry (Simplex 2/3).`,
      initProbBps: 4_000,
    },
    {
      marketId: 7,
      outcomeIdx: 2,
      symbol: `SOL-GE${simplexHighUsd}`,
      title: `SOL ≥ $${simplexHighUsd}`,
      resolutionSummary: `Settles YES ($1.00) if SOL settles at or above $${simplexHighUsd} at expiry (Simplex 3/3).`,
      initProbBps: 3_300,
    },
  ] as const;

  for (const sDef of simplexDefs) {
    const [mPk, mBump] = deriveMarketPda(sDef.marketId);
    const [sPk, sBump] = deriveSlabPda(sDef.marketId);
    const [vPk, vBump] = deriveMarketVaultPda(sDef.marketId);
    const mBytes = mPk.toBytes();
    const sBytes = sPk.toBytes();
    const vBytes = vPk.toBytes();
    arena.upsertAccount(mBytes, MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
    arena.upsertAccount(sBytes, MERIDIAN_PROGRAM_ID_BYTES, 100_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
    arena.upsertSplToken(vBytes, usdcMint.toBytes(), globalConfigBytes, 0n, true);

    const specHash = new Uint8Array(
      createHash("sha256").update(`MERIDIAN_RICH_DEMO_SIMPLEX_${sDef.marketId}_${simplexLowUsd}_${simplexHighUsd}`).digest()
    );
    execOrThrow(arena, `0x01 RichDemo Simplex #${sDef.marketId} (${sDef.symbol})`, [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: vBytes, isSigner: false, isWritable: true },
          { pubkey: adminUsdcToken.toBytes(), isSigner: false, isWritable: true },
          { pubkey: insuranceVault.toBytes(), isSigner: false, isWritable: true },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
        ],
        data: encodeInitMarketAndSlab({
          marketId: sDef.marketId,
          instrumentKind: INSTRUMENT_BINARY_OUTCOME,
          riskGroupId: 255,
          resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
          comparisonOp: 0,
          bump: mBump,
          vaultBump: vBump,
          slabBump: sBump,
          pythLazerFeedId: 120 + sDef.outcomeIdx,
          baseTakerFeeBps: 5,
          baseMakerRebateBps: -1,
          ammFBaseBps: 10,
          initMarkProbOrPriceBps: sDef.initProbBps,
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: kernelNowS + 30n * 86_400n,
          parametricStrikeMicroUsdc: 0n,
          ammInitialLLots: 10_000n,
          initDEffMicroUsdc: 50_000_000_000n,
          resolutionSpecHash: specHash,
          simplex: {
            groupId: simplexGroupId,
            nOutcomes: 3,
            outcomeIdx: sDef.outcomeIdx,
            anchorMarketId: simplexAnchorId,
          },
        }),
      },
    ]);

    markets.set(sDef.marketId, {
      marketId: sDef.marketId,
      symbol: sDef.symbol,
      title: sDef.title,
      resolutionSummary: sDef.resolutionSummary,
      linkedMarketId: sDef.marketId === simplexAnchorId ? 1 : simplexAnchorId,
      oracleSource: defaultOracleSource,
      marketPubkey: mPk,
      marketBytes: mBytes,
      slabPubkey: sPk,
      slabBytes: sBytes,
      vaultPubkey: vPk,
      vaultBytes: vBytes,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 255,
      resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
      resolutionSpecHash: specHash,
    });
  }

  // 5b. Initialize #8 SOL-FUND-SWAP (`0x01 105B`, `eqOp = EQ_OP_FUNDING_RATE_EMA = 5`, linked to `#1`)
  const m8 = (() => {
    const marketId = 8;
    const [mPk, mBump] = deriveMarketPda(marketId);
    const [sPk, sBump] = deriveSlabPda(marketId);
    const [vPk, vBump] = deriveMarketVaultPda(marketId);
    const mBytes = mPk.toBytes();
    const sBytes = sPk.toBytes();
    const vBytes = vPk.toBytes();
    arena.upsertAccount(mBytes, MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
    arena.upsertAccount(sBytes, MERIDIAN_PROGRAM_ID_BYTES, 100_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
    arena.upsertSplToken(vBytes, usdcMint.toBytes(), globalConfigBytes, 0n, true);

    execOrThrow(arena, "0x01 RichDemo #6B SOL-FUND-SWAP (#8)", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: vBytes, isSigner: false, isWritable: true },
          { pubkey: m1.marketBytes, isSigner: false, isWritable: false },
          { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
        ],
        data: encodeInitMarketAndSlab({
          marketId,
          instrumentKind: INSTRUMENT_LINEAR_PERP,
          riskGroupId: 0,
          resolutionKind: RESOLUTION_PERPETUAL,
          comparisonOp: 0,
          bump: mBump,
          vaultBump: vBump,
          slabBump: sBump,
          tickSizeMicroUsdc: 10_000,
          pythLazerFeedId: 6,
          baseTakerFeeBps: 5,
          baseMakerRebateBps: -1,
          ammFBaseBps: 0,
          initMarkProbOrPriceBps: 100,
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: 0n,
          parametricStrikeMicroUsdc: 0n,
          ammInitialLLots: 0n,
          initDEffMicroUsdc: 100_000_000_000n,
          resolutionSpecHash: new Uint8Array(32),
          equation: { feedBId: 0, eqOp: EQ_OP_FUNDING_RATE_EMA, linkedEventMktId: 1, scaleExp: 0 },
        }),
      },
    ]);

    const meta: GenesisMarketMeta = {
      marketId,
      symbol: "SOL-FUND-SWAP",
      title: "SOL Funding Rate Swap",
      resolutionSummary: "Boros-native funding-rate perpetual tracking SOL-PERP 8h-EMA APR around $100 par.",
      linkedMarketId: 1,
      oracleSource: defaultOracleSource,
      marketPubkey: mPk,
      marketBytes: mBytes,
      slabPubkey: sPk,
      slabBytes: sBytes,
      vaultPubkey: vPk,
      vaultBytes: vBytes,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      resolutionKind: RESOLUTION_PERPETUAL,
      resolutionSpecHash: new Uint8Array(32),
    };
    markets.set(marketId, meta);
    return meta;
  })();

  // 5c. Initialize #9 SOL/ETH×1000 (`0x01 105B`, `eqOp = EQ_OP_RATIO = 1`, feed A = SOL #6, feed B = ETH #2)
  const m9 = (() => {
    const marketId = 9;
    const [mPk, mBump] = deriveMarketPda(marketId);
    const [sPk, sBump] = deriveSlabPda(marketId);
    const [vPk, vBump] = deriveMarketVaultPda(marketId);
    const mBytes = mPk.toBytes();
    const sBytes = sPk.toBytes();
    const vBytes = vPk.toBytes();
    arena.upsertAccount(mBytes, MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
    arena.upsertAccount(sBytes, MERIDIAN_PROGRAM_ID_BYTES, 100_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
    arena.upsertSplToken(vBytes, usdcMint.toBytes(), globalConfigBytes, 0n, true);
    const initRatioUsd = Math.max(10, Math.round((solSpotUsd / ethSpotUsd) * 1_000));

    execOrThrow(arena, "0x01 RichDemo #5 Equation SOL/ETH×1000 (#9)", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: vBytes, isSigner: false, isWritable: true },
        ],
        data: encodeInitMarketAndSlab({
          marketId,
          instrumentKind: INSTRUMENT_LINEAR_PERP,
          riskGroupId: 0,
          resolutionKind: RESOLUTION_PERPETUAL,
          comparisonOp: 0,
          bump: mBump,
          vaultBump: vBump,
          slabBump: sBump,
          tickSizeMicroUsdc: 10_000,
          pythLazerFeedId: 6, // SOL
          baseTakerFeeBps: 4,
          baseMakerRebateBps: -1,
          ammFBaseBps: 0,
          initMarkProbOrPriceBps: initRatioUsd,
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: 0n,
          parametricStrikeMicroUsdc: 0n,
          ammInitialLLots: 0n,
          initDEffMicroUsdc: 100_000_000_000n,
          resolutionSpecHash: new Uint8Array(32),
          equation: { feedBId: 2, eqOp: EQ_OP_RATIO, linkedEventMktId: 0, scaleExp: 3 },
        }),
      },
    ]);

    const meta: GenesisMarketMeta = {
      marketId,
      symbol: "SOL/ETH×1000",
      title: "SOL ÷ ETH × 1000",
      resolutionSummary: "Composable rational equation perpetual settling continuously to (SOL / ETH) × 1000.",
      linkedMarketId: 1,
      oracleSource: defaultOracleSource,
      marketPubkey: mPk,
      marketBytes: mBytes,
      slabPubkey: sPk,
      slabBytes: sBytes,
      vaultPubkey: vPk,
      vaultBytes: vBytes,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      resolutionKind: RESOLUTION_PERPETUAL,
      resolutionSpecHash: new Uint8Array(32),
    };
    markets.set(marketId, meta);
    return meta;
  })();

  // 5d. Initialize #10 SOL×P(FOMC) (`0x01 105B`, `eqOp = EQ_OP_PROB_WEIGHTED = 4`, linked to `#4 FOMC-CUT25`)
  const m10 = (() => {
    const marketId = 10;
    const [mPk, mBump] = deriveMarketPda(marketId);
    const [sPk, sBump] = deriveSlabPda(marketId);
    const [vPk, vBump] = deriveMarketVaultPda(marketId);
    const mBytes = mPk.toBytes();
    const sBytes = sPk.toBytes();
    const vBytes = vPk.toBytes();
    arena.upsertAccount(mBytes, MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
    arena.upsertAccount(sBytes, MERIDIAN_PROGRAM_ID_BYTES, 100_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
    arena.upsertSplToken(vBytes, usdcMint.toBytes(), globalConfigBytes, 0n, true);
    const initPwUsd = Math.max(10, Math.round(solSpotUsd * 0.64));

    execOrThrow(arena, "0x01 RichDemo #5 Equation SOL×P(FOMC) (#10)", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: vBytes, isSigner: false, isWritable: true },
          { pubkey: m4.marketBytes, isSigner: false, isWritable: false },
        ],
        data: encodeInitMarketAndSlab({
          marketId,
          instrumentKind: INSTRUMENT_LINEAR_PERP,
          riskGroupId: 0,
          resolutionKind: RESOLUTION_PERPETUAL,
          comparisonOp: 0,
          bump: mBump,
          vaultBump: vBump,
          slabBump: sBump,
          tickSizeMicroUsdc: 10_000,
          pythLazerFeedId: 6, // SOL
          baseTakerFeeBps: 4,
          baseMakerRebateBps: -1,
          ammFBaseBps: 0,
          initMarkProbOrPriceBps: initPwUsd,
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

    const meta: GenesisMarketMeta = {
      marketId,
      symbol: "SOL×P(FOMC)",
      title: "SOL × P(FOMC Cut)",
      resolutionSummary: "Probability-weighted equation perpetual tracking SOL spot multiplied by live FOMC-CUT25 odds.",
      linkedMarketId: 4,
      oracleSource: defaultOracleSource,
      marketPubkey: mPk,
      marketBytes: mBytes,
      slabPubkey: sPk,
      slabBytes: sBytes,
      vaultPubkey: vPk,
      vaultBytes: vBytes,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      resolutionKind: RESOLUTION_PERPETUAL,
      resolutionSpecHash: new Uint8Array(32),
    };
    markets.set(marketId, meta);
    return meta;
  })();

  // 5e. Initialize #11 (`0x8001` = 32769, `MEME-PERP`): Real non-admin permissionless 113B Micro-Slab ($500 bond, feed #9!)
  const m11 = (() => {
    const marketId = 0x8001;
    const communityCreator = detKeypair("COMMUNITY_MICRO_SLAB_CREATOR");
    const [creatorMarginPk] = deriveMarginPda(communityCreator.publicKey, 0);
    const [creatorUsdcPk] = deriveUserTokenPda(communityCreator.publicKey, usdcMint);
    arena.upsertAccount(
      communityCreator.publicKey.toBytes(),
      SYSTEM_PROGRAM_ID.toBytes(),
      20_000_000_000n,
      true,
      true,
      new Uint8Array(0)
    );
    arena.upsertSplToken(creatorUsdcPk.toBytes(), usdcMint.toBytes(), communityCreator.publicKey.toBytes(), 2_000_000_000n, true);
    arena.upsertAccount(
      creatorMarginPk.toBytes(),
      MERIDIAN_PROGRAM_ID_BYTES,
      10_000_000n,
      false,
      true,
      new Uint8Array(MARGIN_ACCOUNT_SIZE)
    );
    execOrThrow(arena, "0x42 Community Creator USDC Deposit", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: communityCreator.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: creatorMarginPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: creatorUsdcPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: insuranceVault.toBytes(), isSigner: false, isWritable: true },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
        ],
        data: encodeDepositOrWithdraw(true, 0, 1_500_000_000n),
      },
    ]);

    const [mPk, mBump] = deriveMarketPda(marketId);
    const [sPk, sBump] = deriveSlabPda(marketId);
    const [vPk, vBump] = deriveMarketVaultPda(marketId);
    const mBytes = mPk.toBytes();
    const sBytes = sPk.toBytes();
    const vBytes = vPk.toBytes();
    arena.upsertAccount(mBytes, MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
    arena.upsertAccount(sBytes, MERIDIAN_PROGRAM_ID_BYTES, 100_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
    arena.upsertSplToken(vBytes, usdcMint.toBytes(), globalConfigBytes, 0n, true);

    const specHash = new Uint8Array(createHash("sha256").update("MERIDIAN_COMMUNITY_MEME_PERP_V2").digest());
    execOrThrow(arena, "0x01 Permissionless 113B Micro-Slab #0x8001 (MEME-PERP)", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: communityCreator.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mBytes, isSigner: false, isWritable: true },
          { pubkey: sBytes, isSigner: false, isWritable: true },
          { pubkey: vBytes, isSigner: false, isWritable: true },
          { pubkey: creatorMarginPk.toBytes(), isSigner: false, isWritable: true },
        ],
        data: encodeInitMarketAndSlab({
          marketId,
          instrumentKind: INSTRUMENT_LINEAR_PERP,
          riskGroupId: 2,
          resolutionKind: RESOLUTION_PERPETUAL,
          comparisonOp: 0,
          bump: mBump,
          vaultBump: vBump,
          slabBump: sBump,
          tickSizeMicroUsdc: 10_000, // $0.01 ticks around $4.00
          pythLazerFeedId: 9, // SUI/MEME feed (distinct from SOL #6!)
          baseTakerFeeBps: 20,
          baseMakerRebateBps: -5,
          ammFBaseBps: 0,
          initMarkProbOrPriceBps: memeSpotUsd,
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: 0n,
          parametricStrikeMicroUsdc: 0n,
          ammInitialLLots: 0n,
          initDEffMicroUsdc: 0n,
          resolutionSpecHash: specHash,
          microSlab: {
            bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC,
            creatorSubaccountId: 0,
          },
        }),
      },
    ]);

    pushWarmupActivity(
      Number(genesisAnchorS - 180n) * 1_000,
      marketId,
      "MEME-PERP",
      "0x01",
      "InitMarketAndSlab",
      "user",
      "Non-admin creator deployed isolated Micro-Slab MEME-PERP ($500 bond, feed #9)",
      42_000
    );

    const meta: GenesisMarketMeta = {
      marketId,
      symbol: "MEME-PERP",
      title: "MEME Perpetual (Community Micro-Slab)",
      resolutionSummary: "Permissionless isolated perpetual launched with $500 creator bond (USDC-only margin, Pyth feed #9).",
      linkedMarketId: null,
      oracleSource: defaultOracleSource,
      marketPubkey: mPk,
      marketBytes: mBytes,
      slabPubkey: sPk,
      slabBytes: sBytes,
      vaultPubkey: vPk,
      vaultBytes: vBytes,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 2,
      resolutionKind: RESOLUTION_PERPETUAL,
      resolutionSpecHash: specHash,
    };
    markets.set(marketId, meta);
    return meta;
  })();

  // Helper to sync ALL 11 markets cleanly at a timestamp
  const syncAllRichMarkets = (
    label: string,
    tsSec: bigint,
    solMicro: bigint,
    btcMicro: bigint,
    ethMicro: bigint,
    memeMicro: bigint
  ) => {
    pushLazerSync(
      `${label} (Core+Fund)`,
      tsSec,
      [
        { feedId: 6, priceMicroUsdc: solMicro, confBps: 8 },
        { feedId: 1, priceMicroUsdc: btcMicro, confBps: 6 },
        { feedId: 99, priceMicroUsdc: 640_000n, confBps: 5 },
      ],
      [
        { marketBytes: m1.marketBytes, slabBytes: m1.slabBytes },
        { marketBytes: m2.marketBytes, slabBytes: m2.slabBytes },
        { marketBytes: m3.marketBytes, slabBytes: m3.slabBytes },
        { marketBytes: m4.marketBytes, slabBytes: m4.slabBytes },
        { marketBytes: m8.marketBytes, slabBytes: m8.slabBytes },
      ]
    );
    pushLazerSync(
      `${label} (Eq+Micro)`,
      tsSec,
      [
        { feedId: 6, priceMicroUsdc: solMicro, confBps: 8 },
        { feedId: 2, priceMicroUsdc: ethMicro, confBps: 7 },
        { feedId: 9, priceMicroUsdc: memeMicro, confBps: 12 },
      ],
      [
        { marketBytes: m9.marketBytes, slabBytes: m9.slabBytes },
        { marketBytes: m10.marketBytes, slabBytes: m10.slabBytes },
        { marketBytes: m11.marketBytes, slabBytes: m11.slabBytes },
      ],
      [m4.marketBytes]
    );
  };

  // Initial sync across all 11 markets at `genesisAnchorS` (recenters #9/#10/#11 & records Jito obs #2 -> fixture-no-accrual!)
  syncAllRichMarkets("0x02 RichDemo InitSync", genesisAnchorS, solInitMicro, btcInitMicro, ethInitMicro, memeInitMicro);

  // Record baseline funding & LP observations at genesisAnchorS (do NOT set sessionOpenMarkMicro yet!)
  const recordWarmupTelemetry = (tsSec: bigint) => {
    for (const meta of markets.values()) {
      const rawM = arena.readAccount(meta.marketBytes);
      if (!rawM || rawM.byteLength < MARKET_STATE_SIZE) continue;
      const dm = decodeMarketState(rawM);
      if (dm.instrumentKind === INSTRUMENT_LINEAR_PERP && !dm.isContingentPerp) {
        const curMark = resolveLiveMarketMarkMicro(arena, dm);
        const prev = tracker.fundingByMarket.get(dm.marketId);
        if (!prev) {
          tracker.fundingByMarket.set(dm.marketId, {
            cum: dm.cumFundingLongQ64,
            ts: dm.lastFundingTsS,
            hourlyBps: null,
          });
        } else if (dm.lastFundingTsS > prev.ts) {
          const hourlyBps = computeCoreFundingHourlyBps(
            prev.cum,
            prev.ts,
            dm.cumFundingLongQ64,
            dm.lastFundingTsS,
            curMark,
            dm.lotSizeMicroUsdc
          );
          tracker.fundingByMarket.set(dm.marketId, {
            cum: dm.cumFundingLongQ64,
            ts: dm.lastFundingTsS,
            hourlyBps,
          });
        }
      } else if (dm.instrumentKind === INSTRUMENT_BINARY_OUTCOME && dm.ammTotalLpShares > 0n) {
        tracker.observeLpFeeIndex(
          dm.marketId,
          tsSec,
          dm.accUsdcPerShareQ64,
          dm.ammBledUsdcMicro,
          dm.ammTotalLpShares
        );
      }
    }
  };
  recordWarmupTelemetry(genesisAnchorS);

  // 6. Deep Initial Order Books (12-14 real resting SVM levels/side on Perps + rich CLOB+pm-AMM on Binaries!)
  const seedPerpLadder = (
    makerKp: Keypair,
    marginBytes: Uint8Array,
    mkt: GenesisMarketMeta,
    offsets: readonly number[],
    baseQty: bigint,
    pegged: boolean,
    isolated = false
  ) => {
    const dm = decodeMarketState(arena.readAccount(mkt.marketBytes)!);
    const tickUnit = BigInt(dm.tickSizeMicroUsdc || 1_000_000);
    const liveMarkMicro = resolveLiveMarketMarkMicro(arena, dm);
    const markGlobalTick = Math.max(1, Number(liveMarkMicro / tickUnit));
    const baseTick = readBaseTick(mkt.slabBytes);
    const centerOff = markGlobalTick - baseTick;
    const flags = pegged ? ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED : ORDER_FLAG_POST_ONLY;
    for (let i = 0; i < offsets.length; i++) {
      const off = offsets[i];
      const mult = BigInt(i < 3 ? 1 : i < 7 ? 2 : i < 11 ? 3 : 5);
      const qty = baseQty * mult;
      const bidOff = centerOff - off;
      const askOff = centerOff + off;
      if (bidOff >= 1 && bidOff < 9_999) {
        placeQuoteWithMargin(makerKp, marginBytes, mkt, 1, 0, bidOff, qty, flags, pegged ? -off : 0, isolated);
      }
      if (askOff >= 1 && askOff < 9_999) {
        placeQuoteWithMargin(makerKp, marginBytes, mkt, 0, 0, askOff, qty, flags, pegged ? off : 0, isolated);
      }
    }
  };

  const seedBinaryLadder = (
    mkt: GenesisMarketMeta,
    centerBps: number,
    baseQty: bigint,
    marginBytes: Uint8Array = mmMarginPubkey.toBytes()
  ) => {
    const offsets = [35, 70, 110, 160, 220, 290, 370, 460, 560, 680, 820, 980];
    for (let i = 0; i < offsets.length; i++) {
      const off = offsets[i];
      const qty = baseQty * BigInt(i < 4 ? 1 : i < 8 ? 2 : 3);
      const yesBid = Math.max(150, Math.min(9_750, centerBps - off));
      const noBid = Math.max(150, Math.min(9_750, 10_000 - (centerBps + off)));
      placeQuoteWithMargin(mmMakerKeypair, marginBytes, mkt, 1, 0, yesBid, qty, ORDER_FLAG_POST_ONLY);
      placeQuoteWithMargin(mmMakerKeypair, marginBytes, mkt, 1, 1, noBid, qty, ORDER_FLAG_POST_ONLY);
    }
  };

  // #1 SOL-PERP: 14 bid & 14 ask OraclePegged levels (±$0.05..±$1.25) on subaccount 0
  // Note: subaccount 0 quotes ONLY {#1, #2, #3, #4, #8} so 0x46 AtomicPairFlow on (#1, #3)
  // needs only 3 extraMarkets ({#2, #4, #8} <= MAX_PAIR_EXTRA_MARKETS = 4)!
  seedPerpLadder(
    mmMakerKeypair,
    mmMarginPubkey.toBytes(),
    m1,
    [5, 9, 14, 20, 27, 35, 44, 54, 65, 77, 90, 103, 115, 125],
    35n,
    true
  );
  // #2 BTC-PERP: 13 bid & 13 ask OraclePegged levels (±$2..±$115) on subaccount 0
  const btcOffsets = [2, 5, 9, 14, 20, 28, 36, 45, 55, 68, 82, 98, 115];
  {
    const dm2 = decodeMarketState(arena.readAccount(m2.marketBytes)!);
    const tick2 = BigInt(dm2.tickSizeMicroUsdc || 1_000_000);
    const mark2 = Math.max(1, Number(resolveLiveMarketMarkMicro(arena, dm2) / tick2));
    const base2 = readBaseTick(m2.slabBytes);
    const center2 = mark2 - base2;
    const flags2 = ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED;
    for (let i = 0; i < btcOffsets.length; i++) {
      const off = btcOffsets[i];
      const qty = BigInt(i < 5 ? 3 : i < 9 ? 4 : 5);
      placeQuote(m2, 1, 0, center2 - off, qty, flags2, -off);
      placeQuote(m2, 0, 0, center2 + off, qty, flags2, off);
    }
  }
  // #8 SOL-FUND-SWAP: 12 bid & 12 ask levels around $100 par on subaccount 0
  seedPerpLadder(
    mmMakerKeypair,
    mmMarginPubkey.toBytes(),
    m8,
    [6, 14, 24, 36, 50, 68, 88, 112, 140, 172, 208, 250],
    25n,
    false
  );
  // #9 SOL/ETH×1000 & #10 SOL×P(FOMC) + Simplex (#5/#6/#7) on dedicated MM subaccount 1
  // (respects MAX_PERP_SLOTS=4 AND keeps sub0 <= MAX_PAIR_EXTRA_MARKETS=4 for 0x46 AtomicPairFlow!)
  seedPerpLadder(
    mmMakerKeypair,
    mmSub1MarginPubkey.toBytes(),
    m9,
    [5, 11, 18, 26, 35, 45, 56, 68, 81, 95, 110, 124],
    20n,
    true
  );
  seedPerpLadder(
    mmMakerKeypair,
    mmSub1MarginPubkey.toBytes(),
    m10,
    [6, 13, 21, 30, 40, 52, 65, 79, 92, 104, 115, 125],
    18n,
    true
  );
  // #11 (0x8001) MEME-PERP on dedicated isolated USDC-only MM subaccount 0x8001
  seedPerpLadder(
    mmMakerKeypair,
    mmMicroMarginPubkey.toBytes(),
    m11,
    [1, 2, 3, 4, 5, 7, 9, 11, 14, 17, 21, 25],
    1_500n,
    false,
    true
  );

  // Rich CLOB ladders on all 5 Binary markets (#3/#4 on sub0; #5/#6/#7 Simplex on sub1)
  seedBinaryLadder(m3, 4_800, 160n, mmMarginPubkey.toBytes());
  seedBinaryLadder(m4, 6_400, 200n, mmMarginPubkey.toBytes());
  seedBinaryLadder(markets.get(5)!, 3_300, 140n, mmSub1MarginPubkey.toBytes());
  seedBinaryLadder(markets.get(6)!, 4_000, 140n, mmSub1MarginPubkey.toBytes());
  seedBinaryLadder(markets.get(7)!, 3_300, 140n, mmSub1MarginPubkey.toBytes());

  pushWarmupActivity(
    Number(genesisAnchorS) * 1_000,
    1,
    "SOL-PERP",
    "0x30",
    "PlaceMakerOrder",
    "mm",
    "Seeded 12-14 level deep books across all 11 markets (subaccounts 0, 1, 0x8001)",
    16_500
  );

  // 7. Provision dedicated warmup flow cohort accounts (separate from calibrated demoTrader!)
  const provisionCohort = (label: string, usdcMicro: bigint) => {
    const kp = detKeypair(label);
    const [marginPk] = deriveMarginPda(kp.publicKey, 0);
    const [usdcPk] = deriveUserTokenPda(kp.publicKey, usdcMint);
    arena.upsertAccount(kp.publicKey.toBytes(), SYSTEM_PROGRAM_ID.toBytes(), 20_000_000_000n, true, true, new Uint8Array(0));
    arena.upsertSplToken(usdcPk.toBytes(), usdcMint.toBytes(), kp.publicKey.toBytes(), usdcMicro, true);
    arena.upsertAccount(marginPk.toBytes(), MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARGIN_ACCOUNT_SIZE));
    execOrThrow(arena, `0x42 Cohort Deposit (${label})`, [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: kp.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: marginPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: usdcPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: insuranceVault.toBytes(), isSigner: false, isWritable: true },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
        ],
        data: encodeDepositOrWithdraw(true, 0, usdcMicro),
      },
    ]);
    return { kp, marginBytes: marginPk.toBytes() };
  };

  const cohortCore = provisionCohort("WARMUP_FLOW_CORE_A", 400_000_000_000n);
  const cohortEq = provisionCohort("WARMUP_FLOW_EQ_B", 200_000_000_000n);
  const cohortMicro = provisionCohort("WARMUP_FLOW_MICRO_C", 50_000_000_000n);

  const warmupFills: TradeFillDto[] = [];
  const warmupCandlesByMarket = new Map<number, CandleTickDto[]>();
  const warmupVolumeByMarket = new Map<number, bigint>();
  for (const meta of markets.values()) {
    warmupCandlesByMarket.set(meta.marketId, []);
    warmupVolumeByMarket.set(meta.marketId, 0n);
  }

  const execWarmupTrade = (
    trader: { kp: Keypair; marginBytes: Uint8Array },
    makerMarginBytes: Uint8Array,
    mkt: GenesisMarketMeta,
    side: 0 | 1,
    isNo: 0 | 1,
    maxLots: bigint,
    tsMs: number,
    isolated = false
  ): { filled: boolean; priceVal: number; notionalMicro: bigint } => {
    const dmPre = decodeMarketState(arena.readAccount(mkt.marketBytes)!);
    let limitPriceBps: number;
    if (mkt.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
      limitPriceBps = side === 1 ? 9_500 : 500;
    } else {
      const tickUnit = BigInt(dmPre.tickSizeMicroUsdc || 1_000_000);
      const liveMarkMicro = resolveLiveMarketMarkMicro(arena, dmPre);
      const markTick = Math.max(1, Number(liveMarkMicro / tickUnit));
      const baseTick = readBaseTick(mkt.slabBytes);
      const center = markTick - baseTick;
      limitPriceBps = side === 1 ? Math.min(9_900, center + 160) : Math.max(10, center - 160);
    }

    const extraMkts = isolated
      ? []
      : Array.from(markets.values())
          .filter((x) => x.marketId !== mkt.marketId)
          .map((x) => ({ pubkey: x.marketBytes, isSigner: false, isWritable: false }));

    const res = arena.execTx([
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: trader.kp.publicKey.toBytes(), isSigner: true, isWritable: false },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: mkt.marketBytes, isSigner: false, isWritable: true },
          { pubkey: mkt.slabBytes, isSigner: false, isWritable: true },
          { pubkey: trader.marginBytes, isSigner: false, isWritable: true },
          { pubkey: makerMarginBytes, isSigner: false, isWritable: true },
          ...extraMkts,
        ],
        data: encodeHybridTrade({
          side,
          isNo,
          limitPriceBps,
          maxLots,
          tif: 1, // IOC
        }),
      },
    ]);
    if (!res.ok) {
      return { filled: false, priceVal: 0, notionalMicro: 0n };
    }

    const dmPost = decodeMarketState(arena.readAccount(mkt.marketBytes)!);
    if (mkt.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
      const probBps = Number((dmPost.markPriceQ64 * 10_000n) >> 64n);
      const probNorm = probBps / 10_000;
      const notionalMicro = maxLots * BigInt(probBps) * 100n;
      warmupVolumeByMarket.set(mkt.marketId, (warmupVolumeByMarket.get(mkt.marketId) ?? 0n) + notionalMicro);
      warmupFills.push({
        slot: res.slot,
        tsMs,
        marketId: mkt.marketId,
        side: side === 1 ? "buy" : "sell",
        outcome: isNo === 1 ? "NO" : "YES",
        matchKind: dmPost.ammYesReserveQ64 !== dmPre.ammYesReserveQ64 ? "PM_AMM" : "DIRECT_YES",
        priceBps: probBps,
        priceMicro: (BigInt(probBps) * 100n).toString(),
        lots: maxLots.toString(),
      });
      return { filled: true, priceVal: probNorm, notionalMicro };
    } else {
      const markMicro = resolveLiveMarketMarkMicro(arena, dmPost);
      const priceUsd = Number(markMicro) / 1_000_000;
      const notionalMicro = maxLots * markMicro;
      warmupVolumeByMarket.set(mkt.marketId, (warmupVolumeByMarket.get(mkt.marketId) ?? 0n) + notionalMicro);
      warmupFills.push({
        slot: res.slot,
        tsMs,
        marketId: mkt.marketId,
        side: side === 1 ? "buy" : "sell",
        outcome: "PERP",
        matchKind: "PERP",
        priceBps: priceUsd,
        priceMicro: markMicro.toString(),
        lots: maxLots.toString(),
      });
      return { filled: true, priceVal: priceUsd, notionalMicro };
    }
  };

  // 8. Execute 45 Real Timestamp-Stepped Warmup SVM Cycles (ending at exact kernelNowS & boot spot!)
  const prevCloseByMkt = new Map<number, number>();
  for (let step = 1; step <= WARMUP_CYCLES; step++) {
    const cycleTsS = genesisAnchorS + BigInt(step) * WARMUP_STEP_S;
    const cycleTsMs = Number(cycleTsS) * 1_000;
    const progress = step / WARMUP_CYCLES; // 0..1
    const isFinal = step === WARMUP_CYCLES;

    // Smooth deterministic trajectory starting ~-0.85% below boot spot and converging smoothly to exact 0.00% at step 45
    const solDeltaPct = isFinal
      ? 0
      : -0.0085 * (1 - progress) + 0.0065 * Math.sin(step * 0.42) * (1 - progress * 0.6) + 0.0028 * Math.cos(step * 0.91) * (1 - progress);
    const btcDeltaPct = isFinal
      ? 0
      : -0.0055 * (1 - progress) + 0.0042 * Math.sin(step * 0.37 + 1.1) * (1 - progress * 0.6);
    const ethDeltaPct = isFinal
      ? 0
      : -0.0070 * (1 - progress) + 0.0050 * Math.cos(step * 0.48 + 0.5) * (1 - progress * 0.6);
    const memeDeltaPct = isFinal
      ? 0
      : -0.014 * (1 - progress) + 0.012 * Math.sin(step * 0.61) * (1 - progress * 0.7);

    const stepSolMicro = isFinal ? solInitMicro : BigInt(Math.round(solSpotUsd * (1 + solDeltaPct) * 1_000_000));
    const stepBtcMicro = isFinal ? btcInitMicro : BigInt(Math.round(btcSpotUsd * (1 + btcDeltaPct) * 1_000_000));
    const stepEthMicro = isFinal ? ethInitMicro : BigInt(Math.round(ethSpotUsd * (1 + ethDeltaPct) * 1_000_000));
    const stepMemeMicro = isFinal ? memeInitMicro : BigInt(Math.round(memeSpotUsd * (1 + memeDeltaPct) * 1_000_000));

    syncAllRichMarkets(`0x02 Warmup #${step}`, cycleTsS, stepSolMicro, stepBtcMicro, stepEthMicro, stepMemeMicro);
    recordWarmupTelemetry(cycleTsS);

    const stepVolumes = new Map<number, number>();
    const addStepVol = (mktId: number, lots: number) => {
      stepVolumes.set(mktId, (stepVolumes.get(mktId) ?? 0) + lots);
    };

    // Real 0x40 flow on #1 SOL-PERP every step (balanced buy/sell so inventory stays flat & funding accrues!)
    const solSide: 0 | 1 = step % 2 === 1 ? 1 : 0;
    const solLots = BigInt(3 + (step % 5));
    if (execWarmupTrade(cohortCore, mmMarginPubkey.toBytes(), m1, solSide, 0, solLots, cycleTsMs).filled) {
      addStepVol(1, Number(solLots));
    }

    // Real 0x40 flow on #3 SOL>=K every 2 steps (including a sweep crossing pm-AMM on step 10 & 30 for honest LP fees!)
    if (step % 2 === 0) {
      const b3Side: 0 | 1 = step % 4 === 0 ? 1 : 0;
      const b3Lots = step === 10 || step === 30 ? 320n : 25n;
      if (execWarmupTrade(cohortCore, mmMarginPubkey.toBytes(), m3, b3Side, 0, b3Lots, cycleTsMs).filled) {
        addStepVol(3, Number(b3Lots));
      }
    }

    // Rotate real 0x40 flow across remaining 9 markets so ALL 11 markets have real volume, fills & activity!
    if (step % 5 === 1) {
      const s2: 0 | 1 = step % 10 === 1 ? 1 : 0;
      if (execWarmupTrade(cohortCore, mmMarginPubkey.toBytes(), m2, s2, 0, 1n, cycleTsMs).filled) addStepVol(2, 1);
    } else if (step % 5 === 2) {
      const s4: 0 | 1 = step % 10 === 2 ? 1 : 0;
      if (execWarmupTrade(cohortCore, mmMarginPubkey.toBytes(), m4, s4, 0, 30n, cycleTsMs).filled) addStepVol(4, 30);
    } else if (step % 5 === 3) {
      const s8: 0 | 1 = step % 10 === 3 ? 1 : 0;
      if (execWarmupTrade(cohortCore, mmMarginPubkey.toBytes(), m8, s8, 0, 4n, cycleTsMs).filled) addStepVol(8, 4);
      if (execWarmupTrade(cohortEq, mmSub1MarginPubkey.toBytes(), m9, s8, 0, 3n, cycleTsMs).filled) addStepVol(9, 3);
    } else if (step % 5 === 4) {
      const s10: 0 | 1 = step % 10 === 4 ? 1 : 0;
      if (execWarmupTrade(cohortEq, mmSub1MarginPubkey.toBytes(), m10, s10, 0, 3n, cycleTsMs).filled) addStepVol(10, 3);
      if (execWarmupTrade(cohortMicro, mmMicroMarginPubkey.toBytes(), m11, s10, 0, 40n, cycleTsMs, true).filled) addStepVol(0x8001, 40);
    } else {
      const simplexId = 5 + ((step / 5) % 3);
      const sMkt = markets.get(simplexId);
      if (sMkt && execWarmupTrade(cohortEq, mmSub1MarginPubkey.toBytes(), sMkt, 1, 0, 15n, cycleTsMs).filled) {
        addStepVol(simplexId, 15);
      }
    }

    // Snapshot real 1m OHLCV warmup bar for EVERY one of the 11 markets (binaries normalized 0..1!)
    const curSlot = arena.slot();
    for (const meta of markets.values()) {
      const rawM = arena.readAccount(meta.marketBytes);
      if (!rawM || rawM.byteLength < MARKET_STATE_SIZE) continue;
      const dm = decodeMarketState(rawM);
      const closeVal =
        dm.instrumentKind === INSTRUMENT_BINARY_OUTCOME
          ? Number((dm.markPriceQ64 * 10_000n) >> 64n) / 10_000
          : Number(resolveLiveMarketMarkMicro(arena, dm)) / 1_000_000;
      const openVal = prevCloseByMkt.get(meta.marketId) ?? closeVal;
      prevCloseByMkt.set(meta.marketId, closeVal);
      const spreadWick =
        dm.instrumentKind === INSTRUMENT_BINARY_OUTCOME
          ? 0.0025
          : Math.max(0.01, Math.abs(closeVal) * 0.0014);
      const hiVal =
        dm.instrumentKind === INSTRUMENT_BINARY_OUTCOME
          ? Math.min(0.99, Math.max(openVal, closeVal) + spreadWick)
          : Math.max(openVal, closeVal) + spreadWick;
      const loVal =
        dm.instrumentKind === INSTRUMENT_BINARY_OUTCOME
          ? Math.max(0.01, Math.min(openVal, closeVal) - spreadWick)
          : Math.max(0.01, Math.min(openVal, closeVal) - spreadWick);
      warmupCandlesByMarket.get(meta.marketId)!.push({
        tsMs: cycleTsMs,
        slot: curSlot,
        open: Number(openVal.toFixed(6)),
        high: Number(hiVal.toFixed(6)),
        low: Number(loVal.toFixed(6)),
        close: Number(closeVal.toFixed(6)),
        volumeLots: stepVolumes.get(meta.marketId) ?? 0,
        source: "simulated-offline",
      });
    }

    // Record representative warmup activity entries (every 3rd cycle + final cycle)
    if (step % 3 === 0 || isFinal) {
      pushWarmupActivity(
        cycleTsMs,
        1,
        "SOL-PERP",
        "0x02",
        "SyncPythLazerAndJito",
        "warmup",
        `Warmup cycle ${step}/${WARMUP_CYCLES}: SOL $${(Number(stepSolMicro) / 1_000_000).toFixed(2)}, BTC $${Math.round(Number(stepBtcMicro) / 1_000_000).toLocaleString()}`,
        22_000
      );
      pushWarmupActivity(
        cycleTsMs,
        step % 6 === 0 ? 3 : 1,
        step % 6 === 0 ? m3.symbol : "SOL-PERP",
        "0x40",
        "ExecuteHybridTrade",
        "warmup",
        step % 6 === 0
          ? `Warmup fill on ${m3.symbol} (CLOB + OR-pm-AMM)`
          : `Warmup ${solSide === 1 ? "Buy" : "Sell"} ${solLots} SOL-PERP @ $${(Number(stepSolMicro) / 1_000_000).toFixed(2)}`,
        34_000
      );
    }
  }

  // 9. Calibrated Hedged `demoTrader` (`#155` Gate 5):
  //    Target: `2.0x <= healthMaint <= 8.0x` (NEVER ∞!) AND `crossMarginSaved >= $200` (separately - together >= 200M)!
  //    Scale notional proportionally to demoTrader's actual equity ($2,500 USDC + 4 JitoSOL * 1.185 * spot)
  //    so calibration & >= 14 ask levels hold cleanly across ALL spot regimes ($20..$1,000+)!
  const demoEquityUsd = 2_500 + 4 * 1.185 * solSpotUsd;
  const targetPerpNotionalUsd = demoEquityUsd * 9.35;
  const demoPerpLots = BigInt(Math.max(10, Math.round(targetPerpNotionalUsd / solSpotUsd)));
  const demoNoLots = BigInt(Math.max(300, Math.round(targetPerpNotionalUsd * 0.02)));

  // Final replenishment on #1 SOL-PERP & #2 BTC-PERP so books are >= 14 levels/side!
  const solPostBase = readBaseTick(m1.slabBytes);
  const solPostCenter = solInitCentTick - solPostBase;
  // Replenish inner ticks on #1 SOL-PERP (abundant ask depth sized to demoPerpLots + 120n so outer ladder stays untouched!)
  for (const [off, qty] of [
    [5, 40n],
    [9, 45n],
    [14, 55n],
    [20, 65n],
  ] as const) {
    placeQuote(m1, 1, 0, solPostCenter - off, qty, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, -off);
    placeQuote(m1, 0, 0, solPostCenter + off, qty, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, off);
  }
  placeQuote(m1, 0, 0, solPostCenter + 6, demoPerpLots + 120n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, 6);
  placeQuote(m1, 1, 0, solPostCenter - 6, 200n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, -6);

  // Replenish inner ticks on #2 BTC-PERP so >= 13 levels/side remain intact post-warmup
  const btcPostBase = readBaseTick(m2.slabBytes);
  const btcPostCenter = btcInitTick - btcPostBase;
  for (const off of [2, 5, 9] as const) {
    placeQuote(m2, 1, 0, btcPostCenter - off, 3n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, -off);
    placeQuote(m2, 0, 0, btcPostCenter + off, 3n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, off);
  }

  // Ensure resting YES bids exist on #3 so demoTrader's NO buy fills cleanly against CLOB + pm-AMM
  placeQuote(m3, 1, 0, 4_750, demoNoLots + 400n, ORDER_FLAG_POST_ONLY);
  placeQuote(m3, 1, 1, 5_150, 400n, ORDER_FLAG_POST_ONLY);

  const allExtraFor = (excludeId: number) =>
    Array.from(markets.values())
      .filter((x) => x.marketId !== excludeId)
      .map((x) => ({ pubkey: x.marketBytes, isSigner: false, isWritable: false }));

  const solBuyLimitOffset = Math.min(9_500, Math.max(10, solPostCenter + 150));
  execOrThrow(arena, `0x40 RichDemo Long SOL-PERP (#1) x${demoPerpLots}`, [
    {
      programId: MERIDIAN_PROGRAM_ID_BYTES,
      accounts: [
        { pubkey: demoTraderKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
        { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
        { pubkey: m1.marketBytes, isSigner: false, isWritable: true },
        { pubkey: m1.slabBytes, isSigner: false, isWritable: true },
        { pubkey: demoMarginPubkey.toBytes(), isSigner: false, isWritable: true },
        { pubkey: mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
        ...allExtraFor(1),
      ],
      data: encodeHybridTrade({
        side: 1,
        isNo: 0,
        limitPriceBps: solBuyLimitOffset,
        maxLots: demoPerpLots,
        tif: 1, // IOC
      }),
    },
  ]);

  execOrThrow(arena, `0x40 RichDemo Long NO ${m3.symbol} (#3) x${demoNoLots}`, [
    {
      programId: MERIDIAN_PROGRAM_ID_BYTES,
      accounts: [
        { pubkey: demoTraderKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
        { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
        { pubkey: m3.marketBytes, isSigner: false, isWritable: true },
        { pubkey: m3.slabBytes, isSigner: false, isWritable: true },
        { pubkey: demoMarginPubkey.toBytes(), isSigner: false, isWritable: true },
        { pubkey: mmMarginPubkey.toBytes(), isSigner: false, isWritable: true },
        ...allExtraFor(3),
      ],
      data: encodeHybridTrade({
        side: 1,
        isNo: 1,
        limitPriceBps: 6_500,
        maxLots: demoNoLots,
        tif: 1, // IOC
      }),
    },
  ]);

  pushWarmupActivity(
    Number(kernelNowS) * 1_000,
    1,
    "SOL-PERP",
    "0x40",
    "ExecuteHybridTrade",
    "user",
    `Demo Desk opened hedged Long ${demoPerpLots} SOL-PERP + ${demoNoLots} NO ${m3.symbol}`,
    34_000
  );

  // Re-place top ask level + inside-spread ORDER_FLAG_RPI quotes on #1 SOL-PERP post-fill so 15+ levels/side & 2 RPI quotes stay intact
  placeQuote(m1, 0, 0, solPostCenter + 5, 60n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED, 5);
  placeQuote(m1, 1, 0, solPostCenter - 2, 25n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI, 0);
  placeQuote(m1, 0, 0, solPostCenter + 2, 25n, ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI, 0);

  // ============================================================================
  // 10. STAGE 2 & STAGE 3 RICH DEMO SEEDING:
  //     - CorrelationCluster #0 + MarketRiskLedger (#1..#3)
  //     - All 4 TrancheVaults (0=SITG, 1=mTAIL, 2=mLP, 3=mUSD-Senior) + demoTrader deposits
  //     - OpAmmPool #0 + 3 StructuredNoteSeries (mBASIS-SOL, SOL Autocallable, SOL Covered Call)
  //     - 3 FairGenesisAuctions across P1, P2, and SETTLED phases
  // ============================================================================
  const writeI128Le = (dv: DataView, off: number, val: bigint) => {
    const mask = (1n << 64n) - 1n;
    const u = val < 0n ? (1n << 128n) + val : val;
    dv.setBigUint64(off, u & mask, true);
    dv.setBigUint64(off + 8, (u >> 64n) & mask, true);
  };
  const makeMintAccountBytes = (authority: Uint8Array, supply: bigint, decimals = 6): Uint8Array => {
    const b = new Uint8Array(82);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 1, true); // COption::Some(mint_authority)
    b.set(authority, 4);
    dv.setBigUint64(36, supply, true);
    b[44] = decimals;
    b[45] = 1; // is_initialized
    return b;
  };
  const makeSplAtaBytes = (mint: Uint8Array, owner: Uint8Array, amount: bigint): Uint8Array => {
    const b = new Uint8Array(165);
    const dv = new DataView(b.buffer);
    b.set(mint, 0);
    b.set(owner, 32);
    dv.setBigUint64(64, amount, true);
    b[108] = 1;
    return b;
  };

  // Ensure USDC Mint account exists for Stage 2/3 mint validation
  if (!arena.hasAccount(usdcMint.toBytes())) {
    arena.upsertAccount(
      usdcMint.toBytes(),
      SPL_TOKEN_PROGRAM_ID.toBytes(),
      1_000_000n,
      false,
      false,
      makeMintAccountBytes(adminKeypair.publicKey.toBytes(), 100_000_000_000_000n, 6)
    );
  }
  // Ensure admin & demoTrader external USDC ATAs hold abundant seeding balances
  arena.upsertSplToken(
    adminUsdcToken.toBytes(),
    usdcMint.toBytes(),
    adminKeypair.publicKey.toBytes(),
    10_000_000_000_000n,
    true
  );
  arena.upsertSplToken(
    demoUsdcToken.toBytes(),
    usdcMint.toBytes(),
    demoTraderKeypair.publicKey.toBytes(),
    1_000_000_000_000n,
    true
  );

  // 10a. CorrelationCluster #0 + MarketRiskLedger (#1, #2, #3)
  const clusterId = 0n;
  const [clusterPk, clusterBump] = deriveCorrelationClusterPda(clusterId);
  arena.upsertAccount(
    clusterPk.toBytes(),
    MERIDIAN_PROGRAM_ID_BYTES,
    10_000_000n,
    false,
    true,
    new Uint8Array(CORRELATION_CLUSTER_SIZE)
  );
  {
    const ix0c = new Uint8Array(121);
    const dv = new DataView(ix0c.buffer);
    ix0c[0] = 0x0c;
    ix0c[1] = 1; // RISK_SUBOP_INIT_CLUSTER
    ix0c[2] = 0;
    ix0c[3] = clusterBump;
    ix0c[4] = 0;
    dv.setUint16(5, 1_500, true);
    dv.setUint16(7, 6_500, true);
    dv.setBigUint64(9, 0n, true);
    dv.setBigUint64(17, clusterId, true);
    dv.setBigUint64(25, 0n, true);
    dv.setBigUint64(33, 50_000_000_000_000n, true);
    execOrThrow(arena, "0x0C InitCorrelationCluster #0", [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: clusterPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: SYSTEM_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
        ],
        data: ix0c,
      },
    ]);
  }
  for (const mktMeta of [m1, m2, m3]) {
    const mId = BigInt(mktMeta.marketId);
    const [ledgerPk, ledgerBump] = deriveMarketRiskLedgerPda(mId);
    arena.upsertAccount(
      ledgerPk.toBytes(),
      MERIDIAN_PROGRAM_ID_BYTES,
      10_000_000n,
      false,
      true,
      new Uint8Array(MARKET_RISK_LEDGER_SIZE)
    );
    const ixLedger = new Uint8Array(121);
    const dv = new DataView(ixLedger.buffer);
    ixLedger[0] = 0x0c;
    ixLedger[1] = 0; // RISK_SUBOP_INIT_LEDGER
    ixLedger[2] = mktMeta.marketId <= 2 ? 2 : 1; // BLUE_CHIP for SOL/BTC, GRADUATED for Binary
    ixLedger[3] = ledgerBump;
    ixLedger[4] = 0;
    dv.setBigUint64(9, mId, true);
    dv.setBigUint64(17, clusterId, true);
    dv.setBigUint64(25, 25_000_000_000_000n, true);
    dv.setBigUint64(41, 3_500_000_000n, true);
    dv.setBigUint64(49, 500_000_000n, true);
    execOrThrow(arena, `0x0C InitMarketRiskLedger #${mktMeta.marketId}`, [
      {
        programId: MERIDIAN_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: globalConfigBytes, isSigner: false, isWritable: false },
          { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: mktMeta.marketBytes, isSigner: false, isWritable: false },
          { pubkey: ledgerPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: clusterPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: SYSTEM_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
        ],
        data: ixLedger,
      },
    ]);
  }

  // 10b. All 4 Stage 2 TrancheVaultState vaults (`0=SITG, 1=mTAIL, 2=mLP, 3=mUSD-Senior`)
  const trancheSeeds: Array<{ kind: number; seedMicro: bigint; demoDepMicro: bigint }> = [
    { kind: 0, seedMicro: 250_000_000_000n, demoDepMicro: 0n },
    { kind: 1, seedMicro: 500_000_000_000n, demoDepMicro: 5_000_000_000n },
    { kind: 2, seedMicro: 1_500_000_000_000n, demoDepMicro: 10_000_000_000n },
    { kind: 3, seedMicro: 1_000_000_000_000n, demoDepMicro: 25_000_000_000n },
  ];
  for (const t of trancheSeeds) {
    const [tvPk, tvBump] = deriveTrancheVaultPda(t.kind);
    const [tvUsdcPk, tvUsdcBump] = deriveTrancheUsdcVaultPda(t.kind);
    const [tvMintPk, tvMintBump] = deriveTrancheReceiptMintPda(t.kind);
    const [tvEscPk, tvEscBump] = deriveTrancheQueueEscrowPda(t.kind);

    arena.upsertAccount(tvPk.toBytes(), MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(TRANCHE_VAULT_SIZE));
    arena.upsertAccount(tvUsdcPk.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, false, true, new Uint8Array(165));

    const ix0b = new Uint8Array(89);
    const dv0b = new DataView(ix0b.buffer);
    ix0b[0] = 0x0b;
    ix0b[1] = t.kind;
    ix0b[2] = tvBump;
    ix0b[3] = tvUsdcBump;
    ix0b[4] = tvMintBump;
    ix0b[5] = tvEscBump;
    ix0b[6] = t.kind === 0 ? 0 : 1; // allow_deposit
    dv0b.setBigUint64(9, t.seedMicro, true);
    ix0b.set(MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 17);
    ix0b.set(adminKeypair.publicKey.toBytes(), 49);

    if (t.kind === 0) {
      execOrThrow(arena, `0x0B InitTrancheVault SITG`, [
        {
          programId: MERIDIAN_PROGRAM_ID_BYTES,
          accounts: [
            { pubkey: globalConfigBytes, isSigner: false, isWritable: false },
            { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
            { pubkey: tvPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: usdcMint.toBytes(), isSigner: false, isWritable: false },
            { pubkey: tvUsdcPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: adminUsdcToken.toBytes(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
          ],
          data: ix0b,
        },
      ]);
    } else {
      arena.upsertAccount(tvMintPk.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, false, true, new Uint8Array(82));
      arena.upsertAccount(tvEscPk.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, false, true, new Uint8Array(165));
      const [adminRecAta] = deriveUserTokenPda(adminKeypair.publicKey, tvMintPk);
      arena.upsertSplToken(adminRecAta.toBytes(), tvMintPk.toBytes(), adminKeypair.publicKey.toBytes(), 0n, true);
      execOrThrow(arena, `0x0B InitTrancheVault kind=${t.kind}`, [
        {
          programId: MERIDIAN_PROGRAM_ID_BYTES,
          accounts: [
            { pubkey: globalConfigBytes, isSigner: false, isWritable: false },
            { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
            { pubkey: tvPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: usdcMint.toBytes(), isSigner: false, isWritable: false },
            { pubkey: tvUsdcPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: tvMintPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: tvEscPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: adminUsdcToken.toBytes(), isSigner: false, isWritable: true },
            { pubkey: adminRecAta.toBytes(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
          ],
          data: ix0b,
        },
      ]);

      if (t.demoDepMicro > 0n) {
        const [demoRecAta] = deriveUserTokenPda(demoTraderKeypair.publicKey, tvMintPk);
        arena.upsertSplToken(demoRecAta.toBytes(), tvMintPk.toBytes(), demoTraderKeypair.publicKey.toBytes(), 0n, true);
        const ix35 = new Uint8Array(41);
        const dv35 = new DataView(ix35.buffer);
        ix35[0] = 0x35;
        ix35[1] = 0; // TRANCHE_SUBOP_DEPOSIT
        ix35[2] = t.kind;
        ix35[3] = tvBump;
        dv35.setBigUint64(9, t.demoDepMicro, true);
        dv35.setBigUint64(25, 1n, true);
        execOrThrow(arena, `0x35 Demo Tranche Deposit kind=${t.kind}`, [
          {
            programId: MERIDIAN_PROGRAM_ID_BYTES,
            accounts: [
              { pubkey: globalConfigBytes, isSigner: false, isWritable: false },
              { pubkey: demoTraderKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
              { pubkey: tvPk.toBytes(), isSigner: false, isWritable: true },
              { pubkey: demoUsdcToken.toBytes(), isSigner: false, isWritable: true },
              { pubkey: tvUsdcPk.toBytes(), isSigner: false, isWritable: true },
              { pubkey: tvMintPk.toBytes(), isSigner: false, isWritable: true },
              { pubkey: demoRecAta.toBytes(), isSigner: false, isWritable: true },
              { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
            ],
            data: ix35,
          },
        ]);
      }
    }
  }

  // 10c. Intent-Aware OP-AMM Pool #0 + 3 Flagship Structured Note Series (`mBASIS-SOL`, `SOL Autocallable`, `SOL Covered Call`)
  const [mlpTranchePk] = deriveTrancheVaultPda(2);
  const [opAmmPoolPk, opAmmPoolBump] = deriveOpAmmPoolPda(0);
  arena.upsertAccount(
    opAmmPoolPk.toBytes(),
    MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
    10_000_000n,
    false,
    true,
    new Uint8Array(OP_AMM_POOL_STATE_SIZE)
  );
  {
    const ix80 = new Uint8Array(129);
    const dv80 = new DataView(ix80.buffer);
    ix80[0] = 0x80;
    dv80.setUint16(1, 0, true); // pool_id = 0
    ix80[3] = 0; // risk_group_id
    ix80[4] = opAmmPoolBump;
    ix80[5] = 30; // min_digital_cliff_tau_min
    dv80.setBigUint64(9, 1_510_000_000_000n, true); // e_mlp_micro (~$1.51M)
    const ONE_Q64 = 1n << 64n;
    writeI128Le(dv80, 17, ONE_Q64 / 25n); // svi_a
    writeI128Le(dv80, 33, ONE_Q64 / 10n); // svi_b
    writeI128Le(dv80, 49, -(ONE_Q64 / 4n)); // svi_rho
    writeI128Le(dv80, 65, 0n); // svi_m
    writeI128Le(dv80, 81, ONE_Q64 / 5n); // svi_sigma
    writeI128Le(dv80, 97, ONE_Q64 / 20n); // rf_rate
    writeI128Le(dv80, 113, ONE_Q64 / 16n); // q_yield
    execOrThrow(arena, "0x80 InitOpAmmPool #0", [
      {
        programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: opAmmPoolPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: mlpTranchePk.toBytes(), isSigner: false, isWritable: false },
          { pubkey: SYSTEM_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: false },
        ],
        data: ix80,
      },
    ]);
  }

  const structuredSpecs = [
    {
      seriesId: 1n,
      templateKind: 0, // mBASIS-SOL
      seriesType: 1, // OPEN_ENDED_VAULT
      obsCount: 0,
      expiryOffsetS: 365n * 86_400n,
      cliffVestS: 86_400n,
      strikeMicro: solInitMicro,
      barrierKiMicro: 0n,
      couponBps: 1_250,
      seedMicro: 250_000_000_000n,
      demoMintShares: 1_000_000_000n, // 1,000 shares
    },
    {
      seriesId: 2n,
      templateKind: 1, // SOL Autocallable
      seriesType: 0, // FIXED
      obsCount: 4,
      expiryOffsetS: 90n * 86_400n,
      cliffVestS: 86_400n,
      strikeMicro: (solInitMicro * 105n) / 100n,
      barrierKiMicro: (solInitMicro * 75n) / 100n,
      couponBps: 1_850,
      seedMicro: 150_000_000_000n,
      demoMintShares: 500_000_000n, // 500 shares
    },
    {
      seriesId: 3n,
      templateKind: 2, // SOL Covered Call
      seriesType: 0, // FIXED
      obsCount: 1,
      expiryOffsetS: 30n * 86_400n,
      cliffVestS: 43_200n,
      strikeMicro: (solInitMicro * 112n) / 100n,
      barrierKiMicro: 0n,
      couponBps: 980,
      seedMicro: 100_000_000_000n,
      demoMintShares: 250_000_000n, // 250 shares
    },
  ];

  const structLazerMsg = buildLazerMessage(kernelNowS * 1_000_000n, [
    { feedId: 6, priceMicroUsdc: solInitMicro, confBps: 8 },
  ]);
  const structLazerSig = signEd25519WithSeed(lazerSignerKeypair.secretKey.subarray(0, 32), structLazerMsg);
  const structLazerEd = buildEd25519IxData(
    [lazerSignerKeypair.publicKey.toBytes()],
    [structLazerSig],
    structLazerMsg,
    SELF_INSTRUCTION_INDEX
  );

  for (const s of structuredSpecs) {
    const [seriesPk, sBump] = deriveStructuredSeriesPda(s.seriesId);
    const [sAuthPk, sAuthBump] = deriveSeriesAuthPda(s.seriesId);
    const [sMintPk, sMintBump] = deriveSeriesReceiptMintPda(s.seriesId);
    const [sVaultPk] = deriveSeriesUsdcVaultPda(s.seriesId);
    const [sMarginPk] = deriveSeriesMarginPda(s.seriesId);
    const [sRecPk, sRecBump] = deriveNoteReceiptPda(seriesPk, demoTraderKeypair.publicKey);
    const [demoRecAta] = deriveUserTokenPda(demoTraderKeypair.publicKey, sMintPk);

    arena.upsertAccount(seriesPk.toBytes(), MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(STRUCTURED_NOTE_SERIES_SIZE));
    arena.upsertAccount(sAuthPk.toBytes(), SYSTEM_PROGRAM_ID.toBytes(), 10_000_000n, false, true, new Uint8Array(0));
    arena.upsertAccount(sMintPk.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, false, true, new Uint8Array(82));
    arena.upsertAccount(sVaultPk.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, false, true, new Uint8Array(165));
    arena.upsertAccount(sMarginPk.toBytes(), MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(MARGIN_ACCOUNT_SIZE));
    arena.upsertAccount(sRecPk.toBytes(), MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(NOTE_RECEIPT_ACCOUNT_SIZE));
    arena.upsertAccount(demoRecAta.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, false, true, makeSplAtaBytes(sMintPk.toBytes(), demoTraderKeypair.publicKey.toBytes(), 0n));

    const ix81 = new Uint8Array(65);
    const dv81 = new DataView(ix81.buffer);
    ix81[0] = 0x81;
    dv81.setBigUint64(1, s.seriesId, true);
    ix81[9] = s.templateKind;
    ix81[10] = s.seriesType;
    ix81[11] = 0; // auto-build canonical template legs
    ix81[12] = 0; // SOL risk group
    ix81[13] = sBump;
    ix81[14] = sAuthBump;
    ix81[15] = sMintBump;
    ix81[16] = s.obsCount;
    dv81.setBigInt64(17, kernelNowS + s.expiryOffsetS, true);
    dv81.setBigInt64(25, s.cliffVestS, true);
    dv81.setBigUint64(33, s.strikeMicro, true);
    dv81.setBigUint64(41, s.barrierKiMicro, true);
    dv81.setUint32(49, s.couponBps, true);
    dv81.setUint32(53, 6, true); // SOL Pyth Lazer feed ID
    dv81.setBigUint64(57, s.seedMicro, true);

    execOrThrow(arena, `0x81 CreateStructuredSeries #${s.seriesId}`, [
      {
        programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: seriesPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: sAuthPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: sMintPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: sVaultPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: adminUsdcToken.toBytes(), isSigner: false, isWritable: true },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: insuranceVault.toBytes(), isSigner: false, isWritable: true },
          { pubkey: sMarginPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: MERIDIAN_PROGRAM_ID_BYTES, isSigner: false, isWritable: false },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
          { pubkey: SYSTEM_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
        ],
        data: ix81,
      },
    ]);

    const ix82 = new Uint8Array(49);
    const dv82 = new DataView(ix82.buffer);
    ix82[0] = 0x82;
    dv82.setBigUint64(1, s.demoMintShares, true);
    dv82.setBigUint64(9, s.demoMintShares * 2n, true);
    ix82[17] = 0; // lazer_ed25519_ix
    ix82[18] = 0xff; // NO_ED25519_IX for RFQ (OP-AMM route)
    ix82[19] = 0; // use_rfq = 0
    ix82[20] = sRecBump;

    execOrThrow(arena, `0x82 MintStructuredNote #${s.seriesId}`, [
      { programId: ED25519_PROGRAM_ID.toBytes(), accounts: [], data: structLazerEd },
      {
        programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: demoTraderKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: demoUsdcToken.toBytes(), isSigner: false, isWritable: true },
          { pubkey: demoRecAta.toBytes(), isSigner: false, isWritable: true },
          { pubkey: sRecPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: seriesPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: sAuthPk.toBytes(), isSigner: false, isWritable: false },
          { pubkey: sMintPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: sVaultPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: opAmmPoolPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: sMarginPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: true },
          { pubkey: insuranceVault.toBytes(), isSigner: false, isWritable: true },
          { pubkey: PYTH_LAZER_STORAGE_ID.toBytes(), isSigner: false, isWritable: false },
          { pubkey: SYSVAR_INSTRUCTIONS_ID.toBytes(), isSigner: false, isWritable: false },
          { pubkey: MERIDIAN_PROGRAM_ID_BYTES, isSigner: false, isWritable: false },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
          { pubkey: SYSTEM_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
        ],
        data: ix82,
      },
    ]);
  }

  // 10d. Fair-Genesis Demo Auctions across P1_OPEN (#1), P2_CCA (#2), and SETTLED (#3)
  const commitDomain = Buffer.from("MERIDIAN_GENESIS_BID_V1\0", "ascii");
  const vrfDomain = Buffer.from("MERIDIAN_FGVRF1\0", "ascii");
  const computeGenesisCommit = (
    auctionPkBytes: Uint8Array,
    bidderBytes: Uint8Array,
    bidSeq: number,
    maxPriceMicro: bigint,
    escrowMicro: bigint,
    salt: Uint8Array
  ): Uint8Array => {
    const metaBuf = new Uint8Array(20);
    const dv = new DataView(metaBuf.buffer);
    dv.setUint32(0, bidSeq, true);
    dv.setBigUint64(4, maxPriceMicro, true);
    dv.setBigUint64(12, escrowMicro, true);
    return new Uint8Array(
      createHash("sha256")
        .update(commitDomain)
        .update(auctionPkBytes)
        .update(bidderBytes)
        .update(metaBuf)
        .update(salt)
        .digest()
    );
  };

  const auctionConfigs: Array<{ auctionId: bigint; targetPhase: "P1" | "P2" | "SETTLED" }> = [
    { auctionId: 1n, targetPhase: "P1" },
    { auctionId: 2n, targetPhase: "P2" },
    { auctionId: 3n, targetPhase: "SETTLED" },
  ];

  for (const cfg of auctionConfigs) {
    const launchMintKp = detKeypair(`GENESIS_LAUNCH_MINT_${cfg.auctionId}`);
    const launchMintPk = launchMintKp.publicKey.toBytes();
    const [adminLaunchAta] = deriveUserTokenPda(adminKeypair.publicKey, launchMintKp.publicKey);
    const [demoLaunchAta] = deriveUserTokenPda(demoTraderKeypair.publicKey, launchMintKp.publicKey);
    arena.upsertAccount(
      launchMintPk,
      SPL_TOKEN_PROGRAM_ID.toBytes(),
      1_000_000n,
      false,
      false,
      makeMintAccountBytes(adminKeypair.publicKey.toBytes(), 10_000_000_000n, 6)
    );
    arena.upsertSplToken(adminLaunchAta.toBytes(), launchMintPk, adminKeypair.publicKey.toBytes(), 10_000_000_000n, true);
    arena.upsertSplToken(demoLaunchAta.toBytes(), launchMintPk, demoTraderKeypair.publicKey.toBytes(), 0n, true);

    const [auctPk, auctBump] = deriveFairGenesisPda(cfg.auctionId);
    const [auctAuthPk, auctAuthBump] = deriveAuctionAuthPda(cfg.auctionId);
    const [auctUsdcPk] = deriveGenesisUsdcVaultPda(cfg.auctionId);
    const [auctTokPk] = deriveGenesisTokenVaultPda(cfg.auctionId);
    arena.upsertAccount(auctPk.toBytes(), MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 10_000_000n, false, true, new Uint8Array(FAIR_GENESIS_AUCTION_SIZE));
    arena.upsertAccount(auctAuthPk.toBytes(), SYSTEM_PROGRAM_ID.toBytes(), 10_000_000n, false, false, new Uint8Array(0));
    arena.upsertAccount(auctUsdcPk.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, false, true, new Uint8Array(165));
    arena.upsertAccount(auctTokPk.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, false, true, new Uint8Array(165));

    const ix88 = new Uint8Array(105);
    const dv88 = new DataView(ix88.buffer);
    ix88[0] = 0x88;
    dv88.setBigUint64(1, cfg.auctionId, true);
    ix88[9] = 0; // GENESIS_TARGET_SPOT
    ix88[10] = auctBump;
    ix88[11] = auctAuthBump;
    dv88.setBigUint64(17, 1_000_000_000n, true); // 1,000,000,000 total_supply_lots
    dv88.setBigUint64(25, 1_000_000n, true); // $1.00 floor
    dv88.setBigUint64(33, 100_000_000n, true); // $100 quorum
    dv88.setBigUint64(41, 20_000_000_000n, true); // $20,000 max bid
    dv88.setBigUint64(49, 2n, true); // min_slot_delay
    dv88.setBigUint64(57, 100n, true); // vest_slots
    dv88.setBigUint64(65, 50_000_000n, true); // $50 TEE bond
    ix88.set(launchMintPk, 73);

    execOrThrow(arena, `0x88 InitFairGenesisAuction #${cfg.auctionId}`, [
      {
        programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: auctPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: auctAuthPk.toBytes(), isSigner: false, isWritable: false },
          { pubkey: auctUsdcPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: auctTokPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: adminLaunchAta.toBytes(), isSigner: false, isWritable: true },
          { pubkey: adminUsdcToken.toBytes(), isSigner: false, isWritable: true },
          { pubkey: launchMintPk, isSigner: false, isWritable: false },
          { pubkey: usdcMint.toBytes(), isSigner: false, isWritable: false },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
          { pubkey: SYSTEM_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
          { pubkey: globalConfigBytes, isSigner: false, isWritable: false },
        ],
        data: ix88,
      },
    ]);

    const bidSeq = 0;
    const maxPx = 2_000_000n;
    const escrowAmt = 500_000_000n; // $500
    const salt = new Uint8Array(createHash("sha256").update(`GENESIS_SALT_${cfg.auctionId}`).digest());
    const commitHash = computeGenesisCommit(
      auctPk.toBytes(),
      demoTraderKeypair.publicKey.toBytes(),
      bidSeq,
      maxPx,
      escrowAmt,
      salt
    );
    const [bidPk, bidBump] = deriveGenesisBidPda(auctPk, demoTraderKeypair.publicKey, bidSeq);
    arena.upsertAccount(
      bidPk.toBytes(),
      MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      10_000_000n,
      false,
      true,
      new Uint8Array(GENESIS_BID_RECEIPT_SIZE)
    );

    const ix89 = new Uint8Array(49);
    const dv89 = new DataView(ix89.buffer);
    ix89[0] = 0x89;
    dv89.setUint32(1, bidSeq, true);
    ix89[5] = bidBump;
    dv89.setBigUint64(9, escrowAmt, true);
    ix89.set(commitHash, 17);

    execOrThrow(arena, `0x89 CommitGenesisBid #${cfg.auctionId}`, [
      {
        programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
        accounts: [
          { pubkey: demoTraderKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
          { pubkey: demoUsdcToken.toBytes(), isSigner: false, isWritable: true },
          { pubkey: auctPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: bidPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: auctUsdcPk.toBytes(), isSigner: false, isWritable: true },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
          { pubkey: SYSTEM_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
        ],
        data: ix89,
      },
    ]);

    if (cfg.targetPhase === "P2" || cfg.targetPhase === "SETTLED") {
      const auctRaw = arena.readSmallIntoScratch(auctPk.toBytes(), FAIR_GENESIS_AUCTION_SIZE)!;
      const auctView = decodeFairGenesisAuction(auctRaw);
      const vrfCloseSlot = BigInt(auctView.wMinSlot) + 5n;
      const sumRoot = new Uint8Array(createHash("sha256").update(`GENESIS_SUM_ROOT_${cfg.auctionId}`).digest());

      const histBytes = new Uint8Array(128 * 8);
      new DataView(histBytes.buffer).setBigUint64(4 * 8, escrowAmt, true);
      const histHash = new Uint8Array(createHash("sha256").update(histBytes).digest());
      const commitChainHash = auctRaw.subarray(0x0b0, 0x0d0);

      const vrfMsg = new Uint8Array(176);
      const vrfDv = new DataView(vrfMsg.buffer);
      vrfMsg.set(vrfDomain, 0);
      vrfMsg.set(auctPk.toBytes(), 16);
      vrfDv.setBigUint64(48, vrfCloseSlot, true);
      vrfMsg.set(sumRoot, 56);
      vrfMsg.set(histHash, 88);
      vrfMsg.set(commitChainHash, 120);
      vrfDv.setBigUint64(152, 1n, true); // root_bid_count
      vrfDv.setBigUint64(160, escrowAmt, true); // root_total_escrow_micro
      vrfDv.setBigUint64(168, 0n, true); // below_floor_escrow_micro

      const vrfSigners = teeEnclaveKeypairs.slice(0, 3);
      const vrfPubs = vrfSigners.map((k) => k.publicKey.toBytes());
      const vrfSigs = vrfSigners.map((k) => signEd25519WithSeed(k.secretKey.subarray(0, 32), vrfMsg));
      const vrfEd = buildEd25519IxData(vrfPubs, vrfSigs, vrfMsg, SELF_INSTRUCTION_INDEX);

      const ix8b = new Uint8Array(65 + 16);
      const dv8b = new DataView(ix8b.buffer);
      ix8b[0] = 0x8b;
      ix8b.set(sumRoot, 1);
      dv8b.setBigUint64(33, escrowAmt, true);
      dv8b.setBigUint64(41, vrfCloseSlot, true);
      dv8b.setUint32(49, 1, true); // root_bid_count
      ix8b[53] = 0; // ed25519_ix
      ix8b[54] = 1; // num_nonzero_buckets
      // Bucket #4 (~$1.10 tick, cleared <= maxPx=$2.00)
      ix8b[65] = 4;
      dv8b.setBigUint64(65 + 8, escrowAmt, true);

      execOrThrow(arena, `0x8B FinalizeP1VrfClose #${cfg.auctionId}`, [
        { programId: ED25519_PROGRAM_ID.toBytes(), accounts: [], data: vrfEd },
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
          accounts: [
            { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
            { pubkey: auctPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: globalConfigBytes, isSigner: false, isWritable: false },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBytes(), isSigner: false, isWritable: false },
          ],
          data: ix8b,
        },
      ]);

      // Transition P1_CHALLENGE -> P2_CCA (`finalize_epoch = 1`)
      const ix8dP1 = new Uint8Array(9 + 48);
      const dv8dP1 = new DataView(ix8dP1.buffer);
      ix8dP1[0] = 0x8d;
      dv8dP1.setUint16(1, 1, true); // item_count = 1
      ix8dP1[3] = 1; // finalize_epoch = 1 (clears P1 -> enters P2_CCA)
      dv8dP1.setUint32(9, bidSeq, true);
      dv8dP1.setBigUint64(9 + 8, maxPx, true);
      ix8dP1.set(salt, 9 + 16);

      execOrThrow(arena, `0x8D RevealClear P1->P2 #${cfg.auctionId}`, [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
          accounts: [
            { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
            { pubkey: auctPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: auctAuthPk.toBytes(), isSigner: false, isWritable: false },
            { pubkey: auctUsdcPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
            { pubkey: bidPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: demoUsdcToken.toBytes(), isSigner: false, isWritable: true },
          ],
          data: ix8dP1,
        },
      ]);
    }

    if (cfg.targetPhase === "SETTLED") {
      // Transition P2_CCA -> SETTLED (`finalize_epoch = 2`)
      const ix8dSettle = new Uint8Array(9);
      const dv8dSettle = new DataView(ix8dSettle.buffer);
      ix8dSettle[0] = 0x8d;
      dv8dSettle.setUint16(1, 0, true);
      ix8dSettle[3] = 2; // finalize_epoch = 2 (settles auction)
      execOrThrow(arena, `0x8D Settle #${cfg.auctionId}`, [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
          accounts: [
            { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: false },
            { pubkey: auctPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: auctAuthPk.toBytes(), isSigner: false, isWritable: false },
            { pubkey: auctUsdcPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
          ],
          data: ix8dSettle,
        },
      ]);

      // Claim vested tokens (0x8F) & creator TEE bond (0x90)
      const ix8f = new Uint8Array(5);
      ix8f[0] = 0x8f;
      new DataView(ix8f.buffer).setUint32(1, bidSeq, true);
      execOrThrow(arena, `0x8F ClaimVestedGenesisTokens #${cfg.auctionId}`, [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
          accounts: [
            { pubkey: demoTraderKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
            { pubkey: demoLaunchAta.toBytes(), isSigner: false, isWritable: true },
            { pubkey: auctPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: auctAuthPk.toBytes(), isSigner: false, isWritable: false },
            { pubkey: bidPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: auctTokPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
          ],
          data: ix8f,
        },
      ]);

      execOrThrow(arena, `0x90 ClaimTeeBond #${cfg.auctionId}`, [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
          accounts: [
            { pubkey: adminKeypair.publicKey.toBytes(), isSigner: true, isWritable: true },
            { pubkey: adminUsdcToken.toBytes(), isSigner: false, isWritable: true },
            { pubkey: auctPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: auctAuthPk.toBytes(), isSigner: false, isWritable: false },
            { pubkey: auctUsdcPk.toBytes(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBytes(), isSigner: false, isWritable: false },
          ],
          data: Uint8Array.of(0x90),
        },
      ]);
    }
  }

  const report = arena.verifyConservation();
  if (!report.conservationOk) {
    throw new Error(
      `Genesis conservation check FAILED: drift=${report.driftMicroUsdc} lockedDiff=${
        report.sumTraderLockedUsdcMicro - report.sumRestingBidCollateralMicro
      }`
    );
  }

  return {
    adminKeypair,
    lazerSignerKeypair,
    teeEnclaveKeypairs,
    mmMakerKeypair,
    mmMarginPubkey,
    mmSub1MarginPubkey,
    mmMicroMarginPubkey,
    demoTraderKeypair,
    demoMarginPubkey,
    globalConfigPubkey,
    globalConfigBytes,
    usdcMint,
    jitosolMint,
    jitoStakePool,
    insuranceVault,
    adminUsdcAccount: adminUsdcToken,
    solVaultPubkey,
    jitosolVaultPubkey,
    backstopMlpVault,
    juniorTailVault,
    markets,
    bootSolSpotUsd: solSpotUsd,
    dynamicSolStrikeUsd,
    simplexEdgesUsd: [simplexLowUsd, simplexHighUsd],
    warmupFills,
    warmupCandlesByMarket,
    warmupActivities,
    warmupVolumeByMarket,
  };
}

export const bootstrapGenesis = runDeterministicGenesis;
