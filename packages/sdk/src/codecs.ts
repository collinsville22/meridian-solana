/**
 * Zero-Borsh `DataView` account decoders, byte-offset constants, $O(1)$ hierarchical bitmap
 * `OrderbookSlab` L2 depth aggregator, SPAN-on-SVM portfolio evaluator, and hybrid sweep simulator.
 * 100% byte-for-byte parity with `crates/meridian-core/src/state.rs` & `crates/meridian-core/src/error.rs`.
 */

import {
  ONE_Q64,
  bpsToQ64,
  clampBigInt,
  divQ64Floor,
  maxBigInt,
  minBigInt,
  q64ToBpsFloor,
  readAlignedI128,
  saturatingSubU64,
} from "./q64.js";
import {
  ANOMALY_COOLDOWN_SEC,
  EQ_OP_FUNDING_RATE_EMA,
  EQ_OP_NONE,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_PRODUCT,
  EQ_OP_RATIO,
  EQ_OP_SPREAD,
  MAX_EQ_MARK_MICRO_USDC,
  MIN_IV_TAU_S,
  OR_DEFAULT_REBAL_FEE_BPS,
  OR_DEFAULT_SIGMA_BPS,
  OR_DEFAULT_SKEW_SLOPE_BPS,
  OR_MAX_SIGMA_BPS,
  OR_MAX_SKEW_PENALTY_BPS,
  OR_MIN_SIGMA_BPS,
  type JumpCvarStrike,
  type SpanGroupEvalDetail,
  type SpanOutcomeLeg,
  type SpanPerpLeg,
  ammEffectiveAskPriceQ64,
  ammEffectiveBidPriceQ64,
  ammTargetScoreForClobAskQ64,
  ammTargetScoreForClobBidQ64,
  computeAccountHealthBps,
  computeAsymmetricFeeBps,
  computeBinaryClobFees,
  computeDynamicFeeQ64,
  computeJumpCvarRadiusBps,
  computeLiveCollarDrift,
  computePerpFundingOwedMicro,
  effectiveStressRadiusBps,
  evalMarketEquationMicroUsdc,
  evaluateGroupSpanDetail,
  fundingParMicro,
  fundingUnit100PctMicro,
  outcomeTwoCornerLossMicro,
  previewPmAmmQuote,
  segmentBuyYesCapacityQ64,
  segmentScoreStepLotsQ64,
  segmentSellYesCapacityQ64,
  shiftedScoreZQ64,
  valueCollateralConservativeMicro,
} from "./math.js";
import {
  COMPARE_GREATER_OR_EQUAL,
  COMPARE_IN_RANGE,
  COMPARE_LESS_OR_EQUAL,
  COMPARE_STRICTLY_LESS,
  COMPACT_SLAB_SIZE,
  DISC_COMPACT_SLAB,
  DISC_GLOBAL_CONFIG,
  DISC_GOVERNANCE_TIMELOCK,
  DISC_HYPER_SIMPLEX_MARKET,
  DISC_HYPER_SIMPLEX_POSITION,
  DISC_LIQUIDITY_VAULT,
  DISC_LP_POSITION,
  DISC_MARGIN_ACCOUNT,
  DISC_MARKET_STATE,
  DISC_ORDERBOOK_SLAB,
  DISC_OPTION_SERIES,
  DISC_COLLATERAL_EXT,
  DISC_MARKET_RISK_LEDGER,
  DISC_CORRELATION_CLUSTER,
  DISC_TRANCHE_VAULT,
  DISC_WITHDRAW_TICKET,
  DISC_STRUCTURED_NOTE_SERIES,
  DISC_NOTE_RECEIPT_ACCOUNT,
  DISC_OP_AMM_POOL_STATE,
  DISC_SERIES_POOL_BINDING,
  DISC_FAIR_GENESIS_AUCTION,
  DISC_GENESIS_BID_RECEIPT,
  ESTIMATED_LP_POS_RENT_LAMPORTS,
  ESTIMATED_MARKET_RENT_LAMPORTS,
  FAIR_GENESIS_AUCTION_SIZE,
  GENESIS_BID_RECEIPT_SIZE,
  GENESIS_MAX_EPOCHS,
  GENESIS_NUM_BUCKETS,
  GENESIS_VRF_DOMAIN_PREFIX,
  GENESIS_VRF_PAYLOAD_SIZE,
  GLOBAL_BAM_FLAGS_MASK,
  GLOBAL_CONFIG_SIZE,
  GLOBAL_FLAG_FLOAT_DOLLAR_SCALE,
  GOVERNANCE_TIMELOCK_SIZE,
  HYPER_SIMPLEX_MARKET_SIZE,
  HYPER_SIMPLEX_POSITION_SIZE,
  LIQUIDITY_VAULT_SIZE,
  LP_POSITION_SIZE,
  MARGIN_ACTIVE_PLEDGE_BIT,
  MARGIN_ACCOUNT_SIZE,
  MARGIN_PLEDGE_VALUE_MASK,
  MARKET_RISK_LEDGER_SIZE,
  MARKET_STATE_SIZE,
  MICRO_EMERGENCY_VOID_DCR_GRACE_S,
  MICRO_EMERGENCY_VOID_PYTH_GRACE_S,
  MICRO_FLAG_EMERGENCY_VOIDED,
  MICRO_FUNDING_VOLUNTARY_LOCK_S,
  MICRO_MAX_STRIKE_MICRO_USDC,
  MICRO_MIN_BOND_BINARY_MICRO_USDC,
  MICRO_MIN_BOND_MICRO_USDC,
  MICRO_MIN_BOND_SIMPLEX_MICRO_USDC,
  COLLATERAL_EXT_SIZE,
  CORRELATION_CLUSTER_SIZE,
  NOTE_RECEIPT_ACCOUNT_SIZE,
  OPTION_SERIES_SIZE,
  OP_AMM_POOL_STATE_SIZE,
  ORDERBOOK_SLAB_SIZE,
  PYTH_FEED_BY_ID,
  PYTH_FEED_CATALOG,
  RECEIPT_POOL_FLAG_BOUND,
  RECEIPT_POOL_FLAG_CAP_TRACKED,
  RFQ_DOMAIN_PREFIX,
  SERIES_EARLY_EXIT_FEE_BPS_MASK,
  SERIES_FEE_FLAG_CAP_TRACKED,
  SERIES_FEE_FLAG_POOL_BOUND,
  SERIES_POOL_BINDING_SIZE,
  SIMPLEX_FLAG_EMERGENCY_VOID,
  SLAB_ALLOC_TX_COUNT,
  SLAB_REALLOC_STEP_BYTES,
  STRUCTURED_LEG_DESC_SIZE,
  STRUCTURED_NOTE_SERIES_SIZE,
  STRUCTURED_RFQ_QUOTE_MSG_SIZE,
  TRANCHE_FLAG_SENIOR_TBILL_MODE,
  TRANCHE_VAULT_SIZE,
  WITHDRAW_TICKET_SIZE,
  bytesToBase58,
  formatPythFeedLabel,
  getPythFeedById,
} from "./constants.js";

// ============================================================================
// PROTOCOL CONSTANTS & BITFLAGS (`crates/meridian-core/src/state.rs`)
// ============================================================================

export const INSTRUMENT_LINEAR_PERP = 0;
export const INSTRUMENT_BINARY_OUTCOME = 1;
export const INSTRUMENT_BARRIER_LOGIT = 2;

export const MARKET_STATUS_INIT = 0;
export const MARKET_STATUS_ACTIVE = 1;
export const MARKET_STATUS_REDUCE_ONLY = 2;
export const MARKET_STATUS_FROZEN_DISPUTE = 3;
export const MARKET_STATUS_RESOLVED = 4;

export const RESOLUTION_PERPETUAL = 0;
export const RESOLUTION_PARAMETRIC_PYTH = 1;
export const RESOLUTION_NON_PARAMETRIC_DCR = 2;

export const DCR_STATE_UNRESOLVED = 0;
export const DCR_STATE_FAST_TRACK_PENDING = 1;
export const DCR_STATE_CIRCUIT_BREAKER_FROZEN = 2;
export const DCR_STATE_FINALIZED = 3;

export {
  COMPARE_GREATER_OR_EQUAL,
  COMPARE_LESS_OR_EQUAL,
  COMPARE_IN_RANGE,
  COMPARE_STRICTLY_LESS,
  SIMPLEX_FLAG_EMERGENCY_VOID,
  MICRO_FLAG_EMERGENCY_VOIDED,
  MICRO_MIN_BOND_BINARY_MICRO_USDC,
  MICRO_MIN_BOND_SIMPLEX_MICRO_USDC,
  MICRO_MIN_BOND_MICRO_USDC,
  MICRO_MAX_STRIKE_MICRO_USDC,
  MICRO_FUNDING_VOLUNTARY_LOCK_S,
  MICRO_EMERGENCY_VOID_PYTH_GRACE_S,
  MICRO_EMERGENCY_VOID_DCR_GRACE_S,
  SLAB_REALLOC_STEP_BYTES,
  SLAB_ALLOC_TX_COUNT,
  ESTIMATED_MARKET_RENT_LAMPORTS,
  ESTIMATED_LP_POS_RENT_LAMPORTS,
  PYTH_FEED_CATALOG,
  PYTH_FEED_BY_ID,
  getPythFeedById,
  formatPythFeedLabel,
};

export const LEVERAGE_MODE_SPOT_1X = 0;
export const LEVERAGE_MODE_TRANCHED_COLLAR = 1;
export const LEVERAGE_MODE_BARRIER_LOGIT = 2;

export const VAULT_KIND_BACKSTOP_MLP = 0;
export const VAULT_KIND_JUNIOR_TAIL = 1;

export const SLAB_MAX_TICKS = 10_000;
export const SLAB_L2_WORDS = 157;
export const SLAB_L1_WORDS = 3;
export const SLAB_PERP_ACTIVE_WORDS = 156;
export const SLAB_MAX_ORDERS = 1_508;
export const SENTINEL_SLOT = 0xffff;

export const ORDER_FLAG_ACTIVE = 1 << 0;
export const ORDER_FLAG_IS_BID = 1 << 1;
export const ORDER_FLAG_SYNTHETIC_NO = 1 << 2;
export const ORDER_FLAG_POST_ONLY = 1 << 3;
export const ORDER_FLAG_ORACLE_PEGGED = 1 << 4;
export const ORDER_FLAG_TAIL_LIQ_STOP = 1 << 5;
export const ORDER_FLAG_EVICTED_ORPHAN = 1 << 6;
/** Invention #3A: Retail Price Improvement (`RPI`) resting order — invisible to `0x40`, matched only by TEE-VRF `0x41` */
export const ORDER_FLAG_RPI = 1 << 7;

/** Invention #1: `OR-pm-AMM` bitflags packed in `MarketState._reserved[35]` bits `0..8` */
export const OR_FLAG_ENABLED = 1 << 0;
export const OR_FLAG_ASYM_FEE_ENABLED = 1 << 1;
export const OR_FLAG_RV_EWMA_ENABLED = 1 << 2;
export const OR_FLAG_HARBERGER_RESERVED = 1 << 3;
export const OR_FLAG_ZERO_REBAL_FEE = 1 << 4;

/** Invention #2: `Simplex-pm-AMM` bitflags packed in `MarketState._reserved[39]` bits `40..48` */
export const SIMPLEX_FLAG_ACTIVE = 1 << 0;
export const SIMPLEX_FLAG_ENABLED = SIMPLEX_FLAG_ACTIVE;
export const SIMPLEX_FLAG_WINNER_LOCKED = 1 << 1;
export const SIMPLEX_WINNER_NONE = 0xff;

export {
  EQ_OP_NONE,
  EQ_OP_RATIO,
  EQ_OP_SPREAD,
  EQ_OP_PRODUCT,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_FUNDING_RATE_EMA,
};

/** Gate 5 Invention #7: Permissionless Isolated Micro-Slab bitflags (`SlabHeader._reserved[11]` bits `56..64` & `MarketState._pad_dcr`) */
export const MICRO_FLAG_ISOLATED = 1 << 0; // 0x01
export const MICRO_FLAG_GRADUATED = 1 << 1; // 0x02
export const MICRO_FLAG_BOND_SLASHED = 1 << 2; // 0x04
export const MICRO_FLAG_WIND_DOWN = 1 << 3; // 0x08
export const MICRO_FLAG_BOND_RECLAIMED = 1 << 4; // 0x10
export const MICRO_MODE_MIRROR_MASK =
  MICRO_FLAG_ISOLATED |
  MICRO_FLAG_GRADUATED |
  MICRO_FLAG_BOND_SLASHED |
  MICRO_FLAG_WIND_DOWN |
  MICRO_FLAG_BOND_RECLAIMED |
  MICRO_FLAG_EMERGENCY_VOIDED;

/** Gate 5 Invention #7: Economic & graduation constants (`crates/meridian-core/src/state.rs`). */
export const MICRO_CREATOR_FEE_SHARE_BPS = 2_000n;
export const MICRO_GRAD_MIN_CKPTS = 73;
export const MICRO_GRAD_MIN_REAL_FEES_MICRO = 2_500_000_000n;
export const MICRO_GRAD_MIN_DEPTH_KUSD = 50;
export const MICRO_GRAD_CKPT_MIN_DT_S = 3_600n;
export const MICRO_GRAD_CKPT_MAX_DT_S = 7_200n;
export const MICRO_GRAD_BOND_LOCK_S = 30n * 86_400n;
export const MICRO_MIN_MARKET_ID = 0x8000;
export const MICRO_MAX_MARK_STEP_BPS_PER_SEC = 500n;
export const MICRO_UNBACKED_U48_MASK = 0x0000_ffff_ffff_ffffn;

export const MAX_PERP_SLOTS = 4;
export const MAX_OUTCOME_SLOTS = 8;

export const PAUSE_FLAG_NEW_ORDERS = 1 << 0;
export const PAUSE_FLAG_WITHDRAWALS = 1 << 1;
export const PAUSE_FLAG_CANCEL_ONLY = 1 << 2;

export const TIF_GOOD_TIL_CANCELLED = 0;
export const TIF_IMMEDIATE_OR_CANCEL = 1;
export const TIF_FILL_OR_KILL = 2;
export const TIF_PARTIAL_ON_MISSING_MAKER = 3;

export const ASSET_USDC = 0;
export const ASSET_SOL = 1;
export const ASSET_JITOSOL = 2;

// Exact Slab Section Byte Offsets
export const SLAB_OFFSET_HEADER = 0x00000;
export const SLAB_OFFSET_BID_BITMAP = 0x000f0;
export const SLAB_OFFSET_ASK_BITMAP = 0x005f8;
export const SLAB_OFFSET_TICKS = 0x00b00;
export const SLAB_OFFSET_ORDERS = 0x14380;

// ============================================================================
// ERROR REGISTRY (`crates/meridian-core/src/error.rs`)
// ============================================================================

export const MERIDIAN_ERRORS: Readonly<Record<number, { name: string; description: string }>> = {
  6000: { name: "InvalidDiscriminator", description: "Account discriminator or type mismatch" },
  6001: { name: "DuplicateAccountAlias", description: "Duplicate mutable account aliasing detected" },
  6002: { name: "InsufficientMargin", description: "Insufficient collateral or SPAN margin health" },
  6003: { name: "OiCapExceeded", description: "Open interest exceeds 2.5x D_eff ceiling" },
  6004: { name: "AmmSolvencyInvariant", description: "pm-AMM F(x,y;L) solvency invariant violated" },
  6005: { name: "OracleStaleOrInvalid", description: "Pyth Lazer oracle feed stale, zero, or invalid" },
  6006: { name: "PostOnlyWouldCross", description: "Post-only maker order would cross resting book" },
  6007: { name: "CircuitBreakerFrozen", description: "DCR circuit breaker frozen pending adjudication" },
  6008: { name: "MissingMakerMarginAccount", description: "Crossing maker MarginAccount missing from accounts[5..K]" },
  6009: { name: "InvalidOpcode", description: "Unknown MERIDIAN instruction opcode" },
  6010: { name: "PayloadTooShort", description: "Instruction payload truncated" },
  6011: { name: "SlabFull", description: "OrderbookSlab 1,508 OrderSlot capacity exhausted" },
  6012: { name: "OrderNotFound", description: "Order slot inactive or client ID mismatch" },
  6013: { name: "UnauthorizedCaller", description: "Caller lacks authority or session delegation" },
  6014: { name: "MarketNotActive", description: "Market is not active for trading" },
  6015: { name: "MarketNotResolved", description: "Market is not yet resolved" },
  6016: { name: "MarketAlreadyResolved", description: "Market has already resolved" },
  6017: { name: "VaultVaRCapExceeded", description: "LiquidityVault 2%/3%/9% VaR or 80% utilization cap exceeded" },
  6018: { name: "AccountHealthy", description: "MarginAccount health is >= 1.00; liquidation rejected" },
  6019: { name: "InvalidEd25519Attestation", description: "Ed25519 precompile attestation or 0xFFFF check failed" },
  6020: { name: "InsufficientBond", description: "Insufficient USDC bond for DCR proposal or challenge" },
  6021: { name: "FastTrackNotUnlocked", description: "900s DCR fast-track window not elapsed or expired" },
  6022: { name: "PositionSlotsFull", description: "All 4 perp or 8 outcome position slots occupied" },
  6023: { name: "MathOverflow", description: "Checked fixed-point arithmetic overflow" },
  6024: { name: "InvalidTickRange", description: "Order price tick out of valid slab bounds" },
  6025: { name: "InvalidAccountSize", description: "Account buffer length mismatch" },
  6026: { name: "InvalidAlignment", description: "Account buffer pointer not 8-byte aligned" },
  6027: { name: "GlobalPaused", description: "Protocol global pause flag active" },
  6028: { name: "InsufficientVaultLiquidity", description: "Insufficient liquidity or FOK fill failure" },
  6029: { name: "InvalidLeverageParameters", description: "Invalid Tranched Collar or leverage parameters" },
  6030: { name: "MissingMarketState", description: "Active position or order market missing from accounts slice" },
  6031: { name: "InvalidOptionParameters", description: "Invalid Stage 2 option series parameters or SVI surface" },
  6032: { name: "OptionSeriesExpired", description: "Option series has already expired" },
  6033: { name: "OptionSeriesNotExpired", description: "Option series has not reached expiry yet" },
  6034: { name: "InvalidTrancheKind", description: "Invalid Stage 2 tranche vault kind" },
  6035: { name: "DepositsDisabled", description: "Tranche vault deposits are currently disabled" },
  6036: { name: "DepositBelowMinimum", description: "Deposit amount is below the minimum requirement" },
  6037: { name: "SlippageExceeded", description: "Trade or tranche operation exceeded slippage limit" },
  6038: { name: "WithdrawNoticeNotMatured", description: "Withdrawal notice cooldown window has not matured" },
  6039: { name: "WithdrawEpochCapExceeded", description: "Tranche epoch outflow cap exceeded" },
  6040: { name: "StaleWithdrawTicket", description: "Withdraw notice ticket belongs to a stale epoch or state" },
  6041: { name: "MissingCollateralExt", description: "Active MarginAccount CollateralExt or source state missing" },
  6042: { name: "CollateralMintMismatch", description: "CollateralExt receipt mint mismatch" },
  6043: { name: "CollateralPledgeActive", description: "Margin account still has an active CollateralExt pledge" },
  6044: { name: "InvalidCollateralSource", description: "Invalid CollateralExt source kind or backing account" },
  6045: { name: "SeniorCovenantBreached", description: "mUSD Senior-to-MLP lending covenant breached" },
  6046: { name: "ClusterOiCapExceeded", description: "Correlation cluster open interest cap exceeded" },
  6047: { name: "TicketAlreadySettled", description: "Withdraw notice ticket has already been settled or cancelled" },
};

export const STRUCTURED_ERRORS: Record<number, { name: string; description: string }> = {
  7000: { name: "InvalidDiscriminator", description: "Invalid meridian-structured account discriminator" },
  7001: { name: "InvalidAccountSize", description: "Invalid meridian-structured account byte length" },
  7002: { name: "InvalidAlignment", description: "Invalid meridian-structured account alignment" },
  7003: { name: "InvalidOpcode", description: "Invalid meridian-structured instruction opcode" },
  7004: { name: "PayloadTooShort", description: "meridian-structured instruction payload too short" },
  7005: { name: "UnauthorizedCaller", description: "Unauthorized meridian-structured caller or authority" },
  7006: { name: "DuplicateAccountAlias", description: "Duplicate writable or alias account in instruction" },
  7007: { name: "PoolPaused", description: "OP-AMM pool is paused" },
  7008: { name: "SeriesNotActive", description: "Structured note series is not active" },
  7009: { name: "SeriesAlreadySettled", description: "Structured note series is already settled" },
  7010: { name: "InvalidTemplateConfig", description: "Invalid structured note template configuration" },
  7011: { name: "InvalidLegCount", description: "Invalid structured note leg count (must be 1..=6)" },
  7012: { name: "DigitalCliffFreeze", description: "Digital cliff tau threshold prevents OP-AMM minting near barrier" },
  7013: { name: "SlippageExceeded", description: "Structured mint/redeem or swap exceeded slippage bound" },
  7014: { name: "MathOverflow", description: "Fixed-point or integer arithmetic overflow in meridian-structured" },
  7015: { name: "OptionsMathFailed", description: "Q64.64 options pricing math check failed" },
  7016: { name: "InvalidOracleAttestation", description: "Invalid Pyth oracle attestation or confidence" },
  7017: { name: "InvalidRfqQuote", description: "Invalid bilateral Maker Ed25519 RFQ quote or signature" },
  7018: { name: "RfqExpired", description: "Bilateral Maker RFQ quote has expired" },
  7019: { name: "RfqReplayNonce", description: "Bilateral Maker RFQ nonce replay detected" },
  7020: { name: "ObservationNotDue", description: "Autocallable observation date is not due yet" },
  7021: { name: "InsufficientNoticePeriod", description: "Structured note exit notice cooldown has not elapsed" },
  7022: { name: "InsufficientShares", description: "Insufficient active note shares on receipt account" },
  7023: { name: "SharesStillPledged", description: "Structured note shares are still pledged as MarginAccount collateral" },
  7024: { name: "BreakerAlreadyTripped", description: "Series basis or autocall circuit breaker already tripped" },
  7025: { name: "InvalidGenesisPhase", description: "Fair-Genesis auction is in an invalid phase for this action" },
  7026: { name: "BidCapExceeded", description: "Fair-Genesis per-bid or supply cap exceeded" },
  7027: { name: "CancelWindowClosed", description: "Fair-Genesis bid cancellation window has closed" },
  7028: { name: "SlotDelayNotElapsed", description: "Fair-Genesis minimum slot delay has not elapsed" },
  7029: { name: "InvalidCommitPreimage", description: "Fair-Genesis bid reveal preimage hash mismatch" },
  7030: { name: "ChallengeWindowExpired", description: "Fair-Genesis P1 TEE challenge window has expired or is invalid" },
  7031: { name: "InvalidMerkleChallenge", description: "Invalid Fair-Genesis Sum-Tree Merkle challenge proof" },
  7032: { name: "TeeAlreadySlashed", description: "Fair-Genesis TEE bond has already been slashed" },
  7033: { name: "QuorumNotMet", description: "Fair-Genesis P1 organic quorum threshold not met" },
  7034: { name: "VestingNotUnlocked", description: "Fair-Genesis linear vesting tokens have not unlocked yet" },
  7035: { name: "InsufficientPolLiquidity", description: "Insufficient Fair-Genesis protocol-owned liquidity" },
};

export function decodeMeridianError(code: number): {
  code: number;
  name: string;
  description: string;
} {
  const entry = MERIDIAN_ERRORS[code];
  return entry
    ? { code, name: entry.name, description: entry.description }
    : { code, name: `UnknownError(${code})`, description: "Unrecognized MERIDIAN custom error" };
}

export function decodeProgramError(code: number): {
  program: "meridian-clearing" | "meridian-structured" | "unknown";
  code: number;
  name: string;
  description: string;
} {
  const m = MERIDIAN_ERRORS[code];
  if (m) {
    return { program: "meridian-clearing", code, name: m.name, description: m.description };
  }
  const s = STRUCTURED_ERRORS[code];
  if (s) {
    return { program: "meridian-structured", code, name: s.name, description: s.description };
  }
  return {
    program: "unknown",
    code,
    name: `UnknownError(${code})`,
    description: "Unrecognized MERIDIAN / Structured custom error",
  };
}

function makeView(bytes: Uint8Array, expectedSize: number, label: string): DataView {
  if (bytes.byteLength < expectedSize) {
    throw new Error(`${label} buffer too small: got ${bytes.byteLength} B, expected >= ${expectedSize} B`);
  }
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readPubkeyBytes(bytes: Uint8Array, offset: number): Uint8Array {
  return bytes.slice(offset, offset + 32);
}

function readPubkeyBase58(bytes: Uint8Array, offset: number): string {
  return bytesToBase58(bytes.subarray(offset, offset + 32));
}

// ============================================================================
// 1. GLOBAL CONFIG (`512 B`)
// ============================================================================

export interface GlobalConfigAccount {
  discriminator: bigint;
  adminAuthority: string;
  adminAuthorityBytes: Uint8Array;
  usdcMint: string;
  jitosolMint: string;
  jitoStakePool: string;
  insuranceVault: string;
  pythLazerStorage: string;
  jitosolExchangeRateQ64: bigint;
  groupSpotPriceQ64: [bigint, bigint, bigint];
  groupMaintRadiusBps: [number, number, number];
  groupInitRadiusBps: [number, number, number];
  solLazerFeedId: number;
  lastOracleSyncTsS: bigint;
  teeEnclaveSigners: [string, string, string, string, string];
  teeEnclaveSignerBytes: [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  dcrCouncilMerkleRoot: Uint8Array;
  totalMarketsCreated: bigint;
  solMaintWeightBps: number;
  solInitWeightBps: number;
  jitosolMaintWeightBps: number;
  jitosolInitWeightBps: number;
  globalPauseFlags: number;
  isDollarFloatScale: boolean;
  /** Mirrored Jito BAM / ACE tier flags (`BAM_FLAG_*`, bits `3..=5` of `globalPauseFlags` shifted right by 3). */
  bamAceTierFlags: number;
  teeQuorumThreshold: number;
  bump: number;
  /** Endogenous `pm-AMM` annualized implied vol in bps per risk group (`_reserved[8..11] * 200`) */
  groupImpliedVolBps: [number, number, number];
  /** `[G3-P0-4]`: Protocol-wide quantized realized negative-USDC borrow in micro-USDC (`_reserved[2..6] * 10_000`) */
  totalBorrowedUsdcMicro?: bigint;
  /** `[G3-P0-4]`: Unencumbered protocol USDC float in micro-USDC (`(_reserved[6..8] | _reserved[11..13]<<16) * 10_000`) */
  protocolUsdcFloatMicro?: bigint;
}

export function decodeGlobalConfig(bytes: Uint8Array): GlobalConfigAccount {
  const view = makeView(bytes, GLOBAL_CONFIG_SIZE, "GlobalConfig");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_GLOBAL_CONFIG) {
    throw new Error(`Invalid GlobalConfig discriminator: 0x${discriminator.toString(16)}`);
  }
  const signerBytes: [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array] = [
    readPubkeyBytes(bytes, 0x120),
    readPubkeyBytes(bytes, 0x140),
    readPubkeyBytes(bytes, 0x160),
    readPubkeyBytes(bytes, 0x180),
    readPubkeyBytes(bytes, 0x1a0),
  ];
  const globalPauseFlags = view.getUint8(0x1f0);
  const isDollarFloatScale = isGlobalDollarFloatScale(globalPauseFlags);
  const bamAceTierFlags = getGlobalBamAceTierFlags(globalPauseFlags);
  const floatUnitMicro = isDollarFloatScale ? 1_000_000n : 10_000n;
  return {
    discriminator,
    adminAuthority: readPubkeyBase58(bytes, 0x008),
    adminAuthorityBytes: readPubkeyBytes(bytes, 0x008),
    usdcMint: readPubkeyBase58(bytes, 0x028),
    jitosolMint: readPubkeyBase58(bytes, 0x048),
    jitoStakePool: readPubkeyBase58(bytes, 0x068),
    insuranceVault: readPubkeyBase58(bytes, 0x088),
    pythLazerStorage: readPubkeyBase58(bytes, 0x0a8),
    jitosolExchangeRateQ64: readAlignedI128(view, 0x0c8),
    groupSpotPriceQ64: [
      readAlignedI128(view, 0x0d8),
      readAlignedI128(view, 0x0e8),
      readAlignedI128(view, 0x0f8),
    ],
    groupMaintRadiusBps: [
      view.getUint16(0x108, true),
      view.getUint16(0x10a, true),
      view.getUint16(0x10c, true),
    ],
    groupInitRadiusBps: [
      view.getUint16(0x10e, true),
      view.getUint16(0x110, true),
      view.getUint16(0x112, true),
    ],
    solLazerFeedId: view.getUint32(0x114, true),
    lastOracleSyncTsS: view.getBigInt64(0x118, true),
    teeEnclaveSigners: [
      bytesToBase58(signerBytes[0]),
      bytesToBase58(signerBytes[1]),
      bytesToBase58(signerBytes[2]),
      bytesToBase58(signerBytes[3]),
      bytesToBase58(signerBytes[4]),
    ],
    teeEnclaveSignerBytes: signerBytes,
    dcrCouncilMerkleRoot: readPubkeyBytes(bytes, 0x1c0),
    totalMarketsCreated: view.getBigUint64(0x1e0, true),
    solMaintWeightBps: view.getUint16(0x1e8, true),
    solInitWeightBps: view.getUint16(0x1ea, true),
    jitosolMaintWeightBps: view.getUint16(0x1ec, true),
    jitosolInitWeightBps: view.getUint16(0x1ee, true),
    globalPauseFlags,
    isDollarFloatScale,
    bamAceTierFlags,
    teeQuorumThreshold: view.getUint8(0x1f1),
    bump: view.getUint8(0x1f2),
    groupImpliedVolBps: [
      view.getUint8(0x1fb) * 200,
      view.getUint8(0x1fc) * 200,
      view.getUint8(0x1fd) * 200,
    ],
    totalBorrowedUsdcMicro: BigInt(view.getUint32(0x1f5, true)) * floatUnitMicro,
    protocolUsdcFloatMicro:
      BigInt((view.getUint16(0x1f9, true) | (view.getUint16(0x1fe, true) << 16)) >>> 0) *
      floatUnitMicro,
  };
}

// ============================================================================
// 2. MARKET STATE (`1,024 B`, including extended `_reserved[0..20]`)
// ============================================================================

export interface MarketAmmEpochAnchor {
  epochXQ64: bigint;
  epochYQ64: bigint;
  epochLQ64: bigint;
  epochTauS: bigint;
  epochMergedUsdcMicro: bigint;
  epochBledYesLots: bigint;
  epochBledNoLots: bigint;
  epochAccUsdcQ64: bigint;
  epochAccYesQ64: bigint;
  epochAccNoQ64: bigint;
}

export interface MarketStateAccount {
  discriminator: bigint;
  marketId: number;
  instrumentKind: number;
  riskGroupId: number;
  marketStatus: number;
  resolutionKind: number;
  bump: number;
  vaultBump: number;
  orderbookSlab: string;
  usdcVault: string;
  pythPullPriceAccount: string;
  pythLazerFeedId: number;
  baseTakerFeeBps: number;
  baseMakerRebateBps: number;
  lotSizeMicroUsdc: bigint;
  lastLazerTsUs: bigint;
  expiryTsS: bigint;
  markPriceQ64: bigint;
  indexPriceQ64: bigint;
  emaPrice300sQ64: bigint;
  parametricStrikeQ64: bigint;
  ammYesReserveQ64: bigint;
  ammNoReserveQ64: bigint;
  ammL0Q64: bigint;
  ammLEffQ64: bigint;
  ammScoreZQ64: bigint;
  ammPhiZQ64: bigint;
  accUsdcPerShareQ64: bigint;
  accYesPerShareQ64: bigint;
  accNoPerShareQ64: bigint;
  ammTotalLpShares: bigint;
  ammLastDecayTsS: bigint;
  ammBledUsdcMicro: bigint;
  ammBledYesLots: bigint;
  ammBledNoLots: bigint;
  vaultMintedPairsLots: bigint;
  restingBidCollateralMicro: bigint;
  dEffMicroUsdc: bigint;
  dRawLastMicroUsdc: bigint;
  dEffLastTsS: bigint;
  openInterestLots: bigint;
  oiWindowStartLots: bigint;
  cumFundingLongQ64: bigint;
  cumFundingShortQ64: bigint;
  cumTailFundingQ64: bigint;
  lastFundingTsS: bigint;
  vwapNum300s: bigint;
  vwapDen300s: bigint;
  vwapPrice300sBps: number;
  oracleConfBps: number;
  ammFBaseBps: number;
  resolutionSpecHash: Uint8Array;
  dcrProposer: string;
  dcrChallenger: string;
  dcrEvidenceHash: Uint8Array;
  proposerBondMicroUsdc: bigint;
  challengerBondMicroUsdc: bigint;
  fastTrackUnlockTsS: bigint;
  proposedOutcomeBps: number;
  resolvedOutcomeBps: number;
  dcrState: number;
  teeAttestationMask: number;
  comparisonOp: number;
  bondInMargin: number;
  challengerOutcomeBps: number;
  tickSizeMicroUsdc: number;
  // Epoch anchor & vault conservation accounting in `_reserved[0..22]` (`0x2B8..`)
  ammEpochAnchor: MarketAmmEpochAnchor;
  protocolFeeMicroUsdc: bigint; // _reserved[16] @ 0x338
  ammLpFeeMicroUsdc: bigint;    // _reserved[17] @ 0x340
  tailVaultBackedMicroUsdc: bigint; // _reserved[18] @ 0x348
  /** Alias of `tailVaultBackedMicroUsdc` (`_reserved[18]`) for backward compatibility */
  collarEscrowMicroUsdc: bigint;
  redeemedPayoutMicroUsdc: bigint; // _reserved[19] @ 0x350
  collarMintedLots: bigint;     // _reserved[20] @ 0x358
  netFundingEscrowMicro: bigint;// _reserved[21] @ 0x360
  vwapWindowStartTsS: bigint;   // _reserved[22] @ 0x368
  expiryPrintFrozen: boolean;   // _reserved[23] @ 0x370
  /** Kill-Shot #1: Event-Contingent Perpetual link fields (`_reserved[24..26]`) */
  contingentEventMarketId: number;
  contingentTriggerOutcome: number; // 0 = None, 1 = YES, 2 = NO
  contingentTargetPerpMarketId: number;
  isContingentPerp: boolean;
  contingentVoidQuoteMicro: bigint; // _reserved[25] @ 0x380
  contingentVoidBaseLots: bigint;   // _reserved[26] @ 0x388
  /** Kill-Shot #2: Endogenous `pm-AMM` annualized implied vol in bps (`_reserved[27]`) */
  impliedVolBps: number;
  // Gate 3.8 Choice-1 Super-Weapons (`_reserved[31..=40]`, `0x3B0..0x400`)
  /** Invention #1 (`OR-pm-AMM`): Oracle score offset `delta` in `Q64.64` (`_reserved[31..33]`) */
  orZOffsetQ64: bigint;
  /** Invention #1 (`OR-pm-AMM`): Last sampled Pyth Lazer spot in micro-USDC (`_reserved[33]`) */
  orRvLastSpotMicro: bigint;
  /** Invention #1 (`OR-pm-AMM`): Last RV EWMA bucket timestamp in seconds (`_reserved[34]` lo32) */
  orRvLastTsS: number;
  /** Invention #1 (`OR-pm-AMM`): Anchor pool score in `Q4.28` (`_reserved[34]` hi32) */
  orAnchorPoolZQ28: number;
  /** Invention #1 (`OR-pm-AMM`): Anchor pool score widened to `Q64.64` (`orAnchorPoolZQ28 << 36`) */
  orAnchorPoolZQ64: bigint;
  /** Invention #1 (`OR-pm-AMM`): Raw feature bitflags (`_reserved[35]` bits `0..8`) */
  orFlags: number;
  orEnabled: boolean;
  orAsymFeeEnabled: boolean;
  orRvEwmaEnabled: boolean;
  orSigmaBps: number;
  orRebalFeeBps: number;
  orSkewSlopeBps: number;
  /** Invention #3B: Ring-fenced cashback lottery escrow pool in micro-USDC (`_reserved[36]`) */
  cashbackPoolMicroUsdc: bigint;
  /** Invention #4B: Packed 32-bit anomaly anchor price `mant[26] | shift[6]` (`_reserved[37]` lo32) */
  anomalyAnchorPxFp32: number;
  /** Invention #4B: Decoded anomaly anchor price in micro-USDC */
  anomalyAnchorPxMicro: bigint;
  /** Invention #4B: Anomaly anchor age in seconds (`_reserved[37]` bits `32..48`) */
  anomalyAnchorAgeS: number;
  /** Invention #4B: Stored remaining anomaly cooldown in seconds at `lastLazerTsUs` (`_reserved[37]` bits `48..64`) */
  anomalyCooldownRemS: number;
  /** Invention #5: Rational Market Equation secondary Pyth Lazer feed ID (`_reserved[38]` lo32) */
  eqFeedBId: number;
  /** Invention #5: Equation opcode `0=NONE, 1=RATIO, 2=SPREAD, 3=PRODUCT, 4=PROB_WEIGHTED, 5=FUNDING_RATE_EMA` (`_reserved[38]` bits `32..40`) */
  eqOp: number;
  /** Invention #5: Linked Binary event market ID (`PROB_WEIGHTED`), source perp market ID (`FUNDING_RATE_EMA`), or spread bias USD (`SPREAD`) (`_reserved[38]` bits `40..56`) */
  eqLinkedEventMktId: number;
  /** Invention #5: Alias of `eqLinkedEventMktId` for `EQ_OP_SPREAD` bias in whole USD */
  eqSpreadBiasUsd: number;
  /** Invention #5: Power-of-10 scale exponent `[-6..+6]` (`_reserved[38]` bits `56..64`) */
  eqScaleExp: number;
  isEquationMarket: boolean;
  isProbWeightedEquation: boolean;
  /** Gate 5 `#6B`: `true` iff `LinearPerp && eqOp === EQ_OP_FUNDING_RATE_EMA (5)` */
  isFundingRateEmaEquation: boolean;
  /** Gate 5 `#6B`: Par USD (`10..=10_000`, default `100`) decoded from `eqFeedBId` when `eqOp === 5` */
  fundingParUsd: number;
  /** Gate 5 `#6B`: Par price in micro-USDC (`fundingParUsd * 1e6`) */
  fundingParMicroUsdc: bigint;
  /** Gate 5 `#6B`: 100% APR dollar unit in micro-USDC (`$100 * 10^scaleExp`) */
  fundingUnit100PctMicroUsdc: bigint;
  /** Gate 5 `#6B`: Linked source perpetual `market_id` when `eqOp === 5` */
  fundingSourceMarketId: number;
  /** Gate 5 `#6B`: Source gated depth `d_gate` in micro-USDC (`indexPriceQ64 >> 64`) when `eqOp === 5` */
  fundingDGateMicroUsdc: bigint;
  /** Gate 5 `#7`: Mirrored micro-slab mode bitflags from `MarketState._pad_dcr` (`0x2B2`) */
  microSlabModeFlags: number;
  isMicroSlab: boolean;
  /** Gate 5 `#7`: `true` iff `ISOLATED` bit is set and `GRADUATED` bit is NOT set (`is_micro_slab_pre_grad`) */
  isMicroSlabIsolated: boolean;
  isMicroSlabGraduated: boolean;
  isMicroSlabWindDown: boolean;
  /** Invention #2 (`Simplex-pm-AMM`): Group ID (`0` = standalone, `_reserved[39]` bits `0..16`) */
  simplexGroupId: number;
  /** Invention #2 (`Simplex-pm-AMM`): Total mutually exclusive outcomes `N in 2..=8` (`_reserved[39]` bits `16..20`) */
  simplexNOutcomes: number;
  /** Invention #2 (`Simplex-pm-AMM`): Outcome index `0..N-1` (`_reserved[39]` bits `20..24`) */
  simplexOutcomeIdx: number;
  /** Invention #2 (`Simplex-pm-AMM`): Anchor market ID (`outcomeIdx == 0`) (`_reserved[39]` bits `24..40`) */
  simplexAnchorMktId: number;
  /** Invention #2 (`Simplex-pm-AMM`): Bitflags (`SIMPLEX_FLAG_ACTIVE`, `SIMPLEX_FLAG_WINNER_LOCKED`) (`_reserved[39]` bits `40..48`) */
  simplexFlags: number;
  /** Invention #2 (`Simplex-pm-AMM`): Bitmask of outcomes resolved `NO` (`_reserved[39]` bits `48..56`) */
  simplexResolvedNoMask: number;
  /** Invention #2 (`Simplex-pm-AMM`): Winning outcome index (`0..N-1`, or `0xFF` = none) (`_reserved[39]` bits `56..64`) */
  simplexWinnerIdx: number;
  /** Invention #2 (`Simplex-pm-AMM`): Signed complete-set lot ledger `Q_net` (`_reserved[40]`) */
  simplexNetCompleteSetsLots: bigint;
  isSimplexMarket: boolean;
  /** V6.2: Bitmask of initialized Simplex legs on Anchor (`_reserved[31]` bits `0..8`) */
  simplexInitMask: number;
  /** V6.2: Exclusive upper strike `K_hi` in micro-USDC (`_reserved[32]`) for `COMPARE_IN_RANGE (2)` */
  upperStrikeMicroUsdc: bigint;
  /** V6.2: Previous bucket upper strike tracked on Anchor during sequential init (`_reserved[33]`) */
  simplexLastBoundaryMicro: bigint;
  /** V6.2: Canonical expiry Pyth print `S*` locked on first `0x03` leg settlement (`_reserved[34]`) */
  simplexSettledSpotMicro: bigint;
  /** V6.2: Anchor creator's `margin_key_prefix` verified on child legs `1..N-1` (`_reserved[35]`) */
  simplexCreatorPrefix: bigint;
  /** V6.2: True when `SIMPLEX_FLAG_EMERGENCY_VOID (0x04)` is set */
  simplexEmergencyVoid: boolean;
  /** V6.2: True when `MICRO_FLAG_EMERGENCY_VOIDED (0x20)` is mirrored in `microSlabModeFlags` */
  isEmergencyVoided: boolean;
}

/**
 * Decode Invention #4B compact FP32 price `(shift << 26) | mant` to micro-USDC (`state.rs`).
 */
export function decodeAnomalyPxFp32(raw: number): bigint {
  const mant = BigInt(raw & 0x03ff_ffff);
  const shift = BigInt((raw >>> 26) & 0x3f);
  return mant << shift;
}

/**
 * Encode a micro-USDC price into Invention #4B compact FP32 `(shift << 26) | mant` (`state.rs`).
 */
export function encodeAnomalyPxFp32(priceMicro: bigint): number {
  let mant = priceMicro < 0n ? 0n : priceMicro;
  let shift = 0;
  while (mant > 0x03ff_ffffn && shift < 63) {
    mant >>= 1n;
    shift += 1;
  }
  return (((shift & 0x3f) << 26) | Number(mant & 0x03ff_ffffn)) >>> 0;
}

/**
 * Compute live remaining anomaly cooldown in seconds at `nowTsS`, mirroring Rust
 * `MarketState::anomaly_cooldown_remaining_s(now_ts_s)`.
 */
export function computeAnomalyCooldownRemainingS(
  market: Pick<MarketStateAccount, "anomalyCooldownRemS" | "lastLazerTsUs">,
  nowTsS: bigint
): number {
  const rem = market.anomalyCooldownRemS ?? 0;
  if (rem <= 0) return 0;
  const lastTs = market.lastLazerTsUs / 1_000_000n;
  const elapsed = nowTsS > lastTs ? nowTsS - lastTs : 0n;
  if (elapsed >= BigInt(rem)) return 0;
  return rem - Number(elapsed);
}

export function decodeMarketState(bytes: Uint8Array): MarketStateAccount {
  const view = makeView(bytes, MARKET_STATE_SIZE, "MarketState");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_MARKET_STATE) {
    throw new Error(`Invalid MarketState discriminator: 0x${discriminator.toString(16)}`);
  }

  // `_reserved` begins at offset 0x2B8 (696 bytes)
  const R = 0x2b8;
  const instrumentKind = view.getUint8(0x00a);
  const comparisonOp = view.getUint8(0x2ae);
  const simplexGroupId = view.getUint16(R + 39 * 8, true);
  const simplexMetaByte = view.getUint8(R + 39 * 8 + 2);
  const simplexNOutcomes = simplexMetaByte & 0x0f;
  const simplexOutcomeIdx = (simplexMetaByte >>> 4) & 0x0f;
  const simplexAnchorMktId = view.getUint16(R + 39 * 8 + 3, true);
  const simplexFlags = view.getUint8(R + 39 * 8 + 5);
  const simplexResolvedNoMask = view.getUint8(R + 39 * 8 + 6);
  const simplexWinnerIdx = view.getUint8(R + 39 * 8 + 7);
  const simplexNetCompleteSetsLots = view.getBigInt64(R + 40 * 8, true);
  const isSimplexMarket = instrumentKind === INSTRUMENT_BINARY_OUTCOME && simplexGroupId !== 0;

  // `[P0-A]` Guard: Simplex markets reuse `_reserved[31..=35]` (`init_mask`, `K_hi`, `last_boundary`,
  // `settled_spot`, `creator_prefix`); strictly zero/disable all `OR-pm-AMM` fields on Simplex markets!
  const simplexInitMask = isSimplexMarket ? view.getUint8(R + 31 * 8) : 0;
  const upperStrikeMicroUsdc =
    isSimplexMarket || comparisonOp === COMPARE_IN_RANGE
      ? view.getBigUint64(R + 32 * 8, true)
      : 0n;
  const simplexLastBoundaryMicro = isSimplexMarket ? view.getBigUint64(R + 33 * 8, true) : 0n;
  const simplexSettledSpotMicro = isSimplexMarket ? view.getBigUint64(R + 34 * 8, true) : 0n;
  const simplexCreatorPrefix = isSimplexMarket ? view.getBigUint64(R + 35 * 8, true) : 0n;

  const orZOffsetQ64 = isSimplexMarket ? 0n : readAlignedI128(view, R + 31 * 8);
  const orRvLastSpotMicro = isSimplexMarket ? 0n : view.getBigUint64(R + 33 * 8, true);
  const w34Lo = isSimplexMarket ? 0 : view.getUint32(R + 34 * 8, true);
  const orAnchorPoolZQ28 = isSimplexMarket ? 0 : view.getInt32(R + 34 * 8 + 4, true);
  const w35 = isSimplexMarket ? 0n : view.getBigUint64(R + 35 * 8, true);
  const orFlags = isSimplexMarket ? 0 : Number(w35 & 0xffn);
  const rawSigma = isSimplexMarket ? 0 : Number((w35 >> 8n) & 0xffffn);
  const orSigmaBps =
    rawSigma === 0
      ? OR_DEFAULT_SIGMA_BPS
      : Math.max(OR_MIN_SIGMA_BPS, Math.min(OR_MAX_SIGMA_BPS, rawSigma));
  const rawRebal = isSimplexMarket ? 0 : Number((w35 >> 24n) & 0xffffn);
  const orRebalFeeBps =
    (orFlags & OR_FLAG_ZERO_REBAL_FEE) !== 0
      ? 0
      : rawRebal === 0
      ? OR_DEFAULT_REBAL_FEE_BPS
      : Math.min(rawRebal, 50);
  const rawSlope = isSimplexMarket ? 0 : Number((w35 >> 40n) & 0xffffn);
  const orSkewSlopeBps =
    rawSlope === 0
      ? OR_DEFAULT_SKEW_SLOPE_BPS
      : Math.min(rawSlope, OR_MAX_SKEW_PENALTY_BPS);

  const anomalyAnchorPxFp32 = view.getUint32(R + 37 * 8, true);
  const eqFeedBId = view.getUint32(R + 38 * 8, true);
  const eqOp = view.getUint8(R + 38 * 8 + 4);
  const eqLinkedEventMktId = view.getUint16(R + 38 * 8 + 5, true);
  const eqScaleExp = view.getInt8(R + 38 * 8 + 7);
  const isFundingRateEmaEquation =
    instrumentKind === INSTRUMENT_LINEAR_PERP && eqOp === EQ_OP_FUNDING_RATE_EMA;
  const fundingParMicroUsdcVal = fundingParMicro(eqFeedBId) ?? 100_000_000n;
  const fundingUnit100PctMicroUsdcVal = fundingUnit100PctMicro(eqScaleExp) ?? 100_000_000n;
  const indexPriceQ64 = readAlignedI128(view, 0x0a0);
  const rawDGate = indexPriceQ64 >> 64n;
  const fundingDGateMicroUsdc =
    isFundingRateEmaEquation && rawDGate > 0n
      ? rawDGate > 0xffff_ffff_ffff_ffffn
        ? 0xffff_ffff_ffff_ffffn
        : rawDGate
      : 0n;
  const microSlabModeFlags = view.getUint16(0x2b2, true);
  const isMicroSlab =
    (microSlabModeFlags & (MICRO_FLAG_ISOLATED | MICRO_FLAG_GRADUATED)) !== 0;
  const isMicroSlabIsolated =
    (microSlabModeFlags & MICRO_FLAG_ISOLATED) !== 0 &&
    (microSlabModeFlags & MICRO_FLAG_GRADUATED) === 0;
  const isMicroSlabGraduated = (microSlabModeFlags & MICRO_FLAG_GRADUATED) !== 0;
  const isMicroSlabWindDown = (microSlabModeFlags & MICRO_FLAG_WIND_DOWN) !== 0;
  const isEmergencyVoided = (microSlabModeFlags & MICRO_FLAG_EMERGENCY_VOIDED) !== 0;
  const simplexEmergencyVoid = isSimplexMarket && (simplexFlags & SIMPLEX_FLAG_EMERGENCY_VOID) !== 0;

  return {
    discriminator,
    marketId: view.getUint16(0x008, true),
    instrumentKind,
    riskGroupId: view.getUint8(0x00b),
    marketStatus: view.getUint8(0x00c),
    resolutionKind: view.getUint8(0x00d),
    bump: view.getUint8(0x00e),
    vaultBump: view.getUint8(0x00f),
    orderbookSlab: readPubkeyBase58(bytes, 0x010),
    usdcVault: readPubkeyBase58(bytes, 0x030),
    pythPullPriceAccount: readPubkeyBase58(bytes, 0x050),
    pythLazerFeedId: view.getUint32(0x070, true),
    baseTakerFeeBps: view.getUint16(0x074, true),
    baseMakerRebateBps: view.getInt16(0x076, true),
    lotSizeMicroUsdc: view.getBigUint64(0x078, true),
    lastLazerTsUs: view.getBigUint64(0x080, true),
    expiryTsS: view.getBigInt64(0x088, true),
    markPriceQ64: readAlignedI128(view, 0x090),
    indexPriceQ64,
    emaPrice300sQ64: readAlignedI128(view, 0x0b0),
    parametricStrikeQ64: readAlignedI128(view, 0x0c0),
    ammYesReserveQ64: readAlignedI128(view, 0x0d0),
    ammNoReserveQ64: readAlignedI128(view, 0x0e0),
    ammL0Q64: readAlignedI128(view, 0x0f0),
    ammLEffQ64: readAlignedI128(view, 0x100),
    ammScoreZQ64: readAlignedI128(view, 0x110),
    ammPhiZQ64: readAlignedI128(view, 0x120),
    accUsdcPerShareQ64: readAlignedI128(view, 0x130),
    accYesPerShareQ64: readAlignedI128(view, 0x140),
    accNoPerShareQ64: readAlignedI128(view, 0x150),
    ammTotalLpShares: view.getBigUint64(0x160, true),
    ammLastDecayTsS: view.getBigInt64(0x168, true),
    ammBledUsdcMicro: view.getBigUint64(0x170, true),
    ammBledYesLots: view.getBigUint64(0x178, true),
    ammBledNoLots: view.getBigUint64(0x180, true),
    vaultMintedPairsLots: view.getBigUint64(0x188, true),
    restingBidCollateralMicro: view.getBigUint64(0x190, true),
    dEffMicroUsdc: view.getBigUint64(0x198, true),
    dRawLastMicroUsdc: view.getBigUint64(0x1a0, true),
    dEffLastTsS: view.getBigInt64(0x1a8, true),
    openInterestLots: view.getBigUint64(0x1b0, true),
    oiWindowStartLots: view.getBigUint64(0x1b8, true),
    cumFundingLongQ64: readAlignedI128(view, 0x1c0),
    cumFundingShortQ64: readAlignedI128(view, 0x1d0),
    cumTailFundingQ64: readAlignedI128(view, 0x1e0),
    lastFundingTsS: view.getBigInt64(0x1f0, true),
    vwapNum300s: view.getBigUint64(0x1f8, true),
    vwapDen300s: view.getBigUint64(0x200, true),
    vwapPrice300sBps: view.getUint32(0x208, true),
    oracleConfBps: view.getUint16(0x20c, true),
    ammFBaseBps: view.getUint16(0x20e, true),
    resolutionSpecHash: readPubkeyBytes(bytes, 0x210),
    dcrProposer: readPubkeyBase58(bytes, 0x230),
    dcrChallenger: readPubkeyBase58(bytes, 0x250),
    dcrEvidenceHash: readPubkeyBytes(bytes, 0x270),
    proposerBondMicroUsdc: view.getBigUint64(0x290, true),
    challengerBondMicroUsdc: view.getBigUint64(0x298, true),
    fastTrackUnlockTsS: view.getBigInt64(0x2a0, true),
    proposedOutcomeBps: view.getUint16(0x2a8, true),
    resolvedOutcomeBps: view.getUint16(0x2aa, true),
    dcrState: view.getUint8(0x2ac),
    teeAttestationMask: view.getUint8(0x2ad),
    comparisonOp: view.getUint8(0x2ae),
    bondInMargin: view.getUint8(0x2af),
    challengerOutcomeBps: view.getUint16(0x2b0, true),
    tickSizeMicroUsdc: view.getUint32(0x2b4, true),
    ammEpochAnchor: {
      epochXQ64: readAlignedI128(view, R + 0 * 8),
      epochYQ64: readAlignedI128(view, R + 2 * 8),
      epochLQ64: readAlignedI128(view, R + 4 * 8),
      epochTauS: view.getBigUint64(R + 6 * 8, true),
      epochMergedUsdcMicro: view.getBigUint64(R + 7 * 8, true),
      epochBledYesLots: view.getBigUint64(R + 8 * 8, true),
      epochBledNoLots: view.getBigUint64(R + 9 * 8, true),
      epochAccUsdcQ64: readAlignedI128(view, R + 10 * 8),
      epochAccYesQ64: readAlignedI128(view, R + 12 * 8),
      epochAccNoQ64: readAlignedI128(view, R + 14 * 8),
    },
    protocolFeeMicroUsdc: view.getBigUint64(R + 16 * 8, true),
    ammLpFeeMicroUsdc: view.getBigUint64(R + 17 * 8, true),
    tailVaultBackedMicroUsdc: view.getBigUint64(R + 18 * 8, true),
    collarEscrowMicroUsdc: view.getBigUint64(R + 18 * 8, true),
    redeemedPayoutMicroUsdc: view.getBigUint64(R + 19 * 8, true),
    collarMintedLots: view.getBigUint64(R + 20 * 8, true),
    netFundingEscrowMicro: view.getBigInt64(R + 21 * 8, true),
    vwapWindowStartTsS: view.getBigInt64(R + 22 * 8, true),
    expiryPrintFrozen: view.getBigUint64(R + 23 * 8, true) !== 0n,
    contingentEventMarketId: Number(view.getBigUint64(R + 24 * 8, true) & 0xffffn),
    contingentTriggerOutcome: Number((view.getBigUint64(R + 24 * 8, true) >> 16n) & 0xffn),
    contingentTargetPerpMarketId: Number((view.getBigUint64(R + 24 * 8, true) >> 24n) & 0xffffn),
    isContingentPerp:
      view.getUint8(0x00a) === INSTRUMENT_LINEAR_PERP &&
      (view.getBigUint64(R + 24 * 8, true) & 0xffffn) !== 0n,
    contingentVoidQuoteMicro: view.getBigInt64(R + 25 * 8, true),
    contingentVoidBaseLots: view.getBigInt64(R + 26 * 8, true),
    impliedVolBps: Number(view.getBigUint64(R + 27 * 8, true) & 0xffff_ffffn),
    orZOffsetQ64,
    orRvLastSpotMicro,
    orRvLastTsS: w34Lo,
    orAnchorPoolZQ28,
    orAnchorPoolZQ64: BigInt(orAnchorPoolZQ28) << 36n,
    orFlags,
    orEnabled: !isSimplexMarket && (orFlags & OR_FLAG_ENABLED) !== 0,
    orAsymFeeEnabled: !isSimplexMarket && (orFlags & OR_FLAG_ASYM_FEE_ENABLED) !== 0,
    orRvEwmaEnabled: !isSimplexMarket && (orFlags & OR_FLAG_RV_EWMA_ENABLED) !== 0,
    orSigmaBps,
    orRebalFeeBps,
    orSkewSlopeBps,
    cashbackPoolMicroUsdc: view.getBigUint64(R + 36 * 8, true),
    anomalyAnchorPxFp32,
    anomalyAnchorPxMicro: decodeAnomalyPxFp32(anomalyAnchorPxFp32),
    anomalyAnchorAgeS: view.getUint16(R + 37 * 8 + 4, true),
    anomalyCooldownRemS: view.getUint16(R + 37 * 8 + 6, true),
    eqFeedBId,
    eqOp,
    eqLinkedEventMktId,
    eqSpreadBiasUsd: eqLinkedEventMktId,
    eqScaleExp,
    isEquationMarket: instrumentKind === INSTRUMENT_LINEAR_PERP && eqOp !== EQ_OP_NONE,
    isProbWeightedEquation:
      instrumentKind === INSTRUMENT_LINEAR_PERP && eqOp === EQ_OP_PROB_WEIGHTED,
    isFundingRateEmaEquation,
    fundingParUsd: Number(fundingParMicroUsdcVal / 1_000_000n),
    fundingParMicroUsdc: fundingParMicroUsdcVal,
    fundingUnit100PctMicroUsdc: fundingUnit100PctMicroUsdcVal,
    fundingSourceMarketId: isFundingRateEmaEquation ? eqLinkedEventMktId : 0,
    fundingDGateMicroUsdc,
    microSlabModeFlags,
    isMicroSlab,
    isMicroSlabIsolated,
    isMicroSlabGraduated,
    isMicroSlabWindDown,
    simplexGroupId,
    simplexNOutcomes,
    simplexOutcomeIdx,
    simplexAnchorMktId,
    simplexFlags,
    simplexResolvedNoMask,
    simplexWinnerIdx,
    simplexNetCompleteSetsLots,
    isSimplexMarket,
    simplexInitMask,
    upperStrikeMicroUsdc,
    simplexLastBoundaryMicro,
    simplexSettledSpotMicro,
    simplexCreatorPrefix,
    simplexEmergencyVoid,
    isEmergencyVoided,
  };
}

/**
 * Exact byte-for-byte mirror of Rust `MarketState::net_vault_usdc_micro()`.
 */
export function netVaultUsdcMicro(market: MarketStateAccount): bigint {
  const grossMintedUsdc = market.vaultMintedPairsLots * 1_000_000n;
  const pos =
    grossMintedUsdc +
    market.restingBidCollateralMicro +
    market.ammBledUsdcMicro +
    market.protocolFeeMicroUsdc +
    market.ammLpFeeMicroUsdc +
    (market.cashbackPoolMicroUsdc ?? 0n) +
    market.proposerBondMicroUsdc +
    market.challengerBondMicroUsdc;
  const neg = market.redeemedPayoutMicroUsdc + market.tailVaultBackedMicroUsdc;
  const simplexNetUsdc = (market.simplexNetCompleteSetsLots ?? 0n) * 1_000_000n;
  return (
    pos -
    neg +
    market.netFundingEscrowMicro +
    market.contingentVoidQuoteMicro +
    simplexNetUsdc
  );
}

/**
 * Exact byte-for-byte mirror of Rust `MarketState::net_vault_usdc_micro_with_slab(&self, slab)`.
 * Adds Gate 5 `#7` micro-slab custody (`bond + creator_fees - U`).
 */
export function netVaultUsdcMicroWithSlab(
  market: MarketStateAccount,
  slab: Pick<SlabHeaderAccount, "microSlab">
): bigint {
  const microNet =
    slab.microSlab.bondMicroUsdc +
    slab.microSlab.creatorFeeAccruedMicro -
    slab.microSlab.uncoveredLossMicro;
  return netVaultUsdcMicro(market) + microNet;
}

/**
 * Exact byte-for-byte mirror of Rust `MarketState::total_vault_usdc_micro()`.
 */
export function totalVaultUsdcMicro(market: MarketStateAccount): bigint {
  const net = netVaultUsdcMicro(market);
  return net > 0n ? net : 0n;
}

export function totalVaultUsdcMicroFromBytes(bytes: Uint8Array): bigint {
  return totalVaultUsdcMicro(decodeMarketState(bytes));
}

// ============================================================================
// 3. ORDERBOOK SLAB (`131,072 B`) + O(1) BITMAP L2 AGGREGATOR
// ============================================================================

/** Gate 5 Invention #7: Isolated Micro-Slab custody & graduation state (`SlabHeader._reserved[5..=11]`) */
export interface SlabMicroSlabMeta {
  /** `_reserved[5]` @ `0x88` */
  creatorMarginKeyPrefix: bigint;
  /** `_reserved[6]` @ `0x90` */
  bondMicroUsdc: bigint;
  /** `_reserved[7]` @ `0x98` */
  creatorFeeAccruedMicro: bigint;
  /** `_reserved[8]` @ `0xA0` */
  cumRealFeesMicro: bigint;
  /** `_reserved[9]` @ `0xA8`: `P` cap counter (NOT in SPL conservation sum) */
  isoPoolMicro: bigint;
  /** `_reserved[10]` bits `0..32` @ `0xB0` */
  gradLastCkptTsS: number;
  /** `_reserved[10]` bits `32..48` @ `0xB4` (`0xFFFF` = unseeded) */
  minDepthKusd: number;
  /** `_reserved[11]` bits `0..48` @ `0xB8`: `U` unbacked isolated shortfall (u48) */
  uncoveredLossMicro: bigint;
  /** `_reserved[11]` bits `48..56` @ `0xBE`: consecutive healthy hourly checkpoints */
  gradCkptCount: number;
  /** `_reserved[11]` bits `56..64` @ `0xBF`: `MICRO_FLAG_*` */
  flags: number;
  /** V6.2: True when `MICRO_FLAG_EMERGENCY_VOIDED (0x20)` is set in `flags` */
  isEmergencyVoided: boolean;
  /** V6.2: Immutable creation unix timestamp in seconds (`SlabHeader._reserved[15]` @ `0xD8`) */
  microCreatedTsS: number;
}

/** Gate 5 Invention #6B: Funding-Rate EMA & Source Child Claim (`SlabHeader._reserved[12..=14]`) */
export interface SlabFundingEmaMeta {
  /** Funding-perp slab: annualized EMA in signed `Q64.64` (`_reserved[12..=13]` @ `0xC0..0xD0`) */
  emaQ64: bigint;
  /** Funding-perp slab: last EMA update unix timestamp (`_reserved[14]` bits `0..48` @ `0xD0`) */
  lastTsS: bigint;
  /** Funding-perp slab: initialized bit (`_reserved[14]` bit `48`) */
  initialized: boolean;
  /** Funding-perp slab: sample/update count (`_reserved[14]` bits `49..64`, u15) */
  sampleCount: number;
  /** Source perp slab ONLY: claimed child funding-perp `market_id` (`_reserved[12]` bits `0..16`) */
  childFundingMarketId: number;
  /** Source perp slab ONLY: `true` iff a child funding-rate perp claimed this source (`_reserved[12]` bit `16`) */
  childClaimed: boolean;
}

export interface SlabHeaderAccount {
  discriminator: bigint;
  marketKey: string;
  orderSeqNo: bigint;
  baseGlobalTick: bigint;
  totalBidLots: bigint;
  totalAskLots: bigint;
  marketId: number;
  ringWordOffset: number;
  freeListHead: number;
  activeOrderCount: number;
  bestBidHintTick: number;
  bestAskHintTick: number;
  oraclePegHeadBid: number;
  oraclePegHeadAsk: number;
  bump: number;
  instrumentKind: number;
  bumpAllocWatermark: number;
  tickSizeMicroUsdc: number;
  /** Kill-Shot #3: O(1) live oracle mark tick updated on `0x02` (`_reserved[0]`) */
  lastOracleMarkTick: bigint;
  /** Kill-Shot #3: Total active resting `OraclePegged` orders (`_reserved[1]`) */
  oraclePegCount: number;
  /** `[G3-P1-4]`: O(1) running total of resting `OraclePegged` bid lots (`_reserved[2]`) */
  oraclePegBidLots?: bigint;
  /** `[G3-P1-4]`: O(1) running total of resting `OraclePegged` ask lots (`_reserved[3]`) */
  oraclePegAskLots?: bigint;
  /** Invention #3A: Monotonic TEE-VRF batch sequence counter (`_reserved[4]` @ `0x80`) */
  vrfBatchSeq: bigint;
  /** Gate 5 Invention #7: Isolated Micro-Slab custody & graduation state (`_reserved[5..=11]`) */
  microSlab: SlabMicroSlabMeta;
  /** Gate 5 Invention #6B: Funding-Rate EMA & source child claim (`_reserved[12..=14]`) */
  fundingEma: SlabFundingEmaMeta;
}

export interface TickLevelData {
  headSlot: number;
  tailSlot: number;
  orderCount: number;
  wordEpoch: number;
}

export interface OrderSlotData {
  slotIdx: number;
  qtyLots: bigint;
  clientOrderId: bigint;
  ownerMarginPrefix: bigint;
  priceBps: number;
  prevSlot: number;
  nextSlot: number;
  flags: number;
  pegOrTtlSlots: number;
}

export interface SlabL2Level {
  physTick: number;
  globalTick: bigint;
  /** Canonical price in bps (1..9999 for BinaryOutcome, or global tick for Perp) */
  priceBps: number;
  directLots: bigint;
  syntheticNoLots: bigint;
  oraclePeggedLots: bigint;
  /** Resting `ORDER_FLAG_RPI` lots included at this price level */
  rpiLots?: bigint;
  totalLots: bigint;
  orderCount: number;
  makerMarginPrefixes: bigint[];
}

export interface SlabL2Snapshot {
  header: SlabHeaderAccount;
  bestBidTick: number | null;
  bestAskTick: number | null;
  bids: SlabL2Level[];
  asks: SlabL2Level[];
  topBidMakerPrefixes: bigint[];
  topAskMakerPrefixes: bigint[];
  activeOrders: OrderSlotData[];
}

export function decodeSlabHeader(bytes: Uint8Array): SlabHeaderAccount {
  const view = makeView(bytes, 240, "SlabHeader");
  const discriminator = view.getBigUint64(0x00, true);
  if (discriminator !== DISC_ORDERBOOK_SLAB) {
    throw new Error(`Invalid OrderbookSlab discriminator: 0x${discriminator.toString(16)}`);
  }
  const w11 = view.getBigUint64(0xb8, true);
  const microFlags = Number((w11 >> 56n) & 0xffn);
  const microCreatedTsS = Number(view.getBigInt64(0xd8, true));
  const w12Lo = view.getUint32(0xc0, true);
  const w14 = view.getBigUint64(0xd0, true);
  return {
    discriminator,
    marketKey: readPubkeyBase58(bytes, 0x08),
    orderSeqNo: view.getBigUint64(0x28, true),
    baseGlobalTick: view.getBigInt64(0x30, true),
    totalBidLots: view.getBigUint64(0x38, true),
    totalAskLots: view.getBigUint64(0x40, true),
    marketId: view.getUint16(0x48, true),
    ringWordOffset: view.getUint16(0x4a, true),
    freeListHead: view.getUint16(0x4c, true),
    activeOrderCount: view.getUint16(0x4e, true),
    bestBidHintTick: view.getUint16(0x50, true),
    bestAskHintTick: view.getUint16(0x52, true),
    oraclePegHeadBid: view.getUint16(0x54, true),
    oraclePegHeadAsk: view.getUint16(0x56, true),
    bump: view.getUint8(0x58),
    instrumentKind: view.getUint8(0x59),
    bumpAllocWatermark: view.getUint16(0x5a, true),
    tickSizeMicroUsdc: view.getUint32(0x5c, true),
    lastOracleMarkTick: view.getBigInt64(0x60, true),
    oraclePegCount: Number(view.getBigUint64(0x68, true) & 0xffffn),
    oraclePegBidLots: view.getBigUint64(0x70, true),
    oraclePegAskLots: view.getBigUint64(0x78, true),
    vrfBatchSeq: view.getBigUint64(0x80, true),
    microSlab: {
      creatorMarginKeyPrefix: view.getBigUint64(0x88, true),
      bondMicroUsdc: view.getBigUint64(0x90, true),
      creatorFeeAccruedMicro: view.getBigUint64(0x98, true),
      cumRealFeesMicro: view.getBigUint64(0xa0, true),
      isoPoolMicro: view.getBigUint64(0xa8, true),
      gradLastCkptTsS: view.getUint32(0xb0, true),
      minDepthKusd: view.getUint16(0xb4, true),
      uncoveredLossMicro: w11 & MICRO_UNBACKED_U48_MASK,
      gradCkptCount: Number((w11 >> 48n) & 0xffn),
      flags: microFlags,
      isEmergencyVoided: (microFlags & MICRO_FLAG_EMERGENCY_VOIDED) !== 0,
      microCreatedTsS,
    },
    fundingEma: {
      emaQ64: readAlignedI128(view, 0xc0),
      lastTsS: w14 & 0x0000_ffff_ffff_ffffn,
      initialized: ((w14 >> 48n) & 1n) !== 0n,
      sampleCount: Number((w14 >> 49n) & 0x7fffn),
      childFundingMarketId: w12Lo & 0xffff,
      childClaimed: ((w12Lo >>> 16) & 1) !== 0,
    },
  };
}

export function readTickLevel(view: DataView, physTick: number): TickLevelData {
  const off = SLAB_OFFSET_TICKS + physTick * 8;
  return {
    headSlot: view.getUint16(off, true),
    tailSlot: view.getUint16(off + 2, true),
    orderCount: view.getUint16(off + 4, true),
    wordEpoch: view.getUint16(off + 6, true),
  };
}

export function readOrderSlot(view: DataView, slotIdx: number): OrderSlotData {
  const off = SLAB_OFFSET_ORDERS + slotIdx * 32;
  return {
    slotIdx,
    qtyLots: view.getBigUint64(off + 0x00, true),
    clientOrderId: view.getBigUint64(off + 0x08, true),
    ownerMarginPrefix: view.getBigUint64(off + 0x10, true),
    priceBps: view.getUint16(off + 0x18, true),
    prevSlot: view.getUint16(off + 0x1a, true),
    nextSlot: view.getUint16(off + 0x1c, true),
    flags: view.getUint8(off + 0x1e),
    pegOrTtlSlots: view.getInt8(off + 0x1f),
  };
}

export function slabPhysTickToGlobalTick(
  header: Pick<SlabHeaderAccount, "instrumentKind" | "ringWordOffset" | "baseGlobalTick">,
  physTick: number
): bigint {
  if (header.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
    return BigInt(physTick);
  }
  const physW2 = physTick >> 6;
  const bitInWord = physTick & 63;
  const logicalW2 =
    (physW2 + SLAB_PERP_ACTIVE_WORDS - header.ringWordOffset) % SLAB_PERP_ACTIVE_WORDS;
  return header.baseGlobalTick + (BigInt(logicalW2) << 6n) + BigInt(bitInWord);
}

export function slabGlobalTickToPhysTick(
  header: Pick<SlabHeaderAccount, "instrumentKind" | "ringWordOffset" | "baseGlobalTick">,
  globalTick: bigint
): { physTick: number; wordEpoch: number } | null {
  if (header.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
    if (globalTick < 1n || globalTick > 9_999n) return null;
    const t = Number(globalTick);
    return { physTick: t, wordEpoch: t >> 6 };
  }
  const maxWindowTicks = BigInt(SLAB_PERP_ACTIVE_WORDS * 64);
  const offset = globalTick - header.baseGlobalTick;
  if (offset < 0n || offset >= maxWindowTicks) return null;
  const logicalW2 = Number(offset >> 6n);
  const bitInWord = Number(offset & 63n);
  const physW2 = (header.ringWordOffset + logicalW2) % SLAB_PERP_ACTIVE_WORDS;
  const physTick = (physW2 << 6) | bitInWord;
  const wordEpoch = Number((globalTick >> 6n) & 0xffffn);
  return { physTick, wordEpoch };
}

function ctz64BigInt(word: bigint): number {
  const lsb = word & -word;
  return lsb.toString(2).length - 1;
}

function msb64BigInt(word: bigint): number {
  return word.toString(2).length - 1;
}

function readBitmapL1Word(view: DataView, bitmapBase: number, w1: number): bigint {
  return view.getBigUint64(bitmapBase + w1 * 8, true);
}

function readBitmapL2Word(view: DataView, bitmapBase: number, w2: number): bigint {
  return view.getBigUint64(bitmapBase + 32 + w2 * 8, true);
}

/**
 * $O(1)$ best physical bid tick discovery using hierarchical L1/L2 bitmaps (`slab.rs`).
 */
export function slabBestBidPhysTick(view: DataView, header: SlabHeaderAccount): number | null {
  const bitmapBase = SLAB_OFFSET_BID_BITMAP;
  if (header.instrumentKind === INSTRUMENT_BINARY_OUTCOME || header.ringWordOffset === 0) {
    for (let w1 = SLAB_L1_WORDS - 1; w1 >= 0; w1 -= 1) {
      const s = readBitmapL1Word(view, bitmapBase, w1);
      if (s !== 0n) {
        const b1 = msb64BigInt(s);
        const w2 = (w1 << 6) + b1;
        if (w2 < SLAB_L2_WORDS) {
          const word2 = readBitmapL2Word(view, bitmapBase, w2);
          if (word2 !== 0n) {
            const b2 = msb64BigInt(word2);
            const tick = (w2 << 6) + b2;
            if (tick < SLAB_MAX_TICKS) return tick;
          }
        }
      }
    }
    return null;
  }

  const pivot = header.ringWordOffset;
  for (let w2 = pivot - 1; w2 >= 0; w2 -= 1) {
    const word = readBitmapL2Word(view, bitmapBase, w2);
    if (word !== 0n) return (w2 << 6) + msb64BigInt(word);
  }
  for (let w2 = SLAB_PERP_ACTIVE_WORDS - 1; w2 >= pivot; w2 -= 1) {
    const word = readBitmapL2Word(view, bitmapBase, w2);
    if (word !== 0n) return (w2 << 6) + msb64BigInt(word);
  }
  return null;
}

/**
 * $O(1)$ best physical ask tick discovery using hierarchical L1/L2 bitmaps (`slab.rs`).
 */
export function slabBestAskPhysTick(view: DataView, header: SlabHeaderAccount): number | null {
  const bitmapBase = SLAB_OFFSET_ASK_BITMAP;
  if (header.instrumentKind === INSTRUMENT_BINARY_OUTCOME || header.ringWordOffset === 0) {
    for (let w1 = 0; w1 < SLAB_L1_WORDS; w1 += 1) {
      const s = readBitmapL1Word(view, bitmapBase, w1);
      if (s !== 0n) {
        const b1 = ctz64BigInt(s);
        const w2 = (w1 << 6) + b1;
        if (w2 < SLAB_L2_WORDS) {
          const word2 = readBitmapL2Word(view, bitmapBase, w2);
          if (word2 !== 0n) {
            const b2 = ctz64BigInt(word2);
            const tick = (w2 << 6) + b2;
            if (tick < SLAB_MAX_TICKS) return tick;
          }
        }
      }
    }
    return null;
  }

  const pivot = header.ringWordOffset;
  for (let w2 = pivot; w2 < SLAB_PERP_ACTIVE_WORDS; w2 += 1) {
    const word = readBitmapL2Word(view, bitmapBase, w2);
    if (word !== 0n) return (w2 << 6) + ctz64BigInt(word);
  }
  for (let w2 = 0; w2 < pivot; w2 += 1) {
    const word = readBitmapL2Word(view, bitmapBase, w2);
    if (word !== 0n) return (w2 << 6) + ctz64BigInt(word);
  }
  return null;
}

function collectActiveTicks(
  view: DataView,
  header: SlabHeaderAccount,
  isBid: boolean
): number[] {
  const bitmapBase = isBid ? SLAB_OFFSET_BID_BITMAP : SLAB_OFFSET_ASK_BITMAP;
  const ticks: number[] = [];

  for (let w1 = 0; w1 < SLAB_L1_WORDS; w1 += 1) {
    let s1 = readBitmapL1Word(view, bitmapBase, w1);
    while (s1 !== 0n) {
      const b1 = ctz64BigInt(s1);
      s1 &= s1 - 1n;
      const w2 = (w1 << 6) + b1;
      if (w2 >= SLAB_L2_WORDS) continue;
      let w2Val = readBitmapL2Word(view, bitmapBase, w2);
      while (w2Val !== 0n) {
        const b2 = ctz64BigInt(w2Val);
        w2Val &= w2Val - 1n;
        const tick = (w2 << 6) + b2;
        if (tick < SLAB_MAX_TICKS) ticks.push(tick);
      }
    }
  }

  ticks.sort((a, b) => {
    const ga = slabPhysTickToGlobalTick(header, a);
    const gb = slabPhysTickToGlobalTick(header, b);
    if (ga === gb) return 0;
    return isBid ? (ga > gb ? -1 : 1) : ga < gb ? -1 : 1;
  });
  return ticks;
}

export interface AggregateSlabOptions {
  depth?: number;
  markTickBps?: number;
  maxMakerPrefixes?: number;
  /** When `true`, skip resting `ORDER_FLAG_RPI` orders (matching public `0x40` takers). */
  excludeRpi?: boolean;
}

/**
 * Aggregate L2 depth and ordered maker margin prefixes from a raw 128KB `OrderbookSlab` buffer
 * via $O(1)$ bitmap traversal (`0` scanning of empty ticks, skips `ORDER_FLAG_EVICTED_ORPHAN`).
 */
export function aggregateSlabL2Depth(
  bytes: Uint8Array,
  options: AggregateSlabOptions = {}
): SlabL2Snapshot {
  const view = makeView(bytes, ORDERBOOK_SLAB_SIZE, "OrderbookSlab");
  const header = decodeSlabHeader(bytes);
  const maxDepth = options.depth ?? 100;
  const maxMakers = options.maxMakerPrefixes ?? 16;

  const activeOrders: OrderSlotData[] = [];

  const scanSide = (isBid: boolean): { levels: SlabL2Level[]; makerPrefixes: bigint[] } => {
    const rawTicks = collectActiveTicks(view, header, isBid);
    const levelMap = new Map<string, SlabL2Level>();
    const makerPrefixes: bigint[] = [];
    const seenMakers = new Set<bigint>();
    const seenSlots = new Set<number>();

    for (const physTick of rawTicks) {
      const tl = readTickLevel(view, physTick);
      const globalTick = slabPhysTickToGlobalTick(header, physTick);
      const expectedEpoch =
        header.instrumentKind === INSTRUMENT_BINARY_OUTCOME
          ? physTick >> 6
          : Number((globalTick >> 6n) & 0xffffn);
      if (tl.wordEpoch !== expectedEpoch || tl.headSlot === SENTINEL_SLOT) {
        continue;
      }

      let curr = tl.headSlot;
      let guard = 0;
      while (curr !== SENTINEL_SLOT && curr < SLAB_MAX_ORDERS && guard < SLAB_MAX_ORDERS) {
        guard += 1;
        const slot = readOrderSlot(view, curr);
        seenSlots.add(curr);
        curr = slot.nextSlot;

        if ((slot.flags & ORDER_FLAG_ACTIVE) === 0) continue;
        if ((slot.flags & ORDER_FLAG_EVICTED_ORPHAN) !== 0) continue;
        const isRpi = (slot.flags & ORDER_FLAG_RPI) !== 0;
        if (options.excludeRpi && isRpi) continue;

        activeOrders.push(slot);

        const isOraclePegged = (slot.flags & ORDER_FLAG_ORACLE_PEGGED) !== 0;
        const isSyntheticNo = (slot.flags & ORDER_FLAG_SYNTHETIC_NO) !== 0;

        let effGlobalTick = globalTick;
        let effPriceBps =
          header.instrumentKind === INSTRUMENT_BINARY_OUTCOME
            ? physTick
            : Number(globalTick - header.baseGlobalTick);

        if (isOraclePegged && options.markTickBps !== undefined) {
          if (header.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
            const clamped = Math.max(1, Math.min(9_999, options.markTickBps + slot.pegOrTtlSlots));
            effPriceBps = clamped;
            effGlobalTick = BigInt(clamped);
          } else {
            effGlobalTick = BigInt(options.markTickBps + slot.pegOrTtlSlots);
            effPriceBps = Number(effGlobalTick - header.baseGlobalTick);
          }
        }

        const key = effGlobalTick.toString();
        let lvl = levelMap.get(key);
        if (!lvl) {
          lvl = {
            physTick,
            globalTick: effGlobalTick,
            priceBps: effPriceBps,
            directLots: 0n,
            syntheticNoLots: 0n,
            oraclePeggedLots: 0n,
            rpiLots: 0n,
            totalLots: 0n,
            orderCount: 0,
            makerMarginPrefixes: [],
          };
          levelMap.set(key, lvl);
        }

        if (isSyntheticNo) {
          lvl.syntheticNoLots += slot.qtyLots;
        } else {
          lvl.directLots += slot.qtyLots;
        }
        if (isOraclePegged) {
          lvl.oraclePeggedLots += slot.qtyLots;
        }
        if (isRpi) {
          lvl.rpiLots = (lvl.rpiLots ?? 0n) + slot.qtyLots;
        }
        lvl.totalLots += slot.qtyLots;
        lvl.orderCount += 1;

        if (!lvl.makerMarginPrefixes.includes(slot.ownerMarginPrefix)) {
          lvl.makerMarginPrefixes.push(slot.ownerMarginPrefix);
        }
        if (!seenMakers.has(slot.ownerMarginPrefix) && makerPrefixes.length < maxMakers) {
          seenMakers.add(slot.ownerMarginPrefix);
          makerPrefixes.push(slot.ownerMarginPrefix);
        }
      }
    }

    // Kill-Shot #3: Walk HumidiFi-style intrusive `OraclePegged` doubly-linked list (`0-CU` repricing!)
    const pegHead = isBid ? header.oraclePegHeadBid : header.oraclePegHeadAsk;
    let pegCurr = pegHead;
    let pegGuard = 0;
    const anchorTick =
      options.markTickBps !== undefined
        ? BigInt(options.markTickBps)
        : header.lastOracleMarkTick > 0n
        ? header.lastOracleMarkTick
        : header.instrumentKind === INSTRUMENT_BINARY_OUTCOME
        ? 5_000n
        : header.baseGlobalTick + 5_000n;
    while (pegCurr !== SENTINEL_SLOT && pegCurr < SLAB_MAX_ORDERS && pegGuard < SLAB_MAX_ORDERS) {
      pegGuard += 1;
      const slotIdx = pegCurr;
      const slot = readOrderSlot(view, slotIdx);
      pegCurr = slot.nextSlot;
      if (
        seenSlots.has(slotIdx) ||
        (slot.flags & ORDER_FLAG_ORACLE_PEGGED) === 0 ||
        Boolean(slot.flags & ORDER_FLAG_IS_BID) !== isBid ||
        (slot.flags & ORDER_FLAG_ACTIVE) === 0 ||
        (slot.flags & ORDER_FLAG_EVICTED_ORPHAN) !== 0
      ) {
        if ((slot.flags & ORDER_FLAG_ORACLE_PEGGED) === 0) break;
        continue;
      }
      seenSlots.add(slotIdx);
      const isRpi = (slot.flags & ORDER_FLAG_RPI) !== 0;
      if (options.excludeRpi && isRpi) continue;
      activeOrders.push(slot);
      const isSyntheticNo = (slot.flags & ORDER_FLAG_SYNTHETIC_NO) !== 0;
      const rawEff = anchorTick + BigInt(slot.pegOrTtlSlots);
      let effGlobalTick: bigint;
      if (header.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
        const clamped = rawEff < 1n ? 1n : rawEff > 9_999n ? 9_999n : rawEff;
        const cap = BigInt(Math.max(1, Math.min(9_999, slot.priceBps)));
        // `[G3-P1-7]`: Mirror Rust `effective_pegged_global_tick` Binary escrow cap!
        if (isBid && !isSyntheticNo) {
          effGlobalTick = clamped < cap ? clamped : cap;
        } else if (!isBid && isSyntheticNo) {
          effGlobalTick = clamped > cap ? clamped : cap;
        } else {
          effGlobalTick = clamped;
        }
      } else {
        effGlobalTick = rawEff < 1n ? 1n : rawEff;
      }
      const effPriceBps =
        header.instrumentKind === INSTRUMENT_BINARY_OUTCOME
          ? Number(effGlobalTick)
          : Number(effGlobalTick - header.baseGlobalTick);
      const key = effGlobalTick.toString();
      let lvl = levelMap.get(key);
      if (!lvl) {
        lvl = {
          physTick: slot.priceBps,
          globalTick: effGlobalTick,
          priceBps: effPriceBps,
          directLots: 0n,
          syntheticNoLots: 0n,
          oraclePeggedLots: 0n,
          rpiLots: 0n,
          totalLots: 0n,
          orderCount: 0,
          makerMarginPrefixes: [],
        };
        levelMap.set(key, lvl);
      }
      if (isSyntheticNo) {
        lvl.syntheticNoLots += slot.qtyLots;
      } else {
        lvl.directLots += slot.qtyLots;
      }
      lvl.oraclePeggedLots += slot.qtyLots;
      if (isRpi) {
        lvl.rpiLots = (lvl.rpiLots ?? 0n) + slot.qtyLots;
      }
      lvl.totalLots += slot.qtyLots;
      lvl.orderCount += 1;
      if (!lvl.makerMarginPrefixes.includes(slot.ownerMarginPrefix)) {
        lvl.makerMarginPrefixes.push(slot.ownerMarginPrefix);
      }
      if (!seenMakers.has(slot.ownerMarginPrefix) && makerPrefixes.length < maxMakers) {
        seenMakers.add(slot.ownerMarginPrefix);
        makerPrefixes.push(slot.ownerMarginPrefix);
      }
    }

    const levels = Array.from(levelMap.values());
    levels.sort((a, b) => {
      if (a.globalTick === b.globalTick) return 0;
      return isBid ? (a.globalTick > b.globalTick ? -1 : 1) : a.globalTick < b.globalTick ? -1 : 1;
    });

    return {
      levels: levels.slice(0, maxDepth),
      makerPrefixes,
    };
  };

  const bidRes = scanSide(true);
  const askRes = scanSide(false);

  return {
    header,
    bestBidTick: slabBestBidPhysTick(view, header),
    bestAskTick: slabBestAskPhysTick(view, header),
    bids: bidRes.levels,
    asks: askRes.levels,
    topBidMakerPrefixes: bidRes.makerPrefixes,
    topAskMakerPrefixes: askRes.makerPrefixes,
    activeOrders,
  };
}

/**
 * Project canonical `YES`-space L2 levels into `NO`-space via involution `p_NO = 10000 - p_YES`.
 * Canonical `YES` Asks become `NO` Bids (`Buy NO` view); canonical `YES` Bids become `NO` Asks (`Sell NO` view).
 */
export function projectNoInvolutionLevels(snapshot: SlabL2Snapshot): {
  noBids: Array<SlabL2Level & { noPriceBps: number }>;
  noAsks: Array<SlabL2Level & { noPriceBps: number }>;
} {
  const noBids = snapshot.asks
    .map((lvl) => ({ ...lvl, noPriceBps: 10_000 - lvl.priceBps }))
    .sort((a, b) => b.noPriceBps - a.noPriceBps);
  const noAsks = snapshot.bids
    .map((lvl) => ({ ...lvl, noPriceBps: 10_000 - lvl.priceBps }))
    .sort((a, b) => a.noPriceBps - b.noPriceBps);
  return { noBids, noAsks };
}

// ============================================================================
// 4. MARGIN ACCOUNT (`1,280 B`) & SPAN HEALTH EVALUATION
// ============================================================================

export interface PerpPositionSlotData {
  slotIdx: number;
  baseLots: bigint;
  quoteEntryMicroUsdc: bigint;
  lastCumFundingQ64: bigint;
  entryMarkQ64: bigint;
  lockedBidLots: bigint;
  lockedAskLots: bigint;
  realizedPnlMicro: bigint;
  cachedMarkPriceQ64: bigint;
  marketId: number;
  riskGroupId: number;
  isActive: boolean;
  /** True iff this slot holds an unresolved Contingent Perp with escrowed `realizedPnlMicro` (`[G3.5-P1-5]`) */
  isContingentSlot: boolean;
  /** True iff `accountFlags` bit `4 + slotIdx` is armed for Invention #4B anomaly profit cooldown */
  isAnomalyProfitSlot: boolean;
  oiMultInitBps: number;
  oiMultMaintBps: number;
}

export interface OutcomePositionSlotData {
  slotIdx: number;
  yesLots: bigint;
  noLots: bigint;
  parametricStrikeQ64: bigint;
  lastCumTailFundingQ64: bigint;
  trancheTraderCollateralMicro: bigint;
  trancheTailDebtMicro: bigint;
  expiryTsS: bigint;
  lockedOrderLots: bigint;
  marketId: number;
  collarFloorBps: number;
  collarLiqBufferBps: number;
  cachedMarkProbBps: number;
  cachedScoreZBps: number;
  cachedPhiZBps: number;
  riskGroupId: number;
  leverageMode: number;
  comparisonOp: number;
  isActive: boolean;
}

export interface MarginAccountData {
  discriminator: bigint;
  owner: string;
  ownerBytes: Uint8Array;
  delegate: string;
  delegateBytes: Uint8Array;
  usdcBalanceMicro: bigint;
  solLamports: bigint;
  jitosolLamports: bigint;
  lockedOrderUsdcMicro: bigint;
  lastHealthSlot: bigint;
  hasActiveCollateralExt: boolean;
  collateralExtCachedValueMicro: bigint;
  subaccountId: number;
  activePerpMask: number;
  activeOutcomeMask: number;
  accountFlags: number;
  /** Invention #4B: 4-bit anomaly profit mask extracted from `accountFlags` bits `4..=7` */
  perpSlotAnomalyProfitMask: number;
  bump: number;
  openOrderCount: number;
  padHeader: bigint;
  perpPositions: PerpPositionSlotData[];
  outcomePositions: OutcomePositionSlotData[];
}

export function decodeMarginAccount(bytes: Uint8Array): MarginAccountData {
  const view = makeView(bytes, MARGIN_ACCOUNT_SIZE, "MarginAccount");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_MARGIN_ACCOUNT) {
    throw new Error(`Invalid MarginAccount discriminator: 0x${discriminator.toString(16)}`);
  }

  const accountFlags = view.getUint8(0x074);
  const perpPositions: PerpPositionSlotData[] = [];
  for (let i = 0; i < MAX_PERP_SLOTS; i += 1) {
    const base = 0x080 + i * 96;
    perpPositions.push({
      slotIdx: i,
      baseLots: view.getBigInt64(base + 0x00, true),
      quoteEntryMicroUsdc: view.getBigInt64(base + 0x08, true),
      lastCumFundingQ64: readAlignedI128(view, base + 0x10),
      entryMarkQ64: readAlignedI128(view, base + 0x20),
      lockedBidLots: view.getBigUint64(base + 0x30, true),
      lockedAskLots: view.getBigUint64(base + 0x38, true),
      realizedPnlMicro: view.getBigInt64(base + 0x40, true),
      cachedMarkPriceQ64: readAlignedI128(view, base + 0x48),
      marketId: view.getUint16(base + 0x58, true),
      riskGroupId: view.getUint8(base + 0x5a),
      isActive: view.getUint8(base + 0x5b) !== 0,
      isContingentSlot: (accountFlags & (1 << i)) !== 0,
      isAnomalyProfitSlot: (accountFlags & (1 << (4 + i))) !== 0,
      oiMultInitBps: view.getUint16(base + 0x5c, true),
      oiMultMaintBps: view.getUint16(base + 0x5e, true),
    });
  }

  const outcomePositions: OutcomePositionSlotData[] = [];
  for (let i = 0; i < MAX_OUTCOME_SLOTS; i += 1) {
    const base = 0x200 + i * 96;
    outcomePositions.push({
      slotIdx: i,
      yesLots: view.getBigInt64(base + 0x00, true),
      noLots: view.getBigInt64(base + 0x08, true),
      parametricStrikeQ64: readAlignedI128(view, base + 0x10),
      lastCumTailFundingQ64: readAlignedI128(view, base + 0x20),
      trancheTraderCollateralMicro: view.getBigUint64(base + 0x30, true),
      trancheTailDebtMicro: view.getBigUint64(base + 0x38, true),
      expiryTsS: view.getBigInt64(base + 0x40, true),
      lockedOrderLots: view.getBigUint64(base + 0x48, true),
      marketId: view.getUint16(base + 0x50, true),
      collarFloorBps: view.getUint16(base + 0x52, true),
      collarLiqBufferBps: view.getUint16(base + 0x54, true),
      cachedMarkProbBps: view.getUint16(base + 0x56, true),
      cachedScoreZBps: view.getInt16(base + 0x58, true),
      cachedPhiZBps: view.getUint16(base + 0x5a, true),
      riskGroupId: view.getUint8(base + 0x5c),
      leverageMode: view.getUint8(base + 0x5d),
      comparisonOp: view.getUint8(base + 0x5e),
      isActive: view.getUint8(base + 0x5f) !== 0,
    });
  }

  const lastHealthSlot = view.getBigUint64(0x068, true);
  const hasActiveCollateralExt = (lastHealthSlot & MARGIN_ACTIVE_PLEDGE_BIT) !== 0n;
  const collateralExtCachedValueMicro = hasActiveCollateralExt
    ? lastHealthSlot & MARGIN_PLEDGE_VALUE_MASK
    : 0n;

  return {
    discriminator,
    owner: readPubkeyBase58(bytes, 0x008),
    ownerBytes: readPubkeyBytes(bytes, 0x008),
    delegate: readPubkeyBase58(bytes, 0x028),
    delegateBytes: readPubkeyBytes(bytes, 0x028),
    usdcBalanceMicro: view.getBigInt64(0x048, true),
    solLamports: view.getBigUint64(0x050, true),
    jitosolLamports: view.getBigUint64(0x058, true),
    lockedOrderUsdcMicro: view.getBigUint64(0x060, true),
    lastHealthSlot,
    hasActiveCollateralExt,
    collateralExtCachedValueMicro,
    subaccountId: view.getUint16(0x070, true),
    activePerpMask: view.getUint8(0x072),
    activeOutcomeMask: view.getUint8(0x073),
    accountFlags,
    perpSlotAnomalyProfitMask: (accountFlags >>> 4) & 0x0f,
    bump: view.getUint8(0x075),
    openOrderCount: view.getUint16(0x076, true),
    padHeader: view.getBigUint64(0x078, true),
    perpPositions,
    outcomePositions,
  };
}

/**
 * Helper checking `MarginAccount.account_flags` bit `4 + slotIdx` (Invention #4B).
 */
export function isPerpSlotAnomalyProfit(
  margin: Pick<MarginAccountData, "accountFlags">,
  slotIdx: number
): boolean {
  if (slotIdx < 0 || slotIdx >= MAX_PERP_SLOTS) return false;
  return (margin.accountFlags & (1 << (4 + slotIdx))) !== 0;
}

// ============================================================================
// 5. LIQUIDITY VAULT (`512 B`) & LP POSITION (`128 B`)
// ============================================================================

export interface LiquidityVaultAccount {
  discriminator: bigint;
  usdcTokenVault: string;
  totalEquityMicroUsdc: bigint;
  lockedExposureMicroUsdc: bigint;
  totalLpShares: bigint;
  accUsdcPerShareQ64: bigint;
  marketExposureMicroUsdc: bigint[];
  groupExposureMicroUsdc: [bigint, bigint, bigint, bigint];
  maxSingleMarketCapBps: number;
  maxGroupCapBps: number;
  maxUtilizationBps: number;
  cooldownSeconds: number;
  vaultKind: number;
  bump: number;
  tokenVaultBump: number;
}

export function decodeLiquidityVault(bytes: Uint8Array): LiquidityVaultAccount {
  const view = makeView(bytes, LIQUIDITY_VAULT_SIZE, "LiquidityVault");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_LIQUIDITY_VAULT) {
    throw new Error(`Invalid LiquidityVault discriminator: 0x${discriminator.toString(16)}`);
  }

  const marketExposureMicroUsdc: bigint[] = [];
  for (let i = 0; i < 32; i += 1) {
    marketExposureMicroUsdc.push(view.getBigUint64(0x050 + i * 8, true));
  }

  return {
    discriminator,
    usdcTokenVault: readPubkeyBase58(bytes, 0x008),
    totalEquityMicroUsdc: view.getBigUint64(0x028, true),
    lockedExposureMicroUsdc: view.getBigUint64(0x030, true),
    totalLpShares: view.getBigUint64(0x038, true),
    accUsdcPerShareQ64: readAlignedI128(view, 0x040),
    marketExposureMicroUsdc,
    groupExposureMicroUsdc: [
      view.getBigUint64(0x150, true),
      view.getBigUint64(0x158, true),
      view.getBigUint64(0x160, true),
      view.getBigUint64(0x168, true),
    ],
    maxSingleMarketCapBps: view.getUint16(0x170, true),
    maxGroupCapBps: view.getUint16(0x172, true),
    maxUtilizationBps: view.getUint16(0x174, true),
    cooldownSeconds: view.getUint16(0x176, true),
    vaultKind: view.getUint8(0x178),
    bump: view.getUint8(0x179),
    tokenVaultBump: view.getUint8(0x17a),
  };
}

export interface LpPositionAccount {
  discriminator: bigint;
  owner: string;
  vaultOrMarket: string;
  lpShares: bigint;
  rewardDebtUsdcQ64: bigint;
  rewardDebtYesQ64: bigint;
  rewardDebtNoQ64: bigint;
}

export function decodeLpPosition(bytes: Uint8Array): LpPositionAccount {
  const view = makeView(bytes, LP_POSITION_SIZE, "LpPosition");
  const discriminator = view.getBigUint64(0x00, true);
  if (discriminator !== DISC_LP_POSITION) {
    throw new Error(`Invalid LpPosition discriminator: 0x${discriminator.toString(16)}`);
  }
  return {
    discriminator,
    owner: readPubkeyBase58(bytes, 0x08),
    vaultOrMarket: readPubkeyBase58(bytes, 0x28),
    lpShares: view.getBigUint64(0x48, true),
    rewardDebtUsdcQ64: readAlignedI128(view, 0x50),
    rewardDebtYesQ64: readAlignedI128(view, 0x60),
    rewardDebtNoQ64: readAlignedI128(view, 0x70),
  };
}

// ============================================================================
// 6. HIGH-LEVEL SPAN PORTFOLIO EVALUATOR & HYBRID SWEEP SIMULATOR
// ============================================================================

export interface SpanEvaluationSummary {
  healthBps: bigint;
  healthQ64: bigint;
  weightedCollateralMicro: bigint;
  unrealizedPnlMicro: bigint;
  /** Linearly-unwarmed anomaly cooldown profit deducted on Initial Margin (`0n` on Maintenance Margin) */
  unwarmedAnomalyProfitMicro?: bigint;
  equityMicro: bigint;
  totalMarginReqMicro: bigint;
  groupDetails: [SpanGroupEvalDetail, SpanGroupEvalDetail, SpanGroupEvalDetail];
  macroReqMicro: bigint;
  isLiquidatable: boolean;
}

const MIN_IV_AMM_L_EFF_Q64 = 1_000n * ONE_Q64;
const I64_MAX_LOCAL = 9_223_372_036_854_775_807n;

function isMarketIvEligible(
  global: GlobalConfigAccount,
  m: MarketStateAccount,
  nowTsS: bigint
): boolean {
  return (
    m.instrumentKind === INSTRUMENT_BINARY_OUTCOME &&
    m.resolutionKind === RESOLUTION_PARAMETRIC_PYTH &&
    m.marketStatus === MARKET_STATUS_ACTIVE &&
    m.ammLEffQ64 >= MIN_IV_AMM_L_EFF_Q64 &&
    m.expiryTsS > 0n &&
    m.expiryTsS - nowTsS >= MIN_IV_TAU_S &&
    m.pythLazerFeedId !== 0 &&
    (global.solLazerFeedId === 0 ||
      (m.riskGroupId === 0
        ? m.pythLazerFeedId === global.solLazerFeedId
        : m.pythLazerFeedId !== global.solLazerFeedId))
  );
}

/**
 * Exact TypeScript mirror of `meridian_core::clearing::compute_group_effective_radius_bps`
 * combining endogenous `pm-AMM` implied volatility and `Jump-CVaR` (`Invention #4A`).
 */
export function computeGroupEffectiveRadiusBps(
  global: GlobalConfigAccount,
  g: number,
  markets: readonly MarketStateAccount[],
  nowTsS: bigint,
  isMaintenance: boolean
): number {
  const baseRadiusBps = isMaintenance
    ? global.groupMaintRadiusBps[g]!
    : global.groupInitRadiusBps[g]!;
  let groupSigmaImpBps = global.groupImpliedVolBps?.[g] ?? 0;
  if (!isMaintenance) {
    for (const m of markets) {
      if (m.riskGroupId === g && isMarketIvEligible(global, m, nowTsS)) {
        if (m.impliedVolBps > groupSigmaImpBps) {
          groupSigmaImpBps = m.impliedVolBps;
        }
      }
    }
  }
  const ivR = effectiveStressRadiusBps(baseRadiusBps, groupSigmaImpBps, isMaintenance);
  // `[G3.8c-P0-3]`: Gate `Jump-CVaR` strictly to Initial Margin (`!isMaintenance`), matching
  // Rust `clearing.rs` so a flash Binary swap can NEVER spike Maintenance Margin!
  if (isMaintenance) {
    return ivR;
  }
  const spotMicro = maxBigInt(global.groupSpotPriceQ64[g]! >> 64n, 0n);
  if (spotMicro <= 0n || markets.length === 0) {
    return ivR;
  }

  const expSlots: bigint[] = [];
  for (const m of markets) {
    if (
      m.riskGroupId !== g ||
      !isMarketIvEligible(global, m, nowTsS) ||
      m.indexPriceQ64 >> 64n <= 0n ||
      m.dEffMicroUsdc <= 0n ||
      m.parametricStrikeQ64 >> 64n <= 0n
    ) {
      continue;
    }
    const exp = m.expiryTsS;
    if (expSlots.includes(exp)) continue;
    if (expSlots.length < 2) {
      expSlots.push(exp);
      expSlots.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } else if (exp < expSlots[0]!) {
      expSlots[1] = expSlots[0]!;
      expSlots[0] = exp;
    } else if (exp < expSlots[1]!) {
      expSlots[1] = exp;
    }
  }

  if (expSlots.length === 0) {
    return ivR;
  }

  let cvarMax = Math.max(baseRadiusBps, 100);
  for (const targetExp of expSlots) {
    const cohort: JumpCvarStrike[] = [];
    for (const m of markets) {
      if (cohort.length >= 5) break;
      if (
        m.riskGroupId === g &&
        isMarketIvEligible(global, m, nowTsS) &&
        m.indexPriceQ64 >> 64n > 0n &&
        m.dEffMicroUsdc > 0n &&
        m.expiryTsS === targetExp
      ) {
        const strikeMicro = maxBigInt(m.parametricStrikeQ64 >> 64n, 0n);
        if (strikeMicro <= 0n) continue;
        const markProbBps = Math.max(1, Math.min(9_999, q64ToBpsFloor(m.markPriceQ64)));
        cohort.push({
          strikeMicro,
          markProbBps,
          comparisonOp: m.comparisonOp,
          dEffMicro: m.dEffMicroUsdc,
        });
      }
    }
    if (cohort.length > 0) {
      const r = computeJumpCvarRadiusBps({
        spotMicro,
        baseRadiusBps,
        tauRemSec: maxBigInt(targetExp - nowTsS, 0n),
        strikes: cohort,
        isMaintenance,
      });
      if (r > cvarMax) cvarMax = r;
    }
  }

  const baseFloor = Math.max(baseRadiusBps, 100);
  const rawMax = Math.max(ivR, cvarMax);
  if (!isMaintenance) {
    return Math.max(baseFloor, Math.min(rawMax, 5_000));
  }
  const mmCap = Math.min(baseFloor + Math.floor(baseFloor / 4), 4_000);
  return Math.max(baseFloor, Math.min(rawMax, mmCap));
}

/**
 * Exact TypeScript mirror of `meridian_core::clearing::compute_equation_perp_standalone_req_micro`
 * (`Invention #5` Rational Market Equations + `Gate 5 #6B` DV01 par-floor + fail-closed unknown op).
 */
export function computeEquationPerpStandaloneReqMicro(
  market: MarketStateAccount,
  effLots: bigint,
  markMicro: bigint,
  groupRadiusBps: number,
  oiMultBps: number,
  markets: readonly MarketStateAccount[],
  isMaintenance = false
): bigint {
  const absB = effLots < 0n ? -effLots : effLots;
  if (absB === 0n) return 0n;
  const mVal = maxBigInt(markMicro, 1n);
  const rG = BigInt(Math.max(groupRadiusBps, 100));
  const oiVal = BigInt(Math.max(oiMultBps, 10_000));

  switch (market.eqOp) {
    case EQ_OP_RATIO:
    case EQ_OP_SPREAD:
    case EQ_OP_PRODUCT: {
      const rEq = clampBigInt(rG * 2n, 200n, 5_000n);
      const req = (absB * mVal * rEq * oiVal) / 100_000_000n;
      return minBigInt(req, I64_MAX_LOCAL);
    }
    case EQ_OP_PROB_WEIGHTED: {
      const evMkt = markets.find(
        (m) =>
          m.marketId === market.eqLinkedEventMktId &&
          m.instrumentKind === INSTRUMENT_BINARY_OUTCOME
      );
      const evResolvedAndSnapped =
        evMkt !== undefined &&
        evMkt.marketStatus === MARKET_STATUS_RESOLVED &&
        market.expiryPrintFrozen;
      if (evResolvedAndSnapped) {
        const req = (absB * mVal * rG * oiVal) / 100_000_000n;
        return minBigInt(req, I64_MAX_LOCAL);
      }
      if (effLots > 0n) {
        return minBigInt(absB * mVal, I64_MAX_LOCAL);
      }
      const sMaxMicro = clampBigInt(
        maxBigInt(market.indexPriceQ64 >> 64n, mVal),
        mVal,
        MAX_EQ_MARK_MICRO_USDC
      );
      const binaryCorner = absB * saturatingSubU64(sMaxMicro, mVal);
      const spotStress = (absB * sMaxMicro * rG * oiVal) / 100_000_000n;
      return minBigInt(binaryCorner + spotStress, I64_MAX_LOCAL);
    }
    case EQ_OP_FUNDING_RATE_EMA: {
      // Gate 5 `#6B` (`B-P1-4`, `G5-P1-7`): Standalone DV01 par-floor margin (`15%-45% MM < 25%-50% IM`
      // on `max(mark, par, unit_100pct)`, strictly non-inverting for all `maintRadius <= initRadius`).
      const rFund = isMaintenance
        ? clampBigInt(rG * 2n, 1_500n, 4_500n)
        : clampBigInt((rG * 5n) / 2n, 2_500n, 5_000n);
      const parMicro =
        market.fundingParMicroUsdc !== undefined && market.fundingParMicroUsdc > 0n
          ? market.fundingParMicroUsdc
          : fundingParMicro(market.eqFeedBId) ?? 100_000_000n;
      const unitMicro =
        market.fundingUnit100PctMicroUsdc !== undefined && market.fundingUnit100PctMicroUsdc > 0n
          ? market.fundingUnit100PctMicroUsdc
          : fundingUnit100PctMicro(market.eqScaleExp) ?? 100_000_000n;
      const refMicro = maxBigInt(maxBigInt(mVal, parMicro), unitMicro);
      let req = (absB * refMicro * rFund * oiVal) / 100_000_000n;
      if (effLots > 0n) {
        // Long loss is strictly capped down to the `$1.00` hard floor
        const maxLongLoss = absB * saturatingSubU64(mVal, 1_000_000n);
        req = minBigInt(req, maxLongLoss);
      }
      return minBigInt(req, I64_MAX_LOCAL);
    }
    // Fail-closed on unknown equation ops (`B-P1-4`, `#104`)!
    default:
      return I64_MAX_LOCAL;
  }
}

/**
 * Exact TypeScript mirror of `meridian_core::clearing::resolve_perp_mark_micro` (`[G3.8c-P0-1/P1-3a]`):
 * derives live `PROB_WEIGHTED` mark (`(S_A * 10^k) * P_live`, `scaleExp = 0`) without double-scaling.
 */
export function resolvePerpMarkMicro(
  liveMkt: MarketStateAccount | undefined,
  cachedMarkPriceQ64: bigint,
  gSpot: bigint,
  markets: readonly MarketStateAccount[]
): bigint {
  if (liveMkt && liveMkt.instrumentKind !== INSTRUMENT_BINARY_OUTCOME) {
    if (liveMkt.eqOp === EQ_OP_PROB_WEIGHTED) {
      const evMkt = markets.find(
        (m) =>
          m.marketId === liveMkt.eqLinkedEventMktId &&
          m.instrumentKind === INSTRUMENT_BINARY_OUTCOME
      );
      if (evMkt) {
        const sA = maxBigInt(liveMkt.indexPriceQ64 >> 64n, 0n);
        if (sA > 0n) {
          const pLiveQ64 =
            evMkt.marketStatus === MARKET_STATUS_RESOLVED
              ? (BigInt(evMkt.resolvedOutcomeBps) << 64n) / 10_000n
              : clampBigInt(evMkt.markPriceQ64, 0n, ONE_Q64);
          const liveEq = evalMarketEquationMicroUsdc({
            eqOp: EQ_OP_PROB_WEIGHTED,
            priceAMicro: sA,
            priceBMicro: 0n,
            eventProbQ64: pLiveQ64,
            spreadBiasUsd: 0,
            scaleExp: 0,
            floorMicro: BigInt(Math.max(liveMkt.tickSizeMicroUsdc, 1)),
          });
          if (liveEq !== null) {
            return minBigInt(liveEq, I64_MAX_LOCAL);
          }
        }
      }
    }
    const live = liveMkt.markPriceQ64 >> 64n;
    if (live > 0n) {
      return live;
    }
  }
  if (gSpot > 0n) {
    return gSpot;
  }
  return maxBigInt(cachedMarkPriceQ64 >> 64n, 1n);
}

/**
 * Exact TypeScript mirror of `meridian_core::clearing::compute_unwarmed_anomaly_profit_micro`
 * (`Invention #4B`, strictly deducted on Initial Margin `!isMaintenance`, NEVER Maintenance Margin).
 */
export function computeUnwarmedAnomalyProfitMicro(
  margin: MarginAccountData,
  markets: readonly MarketStateAccount[],
  nowTsS: bigint
): bigint {
  let totalUnwarmed = 0n;
  for (let i = 0; i < margin.perpPositions.length; i += 1) {
    const p = margin.perpPositions[i]!;
    const armed = isPerpSlotAnomalyProfit(margin, i) || Boolean(p.isAnomalyProfitSlot);
    if (!p.isActive && !armed) continue;
    const pm = markets.find(
      (m) => m.marketId === p.marketId && m.instrumentKind !== INSTRUMENT_BINARY_OUTCOME
    );
    if (!pm || pm.isContingentPerp || pm.isMicroSlab) continue;
    const remS = BigInt(computeAnomalyCooldownRemainingS(pm, nowTsS));
    if (remS <= 0n) continue;

    let upnlPos = 0n;
    if (p.isActive && p.baseLots !== 0n) {
      const markMicro = maxBigInt(resolvePerpMarkMicro(pm, pm.markPriceQ64, 0n, markets), 1n);
      const cumNow = p.baseLots >= 0n ? pm.cumFundingLongQ64 : pm.cumFundingShortQ64;
      const pendingOwed = computePerpFundingOwedMicro(p.baseLots, cumNow - p.lastCumFundingQ64);
      const rawUpnl = p.baseLots * markMicro + p.quoteEntryMicroUsdc - pendingOwed;
      upnlPos = rawUpnl > 0n ? rawUpnl : 0n;
    }
    const rpnlPos = armed && p.realizedPnlMicro > 0n ? p.realizedPnlMicro : 0n;
    const combined = upnlPos + rpnlPos;
    if (combined > 0n) {
      const unwarmed = (combined * remS) / BigInt(ANOMALY_COOLDOWN_SEC);
      totalUnwarmed = minBigInt(totalUnwarmed + minBigInt(unwarmed, I64_MAX_LOCAL), I64_MAX_LOCAL);
    }
  }
  return totalUnwarmed;
}

/**
 * Exact 1-to-1 TypeScript mirror of `meridian_core::clearing::evaluate_margin_account_span_health_with_markets`.
 */
export function evaluateMarginAccountSpanHealth(
  global: GlobalConfigAccount,
  margin: MarginAccountData,
  nowTsS: bigint,
  isMaintenance: boolean,
  markets: readonly MarketStateAccount[] = []
): SpanEvaluationSummary {
  const solSpotMicro = maxBigInt(global.groupSpotPriceQ64[0] >> 64n, 1n);
  const jitoRateBps = Number(
    clampBigInt((global.jitosolExchangeRateQ64 * 10_000n) >> 64n, 10_000n, 20_000n)
  );
  const solW = isMaintenance ? global.solMaintWeightBps : global.solInitWeightBps;
  const jitoW = isMaintenance ? global.jitosolMaintWeightBps : global.jitosolInitWeightBps;

  // `[P0-05]`: Include `lockedOrderUsdcMicro` in total USDC collateral AND as 1-to-1 escrow requirement
  const weightedCollateralMicro = valueCollateralConservativeMicro({
    usdcMicro: margin.usdcBalanceMicro + margin.lockedOrderUsdcMicro,
    solLamports: margin.solLamports,
    jitosolLamports: margin.jitosolLamports,
    solMarkMicro: solSpotMicro,
    solConfBps: 20,
    solEmaMicro: solSpotMicro,
    jitoRateBps,
    jitoDexBps: jitoRateBps,
    solWeightBps: solW,
    jitoWeightBps: jitoW,
  });

  let unrealizedPnlMicro = 0n;
  let expiredUnsettledReqMicro = 0n;
  let hasActivePerp = false;
  const groupDetails: SpanGroupEvalDetail[] = [];

  for (let g = 0; g < 3; g += 1) {
    const gSpot = maxBigInt(global.groupSpotPriceQ64[g]! >> 64n, 1n);
    const radiusBps = computeGroupEffectiveRadiusBps(global, g, markets, nowTsS, isMaintenance);

    const perps: SpanPerpLeg[] = [];
    let contingentStandaloneReq = 0n;
    for (const p of margin.perpPositions) {
      if (p.isActive && p.riskGroupId === g) {
        const hasResting = !isMaintenance && (p.lockedBidLots > 0n || p.lockedAskLots > 0n);
        const isContSlot =
          Boolean(p.isContingentSlot) || ((margin.accountFlags & (1 << p.slotIdx)) !== 0);
        const hasEscrowedRpnl = isContSlot && p.realizedPnlMicro !== 0n;
        if (p.baseLots === 0n && p.quoteEntryMicroUsdc === 0n && !hasEscrowedRpnl && !hasResting) {
          continue;
        }
        const liveMkt = markets.find(
          (m) => m.marketId === p.marketId && m.instrumentKind !== INSTRUMENT_BINARY_OUTCOME
        );

        // `[G3-P1-7]` + `[G3-P0-1]` + `[G3.5-P1-5]` + `Gate 5 #7`: Mirror `clearing.rs` Event-Contingent & Micro-Slab classification!
        const isMicroSlot = Boolean(liveMkt && liveMkt.isMicroSlab);
        let contingentUnresolved = isMicroSlot;
        if (liveMkt && liveMkt.isContingentPerp) {
          const evMkt = markets.find(
            (m) =>
              m.marketId === liveMkt.contingentEventMarketId &&
              m.instrumentKind === INSTRUMENT_BINARY_OUTCOME
          );
          if (evMkt && evMkt.marketStatus === MARKET_STATUS_RESOLVED) {
            const condMet =
              liveMkt.contingentTriggerOutcome === 1
                ? evMkt.resolvedOutcomeBps === 10_000
                : liveMkt.contingentTriggerOutcome === 2
                ? evMkt.resolvedOutcomeBps === 0
                : false;
            if (!condMet) {
              continue; // Resolved AGAINST: exact $0.00 PnL and 0 req!
            }
          } else {
            contingentUnresolved = true;
          }
        } else if (!liveMkt && isContSlot) {
          contingentUnresolved = true;
        }

        // `[P0-04]` + `[G3.8c-P1-3a]`: Authoritative per-market mark price (incl. live `PROB_WEIGHTED`)!
        const liveMark = resolvePerpMarkMicro(liveMkt, p.cachedMarkPriceQ64, gSpot, markets);

        if (p.baseLots !== 0n || p.quoteEntryMicroUsdc !== 0n || hasEscrowedRpnl) {
          if (p.baseLots !== 0n) hasActivePerp = true;
          // Micro-slab positive escrow (`realizedPnlMicro >= 0`) is strictly excluded from margin equity (`#93`, `#99`)
          const escrowedRpnl = isContSlot && !isMicroSlot ? p.realizedPnlMicro : 0n;
          let slotPnl = p.baseLots * liveMark + p.quoteEntryMicroUsdc + escrowedRpnl;
          // `[P0-4]`: Include pending unsettled Perp funding in SPAN equity (standard & micro Perps)
          if (
            p.baseLots !== 0n &&
            (!isContSlot || isMicroSlot) &&
            liveMkt &&
            !liveMkt.isContingentPerp
          ) {
            const curCum =
              p.baseLots > 0n ? liveMkt.cumFundingLongQ64 : liveMkt.cumFundingShortQ64;
            slotPnl -= computePerpFundingOwedMicro(
              p.baseLots,
              curCum - p.lastCumFundingQ64
            );
          }
          unrealizedPnlMicro += contingentUnresolved ? minBigInt(slotPnl, 0n) : slotPnl;
        }
        const effLots = isMaintenance
          ? p.baseLots
          : (() => {
              const longWorst = p.baseLots + p.lockedBidLots;
              const shortWorst = p.baseLots - p.lockedAskLots;
              return (longWorst < 0n ? -longWorst : longWorst) >=
                (shortWorst < 0n ? -shortWorst : shortWorst)
                ? longWorst
                : shortWorst;
            })();
        if (effLots !== 0n) {
          const oiMult = Math.max(isMaintenance ? p.oiMultMaintBps : p.oiMultInitBps, 10_000);
          if (liveMkt && liveMkt.isEquationMarket) {
            // Invention #5 & #6B: NEVER cross-net equation perps into `perps`!
            contingentStandaloneReq += computeEquationPerpStandaloneReqMicro(
              liveMkt,
              effLots,
              liveMark,
              radiusBps,
              oiMult,
              markets,
              isMaintenance
            );
          } else if (isMicroSlot) {
            // Gate 5 `#7` (`R2`): Standalone micro-slab radius `max(r_g, 2000)` IM / `max(r_g, 1000)` MM!
            const microR = isMaintenance ? Math.max(radiusBps, 1_000) : Math.max(radiusBps, 2_000);
            const absLots = effLots < 0n ? -effLots : effLots;
            const notMicro = absLots * maxBigInt(liveMark, 1n);
            const reqMicro = (notMicro * BigInt(microR) * BigInt(oiMult)) / 100_000_000n;
            contingentStandaloneReq += minBigInt(reqMicro, I64_MAX_LOCAL);
          } else if (contingentUnresolved) {
            const absLots = effLots < 0n ? -effLots : effLots;
            const notMicro = absLots * maxBigInt(liveMark, 1n);
            const reqMicro =
              (notMicro * BigInt(Math.max(radiusBps, 100)) * BigInt(oiMult)) / 100_000_000n;
            contingentStandaloneReq += reqMicro;
          } else {
            perps.push({
              baseLots: effLots,
              markPriceMicro: liveMark,
              oiMultBps: oiMult,
            });
          }
        }
      }
    }

    const outcomes: SpanOutcomeLeg[] = [];
    for (const o of margin.outcomePositions) {
      const isMacroCorner = o.riskGroupId >= 3 || o.parametricStrikeQ64 < 2n << 64n;
      if (o.isActive && o.riskGroupId === g && !isMacroCorner) {
        const liveMkt = markets.find(
          (m) => m.marketId === o.marketId && m.instrumentKind === INSTRUMENT_BINARY_OUTCOME
        );
        const isCollar = o.leverageMode === LEVERAGE_MODE_TRANCHED_COLLAR;
        const driftedFloorBps = isCollar
          ? liveMkt
            ? computeLiveCollarDrift({
                yesLots: o.yesLots,
                collarFloorBps: o.collarFloorBps,
                collarLiqBufferBps: o.collarLiqBufferBps,
                trancheTraderCollateralMicro: o.trancheTraderCollateralMicro,
                trancheTailDebtMicro: o.trancheTailDebtMicro,
                lastCumTailFundingQ64: o.lastCumTailFundingQ64,
                marketCumTailFundingQ64: liveMkt.cumTailFundingQ64,
              }).driftedFloorBps
            : o.collarFloorBps
          : 0;

        // `[P0-3]`: Resolved outcomes value at exact redeemable payout with ZERO Perp cliff hedge credit!
        if (liveMkt && liveMkt.marketStatus === MARKET_STATUS_RESOLVED) {
          const resBps = Math.min(10_000, liveMkt.resolvedOutcomeBps);
          const yesL = maxBigInt(o.yesLots, 0n);
          const noL = maxBigInt(o.noLots, 0n);
          if (isCollar) {
            unrealizedPnlMicro +=
              yesL * BigInt(Math.max(0, resBps - driftedFloorBps)) * 100n +
              noL * BigInt(10_000 - resBps) * 100n;
          } else {
            unrealizedPnlMicro +=
              yesL * BigInt(resBps) * 100n + noL * BigInt(10_000 - resBps) * 100n;
          }
          continue;
        }

        const markProbBps = liveMkt
          ? Math.max(1, Math.min(9_999, q64ToBpsFloor(liveMkt.markPriceQ64)))
          : Math.max(1, Math.min(9_999, o.cachedMarkProbBps || 5_000));
        const effExpiryTsS = liveMkt ? liveMkt.expiryTsS : o.expiryTsS;

        let collarMarkMicro = 0n;
        if (isCollar) {
          const yesL = maxBigInt(o.yesLots, 0n);
          const netBps = BigInt(Math.max(0, markProbBps - driftedFloorBps));
          collarMarkMicro = yesL * netBps * 100n;
          unrealizedPnlMicro += collarMarkMicro;
        } else {
          const yesVal = maxBigInt(o.yesLots, 0n) * BigInt(markProbBps) * 100n;
          const noVal = maxBigInt(o.noLots, 0n) * BigInt(10_000 - markProbBps) * 100n;
          unrealizedPnlMicro += yesVal + noVal;
        }

        const leg: SpanOutcomeLeg = {
          yesLots: o.yesLots,
          noLots: o.noLots,
          strikePriceMicro: maxBigInt(o.parametricStrikeQ64 >> 64n, 1n),
          markProbBps,
          collarFloorBps: driftedFloorBps,
          phiZBps: Math.max(100, o.cachedPhiZBps),
          expiryTsS: effExpiryTsS,
          comparisonOp: o.comparisonOp,
          isTranchedCollar: isCollar,
          remainingTraderCollMicro: collarMarkMicro,
          pythLazerFeedId: liveMkt?.pythLazerFeedId ?? 0,
        };

        // `[P0-3]`: Expired-unsettled outcomes evaluate standalone `{0, 10_000}` 2-corner loss with 0 Perp hedge credit!
        if (effExpiryTsS > 0n && nowTsS >= effExpiryTsS) {
          expiredUnsettledReqMicro += outcomeTwoCornerLossMicro(leg);
          continue;
        }

        outcomes.push(leg);
      }
    }

    if (perps.length > 0 || outcomes.length > 0) {
      const detail = evaluateGroupSpanDetail({
        riskGroupId: g,
        spotMicro: gSpot,
        stressRadiusBps: Math.max(radiusBps, 100),
        nowTsS,
        perps,
        outcomes,
      });
      groupDetails.push({
        ...detail,
        requiredMarginMicro: detail.requiredMarginMicro + contingentStandaloneReq,
      });
    } else {
      groupDetails.push({
        riskGroupId: g,
        spotMicro: gSpot,
        worstLossMicro: 0n,
        basisFloorMicro: 0n,
        maxPsiBps: 10_000,
        requiredMarginMicro: contingentStandaloneReq,
        worstNodeLabel: "0.0%",
        nodes: [],
      });
    }
  }

  let macroReqMicro = margin.lockedOrderUsdcMicro + expiredUnsettledReqMicro;
  for (const o of margin.outcomePositions) {
    const isMacroCorner = o.riskGroupId >= 3 || o.parametricStrikeQ64 < 2n << 64n;
    if (o.isActive && isMacroCorner) {
      const liveMkt = markets.find(
        (m) => m.marketId === o.marketId && m.instrumentKind === INSTRUMENT_BINARY_OUTCOME
      );
      const isCollar = o.leverageMode === LEVERAGE_MODE_TRANCHED_COLLAR;
      const driftedFloorBps = isCollar
        ? liveMkt
          ? computeLiveCollarDrift({
              yesLots: o.yesLots,
              collarFloorBps: o.collarFloorBps,
              collarLiqBufferBps: o.collarLiqBufferBps,
              trancheTraderCollateralMicro: o.trancheTraderCollateralMicro,
              trancheTailDebtMicro: o.trancheTailDebtMicro,
              lastCumTailFundingQ64: o.lastCumTailFundingQ64,
              marketCumTailFundingQ64: liveMkt.cumTailFundingQ64,
            }).driftedFloorBps
          : o.collarFloorBps
        : 0;

      if (liveMkt && liveMkt.marketStatus === MARKET_STATUS_RESOLVED) {
        const resBps = Math.min(10_000, liveMkt.resolvedOutcomeBps);
        const yesL = maxBigInt(o.yesLots, 0n);
        const noL = maxBigInt(o.noLots, 0n);
        if (isCollar) {
          unrealizedPnlMicro +=
            yesL * BigInt(Math.max(0, resBps - driftedFloorBps)) * 100n +
            noL * BigInt(10_000 - resBps) * 100n;
        } else {
          unrealizedPnlMicro +=
            yesL * BigInt(resBps) * 100n + noL * BigInt(10_000 - resBps) * 100n;
        }
        continue;
      }

      const markProbBps = liveMkt
        ? Math.max(1, Math.min(9_999, q64ToBpsFloor(liveMkt.markPriceQ64)))
        : Math.max(1, Math.min(9_999, o.cachedMarkProbBps || 5_000));
      if (isCollar) {
        const yesL = maxBigInt(o.yesLots, 0n);
        const netBps = BigInt(Math.max(0, markProbBps - driftedFloorBps));
        const collarMark = yesL * netBps * 100n;
        unrealizedPnlMicro += collarMark;
        macroReqMicro += collarMark;
      } else {
        const yesL = maxBigInt(o.yesLots, 0n);
        const noL = maxBigInt(o.noLots, 0n);
        const yesVal = yesL * BigInt(markProbBps) * 100n;
        const noVal = noL * BigInt(10_000 - markProbBps) * 100n;
        const spotMark = yesVal + noVal;
        const minCorner = minBigInt(yesL, noL) * 1_000_000n;
        const cornerLoss = maxBigInt(spotMark - minCorner, 0n);
        unrealizedPnlMicro += spotMark;
        macroReqMicro += cornerLoss;
      }
    }
  }

  // Invention #4B: Deduct linearly-unwarmed anomaly cooldown profit strictly on Initial Margin
  // (`!isMaintenance`), NEVER on Maintenance Margin (`0` grief liquidations!).
  const unwarmedAnomalyProfitMicro = !isMaintenance
    ? computeUnwarmedAnomalyProfitMicro(margin, markets, nowTsS)
    : 0n;
  const adjUnrealizedPnlMicro = unrealizedPnlMicro - unwarmedAnomalyProfitMicro;

  const totalMarginReqMicro =
    groupDetails[0]!.requiredMarginMicro +
    groupDetails[1]!.requiredMarginMicro +
    groupDetails[2]!.requiredMarginMicro +
    macroReqMicro;

  const healthBps = computeAccountHealthBps(
    weightedCollateralMicro,
    adjUnrealizedPnlMicro,
    0n,
    totalMarginReqMicro
  );
  const healthQ64 = (healthBps * ONE_Q64) / 10_000n;
  const equityMicro = weightedCollateralMicro + adjUnrealizedPnlMicro;
  const debtFree1x = !hasActivePerp && margin.usdcBalanceMicro >= 0n;

  return {
    healthBps,
    healthQ64,
    weightedCollateralMicro,
    unrealizedPnlMicro: adjUnrealizedPnlMicro,
    unwarmedAnomalyProfitMicro,
    equityMicro,
    totalMarginReqMicro,
    groupDetails: [groupDetails[0]!, groupDetails[1]!, groupDetails[2]!],
    macroReqMicro,
    isLiquidatable: isMaintenance && !debtFree1x && healthBps < 10_000n,
  };
}

export const evaluateAccountSpan = evaluateMarginAccountSpanHealth;

/**
 * Preview liquidation spot price for a given Risk Group (e.g. `SOL` group 0) across
 * continuous linear shock & binary cliff boundaries.
 */
export function previewSpanLiquidationPrice(params: {
  global: GlobalConfigAccount;
  margin: MarginAccountData;
  riskGroupId: number;
  nowTsS: bigint;
}): {
  currentSpotMicro: bigint;
  liquidationSpotLowMicro: bigint | null;
  liquidationSpotHighMicro: bigint | null;
  healthMaintBps: bigint;
  healthInitBps: bigint;
} {
  const { global, margin, riskGroupId, nowTsS } = params;
  const maint = evaluateMarginAccountSpanHealth(global, margin, nowTsS, true);
  const init = evaluateMarginAccountSpanHealth(global, margin, nowTsS, false);
  const currentSpotMicro = maxBigInt(global.groupSpotPriceQ64[riskGroupId]! >> 64n, 1n);

  let netPerpLots = 0n;
  for (const p of margin.perpPositions) {
    if (p.isActive && p.riskGroupId === riskGroupId) {
      netPerpLots += p.baseLots;
    }
  }

  if (netPerpLots === 0n) {
    return {
      currentSpotMicro,
      liquidationSpotLowMicro: null,
      liquidationSpotHighMicro: null,
      healthMaintBps: maint.healthBps,
      healthInitBps: init.healthBps,
    };
  }

  const bufferMicro = maint.equityMicro - maint.totalMarginReqMicro;
  if (bufferMicro <= 0n) {
    return {
      currentSpotMicro,
      liquidationSpotLowMicro: currentSpotMicro,
      liquidationSpotHighMicro: currentSpotMicro,
      healthMaintBps: maint.healthBps,
      healthInitBps: init.healthBps,
    };
  }

  if (netPerpLots > 0n) {
    const dropMicro = bufferMicro / netPerpLots;
    return {
      currentSpotMicro,
      liquidationSpotLowMicro: maxBigInt(currentSpotMicro - dropMicro, 1n),
      liquidationSpotHighMicro: null,
      healthMaintBps: maint.healthBps,
      healthInitBps: init.healthBps,
    };
  }

  const riseMicro = bufferMicro / -netPerpLots;
  return {
    currentSpotMicro,
    liquidationSpotLowMicro: null,
    liquidationSpotHighMicro: currentSpotMicro + riseMicro,
    healthMaintBps: maint.healthBps,
    healthInitBps: init.healthBps,
  };
}

export const simulateSpanHealth = evaluateMarginAccountSpanHealth;

export interface HybridSweepSimulation {
  clobDirectLots: bigint;
  clobMintMergeLots: bigint;
  pmAmmLots: bigint;
  totalFilledLots: bigint;
  estimatedUsdcMicro: bigint;
  estimatedFeeMicro: bigint;
  avgFillPriceBps: number;
  requiredMakerMarginPrefixes: bigint[];
}

/**
 * Client-side Telescoping Hybrid Router sweep simulator for UI order tickets & MM bot execution.
 * Supports `OR-pm-AMM` Form-B recentering, asymmetric LVR fees, Invention #3A `ORDER_FLAG_RPI`
 * gating (`allowRpi = false` for public `0x40`, `true` for TEE-VRF `0x41`), and Invention #3B
 * zero-sum OI/skew CLOB fees (`0 bps` atomic merge, `base + min(base/2, 5)` atomic mint).
 */
export function simulateHybridSweep(params: {
  market: MarketStateAccount;
  slabBytes: Uint8Array;
  side: "buy" | "sell";
  isNo: boolean;
  limitPriceBps: number;
  maxLots: bigint;
  nowTsS: bigint;
  /** When `true`, match resting `ORDER_FLAG_RPI` quotes (TEE-VRF `0x41`); default `false` (`0x40`). */
  allowRpi?: boolean;
  /** Optional extra `MarketStateAccount`s (e.g. linked Binary event market for `PROB_WEIGHTED` Perps). */
  extraMarkets?: MarketStateAccount[];
}): HybridSweepSimulation {
  const {
    market,
    slabBytes,
    side,
    isNo,
    limitPriceBps,
    maxLots,
    nowTsS,
    allowRpi = false,
    extraMarkets,
  } = params;
  const slabHeader = decodeSlabHeader(slabBytes);
  const tickSizeMicro = BigInt(
    Math.max(1, slabHeader.tickSizeMicroUsdc, market.tickSizeMicroUsdc || 1_000_000)
  );
  const livePerpMarkMicro =
    market.instrumentKind === INSTRUMENT_BINARY_OUTCOME
      ? 0n
      : maxBigInt(
          resolvePerpMarkMicro(
            market,
            market.markPriceQ64,
            0n,
            extraMarkets ? [market, ...extraMarkets] : [market]
          ),
          1n
        );
  const markTickBps =
    market.instrumentKind === INSTRUMENT_BINARY_OUTCOME
      ? q64ToBpsFloor(market.markPriceQ64)
      : Math.max(1, Number(livePerpMarkMicro / tickSizeMicro));

  const l2 = aggregateSlabL2Depth(slabBytes, { markTickBps, excludeRpi: !allowRpi });
  const sideIsBuy = side === "buy";
  const canonicalIsBid =
    market.instrumentKind === INSTRUMENT_BINARY_OUTCOME && isNo ? !sideIsBuy : sideIsBuy;
  const canonicalLimitBps =
    market.instrumentKind === INSTRUMENT_BINARY_OUTCOME && isNo
      ? 10_000 - limitPriceBps
      : limitPriceBps;

  const levels = canonicalIsBid ? l2.asks : l2.bids;
  let remaining = maxLots;
  let clobDirectLots = 0n;
  let clobMintMergeLots = 0n;
  let pmAmmLots = 0n;
  let estimatedUsdcMicro = 0n;
  let estimatedFeeMicro = 0n;
  const makerPrefixes: bigint[] = [];
  const seenMakers = new Set<bigint>();

  const ammEnabled =
    market.instrumentKind === INSTRUMENT_BINARY_OUTCOME &&
    market.ammLEffQ64 >= ONE_Q64 &&
    market.ammYesReserveQ64 >= ONE_Q64 &&
    market.ammNoReserveQ64 >= ONE_Q64;

  const tauRemSec =
    market.expiryTsS > 0n ? maxBigInt(market.expiryTsS - nowTsS, 60n) : 86_400n;
  const orDeltaQ64 = market.orEnabled ? (market.orZOffsetQ64 ?? 0n) : 0n;
  const orAsymEnabled = Boolean(market.orAsymFeeEnabled);
  const orRebalBps = market.orRebalFeeBps ?? OR_DEFAULT_REBAL_FEE_BPS;
  const orSlopeBps = market.orSkewSlopeBps ?? OR_DEFAULT_SKEW_SLOPE_BPS;

  const currentSpotFeeQ64 = (xVal: bigint, yVal: bigint, lVal: bigint): bigint => {
    if (!orAsymEnabled) {
      return computeDynamicFeeQ64(Math.max(market.ammFBaseBps, 10), tauRemSec, 0n);
    }
    const zInv = clampBigInt(divQ64Floor(yVal - xVal, lVal), -6n << 64n, 6n << 64n);
    return bpsToQ64(
      computeAsymmetricFeeBps(
        Math.max(market.ammFBaseBps, 10),
        orRebalBps,
        orSlopeBps,
        tauRemSec,
        zInv,
        zInv,
        canonicalIsBid
      )
    );
  };
  const tauTakerQ64 = bpsToQ64(market.baseTakerFeeBps);

  let xCurr = market.ammYesReserveQ64;
  let yCurr = market.ammNoReserveQ64;
  const lEff = market.ammLEffQ64;

  // Step through crossing CLOB levels interleaving pm-AMM segments before each level
  for (const lvl of levels) {
    if (remaining <= 0n) break;
    const crosses = canonicalIsBid
      ? lvl.priceBps <= canonicalLimitBps
      : lvl.priceBps >= canonicalLimitBps;
    if (!crosses) break;

    if (ammEnabled && lEff >= ONE_Q64) {
      const zCurr = shiftedScoreZQ64(xCurr, yCurr, lEff, orDeltaQ64);
      const fDynQ64 = currentSpotFeeQ64(xCurr, yCurr, lEff);
      const pTargetQ64 = bpsToQ64(lvl.priceBps);
      if (canonicalIsBid) {
        const pAmmAsk = ammEffectiveAskPriceQ64(zCurr, fDynQ64);
        if (pAmmAsk < pTargetQ64) {
          const zTarget = ammTargetScoreForClobAskQ64(pTargetQ64, fDynQ64, tauTakerQ64);
          if (zTarget > zCurr) {
            const useScoreStep = Boolean(market.orEnabled) || orDeltaQ64 !== 0n;
            const capQ64 = useScoreStep
              ? segmentScoreStepLotsQ64(zCurr, zTarget, lEff)
              : segmentBuyYesCapacityQ64(xCurr, yCurr, zTarget, lEff, fDynQ64).yesOutQ64;
            const capLots = useScoreStep
              ? capQ64 > 0n
                ? maxBigInt((capQ64 + ONE_Q64 - 1n) >> 64n, 1n)
                : 0n
              : maxBigInt(capQ64 >> 64n, 0n);
            const segLots = minBigInt(capLots, remaining);
            if (segLots > 0n) {
              const preview = previewPmAmmQuote({
                xQ64: xCurr,
                yQ64: yCurr,
                lEffQ64: lEff,
                fBaseBps: market.ammFBaseBps,
                tauRemSec,
                side: isNo ? "sell" : "buy",
                isNo,
                lots: segLots,
                orEnabled: Boolean(market.orEnabled),
                orZOffsetQ64: orDeltaQ64,
                orAsymFeeEnabled: orAsymEnabled,
                orRebalFeeBps: orRebalBps,
                orSkewSlopeBps: orSlopeBps,
              });
              pmAmmLots += preview.lotsQuoted;
              estimatedUsdcMicro += preview.usdcNotionalMicro;
              estimatedFeeMicro += preview.feeMicro;
              remaining = saturatingSubU64(remaining, preview.lotsQuoted);
              xCurr = preview.newXQ64;
              yCurr = preview.newYQ64;
            }
          }
        }
      } else {
        const pAmmBid = ammEffectiveBidPriceQ64(zCurr, fDynQ64);
        if (pAmmBid > pTargetQ64) {
          const zTarget = ammTargetScoreForClobBidQ64(pTargetQ64, fDynQ64, tauTakerQ64);
          if (zTarget < zCurr) {
            const useScoreStep = Boolean(market.orEnabled) || orDeltaQ64 !== 0n;
            const capQ64 = useScoreStep
              ? segmentScoreStepLotsQ64(zCurr, zTarget, lEff)
              : segmentSellYesCapacityQ64(xCurr, yCurr, zTarget, lEff, fDynQ64).yesInGrossQ64;
            const capLots = useScoreStep
              ? capQ64 > 0n
                ? maxBigInt((capQ64 + ONE_Q64 - 1n) >> 64n, 1n)
                : 0n
              : maxBigInt(capQ64 >> 64n, 0n);
            const segLots = minBigInt(capLots, remaining);
            if (segLots > 0n) {
              const preview = previewPmAmmQuote({
                xQ64: xCurr,
                yQ64: yCurr,
                lEffQ64: lEff,
                fBaseBps: market.ammFBaseBps,
                tauRemSec,
                side: isNo ? "buy" : "sell",
                isNo,
                lots: segLots,
                orEnabled: Boolean(market.orEnabled),
                orZOffsetQ64: orDeltaQ64,
                orAsymFeeEnabled: orAsymEnabled,
                orRebalFeeBps: orRebalBps,
                orSkewSlopeBps: orSlopeBps,
              });
              pmAmmLots += preview.lotsQuoted;
              estimatedUsdcMicro += preview.usdcNotionalMicro;
              estimatedFeeMicro += preview.feeMicro;
              remaining = saturatingSubU64(remaining, preview.lotsQuoted);
              xCurr = preview.newXQ64;
              yCurr = preview.newYQ64;
            }
          }
        }
      }
    }

    if (remaining <= 0n) break;
    const takeLots = minBigInt(remaining, lvl.totalLots);
    if (takeLots > 0n) {
      const directTake = minBigInt(takeLots, lvl.directLots);
      const synTake = takeLots - directTake;
      const legDirect = isNo ? synTake : directTake;
      const legMintMerge = isNo ? directTake : synTake;
      clobDirectLots += legDirect;
      clobMintMergeLots += legMintMerge;

      const userPriceBps =
        market.instrumentKind === INSTRUMENT_BINARY_OUTCOME && isNo
          ? 10_000 - lvl.priceBps
          : lvl.priceBps;
      const legMicro =
        market.instrumentKind === INSTRUMENT_BINARY_OUTCOME
          ? takeLots * BigInt(userPriceBps) * 100n
          : takeLots * (lvl.globalTick > 0n ? lvl.globalTick : BigInt(lvl.priceBps)) * tickSizeMicro;
      estimatedUsdcMicro += legMicro;

      if (market.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
        if (legDirect > 0n) {
          estimatedFeeMicro += computeBinaryClobFees({
            markPriceQ64: market.markPriceQ64,
            baseTakerFeeBps: market.baseTakerFeeBps,
            baseMakerRebateBps: market.baseMakerRebateBps,
            fillLots: legDirect,
            pYesBps: lvl.priceBps,
            isAtomicMint: false,
            isAtomicMerge: false,
          }).totalFeeMicro;
        }
        if (legMintMerge > 0n) {
          estimatedFeeMicro += computeBinaryClobFees({
            markPriceQ64: market.markPriceQ64,
            baseTakerFeeBps: market.baseTakerFeeBps,
            baseMakerRebateBps: market.baseMakerRebateBps,
            fillLots: legMintMerge,
            pYesBps: lvl.priceBps,
            isAtomicMint: sideIsBuy,
            isAtomicMerge: !sideIsBuy,
          }).totalFeeMicro;
        }
      } else {
        estimatedFeeMicro +=
          (legMicro * BigInt(Math.max(market.baseTakerFeeBps, 0))) / 10_000n;
      }

      remaining -= takeLots;

      for (const pfx of lvl.makerMarginPrefixes) {
        if (!seenMakers.has(pfx)) {
          seenMakers.add(pfx);
          makerPrefixes.push(pfx);
        }
      }
    }
  }

  // Final pm-AMM sweep up to taker's limit price if capacity remains
  if (remaining > 0n && ammEnabled && lEff >= ONE_Q64) {
    const zCurr = shiftedScoreZQ64(xCurr, yCurr, lEff, orDeltaQ64);
    const fDynQ64 = currentSpotFeeQ64(xCurr, yCurr, lEff);
    const pLimitQ64 = bpsToQ64(canonicalLimitBps);
    const zTarget = canonicalIsBid
      ? ammTargetScoreForClobAskQ64(pLimitQ64, fDynQ64, tauTakerQ64)
      : ammTargetScoreForClobBidQ64(pLimitQ64, fDynQ64, tauTakerQ64);
    const canSweep = canonicalIsBid ? zTarget > zCurr : zTarget < zCurr;
    if (canSweep) {
      const useScoreStep = Boolean(market.orEnabled) || orDeltaQ64 !== 0n;
      const capLots = useScoreStep
        ? (() => {
            const stepQ64 = segmentScoreStepLotsQ64(zCurr, zTarget, lEff);
            return stepQ64 > 0n ? maxBigInt((stepQ64 + ONE_Q64 - 1n) >> 64n, 1n) : 0n;
          })()
        : canonicalIsBid
        ? segmentBuyYesCapacityQ64(xCurr, yCurr, zTarget, lEff, fDynQ64).yesOutQ64 >> 64n
        : segmentSellYesCapacityQ64(xCurr, yCurr, zTarget, lEff, fDynQ64).yesInGrossQ64 >> 64n;
      const segLots = minBigInt(maxBigInt(capLots, 0n), remaining);
      if (segLots > 0n) {
        const preview = previewPmAmmQuote({
          xQ64: xCurr,
          yQ64: yCurr,
          lEffQ64: lEff,
          fBaseBps: market.ammFBaseBps,
          tauRemSec,
          side,
          isNo,
          lots: segLots,
          orEnabled: Boolean(market.orEnabled),
          orZOffsetQ64: orDeltaQ64,
          orAsymFeeEnabled: orAsymEnabled,
          orRebalFeeBps: orRebalBps,
          orSkewSlopeBps: orSlopeBps,
        });
        pmAmmLots += preview.lotsQuoted;
        estimatedUsdcMicro += preview.usdcNotionalMicro;
        estimatedFeeMicro += preview.feeMicro;
      }
    }
  }

  const totalFilledLots = clobDirectLots + clobMintMergeLots + pmAmmLots;
  const avgFillPriceBps =
    totalFilledLots > 0n && market.instrumentKind === INSTRUMENT_BINARY_OUTCOME
      ? Number(
          minBigInt(
            (estimatedUsdcMicro * 10_000n) / (totalFilledLots * 1_000_000n),
            9_999n
          )
        )
      : limitPriceBps;

  return {
    clobDirectLots,
    clobMintMergeLots,
    pmAmmLots,
    totalFilledLots,
    estimatedUsdcMicro,
    estimatedFeeMicro,
    avgFillPriceBps,
    requiredMakerMarginPrefixes: makerPrefixes,
  };
}

export const simulateHybridTrade = simulateHybridSweep;

// ============================================================================
// PHASE 1 / 2 / 3 ACCOUNT DECODERS: HyperSimplexMarket, HyperSimplexPosition,
// CompactBinarySlab, GovernanceTimelock, & Error Code Humanizer
// ============================================================================

export const COMPACT_SLAB_MAX_TICKS = 100;
export const COMPACT_SLAB_MAX_ORDERS = 256;

export interface HyperSimplexMarketAccount {
  discriminator: bigint;
  creator: string;
  resolutionSpecHashHex: string;
  dcrProposer: string;
  dcrChallenger: string;
  dcrEvidenceHashHex: string;
  bMicroQ64: bigint;
  eliminatedMask: bigint;
  promotedClobMask: bigint;
  totalMintedMicroSets: bigint;
  totalLpShares: bigint;
  restingBidCollateralMicro: bigint;
  protocolFeeMicroUsdc: bigint;
  lpFeeMicroUsdc: bigint;
  creatorFeeMicroUsdc: bigint;
  creatorBondMicroUsdc: bigint;
  proposerBondMicroUsdc: bigint;
  challengerBondMicroUsdc: bigint;
  redeemedPayoutMicroUsdc: bigint;
  totalVolumeMicroUsdc: bigint;
  expiryTsS: bigint;
  createdTsS: bigint;
  fastTrackUnlockTsS: bigint;
  lastLazerTsUs: bigint;
  settledSpotMicroUsdc: bigint;
  eventId: number;
  pythLazerFeedId: number;
  takerFeeBps: number;
  lpFeeShareBps: number;
  proposedWinnerIdx: number;
  challengerWinnerIdx: number;
  nOutcomes: number;
  winnerIdx: number;
  marketStatus: number;
  resolutionKind: number;
  dcrState: number;
  teeAttestationMask: number;
  riskGroupId: number;
  bump: number;
  flags: number;
  bondInMargin: boolean;
  poolYesMicro: bigint[];
  cachedProbBps: number[];
  strikeLoMicro: bigint[];
  strikeHiMicro: bigint[];
  outcomeVolumeMicro: bigint[];
  netVaultUsdcMicro: bigint;
}

function readBytesHex(bytes: Uint8Array, offset: number, len: number): string {
  let out = "";
  for (let i = 0; i < len; i += 1) {
    out += bytes[offset + i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function decodeHyperSimplexMarket(bytes: Uint8Array): HyperSimplexMarketAccount {
  const view = makeView(bytes, HYPER_SIMPLEX_MARKET_SIZE, "HyperSimplexMarket");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_HYPER_SIMPLEX_MARKET) {
    throw new Error(`Invalid HyperSimplexMarket discriminator: 0x${discriminator.toString(16)}`);
  }
  const nOutcomes = view.getUint8(0x156);
  const count = Math.min(Math.max(nOutcomes, 0), 64);
  const poolYesMicro: bigint[] = [];
  const cachedProbBps: number[] = [];
  const strikeLoMicro: bigint[] = [];
  const strikeHiMicro: bigint[] = [];
  const outcomeVolumeMicro: bigint[] = [];
  for (let j = 0; j < count; j += 1) {
    poolYesMicro.push(view.getBigUint64(0x200 + j * 8, true));
    cachedProbBps.push(view.getUint16(0x400 + j * 2, true));
    strikeLoMicro.push(view.getBigUint64(0x480 + j * 8, true));
    strikeHiMicro.push(view.getBigUint64(0x680 + j * 8, true));
    outcomeVolumeMicro.push(view.getBigUint64(0x880 + j * 8, true));
  }
  const totalMintedMicroSets = view.getBigUint64(0x0c8, true);
  const restingBidCollateralMicro = view.getBigUint64(0x0d8, true);
  const protocolFeeMicroUsdc = view.getBigUint64(0x0e0, true);
  const lpFeeMicroUsdc = view.getBigUint64(0x0e8, true);
  const creatorFeeMicroUsdc = view.getBigUint64(0x0f0, true);
  const creatorBondMicroUsdc = view.getBigUint64(0x0f8, true);
  const proposerBondMicroUsdc = view.getBigUint64(0x100, true);
  const challengerBondMicroUsdc = view.getBigUint64(0x108, true);
  const redeemedPayoutMicroUsdc = view.getBigUint64(0x110, true);
  const netVaultUsdcMicro =
    totalMintedMicroSets +
    restingBidCollateralMicro +
    protocolFeeMicroUsdc +
    lpFeeMicroUsdc +
    creatorFeeMicroUsdc +
    creatorBondMicroUsdc +
    proposerBondMicroUsdc +
    challengerBondMicroUsdc -
    redeemedPayoutMicroUsdc;

  return {
    discriminator,
    creator: readPubkeyBase58(bytes, 0x008),
    resolutionSpecHashHex: readBytesHex(bytes, 0x028, 32),
    dcrProposer: readPubkeyBase58(bytes, 0x048),
    dcrChallenger: readPubkeyBase58(bytes, 0x068),
    dcrEvidenceHashHex: readBytesHex(bytes, 0x088, 32),
    bMicroQ64: readAlignedI128(view, 0x0a8),
    eliminatedMask: view.getBigUint64(0x0b8, true),
    promotedClobMask: view.getBigUint64(0x0c0, true),
    totalMintedMicroSets,
    totalLpShares: view.getBigUint64(0x0d0, true),
    restingBidCollateralMicro,
    protocolFeeMicroUsdc,
    lpFeeMicroUsdc,
    creatorFeeMicroUsdc,
    creatorBondMicroUsdc,
    proposerBondMicroUsdc,
    challengerBondMicroUsdc,
    redeemedPayoutMicroUsdc,
    totalVolumeMicroUsdc: view.getBigUint64(0x118, true),
    expiryTsS: view.getBigInt64(0x120, true),
    createdTsS: view.getBigInt64(0x128, true),
    fastTrackUnlockTsS: view.getBigInt64(0x130, true),
    lastLazerTsUs: view.getBigUint64(0x138, true),
    settledSpotMicroUsdc: view.getBigUint64(0x140, true),
    eventId: view.getUint32(0x148, true),
    pythLazerFeedId: view.getUint32(0x14c, true),
    takerFeeBps: view.getUint16(0x150, true),
    lpFeeShareBps: view.getUint16(0x152, true),
    proposedWinnerIdx: view.getUint8(0x154),
    challengerWinnerIdx: view.getUint8(0x155),
    nOutcomes,
    winnerIdx: view.getUint8(0x157),
    marketStatus: view.getUint8(0x158),
    resolutionKind: view.getUint8(0x159),
    dcrState: view.getUint8(0x15a),
    teeAttestationMask: view.getUint8(0x15b),
    riskGroupId: view.getUint8(0x15c),
    bump: view.getUint8(0x15d),
    flags: view.getUint8(0x15e),
    bondInMargin: view.getUint8(0x15f) !== 0,
    poolYesMicro,
    cachedProbBps,
    strikeLoMicro,
    strikeHiMicro,
    outcomeVolumeMicro,
    netVaultUsdcMicro,
  };
}

export interface HyperSimplexPositionAccount {
  discriminator: bigint;
  owner: string;
  marginKeyPrefix: bigint;
  lockedBidUsdcMicro: bigint;
  activeMask: bigint;
  lpShares: bigint;
  eventId: number;
  subaccountId: number;
  openOrderCount: number;
  bump: number;
  flags: number;
  yesMicro: bigint[];
  lockedYesMicro: bigint[];
}

export function decodeHyperSimplexPosition(bytes: Uint8Array): HyperSimplexPositionAccount {
  const view = makeView(bytes, HYPER_SIMPLEX_POSITION_SIZE, "HyperSimplexPosition");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_HYPER_SIMPLEX_POSITION) {
    throw new Error(`Invalid HyperSimplexPosition discriminator: 0x${discriminator.toString(16)}`);
  }
  const yesMicro: bigint[] = [];
  const lockedYesMicro: bigint[] = [];
  for (let j = 0; j < 64; j += 1) {
    yesMicro.push(view.getBigUint64(0x080 + j * 8, true));
    lockedYesMicro.push(view.getBigUint64(0x280 + j * 8, true));
  }
  return {
    discriminator,
    owner: readPubkeyBase58(bytes, 0x008),
    marginKeyPrefix: view.getBigUint64(0x028, true),
    lockedBidUsdcMicro: view.getBigUint64(0x030, true),
    activeMask: view.getBigUint64(0x038, true),
    lpShares: view.getBigUint64(0x040, true),
    eventId: view.getUint32(0x048, true),
    subaccountId: view.getUint16(0x04c, true),
    openOrderCount: view.getUint16(0x04e, true),
    bump: view.getUint8(0x050),
    flags: view.getUint8(0x051),
    yesMicro,
    lockedYesMicro,
  };
}

export interface CompactBinarySlabSnapshot {
  discriminator: bigint;
  marketKey: string;
  marketId: number;
  activeOrderCount: number;
  totalBidLots: bigint;
  totalAskLots: bigint;
  isHyperPromoted: boolean;
  hyperEventId: number;
  hyperOutcomeIdx: number;
  bestBidCents: number | null;
  bestAskCents: number | null;
  bids: Array<{ priceCents: number; priceBps: number; totalLots: bigint; orderCount: number; makerPrefixes: bigint[] }>;
  asks: Array<{ priceCents: number; priceBps: number; totalLots: bigint; orderCount: number; makerPrefixes: bigint[] }>;
  activeOrders: OrderSlotData[];
}

export function decodeCompactBinarySlab(bytes: Uint8Array): CompactBinarySlabSnapshot {
  const view = makeView(bytes, COMPACT_SLAB_SIZE, "CompactBinarySlab");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_COMPACT_SLAB) {
    throw new Error(`Invalid CompactBinarySlab discriminator: 0x${discriminator.toString(16)}`);
  }
  const marketKey = readPubkeyBase58(bytes, 0x008);
  const totalBidLots = view.getBigUint64(0x038, true);
  const totalAskLots = view.getBigUint64(0x040, true);
  const marketId = view.getUint16(0x048, true);
  const activeOrderCount = view.getUint16(0x04e, true);
  const w16 = view.getBigUint64(0x0e0, true); // header._reserved[16]
  const isHyperPromoted = ((w16 >> 40n) & 0xffn) !== 0n;
  const hyperEventId = Number(w16 & 0xffff_ffffn);
  const hyperOutcomeIdx = Number((w16 >> 32n) & 0xffn);

  const bidMap0 = view.getBigUint64(0x0f0, true);
  const bidMap1 = view.getBigUint64(0x0f8, true);
  const askMap0 = view.getBigUint64(0x100, true);
  const askMap1 = view.getBigUint64(0x108, true);

  const activeOrders: OrderSlotData[] = [];
  const bidAgg = new Map<number, { lots: bigint; cnt: number; makers: bigint[] }>();
  const askAgg = new Map<number, { lots: bigint; cnt: number; makers: bigint[] }>();

  const ORDERS_BASE = 0x430;
  for (let i = 0; i < COMPACT_SLAB_MAX_ORDERS; i += 1) {
    const off = ORDERS_BASE + i * 32;
    const flags = view.getUint8(off + 0x1e);
    if ((flags & ORDER_FLAG_ACTIVE) === 0) continue;
    const qtyLots = view.getBigUint64(off + 0x00, true);
    if (qtyLots === 0n) continue;
    const slot: OrderSlotData = {
      slotIdx: i,
      qtyLots,
      clientOrderId: view.getBigUint64(off + 0x08, true),
      ownerMarginPrefix: view.getBigUint64(off + 0x10, true),
      priceBps: view.getUint16(off + 0x18, true),
      prevSlot: view.getUint16(off + 0x1a, true),
      nextSlot: view.getUint16(off + 0x1c, true),
      flags,
      pegOrTtlSlots: view.getInt8(off + 0x1f),
    };
    activeOrders.push(slot);
    const cents = Math.max(1, Math.min(99, Math.round(slot.priceBps / 100)));
    const isBid = (flags & ORDER_FLAG_IS_BID) !== 0;
    const bucketMap = isBid ? bidAgg : askAgg;
    const cur = bucketMap.get(cents) ?? { lots: 0n, cnt: 0, makers: [] };
    cur.lots += qtyLots;
    cur.cnt += 1;
    if (!cur.makers.includes(slot.ownerMarginPrefix)) cur.makers.push(slot.ownerMarginPrefix);
    bucketMap.set(cents, cur);
  }

  let bestBidCents: number | null = null;
  for (let c = 99; c >= 1; c -= 1) {
    const bit = c < 64 ? (bidMap0 >> BigInt(c)) & 1n : (bidMap1 >> BigInt(c - 64)) & 1n;
    if (bit !== 0n) {
      bestBidCents = c;
      break;
    }
  }
  let bestAskCents: number | null = null;
  for (let c = 1; c <= 99; c += 1) {
    const bit = c < 64 ? (askMap0 >> BigInt(c)) & 1n : (askMap1 >> BigInt(c - 64)) & 1n;
    if (bit !== 0n) {
      bestAskCents = c;
      break;
    }
  }

  const bids = Array.from(bidAgg.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([priceCents, v]) => ({
      priceCents,
      priceBps: priceCents * 100,
      totalLots: v.lots,
      orderCount: v.cnt,
      makerPrefixes: v.makers,
    }));
  const asks = Array.from(askAgg.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([priceCents, v]) => ({
      priceCents,
      priceBps: priceCents * 100,
      totalLots: v.lots,
      orderCount: v.cnt,
      makerPrefixes: v.makers,
    }));

  return {
    discriminator,
    marketKey,
    marketId,
    activeOrderCount,
    totalBidLots,
    totalAskLots,
    isHyperPromoted,
    hyperEventId,
    hyperOutcomeIdx,
    bestBidCents,
    bestAskCents,
    bids,
    asks,
    activeOrders,
  };
}

export interface GovernanceTimelockAccount {
  discriminator: bigint;
  pendingAdmin: string;
  pendingPayloadHashHex: string;
  pendingPubkeyArg: string;
  proposedTsS: bigint;
  unlockTsS: bigint;
  timelockDelayS: bigint;
  pendingAction: number;
  pendingSlotIdx: number;
  pendingU8Arg: number;
  bump: number;
  /** Packed 64-bit Jito BAM / ACE config word stored in `_reserved[0]` (`@136..144`). */
  bamAceConfigWord: bigint;
  /** `bits[0..8]` of `_reserved[0]` (`BAM_FLAG_*`). */
  bamAceTierFlags: number;
  /** `bits[8..16]` of `_reserved[0]` (`<= 10` bps). */
  bamAceMakerRebateBoostBps: number;
  /** `bits[16..32]` of `_reserved[0]` (thousands of lamports; `0` = no floor). */
  bamAceMinTipLamportsK: number;
  /** `bamAceMinTipLamportsK * 1_000n` in lamports. */
  bamAceMinTipLamports: bigint;
}

export function decodeGovernanceTimelock(bytes: Uint8Array): GovernanceTimelockAccount {
  const view = makeView(bytes, GOVERNANCE_TIMELOCK_SIZE, "GovernanceTimelock");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_GOVERNANCE_TIMELOCK) {
    throw new Error(`Invalid GovernanceTimelock discriminator: 0x${discriminator.toString(16)}`);
  }
  const bamAceConfigWord = view.getBigUint64(0x088, true); // _reserved[0] @ 136..144
  const bamAceTierFlags = Number(bamAceConfigWord & 0xffn);
  const bamAceMakerRebateBoostBps = Number((bamAceConfigWord >> 8n) & 0xffn);
  const bamAceMinTipLamportsK = Number((bamAceConfigWord >> 16n) & 0xffffn);
  return {
    discriminator,
    pendingAdmin: readPubkeyBase58(bytes, 0x008),
    pendingPayloadHashHex: readBytesHex(bytes, 0x028, 32),
    pendingPubkeyArg: readPubkeyBase58(bytes, 0x048),
    proposedTsS: view.getBigInt64(0x068, true),
    unlockTsS: view.getBigInt64(0x070, true),
    timelockDelayS: view.getBigInt64(0x078, true),
    pendingAction: view.getUint8(0x080),
    pendingSlotIdx: view.getUint8(0x081),
    pendingU8Arg: view.getUint8(0x082),
    bump: view.getUint8(0x083),
    bamAceConfigWord,
    bamAceTierFlags,
    bamAceMakerRebateBoostBps,
    bamAceMinTipLamportsK,
    bamAceMinTipLamports: BigInt(bamAceMinTipLamportsK) * 1_000n,
  };
}

/** Client-side LMSR quote helper for instant Hyper-Simplex UI previews (`b_micro` = `bMicroQ64 >> 64n`). */
export function quoteHyperSimplexBuyYes(params: {
  poolYesMicro: readonly bigint[];
  eliminatedMask: bigint;
  bMicroQ64: bigint;
  outcomeIdx: number;
  qtyMicro: bigint;
  takerFeeBps: number;
}): { grossCostMicro: bigint; feeMicro: bigint; totalCostMicro: bigint; avgPriceBps: number } {
  const b = Number(params.bMicroQ64 >> 64n);
  const qty = Number(params.qtyMicro);
  if (b <= 0 || qty <= 0) {
    return { grossCostMicro: 0n, feeMicro: 0n, totalCostMicro: 0n, avgPriceBps: 0 };
  }
  const active: number[] = [];
  for (let j = 0; j < params.poolYesMicro.length; j += 1) {
    if (((params.eliminatedMask >> BigInt(j)) & 1n) === 0n) active.push(j);
  }
  if (!active.includes(params.outcomeIdx)) {
    return { grossCostMicro: 0n, feeMicro: 0n, totalCostMicro: 0n, avgPriceBps: 0 };
  }
  const calcCost = (deltaTarget: number): number => {
    let minR = Infinity;
    for (const j of active) {
      const rj = Number(params.poolYesMicro[j]!) - (j === params.outcomeIdx ? deltaTarget : 0);
      if (rj < minR) minR = rj;
    }
    let sumExp = 0;
    for (const j of active) {
      const rj = Number(params.poolYesMicro[j]!) - (j === params.outcomeIdx ? deltaTarget : 0);
      const u = (rj - minR) / b;
      sumExp += u > 45 ? 0 : Math.exp(-u);
    }
    return -minR + b * Math.log(Math.max(sumExp, 1e-18));
  };
  const c0 = calcCost(0);
  const c1 = calcCost(qty);
  const gross = Math.max(1, Math.ceil(c1 - c0));
  const fee = Math.ceil((gross * params.takerFeeBps) / 10_000);
  const total = gross + fee;
  const avgPriceBps = Math.min(9_999, Math.max(1, Math.round((total * 10_000) / qty)));
  return {
    grossCostMicro: BigInt(gross),
    feeMicro: BigInt(fee),
    totalCostMicro: BigInt(total),
    avgPriceBps,
  };
}

/** Exact 1-to-1 error catalog mirrored from `crates/meridian-core/src/error.rs` (`6000..=6030`). */
export const MERIDIAN_ERROR_MESSAGES: Readonly<Record<number, string>> = {
  6000: "Invalid account discriminator",
  6001: "Duplicate account alias passed to instruction",
  6002: "Insufficient free margin or initial margin requirement breached",
  6003: "Market open interest cap exceeded",
  6004: "pm-AMM / LMSR solvency or liquidity invariant violated",
  6005: "Oracle price is stale, wide-confidence, or invalid",
  6006: "Post-only order would immediately cross the spread",
  6007: "Market is frozen by DCR circuit breaker",
  6008: "Crossing maker margin account missing from instruction accounts",
  6009: "Invalid instruction opcode",
  6010: "Instruction payload too short",
  6011: "Orderbook slab is full — try larger size or cancel stale orders",
  6012: "Order not found or already filled",
  6013: "Unauthorized caller, signer, or delegate",
  6014: "Market is not active for this operation",
  6015: "Market has not resolved yet",
  6016: "Market is already resolved or initialized",
  6017: "Safety vault utilization or single-market VaR cap exceeded",
  6018: "Margin account is healthy — cannot liquidate",
  6019: "Invalid Ed25519 oracle or TEE signature attestation",
  6020: "Insufficient DCR proposer or challenger bond",
  6021: "DCR fast-track window, LP cooldown, or governance timelock has not unlocked yet",
  6022: "Position slot table is full (max 8 slots on MarginAccount)",
  6023: "Fixed-point arithmetic overflow",
  6024: "Price tick out of range or Fill-or-Kill / slippage limit not satisfied",
  6025: "Invalid account byte size",
  6026: "Invalid zero-copy account memory alignment",
  6027: "Protocol is paused or in cancel-only mode",
  6028: "Insufficient safety vault liquidity or 80% protocol borrow cap exceeded",
  6029: "Invalid market, order, or leverage parameters",
  6030: "Required companion MarketState or GlobalConfig account missing",
  6031: "Invalid Stage 2 option series parameters or SVI surface",
  6032: "Option series has already expired",
  6033: "Option series has not reached expiry yet",
  6034: "Invalid Stage 2 tranche vault kind",
  6035: "Tranche vault deposits are currently disabled",
  6036: "Deposit amount is below the minimum requirement",
  6037: "Trade or tranche operation exceeded slippage limit",
  6038: "Withdrawal notice cooldown window has not matured",
  6039: "Tranche epoch outflow cap exceeded",
  6040: "Withdraw notice ticket belongs to a stale epoch or state",
  6041: "Active MarginAccount CollateralExt or source state missing",
  6042: "CollateralExt receipt mint mismatch",
  6043: "Margin account still has an active CollateralExt pledge",
  6044: "Invalid CollateralExt source kind or backing account",
  6045: "mUSD Senior-to-MLP lending covenant breached",
  6046: "Correlation cluster open interest cap exceeded",
  6047: "Withdraw notice ticket has already been settled or cancelled",
};

/** Decode any Solana RPC / SendTransactionError / hex `0x1770..` / `0x1b58..` message into a human-readable Meridian or Structured error. */
export function decodeMeridianErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown transaction error");
  const hexMatch = raw.match(/custom program error:\s*0x([0-9a-fA-F]+)/i);
  if (hexMatch) {
    const code = Number.parseInt(hexMatch[1]!, 16);
    const label = MERIDIAN_ERROR_MESSAGES[code] ?? STRUCTURED_ERRORS[code]?.description;
    if (label) {
      const prefix = code >= 7000 ? "Structured Error" : "Meridian Error";
      return `${prefix} ${code} (0x${hexMatch[1]!}): ${label}`;
    }
  }
  const decMatch = raw.match(/Custom\((\d+)\)/);
  if (decMatch) {
    const code = Number.parseInt(decMatch[1]!, 10);
    const label = MERIDIAN_ERROR_MESSAGES[code] ?? STRUCTURED_ERRORS[code]?.description;
    if (label) {
      const prefix = code >= 7000 ? "Structured Error" : "Meridian Error";
      return `${prefix} ${code}: ${label}`;
    }
  }
  return raw;
}

// ============================================================================
// STAGE 2 CLEARINGHOUSE & MERIDIAN-STRUCTURED ZERO-COPY ACCOUNT DECODERS
// ============================================================================

function readAlignedU128(view: DataView, offset: number): bigint {
  const lo = view.getBigUint64(offset, true);
  const hi = view.getBigUint64(offset + 8, true);
  return (hi << 64n) | lo;
}

function readPubkeyBytesCopy(bytes: Uint8Array, offset: number): Uint8Array {
  return bytes.slice(offset, offset + 32);
}

function readU64Array(view: DataView, startOffset: number, count: number): bigint[] {
  const out: bigint[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getBigUint64(startOffset + i * 8, true);
  }
  return out;
}

export interface OptionSeriesStateData {
  discriminator: bigint;
  authority: string;
  authorityBytes: Uint8Array;
  authorizedCpiProgram: string;
  authorizedCpiProgramBytes: Uint8Array;
  authorizedCpiAuthority: string;
  authorizedCpiAuthorityBytes: Uint8Array;
  pythFeedId: Uint8Array;
  seriesId: bigint;
  underlyingMarketId: bigint;
  clusterId: bigint;
  initTsS: bigint;
  expiryTsS: bigint;
  lastMarkTsS: bigint;
  barrierBreachTsS: bigint;
  notionalUnitMicro: bigint;
  oiLongMicro: bigint;
  oiShortMicro: bigint;
  maxSeriesOiMicro: bigint;
  callMarkMicro: bigint;
  putMarkMicro: bigint;
  digitalCallMarkMicro: bigint;
  barrierDiPutMarkMicro: bigint;
  settlementPayoutCallMicro: bigint;
  settlementPayoutPutMicro: bigint;
  settlementPayoutBarrierPutMicro: bigint;
  markIvBps: number;
  impliedSkewBps: number;
  bump: number;
  status: number;
  optionStyle: number;
  isCall: boolean;
  barrierBreached: boolean;
  flags: number;
  spotRefQ64: bigint;
  strikeQ64: bigint;
  barrierQ64: bigint;
  rQ64: bigint;
  qQ64: bigint;
  dtObsQ64: bigint;
  sviAQ64: bigint;
  sviBQ64: bigint;
  sviRhoQ64: bigint;
  sviMQ64: bigint;
  sviSigmaQ64: bigint;
  markIvQ64: bigint;
  deltaCallQ64: bigint;
  deltaPutQ64: bigint;
  gammaSQ64: bigint;
  vegaPctSQ64: bigint;
  thetaCallPctSQ64: bigint;
  thetaPutPctSQ64: bigint;
  digitalCallQ64: bigint;
  digitalPutQ64: bigint;
  barrierDiPutDeltaQ64: bigint;
  settlementSpotQ64: bigint;
}

export function decodeOptionSeriesState(bytes: Uint8Array): OptionSeriesStateData {
  const view = makeView(bytes, OPTION_SERIES_SIZE, "OptionSeriesState");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_OPTION_SERIES) {
    throw new Error(`Invalid OptionSeriesState discriminator: 0x${discriminator.toString(16)}`);
  }
  return {
    discriminator,
    authority: readPubkeyBase58(bytes, 0x008),
    authorityBytes: readPubkeyBytesCopy(bytes, 0x008),
    authorizedCpiProgram: readPubkeyBase58(bytes, 0x028),
    authorizedCpiProgramBytes: readPubkeyBytesCopy(bytes, 0x028),
    authorizedCpiAuthority: readPubkeyBase58(bytes, 0x048),
    authorizedCpiAuthorityBytes: readPubkeyBytesCopy(bytes, 0x048),
    pythFeedId: readPubkeyBytesCopy(bytes, 0x068),
    seriesId: view.getBigUint64(0x088, true),
    underlyingMarketId: view.getBigUint64(0x090, true),
    clusterId: view.getBigUint64(0x098, true),
    initTsS: view.getBigInt64(0x0a0, true),
    expiryTsS: view.getBigInt64(0x0a8, true),
    lastMarkTsS: view.getBigInt64(0x0b0, true),
    barrierBreachTsS: view.getBigInt64(0x0b8, true),
    notionalUnitMicro: view.getBigUint64(0x0c0, true),
    oiLongMicro: view.getBigUint64(0x0c8, true),
    oiShortMicro: view.getBigUint64(0x0d0, true),
    maxSeriesOiMicro: view.getBigUint64(0x0d8, true),
    callMarkMicro: view.getBigUint64(0x0e0, true),
    putMarkMicro: view.getBigUint64(0x0e8, true),
    digitalCallMarkMicro: view.getBigUint64(0x0f0, true),
    barrierDiPutMarkMicro: view.getBigUint64(0x0f8, true),
    settlementPayoutCallMicro: view.getBigUint64(0x100, true),
    settlementPayoutPutMicro: view.getBigUint64(0x108, true),
    settlementPayoutBarrierPutMicro: view.getBigUint64(0x110, true),
    markIvBps: view.getUint32(0x118, true),
    impliedSkewBps: view.getInt32(0x11c, true),
    bump: view.getUint8(0x120),
    status: view.getUint8(0x121),
    optionStyle: view.getUint8(0x122),
    isCall: view.getUint8(0x123) !== 0,
    barrierBreached: view.getUint8(0x124) !== 0,
    flags: view.getUint8(0x125),
    spotRefQ64: readAlignedI128(view, 0x128),
    strikeQ64: readAlignedI128(view, 0x138),
    barrierQ64: readAlignedI128(view, 0x148),
    rQ64: readAlignedI128(view, 0x158),
    qQ64: readAlignedI128(view, 0x168),
    dtObsQ64: readAlignedI128(view, 0x178),
    sviAQ64: readAlignedI128(view, 0x188),
    sviBQ64: readAlignedI128(view, 0x198),
    sviRhoQ64: readAlignedI128(view, 0x1a8),
    sviMQ64: readAlignedI128(view, 0x1b8),
    sviSigmaQ64: readAlignedI128(view, 0x1c8),
    markIvQ64: readAlignedI128(view, 0x1d8),
    deltaCallQ64: readAlignedI128(view, 0x1e8),
    deltaPutQ64: readAlignedI128(view, 0x1f8),
    gammaSQ64: readAlignedI128(view, 0x208),
    vegaPctSQ64: readAlignedI128(view, 0x218),
    thetaCallPctSQ64: readAlignedI128(view, 0x228),
    thetaPutPctSQ64: readAlignedI128(view, 0x238),
    digitalCallQ64: readAlignedI128(view, 0x248),
    digitalPutQ64: readAlignedI128(view, 0x258),
    barrierDiPutDeltaQ64: readAlignedI128(view, 0x268),
    settlementSpotQ64: readAlignedI128(view, 0x278),
  };
}

export interface CollateralExtData {
  discriminator: bigint;
  marginAccount: string;
  marginAccountBytes: Uint8Array;
  receiptMint: string;
  receiptMintBytes: Uint8Array;
  sourceState: string;
  sourceStateBytes: Uint8Array;
  pledgedAmount: bigint;
  collateralValueMicro: bigint;
  haircutBps: number;
  sourceKind: number;
  bump: number;
  vaultBump: number;
  receiptDecimals: number;
  flags: number;
}

export function decodeCollateralExt(bytes: Uint8Array): CollateralExtData {
  const view = makeView(bytes, COLLATERAL_EXT_SIZE, "CollateralExt");
  const discriminator = view.getBigUint64(0x00, true);
  if (discriminator !== DISC_COLLATERAL_EXT) {
    throw new Error(`Invalid CollateralExt discriminator: 0x${discriminator.toString(16)}`);
  }
  return {
    discriminator,
    marginAccount: readPubkeyBase58(bytes, 0x08),
    marginAccountBytes: readPubkeyBytesCopy(bytes, 0x08),
    receiptMint: readPubkeyBase58(bytes, 0x28),
    receiptMintBytes: readPubkeyBytesCopy(bytes, 0x28),
    sourceState: readPubkeyBase58(bytes, 0x48),
    sourceStateBytes: readPubkeyBytesCopy(bytes, 0x48),
    pledgedAmount: view.getBigUint64(0x68, true),
    collateralValueMicro: view.getBigUint64(0x70, true),
    haircutBps: view.getUint16(0x78, true),
    sourceKind: view.getUint8(0x7a),
    bump: view.getUint8(0x7b),
    vaultBump: view.getUint8(0x7c),
    receiptDecimals: view.getUint8(0x7d),
    flags: view.getUint8(0x7e),
  };
}

export interface MarketRiskLedgerData {
  discriminator: bigint;
  marketId: bigint;
  clusterId: bigint;
  dEffMicro: bigint;
  anomalyWindowStartTsS: bigint;
  lossWindowStartTsS: bigint;
  aggBadDebt10mMicro: bigint;
  sitgLoss24hMicro: bigint;
  mTailLoss24hMicro: bigint;
  mLpLoss24hMicro: bigint;
  feeResLoss24hMicro: bigint;
  adlExtinguishedTotalMicro: bigint;
  gradNetBurnedFeesMicro: bigint;
  gradActiveBondMicro: bigint;
  anomalyCooldownUntilTsS: bigint;
  bump: number;
  inAnomalyCooldown: boolean;
  marketTier: number;
  flags: number;
}

export function decodeMarketRiskLedger(bytes: Uint8Array): MarketRiskLedgerData {
  const view = makeView(bytes, MARKET_RISK_LEDGER_SIZE, "MarketRiskLedger");
  const discriminator = view.getBigUint64(0x00, true);
  if (discriminator !== DISC_MARKET_RISK_LEDGER) {
    throw new Error(`Invalid MarketRiskLedger discriminator: 0x${discriminator.toString(16)}`);
  }
  return {
    discriminator,
    marketId: view.getBigUint64(0x08, true),
    clusterId: view.getBigUint64(0x10, true),
    dEffMicro: view.getBigUint64(0x18, true),
    anomalyWindowStartTsS: view.getBigInt64(0x20, true),
    lossWindowStartTsS: view.getBigInt64(0x28, true),
    aggBadDebt10mMicro: view.getBigUint64(0x30, true),
    sitgLoss24hMicro: view.getBigUint64(0x38, true),
    mTailLoss24hMicro: view.getBigUint64(0x40, true),
    mLpLoss24hMicro: view.getBigUint64(0x48, true),
    feeResLoss24hMicro: view.getBigUint64(0x50, true),
    adlExtinguishedTotalMicro: view.getBigUint64(0x58, true),
    gradNetBurnedFeesMicro: view.getBigUint64(0x60, true),
    gradActiveBondMicro: view.getBigUint64(0x68, true),
    anomalyCooldownUntilTsS: view.getBigInt64(0x70, true),
    bump: view.getUint8(0x78),
    inAnomalyCooldown: view.getUint8(0x79) !== 0,
    marketTier: view.getUint8(0x7a),
    flags: view.getUint8(0x7b),
  };
}

export interface CorrelationClusterStateData {
  discriminator: bigint;
  clusterId: bigint;
  windowStartTsS: bigint;
  lastUpdateTsS: bigint;
  sitgClusterLoss24hMicro: bigint;
  mTailClusterLoss24hMicro: bigint;
  mLpClusterLoss24hMicro: bigint;
  clusterOiNotionalMicro: bigint;
  maxClusterOiMicro: bigint;
  clusterBackstopDrawnMicro: bigint;
  maxClusterLossOverrideBps: number;
  endogenousGroupIvBps: number;
  activeMarketCount: number;
  bump: number;
  flags: number;
}

export function decodeCorrelationClusterState(bytes: Uint8Array): CorrelationClusterStateData {
  const view = makeView(bytes, CORRELATION_CLUSTER_SIZE, "CorrelationClusterState");
  const discriminator = view.getBigUint64(0x00, true);
  if (discriminator !== DISC_CORRELATION_CLUSTER) {
    throw new Error(
      `Invalid CorrelationClusterState discriminator: 0x${discriminator.toString(16)}`
    );
  }
  return {
    discriminator,
    clusterId: view.getBigUint64(0x08, true),
    windowStartTsS: view.getBigInt64(0x10, true),
    lastUpdateTsS: view.getBigInt64(0x18, true),
    sitgClusterLoss24hMicro: view.getBigUint64(0x20, true),
    mTailClusterLoss24hMicro: view.getBigUint64(0x28, true),
    mLpClusterLoss24hMicro: view.getBigUint64(0x30, true),
    clusterOiNotionalMicro: view.getBigUint64(0x38, true),
    maxClusterOiMicro: view.getBigUint64(0x40, true),
    clusterBackstopDrawnMicro: view.getBigUint64(0x48, true),
    maxClusterLossOverrideBps: view.getUint16(0x50, true),
    endogenousGroupIvBps: view.getUint16(0x52, true),
    activeMarketCount: view.getUint16(0x54, true),
    bump: view.getUint8(0x56),
    flags: view.getUint8(0x57),
  };
}

export interface TrancheVaultStateData {
  discriminator: bigint;
  usdcTokenVault: string;
  usdcTokenVaultBytes: Uint8Array;
  receiptMint: string;
  receiptMintBytes: Uint8Array;
  authorizedCpiProgram: string;
  authorizedCpiProgramBytes: Uint8Array;
  authorizedCpiAuthority: string;
  authorizedCpiAuthorityBytes: Uint8Array;
  noticeSec: number;
  epochSec: number;
  maxEpochOutflowBps: number;
  baseExitFeeBps: number;
  utilKinkBps: number;
  maxUtilHaircutBps: number;
  queueKinkBps: number;
  maxQueueHaircutBps: number;
  ivCatalystAddonBps: number;
  stressAddonBps: number;
  maxSingleMarketLossBps: number;
  maxClusterLossBps: number;
  globalDdHaltBps: number;
  maxUtilCapBps: number;
  endogenousGroupIvBps: number;
  trancheKind: number;
  bump: number;
  tokenVaultBump: number;
  receiptMintBump: number;
  inStressMode: boolean;
  allowDeposit: boolean;
  queueEscrowBump: number;
  flags: number;
  isSeniorTbillMode: boolean;
  totalShares: bigint;
  queuedSharesTotal: bigint;
  sitgPermanentSeedShares: bigint;
  realizedEquityMicro: bigint;
  unrealizedPnlInvMicro: bigint;
  pendingLossReserveMicro: bigint;
  lockedExposureMicro: bigint;
  instantCancelableClobCashMicro: bigint;
  shareEpoch: bigint;
  nextTicketId: bigint;
  peakEquity24hMicro: bigint;
  realizedLoss24hMicro: bigint;
  lossWindowStartTsS: bigint;
  lastEpochSettleTsS: bigint;
  epochOutflowUsedMicro: bigint;
  sitgBasisReserveMicro: bigint;
  seniorLoanToMlpMicro: bigint;
  seniorBasisNotionalMicro: bigint;
  cumYieldRoutedMicro: bigint;
  cumLossesAbsorbedMicro: bigint;
  cumExitHaircutsMicro: bigint;
  cumEpochSettledMicro: bigint;
  cumDustSweptShares: bigint;
  totalTicketsActive: bigint;
  queueEscrowAta: string;
  queueEscrowAtaBytes: Uint8Array;
  activeMintEpoch: bigint;
  seniorBasisEmaLastTsS: bigint;
  seniorBasisEmaAprBps: number;
  /** Progressive TVL deposit cap in micro-USDC (`@456..464`, `0n` = uncapped). */
  depositTvlCapMicro: bigint;
}

export function decodeTrancheVaultState(bytes: Uint8Array): TrancheVaultStateData {
  const view = makeView(bytes, TRANCHE_VAULT_SIZE, "TrancheVaultState");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_TRANCHE_VAULT) {
    throw new Error(`Invalid TrancheVaultState discriminator: 0x${discriminator.toString(16)}`);
  }
  const flags = view.getUint8(0x0b3);
  return {
    discriminator,
    usdcTokenVault: readPubkeyBase58(bytes, 0x008),
    usdcTokenVaultBytes: readPubkeyBytesCopy(bytes, 0x008),
    receiptMint: readPubkeyBase58(bytes, 0x028),
    receiptMintBytes: readPubkeyBytesCopy(bytes, 0x028),
    authorizedCpiProgram: readPubkeyBase58(bytes, 0x048),
    authorizedCpiProgramBytes: readPubkeyBytesCopy(bytes, 0x048),
    authorizedCpiAuthority: readPubkeyBase58(bytes, 0x068),
    authorizedCpiAuthorityBytes: readPubkeyBytesCopy(bytes, 0x068),
    noticeSec: view.getUint32(0x088, true),
    epochSec: view.getUint32(0x08c, true),
    maxEpochOutflowBps: view.getUint16(0x090, true),
    baseExitFeeBps: view.getUint16(0x092, true),
    utilKinkBps: view.getUint16(0x094, true),
    maxUtilHaircutBps: view.getUint16(0x096, true),
    queueKinkBps: view.getUint16(0x098, true),
    maxQueueHaircutBps: view.getUint16(0x09a, true),
    ivCatalystAddonBps: view.getUint16(0x09c, true),
    stressAddonBps: view.getUint16(0x09e, true),
    maxSingleMarketLossBps: view.getUint16(0x0a0, true),
    maxClusterLossBps: view.getUint16(0x0a2, true),
    globalDdHaltBps: view.getUint16(0x0a4, true),
    maxUtilCapBps: view.getUint16(0x0a6, true),
    endogenousGroupIvBps: view.getUint32(0x0a8, true),
    trancheKind: view.getUint8(0x0ac),
    bump: view.getUint8(0x0ad),
    tokenVaultBump: view.getUint8(0x0ae),
    receiptMintBump: view.getUint8(0x0af),
    inStressMode: view.getUint8(0x0b0) !== 0,
    allowDeposit: view.getUint8(0x0b1) !== 0,
    queueEscrowBump: view.getUint8(0x0b2),
    flags,
    isSeniorTbillMode: (flags & TRANCHE_FLAG_SENIOR_TBILL_MODE) !== 0,
    totalShares: readAlignedU128(view, 0x0b8),
    queuedSharesTotal: readAlignedU128(view, 0x0c8),
    sitgPermanentSeedShares: readAlignedU128(view, 0x0d8),
    realizedEquityMicro: view.getBigInt64(0x0e8, true),
    unrealizedPnlInvMicro: view.getBigInt64(0x0f0, true),
    pendingLossReserveMicro: view.getBigUint64(0x0f8, true),
    lockedExposureMicro: view.getBigUint64(0x100, true),
    instantCancelableClobCashMicro: view.getBigUint64(0x108, true),
    shareEpoch: view.getBigUint64(0x110, true),
    nextTicketId: view.getBigUint64(0x118, true),
    peakEquity24hMicro: view.getBigUint64(0x120, true),
    realizedLoss24hMicro: view.getBigUint64(0x128, true),
    lossWindowStartTsS: view.getBigInt64(0x130, true),
    lastEpochSettleTsS: view.getBigInt64(0x138, true),
    epochOutflowUsedMicro: view.getBigUint64(0x140, true),
    sitgBasisReserveMicro: view.getBigUint64(0x148, true),
    seniorLoanToMlpMicro: view.getBigUint64(0x150, true),
    seniorBasisNotionalMicro: view.getBigUint64(0x158, true),
    cumYieldRoutedMicro: view.getBigUint64(0x160, true),
    cumLossesAbsorbedMicro: view.getBigUint64(0x168, true),
    cumExitHaircutsMicro: view.getBigUint64(0x170, true),
    cumEpochSettledMicro: view.getBigUint64(0x178, true),
    cumDustSweptShares: view.getBigUint64(0x180, true),
    totalTicketsActive: view.getBigUint64(0x188, true),
    queueEscrowAta: readPubkeyBase58(bytes, 0x190),
    queueEscrowAtaBytes: readPubkeyBytesCopy(bytes, 0x190),
    activeMintEpoch: view.getBigUint64(0x1b0, true),
    seniorBasisEmaLastTsS: view.getBigInt64(0x1b8, true),
    seniorBasisEmaAprBps: view.getInt32(0x1c0, true),
    depositTvlCapMicro: view.getBigUint64(0x1c8, true),
  };
}

export interface WithdrawNoticeTicketData {
  discriminator: bigint;
  trancheVault: string;
  trancheVaultBytes: Uint8Array;
  owner: string;
  ownerBytes: Uint8Array;
  shares: bigint;
  ticketId: bigint;
  requestedTsS: bigint;
  earliestSettleTsS: bigint;
  shareEpochAtReq: bigint;
  trancheKind: number;
  bump: number;
  status: number;
  flags: number;
  appliedHaircutBps: number;
}

export function decodeWithdrawNoticeTicket(bytes: Uint8Array): WithdrawNoticeTicketData {
  const view = makeView(bytes, WITHDRAW_TICKET_SIZE, "WithdrawNoticeTicket");
  const discriminator = view.getBigUint64(0x00, true);
  if (discriminator !== DISC_WITHDRAW_TICKET) {
    throw new Error(`Invalid WithdrawNoticeTicket discriminator: 0x${discriminator.toString(16)}`);
  }
  return {
    discriminator,
    trancheVault: readPubkeyBase58(bytes, 0x08),
    trancheVaultBytes: readPubkeyBytesCopy(bytes, 0x08),
    owner: readPubkeyBase58(bytes, 0x28),
    ownerBytes: readPubkeyBytesCopy(bytes, 0x28),
    shares: readAlignedU128(view, 0x48),
    ticketId: view.getBigUint64(0x58, true),
    requestedTsS: view.getBigInt64(0x60, true),
    earliestSettleTsS: view.getBigInt64(0x68, true),
    shareEpochAtReq: view.getBigUint64(0x70, true),
    trancheKind: view.getUint8(0x78),
    bump: view.getUint8(0x79),
    status: view.getUint8(0x7a),
    flags: view.getUint8(0x7b),
    appliedHaircutBps: view.getUint16(0x7c, true),
  };
}

export interface StructuredLegDescData {
  marketId: number;
  legKind: number;
  flags: number;
  baseSpreadBps: number;
  advSelBps: number;
  qtyPerShareE6: bigint;
  strikeMicro: bigint;
  tauDaysE4: number;
  extHedgeFloorBps: number;
  survivalWeightBps: number;
}

export function decodeStructuredLegDesc(
  bytes: Uint8Array,
  offset = 0
): StructuredLegDescData {
  const view = makeView(
    bytes.subarray(offset),
    STRUCTURED_LEG_DESC_SIZE,
    "StructuredLegDesc"
  );
  return {
    marketId: view.getUint16(0x00, true),
    legKind: view.getUint8(0x02),
    flags: view.getUint8(0x03),
    baseSpreadBps: view.getUint16(0x04, true),
    advSelBps: view.getUint16(0x06, true),
    qtyPerShareE6: view.getBigInt64(0x08, true),
    strikeMicro: view.getBigUint64(0x10, true),
    tauDaysE4: view.getUint32(0x18, true),
    extHedgeFloorBps: view.getUint16(0x1c, true),
    survivalWeightBps: view.getUint16(0x1e, true),
  };
}

export function encodeStructuredLegDesc(leg: StructuredLegDescData): Uint8Array {
  const out = new Uint8Array(STRUCTURED_LEG_DESC_SIZE);
  const view = new DataView(out.buffer);
  view.setUint16(0x00, leg.marketId, true);
  view.setUint8(0x02, leg.legKind & 0xff);
  view.setUint8(0x03, leg.flags & 0xff);
  view.setUint16(0x04, leg.baseSpreadBps, true);
  view.setUint16(0x06, leg.advSelBps, true);
  view.setBigInt64(0x08, leg.qtyPerShareE6, true);
  view.setBigUint64(0x10, leg.strikeMicro, true);
  view.setUint32(0x18, leg.tauDaysE4 >>> 0, true);
  view.setUint16(0x1c, leg.extHedgeFloorBps, true);
  view.setUint16(0x1e, leg.survivalWeightBps, true);
  return out;
}

export interface StructuredNoteSeriesData {
  discriminator: bigint;
  seriesId: bigint;
  creator: string;
  creatorBytes: Uint8Array;
  receiptMint: string;
  receiptMintBytes: Uint8Array;
  marginAccount: string;
  marginAccountBytes: Uint8Array;
  usdcVault: string;
  usdcVaultBytes: Uint8Array;
  navPerShareMicro: bigint;
  totalSharesMinted: bigint;
  totalPrincipalUsdcMicro: bigint;
  reserveBufferUsdcMicro: bigint;
  unvestedDiscountPoolMicro: bigint;
  cliffVestEndTsS: bigint;
  expiryTsS: bigint;
  nextObsTsS: bigint;
  obsDeferStartTsS: bigint;
  lastFundingCheckTsS: bigint;
  strikePriceMicro: bigint;
  barrierKiMicro: bigint;
  couponBps: number;
  earlyExitFeeBps: number;
  seriesPoolBound?: boolean;
  seriesPoolCapTracked?: boolean;
  templateKind: number;
  seriesType: number;
  status: number;
  obsIndex: number;
  obsCount: number;
  negFundingStreak8h: number;
  legCount: number;
  bump: number;
  authBump: number;
  mintBump: number;
  legs: StructuredLegDescData[];
  settledSpotMicro: bigint;
  settledPayoutPerShareMicro: bigint;
  pythLazerFeedId: number;
  riskGroupId: number;
  knockInTriggered: boolean;
  couponsPaidCount: number;
  circuitBreakerTripped: boolean;
  spotCollateralVault: string;
  spotCollateralVaultBytes: Uint8Array;
  accruedSpreadUsdcMicro: bigint;
}

export function decodeStructuredNoteSeries(
  bytes: Uint8Array
): StructuredNoteSeriesData & { seriesPoolBound: boolean; seriesPoolCapTracked: boolean } {
  const view = makeView(bytes, STRUCTURED_NOTE_SERIES_SIZE, "StructuredNoteSeries");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_STRUCTURED_NOTE_SERIES) {
    throw new Error(
      `Invalid StructuredNoteSeries discriminator: 0x${discriminator.toString(16)}`
    );
  }
  const legs: StructuredLegDescData[] = [];
  for (let i = 0; i < 6; i += 1) {
    legs.push(decodeStructuredLegDesc(bytes, 0x100 + i * STRUCTURED_LEG_DESC_SIZE));
  }
  const rawEarlyExitFee = view.getUint16(0x0f4, true);
  return {
    discriminator,
    seriesId: view.getBigUint64(0x008, true),
    creator: readPubkeyBase58(bytes, 0x010),
    creatorBytes: readPubkeyBytesCopy(bytes, 0x010),
    receiptMint: readPubkeyBase58(bytes, 0x030),
    receiptMintBytes: readPubkeyBytesCopy(bytes, 0x030),
    marginAccount: readPubkeyBase58(bytes, 0x050),
    marginAccountBytes: readPubkeyBytesCopy(bytes, 0x050),
    usdcVault: readPubkeyBase58(bytes, 0x070),
    usdcVaultBytes: readPubkeyBytesCopy(bytes, 0x070),
    navPerShareMicro: view.getBigUint64(0x090, true),
    totalSharesMinted: view.getBigUint64(0x098, true),
    totalPrincipalUsdcMicro: view.getBigUint64(0x0a0, true),
    reserveBufferUsdcMicro: view.getBigUint64(0x0a8, true),
    unvestedDiscountPoolMicro: view.getBigUint64(0x0b0, true),
    cliffVestEndTsS: view.getBigInt64(0x0b8, true),
    expiryTsS: view.getBigInt64(0x0c0, true),
    nextObsTsS: view.getBigInt64(0x0c8, true),
    obsDeferStartTsS: view.getBigInt64(0x0d0, true),
    lastFundingCheckTsS: view.getBigInt64(0x0d8, true),
    strikePriceMicro: view.getBigUint64(0x0e0, true),
    barrierKiMicro: view.getBigUint64(0x0e8, true),
    couponBps: view.getUint32(0x0f0, true),
    earlyExitFeeBps: rawEarlyExitFee & SERIES_EARLY_EXIT_FEE_BPS_MASK,
    seriesPoolBound: (rawEarlyExitFee & SERIES_FEE_FLAG_POOL_BOUND) !== 0,
    seriesPoolCapTracked: (rawEarlyExitFee & SERIES_FEE_FLAG_CAP_TRACKED) !== 0,
    templateKind: view.getUint8(0x0f6),
    seriesType: view.getUint8(0x0f7),
    status: view.getUint8(0x0f8),
    obsIndex: view.getUint8(0x0f9),
    obsCount: view.getUint8(0x0fa),
    negFundingStreak8h: view.getUint8(0x0fb),
    legCount: view.getUint8(0x0fc),
    bump: view.getUint8(0x0fd),
    authBump: view.getUint8(0x0fe),
    mintBump: view.getUint8(0x0ff),
    legs,
    settledSpotMicro: view.getBigUint64(0x1c0, true),
    settledPayoutPerShareMicro: view.getBigUint64(0x1c8, true),
    pythLazerFeedId: view.getUint32(0x1d0, true),
    riskGroupId: view.getUint8(0x1d4),
    knockInTriggered: view.getUint8(0x1d5) !== 0,
    couponsPaidCount: view.getUint8(0x1d6),
    circuitBreakerTripped: view.getUint8(0x1d7) !== 0,
    spotCollateralVault: readPubkeyBase58(bytes, 0x1d8),
    spotCollateralVaultBytes: readPubkeyBytesCopy(bytes, 0x1d8),
    accruedSpreadUsdcMicro: view.getBigUint64(0x1f8, true),
  };
}

export interface NoteReceiptAccountData {
  discriminator: bigint;
  series: string;
  seriesBytes: Uint8Array;
  owner: string;
  ownerBytes: Uint8Array;
  seriesId: bigint;
  sharesMinted: bigint;
  sharesActive: bigint;
  sharesPledgedMargin: bigint;
  entryUsdcMicro: bigint;
  entryNavMicro: bigint;
  opammDiscountSavedMicro: bigint;
  noticeShares: bigint;
  noticeUnlockTsS: bigint;
  mintedTsS: bigint;
  couponsClaimedMicro: bigint;
  redeemedUsdcMicro: bigint;
  lastExecPriceMicro: bigint;
  execSource: number;
  bump: number;
  flags: number;
  boundPoolFlags: number;
  boundPoolId: number;
}

export function decodeNoteReceiptAccount(bytes: Uint8Array): NoteReceiptAccountData {
  const view = makeView(bytes, NOTE_RECEIPT_ACCOUNT_SIZE, "NoteReceiptAccount");
  const discriminator = view.getBigUint64(0x00, true);
  if (discriminator !== DISC_NOTE_RECEIPT_ACCOUNT) {
    throw new Error(
      `Invalid NoteReceiptAccount discriminator: 0x${discriminator.toString(16)}`
    );
  }
  return {
    discriminator,
    series: readPubkeyBase58(bytes, 0x08),
    seriesBytes: readPubkeyBytesCopy(bytes, 0x08),
    owner: readPubkeyBase58(bytes, 0x28),
    ownerBytes: readPubkeyBytesCopy(bytes, 0x28),
    seriesId: view.getBigUint64(0x48, true),
    sharesMinted: view.getBigUint64(0x50, true),
    sharesActive: view.getBigUint64(0x58, true),
    sharesPledgedMargin: view.getBigUint64(0x60, true),
    entryUsdcMicro: view.getBigUint64(0x68, true),
    entryNavMicro: view.getBigUint64(0x70, true),
    opammDiscountSavedMicro: view.getBigUint64(0x78, true),
    noticeShares: view.getBigUint64(0x80, true),
    noticeUnlockTsS: view.getBigInt64(0x88, true),
    mintedTsS: view.getBigInt64(0x90, true),
    couponsClaimedMicro: view.getBigUint64(0x98, true),
    redeemedUsdcMicro: view.getBigUint64(0xa0, true),
    lastExecPriceMicro: view.getBigUint64(0xa8, true),
    execSource: view.getUint8(0xb0),
    bump: view.getUint8(0xb1),
    flags: view.getUint8(0xb2),
    boundPoolFlags: view.getUint8(0xb3),
    boundPoolId: view.getUint16(0xb4, true),
  };
}

export interface SeriesPoolBindingData {
  discriminator: bigint;
  seriesId: bigint;
  boundPoolId: number;
  flags: number;
  bump: number;
  activePrincipalMicro: bigint;
  isBound: boolean;
  isCapTracked: boolean;
}

export function decodeSeriesPoolBinding(data: Uint8Array): SeriesPoolBindingData {
  const view = makeView(data, SERIES_POOL_BINDING_SIZE, "SeriesPoolBinding");
  const discriminator = view.getBigUint64(0x00, true);
  if (discriminator !== DISC_SERIES_POOL_BINDING) {
    throw new Error(
      `Invalid SeriesPoolBinding discriminator: 0x${discriminator.toString(16)}`
    );
  }
  const flags = view.getUint8(0x12);
  return {
    discriminator,
    seriesId: view.getBigUint64(0x08, true),
    boundPoolId: view.getUint16(0x10, true),
    flags,
    bump: view.getUint8(0x13),
    activePrincipalMicro: view.getBigUint64(0x18, true),
    isBound: (flags & RECEIPT_POOL_FLAG_BOUND) !== 0,
    isCapTracked: (flags & RECEIPT_POOL_FLAG_CAP_TRACKED) !== 0,
  };
}

export interface OpAmmPoolStateData {
  discriminator: bigint;
  authority: string;
  authorityBytes: Uint8Array;
  mlpVault: string;
  mlpVaultBytes: Uint8Array;
  poolId: number;
  riskGroupId: number;
  bump: number;
  isPaused: boolean;
  minDigitalCliffTauMin: number;
  g0DeltaQ64: bigint;
  g0GammaQ64: bigint;
  g0VegaQ64: bigint;
  g0FundingQ64: bigint;
  g0JumpQ64: bigint;
  sviAQ64: bigint;
  sviBQ64: bigint;
  sviRhoQ64: bigint;
  sviMQ64: bigint;
  sviSigmaQ64: bigint;
  eMlpMicro: bigint;
  rfRateQ64: bigint;
  qYieldQ64: bigint;
  sigmaSpotBps: number;
  sigmaVolBps: number;
  sigmaFundingBps: number;
  lambdaDeltaBps: number;
  lambdaGammaBps: number;
  lambdaVegaBps: number;
  lambdaFundingBps: number;
  lambdaJumpBps: number;
  rhoDeltaVegaBps: number;
  rhoDeltaFundingBps: number;
  etaMinBps: number;
  kappaTailBps: number;
  kappaPinE5: number;
  kappaCliffBaseBps: number;
  kappaCliffNearBps: number;
  stressRadiusBps: number;
  lockupFactorBps: number;
  totalNotionalUnderwrittenMicro: bigint;
  totalSpreadEarnedMicro: bigint;
  totalUserDiscountMicro: bigint;
  lastSpotMicro: bigint;
  lastUpdateTsS: bigint;
  rfqReplayNonceEpoch: bigint;
  /** Progressive OP-AMM pool TVL cap in micro-USDC (`@0x170..0x178`, `0n` = uncapped). */
  maxPoolTvlCapMicro: bigint;
  /** Live active underwritten principal across notes in micro-USDC (`@0x178..0x180`). */
  activeUnderwrittenPrincipalMicro: bigint;
}

export function decodeOpAmmPoolState(bytes: Uint8Array): OpAmmPoolStateData {
  const view = makeView(bytes, OP_AMM_POOL_STATE_SIZE, "OpAmmPoolState");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_OP_AMM_POOL_STATE) {
    throw new Error(`Invalid OpAmmPoolState discriminator: 0x${discriminator.toString(16)}`);
  }
  return {
    discriminator,
    authority: readPubkeyBase58(bytes, 0x008),
    authorityBytes: readPubkeyBytesCopy(bytes, 0x008),
    mlpVault: readPubkeyBase58(bytes, 0x028),
    mlpVaultBytes: readPubkeyBytesCopy(bytes, 0x028),
    poolId: view.getUint16(0x048, true),
    riskGroupId: view.getUint8(0x04a),
    bump: view.getUint8(0x04b),
    isPaused: view.getUint8(0x04c) !== 0,
    minDigitalCliffTauMin: view.getUint8(0x04d),
    g0DeltaQ64: readAlignedI128(view, 0x050),
    g0GammaQ64: readAlignedI128(view, 0x060),
    g0VegaQ64: readAlignedI128(view, 0x070),
    g0FundingQ64: readAlignedI128(view, 0x080),
    g0JumpQ64: readAlignedI128(view, 0x090),
    sviAQ64: readAlignedI128(view, 0x0a0),
    sviBQ64: readAlignedI128(view, 0x0b0),
    sviRhoQ64: readAlignedI128(view, 0x0c0),
    sviMQ64: readAlignedI128(view, 0x0d0),
    sviSigmaQ64: readAlignedI128(view, 0x0e0),
    eMlpMicro: view.getBigUint64(0x0f0, true),
    rfRateQ64: readAlignedI128(view, 0x0f8),
    qYieldQ64: readAlignedI128(view, 0x108),
    sigmaSpotBps: view.getUint16(0x118, true),
    sigmaVolBps: view.getUint16(0x11a, true),
    sigmaFundingBps: view.getUint16(0x11c, true),
    lambdaDeltaBps: view.getUint16(0x11e, true),
    lambdaGammaBps: view.getUint16(0x120, true),
    lambdaVegaBps: view.getUint16(0x122, true),
    lambdaFundingBps: view.getUint16(0x124, true),
    lambdaJumpBps: view.getUint16(0x126, true),
    rhoDeltaVegaBps: view.getInt16(0x128, true),
    rhoDeltaFundingBps: view.getInt16(0x12a, true),
    etaMinBps: view.getUint16(0x12c, true),
    kappaTailBps: view.getUint16(0x12e, true),
    kappaPinE5: view.getUint16(0x130, true),
    kappaCliffBaseBps: view.getUint16(0x132, true),
    kappaCliffNearBps: view.getUint16(0x134, true),
    stressRadiusBps: view.getUint16(0x136, true),
    lockupFactorBps: view.getUint16(0x138, true),
    totalNotionalUnderwrittenMicro: view.getBigUint64(0x140, true),
    totalSpreadEarnedMicro: view.getBigUint64(0x148, true),
    totalUserDiscountMicro: view.getBigUint64(0x150, true),
    lastSpotMicro: view.getBigUint64(0x158, true),
    lastUpdateTsS: view.getBigInt64(0x160, true),
    rfqReplayNonceEpoch: view.getBigUint64(0x168, true),
    maxPoolTvlCapMicro: view.getBigUint64(0x170, true),
    activeUnderwrittenPrincipalMicro: view.getBigUint64(0x178, true),
  };
}

export interface FairGenesisAuctionData {
  discriminator: bigint;
  auctionId: bigint;
  creator: string;
  creatorBytes: Uint8Array;
  targetMintOrMarket: string;
  targetMintOrMarketBytes: Uint8Array;
  usdcVault: string;
  usdcVaultBytes: Uint8Array;
  tokenVault: string;
  tokenVaultBytes: Uint8Array;
  sumTreeRoot: Uint8Array;
  commitChainHash: Uint8Array;
  totalSupplyLots: bigint;
  p1SupplyLots: bigint;
  p2SupplyLots: bigint;
  allocatedSupplyLots: bigint;
  anchorFloorPriceMicro: bigint;
  p1ClearingPriceMicro: bigint;
  lastClearingPriceMicro: bigint;
  organicQuorumMicro: bigint;
  totalEscrowedUsdcMicro: bigint;
  totalClearedUsdcMicro: bigint;
  polUsdcMicro: bigint;
  polTokenLots: bigint;
  maxBidUsdcMicro: bigint;
  antiSpamFeeMicro: bigint;
  teeBondMicro: bigint;
  startSlot: bigint;
  wMinSlot: bigint;
  wMaxSlot: bigint;
  p1CloseSlot: bigint;
  challengeEndSlot: bigint;
  p2EndSlot: bigint;
  vestEndSlot: bigint;
  minSlotDelay: bigint;
  rootTotalEscrowMicro: bigint;
  bidCount: number;
  rootBidCount: number;
  revealedCount: number;
  p1FeeBps: number;
  p2FeeBps: number;
  skimTier1Bps: number;
  skimTier2Bps: number;
  phase: number;
  targetKind: number;
  currentP2Epoch: number;
  teeSlashed: boolean;
  bump: number;
  authBump: number;
  p1QuorumMet: boolean;
  cancelledCount: number;
  p1ClearedLots: bigint;
  p2RevealEndSlot: bigint;
  polReserveLots: bigint;
  vestSlots: bigint;
  treasuryUsdcMicro: bigint;
  p2ClearingPriceMicro: bigint;
  settlementBookbuildShares: bigint;
  p1StrictFillBps: number;
  p1MarginalFillBps: number;
  p2StrictFillBps: number;
  p2MarginalFillBps: number;
  settlementDerivedBps: number;
  p2ClearingLocked: boolean;
  p1EndBidSeq: number;
  p2RevealedPendingSettle: number;
  effectiveP2RevealEndSlot: bigint;
  unrevealedCommittedCount: number;
  priceHistogramUsdc: bigint[];
  epochClearingPrices: bigint[];
  epochAllocatedLots: bigint[];
  epochRaisedUsdc: bigint[];
  p2EpochDemandUsdc: bigint[];
  bucketTickPricesMicro: bigint[];
  bucketFillNumLots: bigint[];
  bucketRolloverUsdc: bigint[];
}

export function decodeFairGenesisAuction(bytes: Uint8Array): FairGenesisAuctionData {
  const view = makeView(bytes, FAIR_GENESIS_AUCTION_SIZE, "FairGenesisAuction");
  const discriminator = view.getBigUint64(0x000, true);
  if (discriminator !== DISC_FAIR_GENESIS_AUCTION) {
    throw new Error(
      `Invalid FairGenesisAuction discriminator: 0x${discriminator.toString(16)}`
    );
  }
  const bidCount = view.getUint32(0x190, true);
  const revealedCount = view.getUint32(0x198, true);
  const cancelledCount = view.getUint32(0x1ac, true);
  const p2EndSlot = view.getBigUint64(0x170, true);
  const p2RevealEndSlot = view.getBigUint64(0x1b8, true);
  const effectiveP2RevealEndSlot = p2RevealEndSlot > p2EndSlot ? p2RevealEndSlot : p2EndSlot;
  const unrevealedCommittedCount = Math.max(0, bidCount - cancelledCount - revealedCount);

  return {
    discriminator,
    auctionId: view.getBigUint64(0x008, true),
    creator: readPubkeyBase58(bytes, 0x010),
    creatorBytes: readPubkeyBytesCopy(bytes, 0x010),
    targetMintOrMarket: readPubkeyBase58(bytes, 0x030),
    targetMintOrMarketBytes: readPubkeyBytesCopy(bytes, 0x030),
    usdcVault: readPubkeyBase58(bytes, 0x050),
    usdcVaultBytes: readPubkeyBytesCopy(bytes, 0x050),
    tokenVault: readPubkeyBase58(bytes, 0x070),
    tokenVaultBytes: readPubkeyBytesCopy(bytes, 0x070),
    sumTreeRoot: readPubkeyBytesCopy(bytes, 0x090),
    commitChainHash: readPubkeyBytesCopy(bytes, 0x0b0),
    totalSupplyLots: view.getBigUint64(0x0d0, true),
    p1SupplyLots: view.getBigUint64(0x0d8, true),
    p2SupplyLots: view.getBigUint64(0x0e0, true),
    allocatedSupplyLots: view.getBigUint64(0x0e8, true),
    anchorFloorPriceMicro: view.getBigUint64(0x0f0, true),
    p1ClearingPriceMicro: view.getBigUint64(0x0f8, true),
    lastClearingPriceMicro: view.getBigUint64(0x100, true),
    organicQuorumMicro: view.getBigUint64(0x108, true),
    totalEscrowedUsdcMicro: view.getBigUint64(0x110, true),
    totalClearedUsdcMicro: view.getBigUint64(0x118, true),
    polUsdcMicro: view.getBigUint64(0x120, true),
    polTokenLots: view.getBigUint64(0x128, true),
    maxBidUsdcMicro: view.getBigUint64(0x130, true),
    antiSpamFeeMicro: view.getBigUint64(0x138, true),
    teeBondMicro: view.getBigUint64(0x140, true),
    startSlot: view.getBigUint64(0x148, true),
    wMinSlot: view.getBigUint64(0x150, true),
    wMaxSlot: view.getBigUint64(0x158, true),
    p1CloseSlot: view.getBigUint64(0x160, true),
    challengeEndSlot: view.getBigUint64(0x168, true),
    p2EndSlot,
    vestEndSlot: view.getBigUint64(0x178, true),
    minSlotDelay: view.getBigUint64(0x180, true),
    rootTotalEscrowMicro: view.getBigUint64(0x188, true),
    bidCount,
    rootBidCount: view.getUint32(0x194, true),
    revealedCount,
    p1FeeBps: view.getUint16(0x19c, true),
    p2FeeBps: view.getUint16(0x19e, true),
    skimTier1Bps: view.getUint16(0x1a0, true),
    skimTier2Bps: view.getUint16(0x1a2, true),
    phase: view.getUint8(0x1a4),
    targetKind: view.getUint8(0x1a5),
    currentP2Epoch: view.getUint8(0x1a6),
    teeSlashed: view.getUint8(0x1a7) !== 0,
    bump: view.getUint8(0x1a8),
    authBump: view.getUint8(0x1a9),
    p1QuorumMet: view.getUint8(0x1aa) !== 0,
    cancelledCount,
    p1ClearedLots: view.getBigUint64(0x1b0, true),
    p2RevealEndSlot,
    polReserveLots: view.getBigUint64(0x1c0, true),
    vestSlots: view.getBigUint64(0x1c8, true),
    treasuryUsdcMicro: view.getBigUint64(0x1d0, true),
    p2ClearingPriceMicro: view.getBigUint64(0x1d8, true),
    settlementBookbuildShares: view.getBigUint64(0x1e0, true),
    p1StrictFillBps: view.getUint16(0x1e8, true),
    p1MarginalFillBps: view.getUint16(0x1ea, true),
    p2StrictFillBps: view.getUint16(0x1ec, true),
    p2MarginalFillBps: view.getUint16(0x1ee, true),
    settlementDerivedBps: view.getUint16(0x1f0, true),
    p2ClearingLocked: view.getUint8(0x1f2) !== 0,
    p1EndBidSeq: view.getUint32(0x1f4, true),
    p2RevealedPendingSettle: view.getUint32(0x1f8, true),
    effectiveP2RevealEndSlot,
    unrevealedCommittedCount,
    priceHistogramUsdc: readU64Array(view, 0x200, GENESIS_NUM_BUCKETS),
    epochClearingPrices: readU64Array(view, 0x600, GENESIS_MAX_EPOCHS),
    epochAllocatedLots: readU64Array(view, 0x6a0, GENESIS_MAX_EPOCHS),
    epochRaisedUsdc: readU64Array(view, 0x740, GENESIS_MAX_EPOCHS),
    p2EpochDemandUsdc: readU64Array(view, 0x7e0, GENESIS_MAX_EPOCHS),
    bucketTickPricesMicro: readU64Array(view, 0x880, GENESIS_NUM_BUCKETS),
    bucketFillNumLots: readU64Array(view, 0xc80, GENESIS_NUM_BUCKETS),
    bucketRolloverUsdc: readU64Array(view, 0x1080, GENESIS_NUM_BUCKETS),
  };
}

export interface GenesisBidReceiptData {
  discriminator: bigint;
  bidder: string;
  bidderBytes: Uint8Array;
  bidCommit: Uint8Array;
  auctionId: bigint;
  escrowUsdcMicro: bigint;
  allocatedLots: bigint;
  entryPriceMicro: bigint;
  refundUsdcMicro: bigint;
  commitSlot: bigint;
  bidSeq: number;
  bucketIdx: number;
  status: number;
  bump: number;
  phaseFilled: number;
}

export function decodeGenesisBidReceipt(bytes: Uint8Array): GenesisBidReceiptData {
  const view = makeView(bytes, GENESIS_BID_RECEIPT_SIZE, "GenesisBidReceipt");
  const discriminator = view.getBigUint64(0x00, true);
  if (discriminator !== DISC_GENESIS_BID_RECEIPT) {
    throw new Error(`Invalid GenesisBidReceipt discriminator: 0x${discriminator.toString(16)}`);
  }
  return {
    discriminator,
    bidder: readPubkeyBase58(bytes, 0x08),
    bidderBytes: readPubkeyBytesCopy(bytes, 0x08),
    bidCommit: readPubkeyBytesCopy(bytes, 0x28),
    auctionId: view.getBigUint64(0x48, true),
    escrowUsdcMicro: view.getBigUint64(0x50, true),
    allocatedLots: view.getBigUint64(0x58, true),
    entryPriceMicro: view.getBigUint64(0x60, true),
    refundUsdcMicro: view.getBigUint64(0x68, true),
    commitSlot: view.getBigUint64(0x70, true),
    bidSeq: view.getUint32(0x78, true),
    bucketIdx: view.getUint8(0x7c),
    status: view.getUint8(0x7d),
    bump: view.getUint8(0x7e),
    phaseFilled: view.getUint8(0x7f),
  };
}

export interface StructuredRfqQuoteMsgData {
  domain: Uint8Array;
  programId: Uint8Array;
  seriesPubkey: Uint8Array;
  makerPubkey: Uint8Array;
  takerPubkey: Uint8Array;
  side: number;
  shares: bigint;
  quoteSpreadMicro: bigint;
  expiryTsS: bigint;
  nonce: bigint;
}

const textEncoder = new TextEncoder();

export function encodeStructuredRfqQuoteMsg(msg: {
  domain?: Uint8Array;
  programId: Uint8Array;
  seriesPubkey: Uint8Array;
  makerPubkey: Uint8Array;
  takerPubkey?: Uint8Array;
  side: number;
  shares: bigint;
  quoteSpreadMicro: bigint;
  expiryTsS: bigint;
  nonce: bigint;
}): Uint8Array {
  const out = new Uint8Array(STRUCTURED_RFQ_QUOTE_MSG_SIZE);
  const domain = msg.domain ?? textEncoder.encode(RFQ_DOMAIN_PREFIX);
  if (domain.length !== 16) throw new Error("RFQ domain prefix must be 16 bytes");
  if (msg.programId.length !== 32) throw new Error("RFQ programId must be 32 bytes");
  if (msg.seriesPubkey.length !== 32) throw new Error("RFQ seriesPubkey must be 32 bytes");
  if (msg.makerPubkey.length !== 32) throw new Error("RFQ makerPubkey must be 32 bytes");
  const taker = msg.takerPubkey ?? new Uint8Array(32);
  if (taker.length !== 32) throw new Error("RFQ takerPubkey must be 32 bytes");

  out.set(domain, 0);
  out.set(msg.programId, 16);
  out.set(msg.seriesPubkey, 48);
  out.set(msg.makerPubkey, 80);
  out.set(taker, 112);
  out[144] = msg.side & 0xff;
  const view = new DataView(out.buffer);
  view.setBigUint64(152, msg.shares, true);
  view.setBigUint64(160, msg.quoteSpreadMicro, true);
  view.setBigInt64(168, msg.expiryTsS, true);
  view.setBigUint64(176, msg.nonce, true);
  return out;
}

export function decodeStructuredRfqQuoteMsg(bytes: Uint8Array): StructuredRfqQuoteMsgData {
  const view = makeView(bytes, STRUCTURED_RFQ_QUOTE_MSG_SIZE, "StructuredRfqQuoteMsg");
  return {
    domain: bytes.slice(0, 16),
    programId: bytes.slice(16, 48),
    seriesPubkey: bytes.slice(48, 80),
    makerPubkey: bytes.slice(80, 112),
    takerPubkey: bytes.slice(112, 144),
    side: view.getUint8(144),
    shares: view.getBigUint64(152, true),
    quoteSpreadMicro: view.getBigUint64(160, true),
    expiryTsS: view.getBigInt64(168, true),
    nonce: view.getBigUint64(176, true),
  };
}

export interface GenesisVrfPayloadData {
  domain: Uint8Array;
  auctionPda: Uint8Array;
  vrfCloseSlot: bigint;
  sumTreeRoot: Uint8Array;
  histogramHash: Uint8Array;
  commitChainHash: Uint8Array;
  rootBidCount: bigint;
  rootTotalEscrowMicro: bigint;
  belowFloorEscrowMicro: bigint;
}

export function encodeGenesisVrfPayload(payload: {
  domain?: Uint8Array;
  auctionPda: Uint8Array;
  vrfCloseSlot: bigint;
  sumTreeRoot: Uint8Array;
  histogramHash: Uint8Array;
  commitChainHash: Uint8Array;
  rootBidCount: bigint | number;
  rootTotalEscrowMicro: bigint;
  belowFloorEscrowMicro?: bigint;
}): Uint8Array {
  const out = new Uint8Array(GENESIS_VRF_PAYLOAD_SIZE);
  const domain = payload.domain ?? textEncoder.encode(GENESIS_VRF_DOMAIN_PREFIX);
  if (domain.length !== 16) throw new Error("Genesis VRF domain prefix must be 16 bytes");
  if (payload.auctionPda.length !== 32) throw new Error("Genesis VRF auctionPda must be 32 bytes");
  if (payload.sumTreeRoot.length !== 32) throw new Error("Genesis VRF sumTreeRoot must be 32 bytes");
  if (payload.histogramHash.length !== 32) {
    throw new Error("Genesis VRF histogramHash must be 32 bytes");
  }
  if (payload.commitChainHash.length !== 32) {
    throw new Error("Genesis VRF commitChainHash must be 32 bytes");
  }
  out.set(domain, 0);
  out.set(payload.auctionPda, 16);
  const view = new DataView(out.buffer);
  view.setBigUint64(48, payload.vrfCloseSlot, true);
  out.set(payload.sumTreeRoot, 56);
  out.set(payload.histogramHash, 88);
  out.set(payload.commitChainHash, 120);
  view.setBigUint64(152, BigInt(payload.rootBidCount), true);
  view.setBigUint64(160, payload.rootTotalEscrowMicro, true);
  view.setBigUint64(168, payload.belowFloorEscrowMicro ?? 0n, true);
  return out;
}

export function decodeGenesisVrfPayload(bytes: Uint8Array): GenesisVrfPayloadData {
  const view = makeView(bytes, GENESIS_VRF_PAYLOAD_SIZE, "GenesisVrfPayload");
  return {
    domain: bytes.slice(0, 16),
    auctionPda: bytes.slice(16, 48),
    vrfCloseSlot: view.getBigUint64(48, true),
    sumTreeRoot: bytes.slice(56, 88),
    histogramHash: bytes.slice(88, 120),
    commitChainHash: bytes.slice(120, 152),
    rootBidCount: view.getBigUint64(152, true),
    rootTotalEscrowMicro: view.getBigUint64(160, true),
    belowFloorEscrowMicro: view.getBigUint64(168, true),
  };
}

export function isGlobalDollarFloatScale(globalPauseFlags: number): boolean {
  return (globalPauseFlags & GLOBAL_FLAG_FLOAT_DOLLAR_SCALE) !== 0;
}

export function getGlobalBamAceTierFlags(globalPauseFlags: number): number {
  return (globalPauseFlags & GLOBAL_BAM_FLAGS_MASK) >>> 3;
}
