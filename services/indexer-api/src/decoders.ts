import { pubkeyPrefixU64, pubkeyToBase58 } from "./pda";

// 8-byte ASCII discriminators (Little-Endian u64) matching crates/meridian-core/src/lib.rs
export const DISC_GLOBAL_CONFIG = 0x0147_4643_4452_454dn;
export const DISC_MARKET_STATE = 0x0154_4b4d_4452_454dn;
export const DISC_ORDERBOOK_SLAB = 0x0142_4c53_4452_454dn;
export const DISC_MARGIN_ACCOUNT = 0x0147_524d_4452_454dn;
export const DISC_LIQUIDITY_VAULT = 0x0154_4c56_4452_454dn;
export const DISC_LP_POSITION = 0x0150_504c_4452_454dn;
export const DISC_HYPER_SIMPLEX_MARKET = 0x0150_5948_4452_454dn;
export const DISC_HYPER_SIMPLEX_POSITION = 0x0153_5048_4452_454dn;
export const DISC_COMPACT_SLAB = 0x0142_5343_4452_454dn;
export const DISC_OPTION_SERIES = 0x0154_504f_4452_454dn;
export const DISC_COLLATERAL_EXT = 0x0158_4c43_4452_454dn;
export const DISC_MARKET_RISK_LEDGER = 0x014c_524d_4452_454dn;
export const DISC_CORRELATION_CLUSTER = 0x0152_4c43_4452_454dn;
export const DISC_TRANCHE_VAULT = 0x0156_5254_4452_454dn;
export const DISC_WITHDRAW_TICKET = 0x0154_4457_4452_454dn;
export const DISC_STRUCTURED_NOTE_SERIES = 0x0153_4e53_4452_454dn;
export const DISC_NOTE_RECEIPT_ACCOUNT = 0x0143_524e_4452_454dn;
export const DISC_OP_AMM_POOL_STATE = 0x014d_4150_4452_454dn;
export const DISC_FAIR_GENESIS_AUCTION = 0x0141_4746_4452_454dn;
export const DISC_GENESIS_BID_RECEIPT = 0x0152_4247_4452_454dn;
export const DISC_SERIES_POOL_BINDING = 0x0142_5053_4452_454dn;
export const DISC_GOVERNANCE_TIMELOCK = 0x0156_4f47_4452_454dn;

export const GLOBAL_CONFIG_SIZE = 512;
export const GOVERNANCE_TIMELOCK_SIZE = 256;
export const MARKET_STATE_SIZE = 1_024;
export const ORDERBOOK_SLAB_SIZE = 131_072;
export const MARGIN_ACCOUNT_SIZE = 1_280;
export const LIQUIDITY_VAULT_SIZE = 512;
export const LP_POSITION_SIZE = 128;
export const HYPER_SIMPLEX_MARKET_SIZE = 4_096;
export const HYPER_SIMPLEX_POSITION_SIZE = 1_152;
export const COMPACT_SLAB_SIZE = 9_264;
export const OPTION_SERIES_SIZE = 1_024;
export const COLLATERAL_EXT_SIZE = 128;
export const MARKET_RISK_LEDGER_SIZE = 128;
export const CORRELATION_CLUSTER_SIZE = 128;
export const TRANCHE_VAULT_SIZE = 1_024;
export const WITHDRAW_TICKET_SIZE = 128;
export const STRUCTURED_NOTE_SERIES_SIZE = 512;
export const NOTE_RECEIPT_ACCOUNT_SIZE = 256;
export const OP_AMM_POOL_STATE_SIZE = 512;
export const FAIR_GENESIS_AUCTION_SIZE = 8_192;
export const GENESIS_BID_RECEIPT_SIZE = 128;
export const SERIES_POOL_BINDING_SIZE = 32;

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
export const ORDER_FLAG_RPI = 1 << 7;

export const OR_FLAG_ENABLED = 1 << 0;
export const OR_FLAG_ASYM_FEE_ENABLED = 1 << 1;
export const OR_FLAG_RV_EWMA_ENABLED = 1 << 2;
export const OR_FLAG_ZERO_REBAL_FEE = 1 << 4;

export const SIMPLEX_FLAG_ACTIVE = 1 << 0;
export const SIMPLEX_FLAG_ENABLED = SIMPLEX_FLAG_ACTIVE;
export const SIMPLEX_FLAG_WINNER_LOCKED = 1 << 1;
export const SIMPLEX_FLAG_EMERGENCY_VOID = 1 << 2;
export const SIMPLEX_WINNER_NONE = 0xff;

export const COMPARE_GREATER_OR_EQUAL = 0;
export const COMPARE_LESS_OR_EQUAL = 1;
export const COMPARE_IN_RANGE = 2;
export const COMPARE_STRICTLY_LESS = 3;

export const EQ_OP_NONE = 0;
export const EQ_OP_RATIO = 1;
export const EQ_OP_SPREAD = 2;
export const EQ_OP_PRODUCT = 3;
export const EQ_OP_PROB_WEIGHTED = 4;
export const EQ_OP_FUNDING_RATE_EMA = 5;

export const MICRO_FLAG_ISOLATED = 1 << 0;
export const MICRO_FLAG_GRADUATED = 1 << 1;
export const MICRO_FLAG_BOND_SLASHED = 1 << 2;
export const MICRO_FLAG_WIND_DOWN = 1 << 3;
export const MICRO_FLAG_BOND_RECLAIMED = 1 << 4;
export const MICRO_FLAG_EMERGENCY_VOIDED = 1 << 5;
export const MICRO_MIN_BOND_MICRO_USDC = 500_000_000n;
export const MICRO_MIN_BOND_BINARY_MICRO_USDC = 100_000_000n;
export const MICRO_MIN_BOND_SIMPLEX_MICRO_USDC = 250_000_000n;
export const MICRO_GRAD_MIN_CKPTS = 73;
export const MICRO_GRAD_MIN_REAL_FEES_MICRO = 2_500_000_000n;
export const MICRO_MIN_MARKET_ID = 0x8000;
export const MICRO_UNBACKED_U48_MASK = 0x0000_ffff_ffff_ffffn;

export const PAIR_MODE_EXACT_FOK = 0;
export const PAIR_MODE_PROPORTIONAL_FLOW = 1;
export const PAIR_MODE_BILATERAL_FLOW_CROSS = 2;
export const PAIR_FLAG_ENFORCE_NET_LIMIT = 1 << 0;
export const PAIR_FLAG_STOP_ON_MISSING_MAKER = 1 << 1;

export const MICRO_ACTION_GRADUATE = 0;
export const MICRO_ACTION_CLAIM_CREATOR_FEES = 1;
export const MICRO_ACTION_RECLAIM_BOND = 2;
export const MICRO_ACTION_CHECKPOINT = 3;
export const MICRO_ACTION_SETTLE_ISOLATED_PNL = 4;
export const MICRO_ACTION_ISO_DELEVERAGE = 5;
export const MICRO_ACTION_TOPUP_BOND = 6;
export const MICRO_ACTION_EMERGENCY_VOID = 7;
export const MICRO_ACTION_RELEASE_FUNDING_CHILD = 8;

export const INSTRUMENT_LINEAR_PERP = 0;
export const INSTRUMENT_BINARY_OUTCOME = 1;
export const INSTRUMENT_BARRIER_LOGIT = 2;

export const RESOLUTION_PERPETUAL = 0;
export const RESOLUTION_PARAMETRIC_PYTH = 1;
export const RESOLUTION_NON_PARAMETRIC_DCR = 2;

export const TRANCHE_FLAG_SENIOR_TBILL_MODE = 1 << 0;
export const SENIOR_TBILL_FLOOR_APR_BPS = 420;
export const SENIOR_MAX_BASIS_ALLOC_BPS = 1_500;
export const SENIOR_MAX_MLP_CREDIT_LINE_BPS = 1_320;
export const SENIOR_LOAN_CLOB_COVENANT_BPS = 8_500;
export const SITG_BASIS_RESERVE_SHARE_BPS = 3_000;
export const GATE_QUEUE_HALVING_BPS = 2_500;
export const GATE_IV_HALVING_BPS = 12_000;
export const LEDGER_FLAG_SENIOR_EXEMPT_CONFIRMED = 1 << 0;
export const CLUSTER_FLAG_FROZEN = 1 << 0;
export const CLUSTER_FLAG_ANOMALY_HALT = 1 << 1;

export const TEMPLATE_MBASIS_SOL = 0;
export const TEMPLATE_SOL_AUTOCALLABLE = 1;
export const TEMPLATE_SOL_COVERED_CALL = 2;
export const TEMPLATE_BASIS_TRADE = 3;
export const TEMPLATE_REVERSE_CONVERTIBLE = 4;
export const TEMPLATE_PPN = 5;
export const TEMPLATE_DCI = 6;
export const TEMPLATE_SHARK_FIN = 7;
export const TEMPLATE_LEVERAGED_BOOSTER = 8;
export const TEMPLATE_CLN = 9;
export const TEMPLATE_ETN = 10;
export const TEMPLATE_RANGE_ACCRUAL = 11;
export const TEMPLATE_FIXED_YIELD = 12;
export const TEMPLATE_DELTA_NEUTRAL_YIELD = 13;

export const STRUCTURED_TEMPLATE_NAMES: Readonly<Record<number, string>> = {
  [TEMPLATE_MBASIS_SOL]: "mBASIS-SOL",
  [TEMPLATE_SOL_AUTOCALLABLE]: "SOL Autocallable",
  [TEMPLATE_SOL_COVERED_CALL]: "SOL Covered Call",
  [TEMPLATE_BASIS_TRADE]: "Basis Trade",
  [TEMPLATE_REVERSE_CONVERTIBLE]: "Reverse Convertible",
  [TEMPLATE_PPN]: "Principal-Protected Note (PPN)",
  [TEMPLATE_DCI]: "Dual-Currency Investment (DCI)",
  [TEMPLATE_SHARK_FIN]: "Shark-Fin",
  [TEMPLATE_LEVERAGED_BOOSTER]: "Leveraged Booster",
  [TEMPLATE_CLN]: "Credit-Linked Note (CLN)",
  [TEMPLATE_ETN]: "Exchange-Traded Note (ETN)",
  [TEMPLATE_RANGE_ACCRUAL]: "Range Accrual",
  [TEMPLATE_FIXED_YIELD]: "Fixed Yield",
  [TEMPLATE_DELTA_NEUTRAL_YIELD]: "Delta-Neutral Yield",
};

export const SERIES_STATUS_UNINIT = 0;
export const SERIES_STATUS_ACTIVE = 1;
export const SERIES_STATUS_AUTOCALLED_EARLY = 2;
export const SERIES_STATUS_KNOCKED_IN = 3;
export const SERIES_STATUS_MATURED_PAR = 4;
export const SERIES_STATUS_BREAKER_UNWOUND = 5;
export const SERIES_STATUS_SETTLED = 6;
export const SERIES_STATUS_KNOCKED_OUT = 7;
export const SERIES_STATUS_CREDIT_DEFAULT = 8;
export const SERIES_STATUS_EMERGENCY_VOID = 9;

export const SERIES_STATUS_NAMES: Readonly<Record<number, string>> = {
  [SERIES_STATUS_UNINIT]: "Uninitialized",
  [SERIES_STATUS_ACTIVE]: "Active",
  [SERIES_STATUS_AUTOCALLED_EARLY]: "Autocalled Early",
  [SERIES_STATUS_KNOCKED_IN]: "Knocked In",
  [SERIES_STATUS_MATURED_PAR]: "Matured Par",
  [SERIES_STATUS_BREAKER_UNWOUND]: "Breaker Unwound",
  [SERIES_STATUS_SETTLED]: "Settled",
  [SERIES_STATUS_KNOCKED_OUT]: "Knocked Out",
  [SERIES_STATUS_CREDIT_DEFAULT]: "Credit Default",
  [SERIES_STATUS_EMERGENCY_VOID]: "Emergency Void",
};

export const LEG_FLAG_IS_PUT = 1 << 0;
export const LEG_FLAG_IS_ABOVE_DIG = 1 << 1;
export const LEG_FLAG_EXTINGUISHED = 1 << 2;
export const LEG_FLAG_IS_JITOSOL = 1 << 3;
export const LEG_FLAG_IS_BARRIER_DI = 1 << 4;
export const LEG_FLAG_IS_KNOCK_OUT = 1 << 5;
export const LEG_FLAG_IS_DCR_CREDIT = 1 << 6;
export const LEG_FLAG_IS_EQUATION_OR_FUND_SWAP = 1 << 7;

export const OBSERVE_ACTION_AUTOCALL = 0;
export const OBSERVE_ACTION_MBASIS_FUNDING = 1;
export const OBSERVE_ACTION_SHARK_FIN_KNOCK_OUT = 2;
export const OBSERVE_ACTION_CLN_CREDIT_DEFAULT = 3;
export const OBSERVE_ACTION_MATURITY_SETTLE = 4;

export const GENESIS_TARGET_SPOT = 0;
export const GENESIS_TARGET_PERP = 1;
export const GENESIS_TARGET_PREDICTION = 2;
export const GENESIS_TARGET_STRUCTURED_NOTE = 3;

export const GENESIS_TARGET_KIND_NAMES: Readonly<Record<number, string>> = {
  [GENESIS_TARGET_SPOT]: "Spot",
  [GENESIS_TARGET_PERP]: "Perp",
  [GENESIS_TARGET_PREDICTION]: "Prediction",
  [GENESIS_TARGET_STRUCTURED_NOTE]: "StructuredNote",
};

export const GENESIS_PHASE_NAMES: Readonly<Record<number, string>> = {
  0: "Uninitialized",
  1: "P1 Open",
  2: "P1 Challenge",
  3: "P2 CCA",
  4: "Settled",
  5: "Aborted",
  6: "TEE Fallback Reveal",
};

export const GENESIS_VRF_DOMAIN_PREFIX = "MERIDIAN_FGVRF1\0";
export const GENESIS_VRF_PAYLOAD_SIZE = 176;

export const LEVERAGE_MODE_SPOT_1X = 0;
export const LEVERAGE_MODE_TRANCHED_COLLAR = 1;

// Phase 2 GlobalConfig float-scale & Jito BAM ACE tier flags (crates/meridian-core/src/state.rs)
export const GLOBAL_FLAG_BAM_ENABLED = 1 << 3;
export const GLOBAL_FLAG_BAM_PRIORITY_REBATE = 1 << 4;
export const GLOBAL_FLAG_BAM_REQUIRE_TIP_FLOOR = 1 << 5;
export const GLOBAL_BAM_FLAGS_MASK =
  GLOBAL_FLAG_BAM_ENABLED | GLOBAL_FLAG_BAM_PRIORITY_REBATE | GLOBAL_FLAG_BAM_REQUIRE_TIP_FLOOR;
export const GLOBAL_FLAG_FLOAT_DOLLAR_SCALE = 1 << 7;

export const BAM_FLAG_ENABLED = 1 << 0;
export const BAM_FLAG_PRIORITY_REBATE = 1 << 1;
export const BAM_FLAG_REQUIRE_TIP_FLOOR = 1 << 2;
export const BAM_VALID_FLAGS_MASK =
  BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE | BAM_FLAG_REQUIRE_TIP_FLOOR;
export const BAM_ACE_MAX_MAKER_REBATE_BOOST_BPS = 10;

export const FLOAT_SCALE_CAP_CENT_USD = 42_949_672.95;
export const FLOAT_SCALE_CAP_DOLLAR_USD = 4_294_967_295.0;
export const RECEIPT_POOL_FLAG_BOUND = 1 << 0;
export const RECEIPT_POOL_FLAG_CAP_TRACKED = 1 << 1;
export const SERIES_EARLY_EXIT_FEE_BPS_MASK = 0x3fff;
export const SERIES_FEE_FLAG_CAP_TRACKED = 1 << 14;
export const SERIES_FEE_FLAG_POOL_BOUND = 1 << 15;
export const ETN_DEFAULT_EQUATION_MARKET_ID = 9;
export const MBASIS_FUNDING_CHECK_INTERVAL_S = 28_800;
export const MBASIS_FUNDING_CHECK_MAX_AGE_S = 36_000;
export const MBASIS_FUNDING_CHECK_HARD_STALE_S = 86_400;
export const DEFAULT_CHALLENGE_WINDOW_SLOTS = 50n;

export function readQ64(view: DataView, offset: number): bigint {
  const lo = view.getBigUint64(offset, true);
  const hi = view.getBigInt64(offset + 8, true);
  return (hi << 64n) + lo;
}

export function readU128(view: DataView, offset: number): bigint {
  const lo = view.getBigUint64(offset, true);
  const hi = view.getBigUint64(offset + 8, true);
  return (hi << 64n) + lo;
}

export function readPubkey(buf: Uint8Array, offset: number): string {
  return pubkeyToBase58(buf.subarray(offset, offset + 32));
}

export function readHex(buf: Uint8Array, offset: number, len: number): string {
  let s = "";
  for (let i = 0; i < len; i++) {
    s += buf[offset + i].toString(16).padStart(2, "0");
  }
  return s;
}

export interface DecodedGlobalConfig {
  adminAuthority: string;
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
  teeEnclaveSigners: string[];
  dcrCouncilMerkleRootHex: string;
  totalMarketsCreated: bigint;
  solMaintWeightBps: number;
  solInitWeightBps: number;
  jitosolMaintWeightBps: number;
  jitosolInitWeightBps: number;
  globalPauseFlags: number;
  isDollarFloatScale: boolean;
  bamAceTierFlags: number;
  teeQuorumThreshold: number;
  bump: number;
  groupImpliedVolBps: [number, number, number];
}

export interface DecodedGovernanceTimelockBamAce {
  pubkey?: string;
  enabled: boolean;
  tierFlags: number;
  makerRebateBoostBps: number;
  minTipLamportsK: number;
  minTipLamports: string;
  rawWord: string;
}

export function decodeGovernanceTimelockBamAce(
  buf: Uint8Array,
  pubkey?: string
): DecodedGovernanceTimelockBamAce {
  if (buf.byteLength < GOVERNANCE_TIMELOCK_SIZE) {
    throw new Error(`Invalid GovernanceTimelock size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, GOVERNANCE_TIMELOCK_SIZE);
  const disc = v.getBigUint64(0x000, true);
  if (disc !== DISC_GOVERNANCE_TIMELOCK) {
    throw new Error(`Invalid GovernanceTimelock discriminator: 0x${disc.toString(16)}`);
  }
  const word = v.getBigUint64(136, true); // _reserved[0] @ 136..144 (0x088)
  const tierFlags = Number(word & 0xffn) & BAM_VALID_FLAGS_MASK;
  const rawBoost = Number((word >> 8n) & 0xffn);
  const makerRebateBoostBps = Math.min(rawBoost, BAM_ACE_MAX_MAKER_REBATE_BOOST_BPS);
  const minTipLamportsK = Number((word >> 16n) & 0xffffn);
  const minTipLamports = BigInt(minTipLamportsK) * 1_000n;
  return {
    pubkey,
    enabled: (tierFlags & BAM_FLAG_ENABLED) !== 0,
    tierFlags,
    makerRebateBoostBps,
    minTipLamportsK,
    minTipLamports: minTipLamports.toString(),
    rawWord: word.toString(),
  };
}

export function decodeGlobalConfig(buf: Uint8Array): DecodedGlobalConfig {
  if (buf.byteLength < GLOBAL_CONFIG_SIZE) {
    throw new Error(`Invalid GlobalConfig size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, GLOBAL_CONFIG_SIZE);
  const disc = v.getBigUint64(0x000, true);
  if (disc !== DISC_GLOBAL_CONFIG) {
    throw new Error(`Invalid GlobalConfig discriminator: 0x${disc.toString(16)}`);
  }
  const teeEnclaveSigners: string[] = [];
  for (let i = 0; i < 5; i++) {
    teeEnclaveSigners.push(readPubkey(buf, 0x120 + i * 32));
  }
  return {
    adminAuthority: readPubkey(buf, 0x008),
    usdcMint: readPubkey(buf, 0x028),
    jitosolMint: readPubkey(buf, 0x048),
    jitoStakePool: readPubkey(buf, 0x068),
    insuranceVault: readPubkey(buf, 0x088),
    pythLazerStorage: readPubkey(buf, 0x0a8),
    jitosolExchangeRateQ64: readQ64(v, 0x0c8),
    groupSpotPriceQ64: [readQ64(v, 0x0d8), readQ64(v, 0x0e8), readQ64(v, 0x0f8)],
    groupMaintRadiusBps: [v.getUint16(0x108, true), v.getUint16(0x10a, true), v.getUint16(0x10c, true)],
    groupInitRadiusBps: [v.getUint16(0x10e, true), v.getUint16(0x110, true), v.getUint16(0x112, true)],
    solLazerFeedId: v.getUint32(0x114, true),
    lastOracleSyncTsS: v.getBigInt64(0x118, true),
    teeEnclaveSigners,
    dcrCouncilMerkleRootHex: readHex(buf, 0x1c0, 32),
    totalMarketsCreated: v.getBigUint64(0x1e0, true),
    solMaintWeightBps: v.getUint16(0x1e8, true),
    solInitWeightBps: v.getUint16(0x1ea, true),
    jitosolMaintWeightBps: v.getUint16(0x1ec, true),
    jitosolInitWeightBps: v.getUint16(0x1ee, true),
    globalPauseFlags: v.getUint8(0x1f0),
    isDollarFloatScale: (v.getUint8(0x1f0) & GLOBAL_FLAG_FLOAT_DOLLAR_SCALE) !== 0,
    bamAceTierFlags: (v.getUint8(0x1f0) & GLOBAL_BAM_FLAGS_MASK) >>> 3,
    teeQuorumThreshold: v.getUint8(0x1f1),
    bump: v.getUint8(0x1f2),
    groupImpliedVolBps: [
      v.getUint8(0x1fb) * 200,
      v.getUint8(0x1fc) * 200,
      v.getUint8(0x1fd) * 200,
    ],
  };
}

export interface DecodedMarketState {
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
  vwapPrice300sBps: number;
  oracleConfBps: number;
  ammFBaseBps: number;
  resolutionSpecHashHex: string;
  dcrProposer: string;
  dcrChallenger: string;
  dcrEvidenceHashHex: string;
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
  protocolFeeMicroUsdc: bigint;
  ammLpFeeMicroUsdc: bigint;
  collarEscrowMicroUsdc: bigint;
  redeemedPayoutMicroUsdc: bigint;
  collarMintedLots: bigint;
  netFundingEscrowMicro: bigint;
  contingentEventMarketId: number;
  contingentTriggerOutcome: number;
  contingentTargetPerpMarketId: number;
  isContingentPerp: boolean;
  contingentVoidQuoteMicro: bigint;
  contingentVoidBaseLots: bigint;
  impliedVolBps: number;
  // Gate 3.8 Choice-1 Super-Weapons (`_reserved[31..=40]`)
  orZOffsetQ64: bigint;
  orRvLastSpotMicro: bigint;
  orRvLastTsS: number;
  orAnchorPoolZQ28: number;
  orFlags: number;
  orEnabled: boolean;
  orAsymFeeEnabled: boolean;
  orRvEwmaEnabled: boolean;
  orSigmaBps: number;
  orRebalFeeBps: number;
  orSkewSlopeBps: number;
  cashbackPoolMicroUsdc: bigint;
  anomalyAnchorPxFp32: number;
  anomalyAnchorPxMicro: bigint;
  anomalyAnchorAgeS: number;
  anomalyCooldownRemS: number;
  eqFeedBId: number;
  eqOp: number;
  eqLinkedEventMktId: number;
  eqSpreadBiasUsd: number;
  eqScaleExp: number;
  isEquationMarket: boolean;
  isProbWeightedEquation: boolean;
  isFundingRateEmaEquation: boolean;
  fundingParUsd: number;
  fundingParMicroUsdc: bigint;
  fundingUnit100PctMicroUsdc: bigint;
  fundingSourceMarketId: number;
  fundingDGateMicroUsdc: bigint;
  microSlabModeFlags: number;
  isMicroSlab: boolean;
  isMicroSlabIsolated: boolean;
  isMicroSlabGraduated: boolean;
  isMicroSlabWindDown: boolean;
  isEmergencyVoided: boolean;
  simplexGroupId: number;
  simplexNOutcomes: number;
  simplexOutcomeIdx: number;
  simplexAnchorMktId: number;
  simplexFlags: number;
  simplexResolvedNoMask: number;
  simplexWinnerIdx: number;
  simplexNetCompleteSetsLots: bigint;
  isSimplexMarket: boolean;
  simplexEmergencyVoid: boolean;
  simplexInitMask: number;
  upperStrikeMicroUsdc: bigint;
  simplexLastBoundaryMicro: bigint;
  simplexSettledSpotMicro: bigint;
  simplexCreatorPrefix: bigint;
  netVaultUsdcMicro: bigint;
  totalVaultUsdcMicro: bigint;
}

export function decodeMarketState(buf: Uint8Array): DecodedMarketState {
  if (buf.byteLength < MARKET_STATE_SIZE) {
    throw new Error(`Invalid MarketState size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, MARKET_STATE_SIZE);
  const disc = v.getBigUint64(0x000, true);
  if (disc !== DISC_MARKET_STATE) {
    throw new Error(`Invalid MarketState discriminator: 0x${disc.toString(16)}`);
  }

  const vaultMintedPairsLots = v.getBigUint64(0x188, true);
  const restingBidCollateralMicro = v.getBigUint64(0x190, true);
  const ammBledUsdcMicro = v.getBigUint64(0x170, true);
  const proposerBondMicroUsdc = v.getBigUint64(0x290, true);
  const challengerBondMicroUsdc = v.getBigUint64(0x298, true);

  // _reserved starts at 0x2b8; [16..27] are at +128..+216 bytes
  const protocolFeeMicroUsdc = v.getBigUint64(0x2b8 + 16 * 8, true);
  const ammLpFeeMicroUsdc = v.getBigUint64(0x2b8 + 17 * 8, true);
  const collarEscrowMicroUsdc = v.getBigUint64(0x2b8 + 18 * 8, true);
  const redeemedPayoutMicroUsdc = v.getBigUint64(0x2b8 + 19 * 8, true);
  const collarMintedLots = v.getBigUint64(0x2b8 + 20 * 8, true);
  const netFundingEscrowMicro = v.getBigInt64(0x2b8 + 21 * 8, true);
  const contingentPacked = v.getBigUint64(0x2b8 + 24 * 8, true);
  const contingentEventMarketId = Number(contingentPacked & 0xffffn);
  const contingentTriggerOutcome = Number((contingentPacked >> 16n) & 0xffn);
  const contingentTargetPerpMarketId = Number((contingentPacked >> 24n) & 0xffffn);
  const isContingentPerp =
    v.getUint8(0x00a) === INSTRUMENT_LINEAR_PERP && contingentEventMarketId !== 0;
  const contingentVoidQuoteMicro = v.getBigInt64(0x2b8 + 25 * 8, true);
  const contingentVoidBaseLots = v.getBigInt64(0x2b8 + 26 * 8, true);
  const impliedVolBps = Number(v.getBigUint64(0x2b8 + 27 * 8, true) & 0xffff_ffffn);

  // Gate 3.8 + V6.2 `_reserved[31..=40]` (`0x3b0..0x400`)
  const instrumentKind = v.getUint8(0x00a);
  const simplexGroupId = v.getUint16(0x2b8 + 39 * 8, true);
  const simplexMeta = v.getUint8(0x2b8 + 39 * 8 + 2);
  const simplexNOutcomes = simplexMeta & 0x0f;
  const simplexOutcomeIdx = (simplexMeta >>> 4) & 0x0f;
  const simplexAnchorMktId = v.getUint16(0x2b8 + 39 * 8 + 3, true);
  const simplexFlags = v.getUint8(0x2b8 + 39 * 8 + 5);
  const simplexResolvedNoMask = v.getUint8(0x2b8 + 39 * 8 + 6);
  const simplexWinnerIdx = v.getUint8(0x2b8 + 39 * 8 + 7);
  const simplexNetCompleteSetsLots = v.getBigInt64(0x2b8 + 40 * 8, true);
  const isSimplexMarket = instrumentKind === INSTRUMENT_BINARY_OUTCOME && simplexGroupId !== 0;
  const simplexEmergencyVoid = isSimplexMarket && (simplexFlags & SIMPLEX_FLAG_EMERGENCY_VOID) !== 0;

  // V6.2 `[P0-A]` Guard: Simplex markets repurpose `_reserved[31..=35]` for Simplex cluster metadata;
  // OR-pm-AMM fields MUST be forced to 0/false whenever `isSimplexMarket` is true.
  const simplexInitMask = isSimplexMarket ? Number(v.getBigUint64(0x2b8 + 31 * 8, true) & 0xffn) : 0;
  const upperStrikeMicroUsdc = isSimplexMarket ? v.getBigUint64(0x2b8 + 32 * 8, true) : 0n;
  const simplexLastBoundaryMicro = isSimplexMarket ? v.getBigUint64(0x2b8 + 33 * 8, true) : 0n;
  const simplexSettledSpotMicro = isSimplexMarket ? v.getBigUint64(0x2b8 + 34 * 8, true) : 0n;
  const simplexCreatorPrefix = isSimplexMarket ? v.getBigUint64(0x2b8 + 35 * 8, true) : 0n;

  const orZOffsetQ64 = isSimplexMarket ? 0n : readQ64(v, 0x2b8 + 31 * 8);
  const orRvLastSpotMicro = isSimplexMarket ? 0n : v.getBigUint64(0x2b8 + 33 * 8, true);
  const orRvLastTsS = isSimplexMarket ? 0 : v.getUint32(0x2b8 + 34 * 8, true);
  const orAnchorPoolZQ28 = isSimplexMarket ? 0 : v.getInt32(0x2b8 + 34 * 8 + 4, true);
  const w35 = isSimplexMarket ? 0n : v.getBigUint64(0x2b8 + 35 * 8, true);
  const orFlags = isSimplexMarket ? 0 : Number(w35 & 0xffn);
  const rawSigma = Number((w35 >> 8n) & 0xffffn);
  const orSigmaBps = rawSigma === 0 ? 8_000 : Math.max(2_000, Math.min(25_000, rawSigma));
  const rawRebal = Number((w35 >> 24n) & 0xffffn);
  const orRebalFeeBps =
    (orFlags & OR_FLAG_ZERO_REBAL_FEE) !== 0 ? 0 : rawRebal === 0 ? 2 : Math.min(rawRebal, 50);
  const rawSlope = Number((w35 >> 40n) & 0xffffn);
  const orSkewSlopeBps = rawSlope === 0 ? 40 : Math.min(rawSlope, 150);
  const cashbackPoolMicroUsdc = v.getBigUint64(0x2b8 + 36 * 8, true);
  const anomalyAnchorPxFp32 = v.getUint32(0x2b8 + 37 * 8, true);
  const anomalyAnchorPxMicro =
    BigInt(anomalyAnchorPxFp32 & 0x03ff_ffff) << BigInt((anomalyAnchorPxFp32 >>> 26) & 0x3f);
  const anomalyAnchorAgeS = v.getUint16(0x2b8 + 37 * 8 + 4, true);
  const anomalyCooldownRemS = v.getUint16(0x2b8 + 37 * 8 + 6, true);
  const eqFeedBId = v.getUint32(0x2b8 + 38 * 8, true);
  const eqOp = v.getUint8(0x2b8 + 38 * 8 + 4);
  const eqLinkedEventMktId = v.getUint16(0x2b8 + 38 * 8 + 5, true);
  const eqScaleExp = v.getInt8(0x2b8 + 38 * 8 + 7);
  const isEquationMarket = instrumentKind === INSTRUMENT_LINEAR_PERP && eqOp !== EQ_OP_NONE;
  const isProbWeightedEquation =
    instrumentKind === INSTRUMENT_LINEAR_PERP && eqOp === EQ_OP_PROB_WEIGHTED;
  const isFundingRateEmaEquation =
    instrumentKind === INSTRUMENT_LINEAR_PERP && eqOp === EQ_OP_FUNDING_RATE_EMA;
  const rawParUsd = eqFeedBId & 0xffff;
  const fundingParUsd =
    eqFeedBId >>> 16 === 0
      ? rawParUsd === 0
        ? 100
        : rawParUsd >= 10 && rawParUsd <= 10_000
          ? rawParUsd
          : 100
      : 100;
  const fundingParMicroUsdc = BigInt(fundingParUsd) * 1_000_000n;
  const fundingUnit100PctMicroUsdc =
    eqScaleExp === -2
      ? 1_000_000n
      : eqScaleExp === -1
        ? 10_000_000n
        : eqScaleExp === 0
          ? 100_000_000n
          : eqScaleExp === 1
            ? 1_000_000_000n
            : eqScaleExp === 2
              ? 10_000_000_000n
              : 100_000_000n;
  const indexPriceQ64 = readQ64(v, 0x0a0);
  const rawDGate = indexPriceQ64 >> 64n;
  const fundingDGateMicroUsdc = isFundingRateEmaEquation && rawDGate > 0n ? rawDGate : 0n;
  const microSlabModeFlags = v.getUint16(0x2b2, true);
  const isMicroSlab = (microSlabModeFlags & (MICRO_FLAG_ISOLATED | MICRO_FLAG_GRADUATED)) !== 0;
  const isMicroSlabIsolated =
    (microSlabModeFlags & MICRO_FLAG_ISOLATED) !== 0 &&
    (microSlabModeFlags & MICRO_FLAG_GRADUATED) === 0;
  const isMicroSlabGraduated = (microSlabModeFlags & MICRO_FLAG_GRADUATED) !== 0;
  const isMicroSlabWindDown = (microSlabModeFlags & MICRO_FLAG_WIND_DOWN) !== 0;
  const isEmergencyVoided = (microSlabModeFlags & MICRO_FLAG_EMERGENCY_VOIDED) !== 0;

  // Exact MarketState::net_vault_usdc_micro() / total_vault_usdc_micro() formula from state.rs
  const posUsdc =
    vaultMintedPairsLots * 1_000_000n +
    restingBidCollateralMicro +
    ammBledUsdcMicro +
    protocolFeeMicroUsdc +
    ammLpFeeMicroUsdc +
    cashbackPoolMicroUsdc +
    proposerBondMicroUsdc +
    challengerBondMicroUsdc;
  const negUsdc = redeemedPayoutMicroUsdc + collarEscrowMicroUsdc;
  const netVault =
    posUsdc -
    negUsdc +
    netFundingEscrowMicro +
    contingentVoidQuoteMicro +
    simplexNetCompleteSetsLots * 1_000_000n;
  const totalVaultUsdcMicro = netVault > 0n ? netVault : 0n;

  return {
    marketId: v.getUint16(0x008, true),
    instrumentKind,
    riskGroupId: v.getUint8(0x00b),
    marketStatus: v.getUint8(0x00c),
    resolutionKind: v.getUint8(0x00d),
    bump: v.getUint8(0x00e),
    vaultBump: v.getUint8(0x00f),
    orderbookSlab: readPubkey(buf, 0x010),
    usdcVault: readPubkey(buf, 0x030),
    pythPullPriceAccount: readPubkey(buf, 0x050),
    pythLazerFeedId: v.getUint32(0x070, true),
    baseTakerFeeBps: v.getUint16(0x074, true),
    baseMakerRebateBps: v.getInt16(0x076, true),
    lotSizeMicroUsdc: v.getBigUint64(0x078, true),
    lastLazerTsUs: v.getBigUint64(0x080, true),
    expiryTsS: v.getBigInt64(0x088, true),
    markPriceQ64: readQ64(v, 0x090),
    indexPriceQ64,
    emaPrice300sQ64: readQ64(v, 0x0b0),
    parametricStrikeQ64: readQ64(v, 0x0c0),
    ammYesReserveQ64: readQ64(v, 0x0d0),
    ammNoReserveQ64: readQ64(v, 0x0e0),
    ammL0Q64: readQ64(v, 0x0f0),
    ammLEffQ64: readQ64(v, 0x100),
    ammScoreZQ64: readQ64(v, 0x110),
    ammPhiZQ64: readQ64(v, 0x120),
    accUsdcPerShareQ64: readQ64(v, 0x130),
    accYesPerShareQ64: readQ64(v, 0x140),
    accNoPerShareQ64: readQ64(v, 0x150),
    ammTotalLpShares: v.getBigUint64(0x160, true),
    ammLastDecayTsS: v.getBigInt64(0x168, true),
    ammBledUsdcMicro,
    ammBledYesLots: v.getBigUint64(0x178, true),
    ammBledNoLots: v.getBigUint64(0x180, true),
    vaultMintedPairsLots,
    restingBidCollateralMicro,
    dEffMicroUsdc: v.getBigUint64(0x198, true),
    dRawLastMicroUsdc: v.getBigUint64(0x1a0, true),
    dEffLastTsS: v.getBigInt64(0x1a8, true),
    openInterestLots: v.getBigUint64(0x1b0, true),
    oiWindowStartLots: v.getBigUint64(0x1b8, true),
    cumFundingLongQ64: readQ64(v, 0x1c0),
    cumFundingShortQ64: readQ64(v, 0x1d0),
    cumTailFundingQ64: readQ64(v, 0x1e0),
    lastFundingTsS: v.getBigInt64(0x1f0, true),
    vwapPrice300sBps: v.getUint32(0x208, true),
    oracleConfBps: v.getUint16(0x20c, true),
    ammFBaseBps: v.getUint16(0x20e, true),
    resolutionSpecHashHex: readHex(buf, 0x210, 32),
    dcrProposer: readPubkey(buf, 0x230),
    dcrChallenger: readPubkey(buf, 0x250),
    dcrEvidenceHashHex: readHex(buf, 0x270, 32),
    proposerBondMicroUsdc,
    challengerBondMicroUsdc,
    fastTrackUnlockTsS: v.getBigInt64(0x2a0, true),
    proposedOutcomeBps: v.getUint16(0x2a8, true),
    resolvedOutcomeBps: v.getUint16(0x2aa, true),
    dcrState: v.getUint8(0x2ac),
    teeAttestationMask: v.getUint8(0x2ad),
    comparisonOp: v.getUint8(0x2ae),
    bondInMargin: v.getUint8(0x2af),
    challengerOutcomeBps: v.getUint16(0x2b0, true),
    tickSizeMicroUsdc: v.getUint32(0x2b4, true),
    protocolFeeMicroUsdc,
    ammLpFeeMicroUsdc,
    collarEscrowMicroUsdc,
    redeemedPayoutMicroUsdc,
    collarMintedLots,
    netFundingEscrowMicro,
    contingentEventMarketId,
    contingentTriggerOutcome,
    contingentTargetPerpMarketId,
    isContingentPerp,
    contingentVoidQuoteMicro,
    contingentVoidBaseLots,
    impliedVolBps,
    orZOffsetQ64,
    orRvLastSpotMicro,
    orRvLastTsS,
    orAnchorPoolZQ28,
    orFlags,
    orEnabled: (orFlags & OR_FLAG_ENABLED) !== 0,
    orAsymFeeEnabled: (orFlags & OR_FLAG_ASYM_FEE_ENABLED) !== 0,
    orRvEwmaEnabled: (orFlags & OR_FLAG_RV_EWMA_ENABLED) !== 0,
    orSigmaBps,
    orRebalFeeBps,
    orSkewSlopeBps,
    cashbackPoolMicroUsdc,
    anomalyAnchorPxFp32,
    anomalyAnchorPxMicro,
    anomalyAnchorAgeS,
    anomalyCooldownRemS,
    eqFeedBId,
    eqOp,
    eqLinkedEventMktId,
    eqSpreadBiasUsd: eqLinkedEventMktId,
    eqScaleExp,
    isEquationMarket,
    isProbWeightedEquation,
    isFundingRateEmaEquation,
    fundingParUsd,
    fundingParMicroUsdc,
    fundingUnit100PctMicroUsdc,
    fundingSourceMarketId: isFundingRateEmaEquation ? eqLinkedEventMktId : 0,
    fundingDGateMicroUsdc,
    microSlabModeFlags,
    isMicroSlab,
    isMicroSlabIsolated,
    isMicroSlabGraduated,
    isMicroSlabWindDown,
    isEmergencyVoided,
    simplexGroupId,
    simplexNOutcomes,
    simplexOutcomeIdx,
    simplexAnchorMktId,
    simplexFlags,
    simplexResolvedNoMask,
    simplexWinnerIdx,
    simplexNetCompleteSetsLots,
    isSimplexMarket,
    simplexEmergencyVoid,
    simplexInitMask,
    upperStrikeMicroUsdc,
    simplexLastBoundaryMicro,
    simplexSettledSpotMicro,
    simplexCreatorPrefix,
    netVaultUsdcMicro: netVault,
    totalVaultUsdcMicro,
  };
}

export interface DecodedPerpPosition {
  slotIndex: number;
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
  isContingentSlot: boolean;
  isAnomalyProfitSlot: boolean;
  oiMultInitBps: number;
  oiMultMaintBps: number;
}

export interface DecodedOutcomePosition {
  slotIndex: number;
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

export interface DecodedMarginAccount {
  owner: string;
  delegate: string;
  usdcBalanceMicro: bigint;
  solLamports: bigint;
  jitosolLamports: bigint;
  lockedOrderUsdcMicro: bigint;
  lastHealthSlot: bigint;
  subaccountId: number;
  activePerpMask: number;
  activeOutcomeMask: number;
  accountFlags: number;
  anomalyProfitMask: number;
  bump: number;
  openOrderCount: number;
  marginKeyPrefix: bigint;
  perpPositions: DecodedPerpPosition[];
  outcomePositions: DecodedOutcomePosition[];
}

export function decodeMarginAccount(buf: Uint8Array, pubkeyBytes?: Uint8Array): DecodedMarginAccount {
  if (buf.byteLength < MARGIN_ACCOUNT_SIZE) {
    throw new Error(`Invalid MarginAccount size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, MARGIN_ACCOUNT_SIZE);
  const disc = v.getBigUint64(0x000, true);
  if (disc !== DISC_MARGIN_ACCOUNT) {
    throw new Error(`Invalid MarginAccount discriminator: 0x${disc.toString(16)}`);
  }

  const storedPrefix = v.getBigUint64(0x078, true);
  const marginKeyPrefix =
    storedPrefix !== 0n
      ? storedPrefix
      : pubkeyBytes
        ? pubkeyPrefixU64(pubkeyBytes)
        : v.getBigUint64(0x008, true);

  const accountFlags = v.getUint8(0x074);
  const perpPositions: DecodedPerpPosition[] = [];
  for (let i = 0; i < 4; i++) {
    const off = 0x080 + i * 96;
    const isActive = v.getUint8(off + 0x5b) !== 0;
    if (!isActive) continue;
    perpPositions.push({
      slotIndex: i,
      baseLots: v.getBigInt64(off + 0x00, true),
      quoteEntryMicroUsdc: v.getBigInt64(off + 0x08, true),
      lastCumFundingQ64: readQ64(v, off + 0x10),
      entryMarkQ64: readQ64(v, off + 0x20),
      lockedBidLots: v.getBigUint64(off + 0x30, true),
      lockedAskLots: v.getBigUint64(off + 0x38, true),
      realizedPnlMicro: v.getBigInt64(off + 0x40, true),
      cachedMarkPriceQ64: readQ64(v, off + 0x48),
      marketId: v.getUint16(off + 0x58, true),
      riskGroupId: v.getUint8(off + 0x5a),
      isActive,
      isContingentSlot: (accountFlags & (1 << i)) !== 0,
      isAnomalyProfitSlot: (accountFlags & (1 << (4 + i))) !== 0,
      oiMultInitBps: v.getUint16(off + 0x5c, true),
      oiMultMaintBps: v.getUint16(off + 0x5e, true),
    });
  }

  const outcomePositions: DecodedOutcomePosition[] = [];
  for (let i = 0; i < 8; i++) {
    const off = 0x200 + i * 96;
    const isActive = v.getUint8(off + 0x5f) !== 0;
    if (!isActive) continue;
    outcomePositions.push({
      slotIndex: i,
      yesLots: v.getBigInt64(off + 0x00, true),
      noLots: v.getBigInt64(off + 0x08, true),
      parametricStrikeQ64: readQ64(v, off + 0x10),
      lastCumTailFundingQ64: readQ64(v, off + 0x20),
      trancheTraderCollateralMicro: v.getBigUint64(off + 0x30, true),
      trancheTailDebtMicro: v.getBigUint64(off + 0x38, true),
      expiryTsS: v.getBigInt64(off + 0x40, true),
      lockedOrderLots: v.getBigUint64(off + 0x48, true),
      marketId: v.getUint16(off + 0x50, true),
      collarFloorBps: v.getUint16(off + 0x52, true),
      collarLiqBufferBps: v.getUint16(off + 0x54, true),
      cachedMarkProbBps: v.getUint16(off + 0x56, true),
      cachedScoreZBps: v.getInt16(off + 0x58, true),
      cachedPhiZBps: v.getUint16(off + 0x5a, true),
      riskGroupId: v.getUint8(off + 0x5c),
      leverageMode: v.getUint8(off + 0x5d),
      comparisonOp: v.getUint8(off + 0x5e),
      isActive,
    });
  }

  return {
    owner: readPubkey(buf, 0x008),
    delegate: readPubkey(buf, 0x028),
    usdcBalanceMicro: v.getBigInt64(0x048, true),
    solLamports: v.getBigUint64(0x050, true),
    jitosolLamports: v.getBigUint64(0x058, true),
    lockedOrderUsdcMicro: v.getBigUint64(0x060, true),
    lastHealthSlot: v.getBigUint64(0x068, true),
    subaccountId: v.getUint16(0x070, true),
    activePerpMask: v.getUint8(0x072),
    activeOutcomeMask: v.getUint8(0x073),
    accountFlags,
    anomalyProfitMask: (accountFlags >>> 4) & 0x0f,
    bump: v.getUint8(0x075),
    openOrderCount: v.getUint16(0x076, true),
    marginKeyPrefix,
    perpPositions,
    outcomePositions,
  };
}

export interface DecodedLiquidityVault {
  usdcTokenVault: string;
  totalEquityMicroUsdc: bigint;
  lockedExposureMicroUsdc: bigint;
  totalLpShares: bigint;
  accUsdcPerShareQ64: bigint;
  marketExposureMicroUsdc: bigint[];
  groupExposureMicroUsdc: bigint[];
  maxSingleMarketCapBps: number;
  maxGroupCapBps: number;
  maxUtilizationBps: number;
  cooldownSeconds: number;
  vaultKind: number;
  bump: number;
  tokenVaultBump: number;
}

export function decodeLiquidityVault(buf: Uint8Array): DecodedLiquidityVault {
  if (buf.byteLength < LIQUIDITY_VAULT_SIZE) {
    throw new Error(`Invalid LiquidityVault size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, LIQUIDITY_VAULT_SIZE);
  const disc = v.getBigUint64(0x000, true);
  if (disc !== DISC_LIQUIDITY_VAULT) {
    throw new Error(`Invalid LiquidityVault discriminator: 0x${disc.toString(16)}`);
  }
  const marketExposureMicroUsdc: bigint[] = [];
  for (let i = 0; i < 32; i++) {
    marketExposureMicroUsdc.push(v.getBigUint64(0x050 + i * 8, true));
  }
  const groupExposureMicroUsdc: bigint[] = [];
  for (let i = 0; i < 4; i++) {
    groupExposureMicroUsdc.push(v.getBigUint64(0x150 + i * 8, true));
  }
  return {
    usdcTokenVault: readPubkey(buf, 0x008),
    totalEquityMicroUsdc: v.getBigUint64(0x028, true),
    lockedExposureMicroUsdc: v.getBigUint64(0x030, true),
    totalLpShares: v.getBigUint64(0x038, true),
    accUsdcPerShareQ64: readQ64(v, 0x040),
    marketExposureMicroUsdc,
    groupExposureMicroUsdc,
    maxSingleMarketCapBps: v.getUint16(0x170, true),
    maxGroupCapBps: v.getUint16(0x172, true),
    maxUtilizationBps: v.getUint16(0x174, true),
    cooldownSeconds: v.getUint16(0x176, true),
    vaultKind: v.getUint8(0x178),
    bump: v.getUint8(0x179),
    tokenVaultBump: v.getUint8(0x17a),
  };
}

export interface DecodedLpPosition {
  owner: string;
  vaultOrMarket: string;
  lpShares: bigint;
  rewardDebtUsdcQ64: bigint;
  rewardDebtYesQ64: bigint;
  rewardDebtNoQ64: bigint;
}

export function decodeLpPosition(buf: Uint8Array): DecodedLpPosition {
  if (buf.byteLength < LP_POSITION_SIZE) {
    throw new Error(`Invalid LpPosition size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, LP_POSITION_SIZE);
  const disc = v.getBigUint64(0x00, true);
  if (disc !== DISC_LP_POSITION) {
    throw new Error(`Invalid LpPosition discriminator: 0x${disc.toString(16)}`);
  }
  return {
    owner: readPubkey(buf, 0x08),
    vaultOrMarket: readPubkey(buf, 0x28),
    lpShares: v.getBigUint64(0x48, true),
    rewardDebtUsdcQ64: readQ64(v, 0x50),
    rewardDebtYesQ64: readQ64(v, 0x60),
    rewardDebtNoQ64: readQ64(v, 0x70),
  };
}

export interface RestingOrderEntry {
  slotIdx: number;
  priceTick: number;
  qtyLots: bigint;
  clientOrderId: bigint;
  ownerMarginPrefix: bigint;
  makerMarginPubkey: string | null;
  flags: number;
  pegOrTtlSlots: number;
  isBid: boolean;
  isSyntheticNo: boolean;
  isOraclePegged: boolean;
  isRpi: boolean;
}

export interface DecodedSlabL2Book {
  marketId: number;
  instrumentKind: number;
  orderSeqNo: bigint;
  baseGlobalTick: bigint;
  totalBidLots: bigint;
  totalAskLots: bigint;
  activeOrderCount: number;
  ringWordOffset: number;
  lastOracleMarkTick: bigint;
  oraclePegCount: number;
  vrfBatchSeq: bigint;
  rpiOrderCount: number;
  bids: Array<{
    priceTick: number;
    clobDirectLots: bigint;
    clobSyntheticNoLots: bigint;
    oraclePeggedLots: bigint;
  }>;
  asks: Array<{
    priceTick: number;
    clobDirectLots: bigint;
    clobSyntheticNoLots: bigint;
    oraclePeggedLots: bigint;
  }>;
  /** Isolated retail-only `ORDER_FLAG_RPI` depth (`[G3.8c-P1-4a]`, excluded from public `bids`/`asks`!). */
  rpiBids: Array<{
    priceTick: number;
    clobDirectLots: bigint;
    clobSyntheticNoLots: bigint;
    oraclePeggedLots: bigint;
  }>;
  /** Isolated retail-only `ORDER_FLAG_RPI` depth (`[G3.8c-P1-4a]`, excluded from public `bids`/`asks`!). */
  rpiAsks: Array<{
    priceTick: number;
    clobDirectLots: bigint;
    clobSyntheticNoLots: bigint;
    oraclePeggedLots: bigint;
  }>;
  topBidMakerMargins: string[];
  topAskMakerMargins: string[];
  restingOrders: RestingOrderEntry[];
}

export class MakerPrefixIndex {
  // Key: `${prefix64}:${marketId}` -> marginPubkeyBase58
  private readonly map = new Map<string, string>();
  // Fallback Key: `${prefix64}` -> Set<marginPubkeyBase58>
  private readonly byPrefix = new Map<bigint, Set<string>>();

  upsertMarginAccount(marginPubkey: string, marginBytes: Uint8Array): void {
    const pubBytes = new Uint8Array(32);
    // Decode base58 via caller's pubkey bytes if available; or read from marginBytes if prefix stored
    const decoded = decodeMarginAccount(marginBytes);
    const prefix = decoded.marginKeyPrefix;
    let set = this.byPrefix.get(prefix);
    if (!set) {
      set = new Set();
      this.byPrefix.set(prefix, set);
    }
    set.add(marginPubkey);

    if (decoded.openOrderCount > 0 || decoded.lockedOrderUsdcMicro > 0n) {
      for (const p of decoded.perpPositions) {
        if (p.lockedBidLots > 0n || p.lockedAskLots > 0n || decoded.lockedOrderUsdcMicro > 0n) {
          this.map.set(`${prefix}:${p.marketId}`, marginPubkey);
        }
      }
      for (const o of decoded.outcomePositions) {
        if (o.lockedOrderLots > 0n || decoded.lockedOrderUsdcMicro > 0n) {
          this.map.set(`${prefix}:${o.marketId}`, marginPubkey);
        }
      }
    }
    void pubBytes;
  }

  resolve(prefix: bigint, marketId: number): string | null {
    const exact = this.map.get(`${prefix}:${marketId}`);
    if (exact) return exact;
    const set = this.byPrefix.get(prefix);
    if (set && set.size > 0) {
      return set.values().next().value ?? null;
    }
    return null;
  }

  resolveAllForMarket(marketId: number): Array<{ prefixHex: string; marginPubkey: string }> {
    const suffix = `:${marketId}`;
    const out: Array<{ prefixHex: string; marginPubkey: string }> = [];
    for (const [k, v] of this.map.entries()) {
      if (k.endsWith(suffix)) {
        const prefixStr = k.slice(0, k.length - suffix.length);
        out.push({ prefixHex: `0x${BigInt(prefixStr).toString(16)}`, marginPubkey: v });
      }
    }
    return out;
  }
}

const SLAB_BID_L2_OFF = 0x00110;
const SLAB_ASK_L2_OFF = 0x00618;
const SLAB_TICKS_OFF = 0x00b00;
const SLAB_ORDERS_OFF = 0x14380;

function physTickToGlobalTick(
  instrumentKind: number,
  ringWordOffset: number,
  baseGlobalTick: bigint,
  physTick: number
): number {
  if (instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
    return physTick;
  }
  const physW2 = physTick >> 6;
  const bitInWord = physTick & 63;
  const logicalW2 = (physW2 + SLAB_PERP_ACTIVE_WORDS - ringWordOffset) % SLAB_PERP_ACTIVE_WORDS;
  return Number(baseGlobalTick) + (logicalW2 << 6) + bitInWord;
}

export interface DecodedSlabGate5Meta {
  microSlab: {
    creatorMarginKeyPrefix: bigint;
    bondMicroUsdc: bigint;
    creatorFeeAccruedMicro: bigint;
    cumRealFeesMicro: bigint;
    isoPoolMicro: bigint;
    gradLastCkptTsS: number;
    minDepthKusd: number;
    uncoveredLossMicro: bigint;
    gradCkptCount: number;
    flags: number;
    isEmergencyVoided: boolean;
    microCreatedTsS: number;
  };
  fundingEma: {
    emaQ64: bigint;
    lastTsS: bigint;
    initialized: boolean;
    sampleCount: number;
    childFundingMarketId: number;
    childClaimed: boolean;
  };
}

export function decodeSlabHeaderGate5(buf: Uint8Array): DecodedSlabGate5Meta {
  if (buf.byteLength < 240) {
    throw new Error(`Invalid SlabHeader size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, 240);
  const disc = v.getBigUint64(0x00, true);
  if (disc !== DISC_ORDERBOOK_SLAB && disc !== DISC_COMPACT_SLAB) {
    throw new Error(`Invalid OrderbookSlab/CompactBinarySlab discriminator: 0x${disc.toString(16)}`);
  }
  const w11 = v.getBigUint64(0xb8, true);
  const w12Lo = v.getUint32(0xc0, true);
  const w14 = v.getBigUint64(0xd0, true);
  const microFlags = Number((w11 >> 56n) & 0xffn);
  const microCreatedTsS = Number(v.getBigInt64(0xd8, true));
  return {
    microSlab: {
      creatorMarginKeyPrefix: v.getBigUint64(0x88, true),
      bondMicroUsdc: v.getBigUint64(0x90, true),
      creatorFeeAccruedMicro: v.getBigUint64(0x98, true),
      cumRealFeesMicro: v.getBigUint64(0xa0, true),
      isoPoolMicro: v.getBigUint64(0xa8, true),
      gradLastCkptTsS: v.getUint32(0xb0, true),
      minDepthKusd: v.getUint16(0xb4, true),
      uncoveredLossMicro: w11 & MICRO_UNBACKED_U48_MASK,
      gradCkptCount: Number((w11 >> 48n) & 0xffn),
      flags: microFlags,
      isEmergencyVoided: (microFlags & MICRO_FLAG_EMERGENCY_VOIDED) !== 0,
      microCreatedTsS,
    },
    fundingEma: {
      emaQ64: readQ64(v, 0xc0),
      lastTsS: w14 & 0x0000_ffff_ffff_ffffn,
      initialized: ((w14 >> 48n) & 1n) !== 0n,
      sampleCount: Number((w14 >> 49n) & 0x7fffn),
      childFundingMarketId: w12Lo & 0xffff,
      childClaimed: ((w12Lo >>> 16) & 1) !== 0,
    },
  };
}

/** Decode a 9,264 B `CompactBinarySlab` (`DISC_COMPACT_SLAB`) into a unified `DecodedSlabL2Book` (`[P1-8]`). */
export function decodeCompactSlabL2Book(
  buf: Uint8Array,
  makerIndex: MakerPrefixIndex,
  maxDepth = 50
): DecodedSlabL2Book {
  if (buf.byteLength < COMPACT_SLAB_SIZE) {
    throw new Error(`Invalid CompactBinarySlab size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, COMPACT_SLAB_SIZE);
  const disc = v.getBigUint64(0x000, true);
  if (disc !== DISC_COMPACT_SLAB) {
    throw new Error(`Invalid CompactBinarySlab discriminator: 0x${disc.toString(16)}`);
  }
  const orderSeqNo = v.getBigUint64(0x28, true);
  const baseGlobalTick = v.getBigInt64(0x30, true);
  const totalBidLots = v.getBigUint64(0x38, true);
  const totalAskLots = v.getBigUint64(0x40, true);
  const marketId = v.getUint16(0x48, true);
  const ringWordOffset = v.getUint16(0x4a, true);
  const activeOrderCount = v.getUint16(0x4e, true);
  const instrumentKind = v.getUint8(0x59);
  const lastOracleMarkTick = v.getBigInt64(0x60, true);
  const vrfBatchSeq = v.getBigUint64(0x80, true);

  const COMPACT_TICKS_OFF = 0x110; // 240 + 16 + 16 = 272
  const COMPACT_ORDERS_OFF = 0x430; // 272 + 100 * 8 = 1072
  const restingOrders: RestingOrderEntry[] = [];

  const scanCompactSide = (bitmapOff: number, isBid: boolean) => {
    const levelMap = new Map<
      number,
      { clobDirectLots: bigint; clobSyntheticNoLots: bigint; oraclePeggedLots: bigint }
    >();
    const makerOrdered: string[] = [];
    const seenMakers = new Set<string>();
    const w0 = v.getBigUint64(bitmapOff, true);
    const w1 = v.getBigUint64(bitmapOff + 8, true);
    const start = isBid ? 99 : 1;
    const end = isBid ? 0 : 100;
    const step = isBid ? -1 : 1;
    for (let tickCents = start; tickCents !== end; tickCents += step) {
      const bitSet =
        tickCents < 64
          ? ((w0 >> BigInt(tickCents)) & 1n) !== 0n
          : ((w1 >> BigInt(tickCents - 64)) & 1n) !== 0n;
      if (!bitSet) continue;
      let slot = v.getUint16(COMPACT_TICKS_OFF + tickCents * 8, true);
      let guard = 0;
      let directLots = 0n;
      let synNoLots = 0n;
      while (slot !== SENTINEL_SLOT && slot < 256 && guard < 256) {
        guard++;
        const slotOff = COMPACT_ORDERS_OFF + slot * 32;
        const qtyLots = v.getBigUint64(slotOff + 0x00, true);
        const clientOrderId = v.getBigUint64(slotOff + 0x08, true);
        const ownerMarginPrefix = v.getBigUint64(slotOff + 0x10, true);
        const priceBps = v.getUint16(slotOff + 0x18, true);
        const nextSlot = v.getUint16(slotOff + 0x1c, true);
        const flags = v.getUint8(slotOff + 0x1e);
        if ((flags & ORDER_FLAG_ACTIVE) !== 0 && qtyLots > 0n) {
          const isSynNo = (flags & ORDER_FLAG_SYNTHETIC_NO) !== 0;
          if (isSynNo) synNoLots += qtyLots;
          else directLots += qtyLots;
          const makerMargin = makerIndex.resolve(ownerMarginPrefix, marketId);
          if (makerMargin && !seenMakers.has(makerMargin)) {
            seenMakers.add(makerMargin);
            makerOrdered.push(makerMargin);
          }
          restingOrders.push({
            slotIdx: slot,
            priceTick: priceBps || tickCents * 100,
            qtyLots,
            clientOrderId,
            ownerMarginPrefix,
            makerMarginPubkey: makerMargin,
            isBid,
            isSyntheticNo: isSynNo,
            isOraclePegged: false,
            isRpi: false,
            pegOrTtlSlots: 0,
            flags,
          });
        }
        slot = nextSlot;
      }
      if (directLots + synNoLots > 0n) {
        levelMap.set(tickCents * 100, {
          clobDirectLots: directLots,
          clobSyntheticNoLots: synNoLots,
          oraclePeggedLots: 0n,
        });
      }
    }
    const levels = Array.from(levelMap.entries())
      .sort((a, b) => (isBid ? b[0] - a[0] : a[0] - b[0]))
      .slice(0, maxDepth)
      .map(([priceTick, sums]) => ({ priceTick, ...sums }));
    return { levels, makerOrdered };
  };

  const bidRes = scanCompactSide(0x0f0, true);
  const askRes = scanCompactSide(0x100, false);

  return {
    marketId,
    instrumentKind,
    orderSeqNo,
    baseGlobalTick,
    totalBidLots,
    totalAskLots,
    activeOrderCount,
    ringWordOffset,
    lastOracleMarkTick,
    oraclePegCount: 0,
    vrfBatchSeq,
    rpiOrderCount: 0,
    bids: bidRes.levels,
    asks: askRes.levels,
    rpiBids: [],
    rpiAsks: [],
    topBidMakerMargins: bidRes.makerOrdered,
    topAskMakerMargins: askRes.makerOrdered,
    restingOrders,
  };
}

export function decodeSlabL2Book(
  buf: Uint8Array,
  makerIndex: MakerPrefixIndex,
  maxDepth = 50,
  overrideMarkTick?: number
): DecodedSlabL2Book {
  if (
    buf.byteLength >= COMPACT_SLAB_SIZE &&
    new DataView(buf.buffer, buf.byteOffset, 8).getBigUint64(0, true) === DISC_COMPACT_SLAB
  ) {
    return decodeCompactSlabL2Book(buf, makerIndex, maxDepth);
  }
  if (buf.byteLength < ORDERBOOK_SLAB_SIZE) {
    throw new Error(`Invalid OrderbookSlab size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, ORDERBOOK_SLAB_SIZE);
  const disc = v.getBigUint64(0x000, true);
  if (disc !== DISC_ORDERBOOK_SLAB) {
    throw new Error(`Invalid OrderbookSlab discriminator: 0x${disc.toString(16)}`);
  }

  const orderSeqNo = v.getBigUint64(0x28, true);
  const baseGlobalTick = v.getBigInt64(0x30, true);
  const totalBidLots = v.getBigUint64(0x38, true);
  const totalAskLots = v.getBigUint64(0x40, true);
  const marketId = v.getUint16(0x48, true);
  const ringWordOffset = v.getUint16(0x4a, true);
  const activeOrderCount = v.getUint16(0x4e, true);
  const oraclePegHeadBid = v.getUint16(0x54, true);
  const oraclePegHeadAsk = v.getUint16(0x56, true);
  const instrumentKind = v.getUint8(0x59);
  const lastOracleMarkTick = v.getBigInt64(0x60, true);
  const oraclePegCount = Number(v.getBigUint64(0x68, true));
  const vrfBatchSeq = v.getBigUint64(0x80, true);
  let rpiOrderCount = 0;

  const restingOrders: RestingOrderEntry[] = [];

  const scanSide = (bitmapOff: number, isBid: boolean, pegHeadSlot: number) => {
    const levelMap = new Map<
      number,
      { clobDirectLots: bigint; clobSyntheticNoLots: bigint; oraclePeggedLots: bigint }
    >();
    const rpiLevelMap = new Map<
      number,
      { clobDirectLots: bigint; clobSyntheticNoLots: bigint; oraclePeggedLots: bigint }
    >();
    const makerOrdered: string[] = [];
    const seenMakers = new Set<string>();
    const visitedPegSlots = new Set<number>();

    const wordOrder: number[] = [];
    if (instrumentKind === INSTRUMENT_BINARY_OUTCOME || ringWordOffset === 0) {
      if (isBid) {
        for (let w2 = SLAB_L2_WORDS - 1; w2 >= 0; w2--) wordOrder.push(w2);
      } else {
        for (let w2 = 0; w2 < SLAB_L2_WORDS; w2++) wordOrder.push(w2);
      }
    } else {
      // Rotated perp ring: Segment A (ringWordOffset..156), Segment B (0..ringWordOffset)
      if (isBid) {
        for (let w2 = ringWordOffset - 1; w2 >= 0; w2--) wordOrder.push(w2);
        for (let w2 = SLAB_PERP_ACTIVE_WORDS - 1; w2 >= ringWordOffset; w2--) wordOrder.push(w2);
      } else {
        for (let w2 = ringWordOffset; w2 < SLAB_PERP_ACTIVE_WORDS; w2++) wordOrder.push(w2);
        for (let w2 = 0; w2 < ringWordOffset; w2++) wordOrder.push(w2);
      }
    }

    for (const w2 of wordOrder) {
      let word = v.getBigUint64(bitmapOff + w2 * 8, true);
      if (word === 0n) continue;

      const bits: number[] = [];
      for (let b = 0; b < 64; b++) {
        if ((word & (1n << BigInt(b))) !== 0n) {
          bits.push(b);
        }
      }
      if (isBid) bits.reverse();

      for (const b of bits) {
        const physTick = (w2 << 6) + b;
        if (physTick >= SLAB_MAX_TICKS) continue;
        const tickOff = SLAB_TICKS_OFF + physTick * 8;
        const headSlot = v.getUint16(tickOff, true);
        const orderCount = v.getUint16(tickOff + 4, true);
        const wordEpoch = v.getUint16(tickOff + 6, true);
        if (headSlot === SENTINEL_SLOT || orderCount === 0) continue;

        const globalTick = physTickToGlobalTick(instrumentKind, ringWordOffset, baseGlobalTick, physTick);
        const expectedEpoch =
          instrumentKind === INSTRUMENT_BINARY_OUTCOME
            ? physTick >> 6
            : (globalTick >> 6) & 0xffff;
        if (wordEpoch !== expectedEpoch) continue;

        let slotIdx = headSlot;
        let guard = 0;
        let directLots = 0n;
        let synNoLots = 0n;
        let peggedLots = 0n;
        let rpiDirectLots = 0n;
        let rpiSynNoLots = 0n;
        let rpiPeggedLots = 0n;

        while (slotIdx !== SENTINEL_SLOT && guard < SLAB_MAX_ORDERS) {
          guard++;
          const slotOff = SLAB_ORDERS_OFF + slotIdx * 32;
          const qtyLots = v.getBigUint64(slotOff + 0x00, true);
          const clientOrderId = v.getBigUint64(slotOff + 0x08, true);
          const ownerMarginPrefix = v.getBigUint64(slotOff + 0x10, true);
          const nextSlot = v.getUint16(slotOff + 0x1c, true);
          const flags = v.getUint8(slotOff + 0x1e);
          const pegOrTtlSlots = v.getInt8(slotOff + 0x1f);

          if ((flags & ORDER_FLAG_ACTIVE) !== 0 && (flags & ORDER_FLAG_EVICTED_ORPHAN) === 0 && qtyLots > 0n) {
            const isSynNo = (flags & ORDER_FLAG_SYNTHETIC_NO) !== 0;
            const isPegged = (flags & ORDER_FLAG_ORACLE_PEGGED) !== 0;
            const isRpi = (flags & ORDER_FLAG_RPI) !== 0;
            if (isPegged) visitedPegSlots.add(slotIdx);

            const makerMargin = makerIndex.resolve(ownerMarginPrefix, marketId);
            // `[G3.8c-P1-4a]`: Exclude `ORDER_FLAG_RPI` orders from public L2 `bids`/`asks` & public
            // `topBidMakerMargins`/`topAskMakerMargins` so public `0x40` quotes/depth are never polluted!
            if (isRpi) {
              rpiOrderCount += 1;
              if (isPegged) rpiPeggedLots += qtyLots;
              else if (isSynNo) rpiSynNoLots += qtyLots;
              else rpiDirectLots += qtyLots;
            } else {
              if (isPegged) peggedLots += qtyLots;
              else if (isSynNo) synNoLots += qtyLots;
              else directLots += qtyLots;
              if (makerMargin && !seenMakers.has(makerMargin) && makerOrdered.length < 16) {
                seenMakers.add(makerMargin);
                makerOrdered.push(makerMargin);
              }
            }
            restingOrders.push({
              slotIdx,
              priceTick: globalTick,
              qtyLots,
              clientOrderId,
              ownerMarginPrefix,
              makerMarginPubkey: makerMargin,
              flags,
              pegOrTtlSlots,
              isBid,
              isSyntheticNo: isSynNo,
              isOraclePegged: isPegged,
              isRpi,
            });
          }
          slotIdx = nextSlot;
        }

        if (directLots + synNoLots + peggedLots > 0n) {
          const existing = levelMap.get(globalTick);
          if (existing) {
            existing.clobDirectLots += directLots;
            existing.clobSyntheticNoLots += synNoLots;
            existing.oraclePeggedLots += peggedLots;
          } else {
            levelMap.set(globalTick, {
              clobDirectLots: directLots,
              clobSyntheticNoLots: synNoLots,
              oraclePeggedLots: peggedLots,
            });
          }
        }
        if (rpiDirectLots + rpiSynNoLots + rpiPeggedLots > 0n) {
          const existingRpi = rpiLevelMap.get(globalTick);
          if (existingRpi) {
            existingRpi.clobDirectLots += rpiDirectLots;
            existingRpi.clobSyntheticNoLots += rpiSynNoLots;
            existingRpi.oraclePeggedLots += rpiPeggedLots;
          } else {
            rpiLevelMap.set(globalTick, {
              clobDirectLots: rpiDirectLots,
              clobSyntheticNoLots: rpiSynNoLots,
              oraclePeggedLots: rpiPeggedLots,
            });
          }
        }
      }
      if (levelMap.size >= maxDepth && makerOrdered.length >= 16) break;
    }

    // Kill-Shot #3: Walk intrusive HumidiFi-style `0-CU` OraclePegged doubly-linked list
    let pegSlot = pegHeadSlot;
    let pegGuard = 0;
    const baseMarkTick =
      overrideMarkTick !== undefined && overrideMarkTick > 0
        ? overrideMarkTick
        : lastOracleMarkTick > 0n
          ? Number(lastOracleMarkTick)
          : instrumentKind === INSTRUMENT_BINARY_OUTCOME
            ? 5_000
            : Number(baseGlobalTick);
    while (pegSlot !== SENTINEL_SLOT && pegGuard < SLAB_MAX_ORDERS) {
      pegGuard++;
      const slotOff = SLAB_ORDERS_OFF + pegSlot * 32;
      const qtyLots = v.getBigUint64(slotOff + 0x00, true);
      const clientOrderId = v.getBigUint64(slotOff + 0x08, true);
      const ownerMarginPrefix = v.getBigUint64(slotOff + 0x10, true);
      const storedPrice = v.getUint16(slotOff + 0x18, true);
      const nextSlot = v.getUint16(slotOff + 0x1c, true);
      const flags = v.getUint8(slotOff + 0x1e);
      const pegOrTtlSlots = v.getInt8(slotOff + 0x1f);

      if ((flags & ORDER_FLAG_ORACLE_PEGGED) === 0) break;
      if (
        !visitedPegSlots.has(pegSlot) &&
        Boolean(flags & ORDER_FLAG_IS_BID) === isBid &&
        (flags & ORDER_FLAG_ACTIVE) !== 0 &&
        (flags & ORDER_FLAG_EVICTED_ORPHAN) === 0 &&
        qtyLots > 0n
      ) {
        visitedPegSlots.add(pegSlot);
        const isSynNo = (flags & ORDER_FLAG_SYNTHETIC_NO) !== 0;
        const rawEffTick = baseMarkTick + pegOrTtlSlots;
        let effTick: number;
        if (instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
          const clamped = Math.max(1, Math.min(9_999, rawEffTick));
          const cap = Math.max(1, Math.min(9_999, storedPrice || 5_000));
          // `[G3.5-P2-1]`: Exact 1-to-1 parity with `slab.rs:528-535` & `codecs.ts:980-986`:
          // - Buy YES (`isBid && !isSynNo`): bid cap `min(clamped, cap)`
          // - Buy NO (`!isBid && isSynNo`): ask floor `max(clamped, cap)`
          // - Sell YES / Sell NO (share-backed): reprices freely across `1..=9999`
          if (isBid && !isSynNo) {
            effTick = Math.min(clamped, cap);
          } else if (!isBid && isSynNo) {
            effTick = Math.max(clamped, cap);
          } else {
            effTick = clamped;
          }
        } else {
          effTick = Math.max(1, rawEffTick);
        }
        const makerMargin = makerIndex.resolve(ownerMarginPrefix, marketId);
        const isRpi = (flags & ORDER_FLAG_RPI) !== 0;
        restingOrders.push({
          slotIdx: pegSlot,
          priceTick: effTick,
          qtyLots,
          clientOrderId,
          ownerMarginPrefix,
          makerMarginPubkey: makerMargin,
          flags,
          pegOrTtlSlots,
          isBid,
          isSyntheticNo: isSynNo,
          isOraclePegged: true,
          isRpi,
        });
        if (isRpi) {
          rpiOrderCount += 1;
          const existingRpi = rpiLevelMap.get(effTick);
          if (existingRpi) {
            existingRpi.oraclePeggedLots += qtyLots;
          } else {
            rpiLevelMap.set(effTick, {
              clobDirectLots: 0n,
              clobSyntheticNoLots: 0n,
              oraclePeggedLots: qtyLots,
            });
          }
        } else {
          if (makerMargin && !seenMakers.has(makerMargin) && makerOrdered.length < 16) {
            seenMakers.add(makerMargin);
            makerOrdered.push(makerMargin);
          }
          const existing = levelMap.get(effTick);
          if (existing) {
            existing.oraclePeggedLots += qtyLots;
          } else {
            levelMap.set(effTick, {
              clobDirectLots: 0n,
              clobSyntheticNoLots: 0n,
              oraclePeggedLots: qtyLots,
            });
          }
        }
      }
      pegSlot = nextSlot;
    }

    const levels = Array.from(levelMap.entries())
      .sort((a, b) => (isBid ? b[0] - a[0] : a[0] - b[0]))
      .slice(0, maxDepth)
      .map(([priceTick, sums]) => ({
        priceTick,
        ...sums,
      }));
    const rpiLevels = Array.from(rpiLevelMap.entries())
      .sort((a, b) => (isBid ? b[0] - a[0] : a[0] - b[0]))
      .slice(0, maxDepth)
      .map(([priceTick, sums]) => ({
        priceTick,
        ...sums,
      }));

    return { levels, rpiLevels, makerOrdered };
  };

  const bidRes = scanSide(SLAB_BID_L2_OFF, true, oraclePegHeadBid);
  const askRes = scanSide(SLAB_ASK_L2_OFF, false, oraclePegHeadAsk);

  return {
    marketId,
    instrumentKind,
    orderSeqNo,
    baseGlobalTick,
    totalBidLots,
    totalAskLots,
    activeOrderCount,
    ringWordOffset,
    lastOracleMarkTick,
    oraclePegCount,
    vrfBatchSeq,
    rpiOrderCount,
    bids: bidRes.levels,
    asks: askRes.levels,
    rpiBids: bidRes.rpiLevels,
    rpiAsks: askRes.rpiLevels,
    topBidMakerMargins: bidRes.makerOrdered,
    topAskMakerMargins: askRes.makerOrdered,
    restingOrders,
  };
}

export interface DecodedHyperSimplexMarket {
  eventId: number;
  creator: string;
  resolutionSpecHashHex: string;
  nOutcomes: number;
  winnerIdx: number;
  marketStatus: number;
  resolutionKind: number;
  dcrState: number;
  riskGroupId: number;
  pythLazerFeedId: number;
  takerFeeBps: number;
  lpFeeShareBps: number;
  bMicroQ64: string;
  eliminatedMask: string;
  promotedClobMask: string;
  totalMintedMicroSets: string;
  totalLpShares: string;
  totalVolumeMicroUsdc: string;
  expiryTsS: number;
  createdTsS: number;
  poolYesMicro: string[];
  cachedProbBps: number[];
  strikeLoMicro: string[];
  strikeHiMicro: string[];
  outcomeVolumeMicro: string[];
}

export function decodeHyperSimplexMarket(buf: Uint8Array): DecodedHyperSimplexMarket {
  if (buf.byteLength < HYPER_SIMPLEX_MARKET_SIZE) {
    throw new Error(`Invalid HyperSimplexMarket size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, HYPER_SIMPLEX_MARKET_SIZE);
  const disc = v.getBigUint64(0x000, true);
  if (disc !== DISC_HYPER_SIMPLEX_MARKET) {
    throw new Error(`Invalid HyperSimplexMarket discriminator: 0x${disc.toString(16)}`);
  }
  const nOutcomes = Math.min(64, v.getUint8(0x156));
  const poolYesMicro: string[] = [];
  const cachedProbBps: number[] = [];
  const strikeLoMicro: string[] = [];
  const strikeHiMicro: string[] = [];
  const outcomeVolumeMicro: string[] = [];
  for (let j = 0; j < nOutcomes; j += 1) {
    poolYesMicro.push(v.getBigUint64(0x200 + j * 8, true).toString());
    cachedProbBps.push(v.getUint16(0x400 + j * 2, true));
    strikeLoMicro.push(v.getBigUint64(0x480 + j * 8, true).toString());
    strikeHiMicro.push(v.getBigUint64(0x680 + j * 8, true).toString());
    outcomeVolumeMicro.push(v.getBigUint64(0x880 + j * 8, true).toString());
  }
  return {
    eventId: v.getUint32(0x148, true),
    creator: readPubkey(buf, 0x008),
    resolutionSpecHashHex: readHex(buf, 0x028, 32),
    nOutcomes,
    winnerIdx: v.getUint8(0x157),
    marketStatus: v.getUint8(0x158),
    resolutionKind: v.getUint8(0x159),
    dcrState: v.getUint8(0x15a),
    riskGroupId: v.getUint8(0x15c),
    pythLazerFeedId: v.getUint32(0x14c, true),
    takerFeeBps: v.getUint16(0x150, true),
    lpFeeShareBps: v.getUint16(0x152, true),
    bMicroQ64: readQ64(v, 0x0a8).toString(),
    eliminatedMask: v.getBigUint64(0x0b8, true).toString(),
    promotedClobMask: v.getBigUint64(0x0c0, true).toString(),
    totalMintedMicroSets: v.getBigUint64(0x0c8, true).toString(),
    totalLpShares: v.getBigUint64(0x0d0, true).toString(),
    totalVolumeMicroUsdc: v.getBigUint64(0x118, true).toString(),
    expiryTsS: Number(v.getBigInt64(0x120, true)),
    createdTsS: Number(v.getBigInt64(0x128, true)),
    poolYesMicro,
    cachedProbBps,
    strikeLoMicro,
    strikeHiMicro,
    outcomeVolumeMicro,
  };
}

export interface DecodedHyperSimplexPosition {
  eventId: number;
  owner: string;
  subaccountId: number;
  lpShares: string;
  activeMask: string;
  lockedBidUsdcMicro: string;
  openOrderCount: number;
  yesMicro: string[];
  lockedYesMicro: string[];
}

export function decodeHyperSimplexPosition(buf: Uint8Array): DecodedHyperSimplexPosition {
  if (buf.byteLength < HYPER_SIMPLEX_POSITION_SIZE) {
    throw new Error(`Invalid HyperSimplexPosition size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, HYPER_SIMPLEX_POSITION_SIZE);
  const disc = v.getBigUint64(0x000, true);
  if (disc !== DISC_HYPER_SIMPLEX_POSITION) {
    throw new Error(`Invalid HyperSimplexPosition discriminator: 0x${disc.toString(16)}`);
  }
  const yesMicro: string[] = [];
  const lockedYesMicro: string[] = [];
  for (let j = 0; j < 64; j += 1) {
    yesMicro.push(v.getBigUint64(0x080 + j * 8, true).toString());
    lockedYesMicro.push(v.getBigUint64(0x280 + j * 8, true).toString());
  }
  return {
    eventId: v.getUint32(0x048, true),
    owner: readPubkey(buf, 0x008),
    subaccountId: v.getUint16(0x04c, true),
    lpShares: v.getBigUint64(0x040, true).toString(),
    activeMask: v.getBigUint64(0x038, true).toString(),
    lockedBidUsdcMicro: v.getBigUint64(0x030, true).toString(),
    openOrderCount: v.getUint16(0x04e, true),
    yesMicro,
    lockedYesMicro,
  };
}

// ============================================================================
// STAGE 2 DECODERS (`TrancheVaultState`, `WithdrawNoticeTicket`, `CollateralExt`,
// `MarketRiskLedger`, `CorrelationClusterState`)
// ============================================================================

export const TRANCHE_KIND_NAMES: Record<number, string> = {
  0: "SITG",
  1: "mTAIL",
  2: "mLP",
  3: "mUSD-Senior",
};

export interface DecodedTrancheVaultState {
  pubkey?: string;
  trancheKind: number;
  kindName: string;
  usdcTokenVault: string;
  receiptMint: string;
  authorizedCpiProgram: string;
  authorizedCpiAuthority: string;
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
  bump: number;
  tokenVaultBump: number;
  receiptMintBump: number;
  inStressMode: boolean;
  allowDeposit: boolean;
  queueEscrowBump: number;
  flags?: number;
  isSeniorTbillMode?: boolean;
  totalShares: string;
  queuedSharesTotal: string;
  sitgPermanentSeedShares: string;
  realizedEquityMicro: string;
  unrealizedPnlInvMicro: string;
  pendingLossReserveMicro: string;
  lockedExposureMicro: string;
  instantCancelableClobCashMicro: string;
  shareEpoch: number;
  nextTicketId: number;
  peakEquity24hMicro: string;
  realizedLoss24hMicro: string;
  lossWindowStartTsS: number;
  lastEpochSettleTsS: number;
  epochOutflowUsedMicro: string;
  sitgBasisReserveMicro: string;
  seniorLoanToMlpMicro: string;
  seniorBasisNotionalMicro: string;
  cumYieldRoutedMicro: string;
  cumLossesAbsorbedMicro: string;
  cumExitHaircutsMicro: string;
  cumEpochSettledMicro: string;
  cumDustSweptShares: string;
  totalTicketsActive: number;
  navPerShareMicro: string;
  queueEscrowAta?: string;
  activeMintEpoch?: number;
  epochRotationPending?: boolean;
  seniorBasisEmaLastTsS?: number;
  seniorBasisEmaAprBps?: number;
  seniorMlpCreditLineBps?: number;
  seniorBasisAllocBps?: number;
  seniorClobCashRatioBps?: number;
  seniorLoanToClobCashBps?: number;
  mlpClobCashToEquityBps?: number;
  sitgBasisReserveRatioBps?: number;
  queueUtilizationBps?: number;
  queueHalvingActive?: boolean;
  anomalyCooldownActive?: boolean;
  depositTvlCapMicro: string;
  tvlCapUtilizationBps: number;
}

export function decodeTrancheVaultState(buf: Uint8Array, pubkey?: string): DecodedTrancheVaultState {
  if (buf.byteLength < TRANCHE_VAULT_SIZE) {
    throw new Error(`Invalid TrancheVaultState size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, TRANCHE_VAULT_SIZE);
  const disc = v.getBigUint64(0, true);
  if (disc !== DISC_TRANCHE_VAULT) {
    throw new Error(`Invalid TrancheVaultState discriminator: 0x${disc.toString(16)}`);
  }
  const trancheKind = v.getUint8(172);
  const flags = v.getUint8(179);
  const totalShares = readU128(v, 184);
  const queuedSharesTotal = readU128(v, 200);
  const realizedEquityMicro = v.getBigInt64(232, true);
  const posEquity = realizedEquityMicro > 0n ? realizedEquityMicro : 0n;
  const instantCancelableClobCashMicro = v.getBigUint64(264, true);
  const shareEpoch = Number(v.getBigUint64(272, true));
  const activeMintEpoch = Number(v.getBigUint64(432, true));
  const sitgBasisReserveMicro = v.getBigUint64(328, true);
  const seniorLoanToMlpMicro = v.getBigUint64(336, true);
  const seniorBasisNotionalMicro = v.getBigUint64(344, true);
  const endogenousGroupIvBps = v.getUint32(168, true);
  const navPerShareMicro =
    totalShares > 0n ? (posEquity * 1_000_000n) / totalShares : 1_000_000n;
  const queueUtilizationBps =
    totalShares > 0n
      ? Number(((queuedSharesTotal * 10_000n) / totalShares) > 10_000n ? 10_000n : (queuedSharesTotal * 10_000n) / totalShares)
      : 0;
  const seniorMlpCreditLineBps =
    trancheKind === 3 && posEquity > 0n
      ? Number((seniorLoanToMlpMicro * 10_000n) / posEquity)
      : 0;
  const seniorBasisAllocBps =
    trancheKind === 3 && posEquity > 0n
      ? Number((seniorBasisNotionalMicro * 10_000n) / posEquity)
      : 0;
  const sitgBasisReserveRatioBps =
    trancheKind === 0 && posEquity > 0n
      ? Number((sitgBasisReserveMicro * 10_000n) / posEquity)
      : 0;
  const mlpClobCashToEquityBps =
    trancheKind === 2 && posEquity > 0n
      ? Number((instantCancelableClobCashMicro * 10_000n) / posEquity)
      : undefined;
  const depositTvlCapMicro = v.getBigUint64(456, true); // 0x1c8..0x1d0
  const tvlCapUtilizationBps =
    depositTvlCapMicro > 0n
      ? Number(
          (posEquity * 10_000n) / depositTvlCapMicro > 10_000n
            ? 10_000n
            : (posEquity * 10_000n) / depositTvlCapMicro
        )
      : 0;
  return {
    pubkey,
    trancheKind,
    kindName: TRANCHE_KIND_NAMES[trancheKind] ?? `Tranche-${trancheKind}`,
    usdcTokenVault: readPubkey(buf, 8),
    receiptMint: readPubkey(buf, 40),
    authorizedCpiProgram: readPubkey(buf, 72),
    authorizedCpiAuthority: readPubkey(buf, 104),
    noticeSec: v.getUint32(136, true),
    epochSec: v.getUint32(140, true),
    maxEpochOutflowBps: v.getUint16(144, true),
    baseExitFeeBps: v.getUint16(146, true),
    utilKinkBps: v.getUint16(148, true),
    maxUtilHaircutBps: v.getUint16(150, true),
    queueKinkBps: v.getUint16(152, true),
    maxQueueHaircutBps: v.getUint16(154, true),
    ivCatalystAddonBps: v.getUint16(156, true),
    stressAddonBps: v.getUint16(158, true),
    maxSingleMarketLossBps: v.getUint16(160, true),
    maxClusterLossBps: v.getUint16(162, true),
    globalDdHaltBps: v.getUint16(164, true),
    maxUtilCapBps: v.getUint16(166, true),
    endogenousGroupIvBps,
    bump: v.getUint8(173),
    tokenVaultBump: v.getUint8(174),
    receiptMintBump: v.getUint8(175),
    inStressMode: v.getUint8(176) !== 0,
    allowDeposit: v.getUint8(177) !== 0,
    queueEscrowBump: v.getUint8(178),
    flags,
    isSeniorTbillMode: (flags & TRANCHE_FLAG_SENIOR_TBILL_MODE) !== 0,
    totalShares: totalShares.toString(),
    queuedSharesTotal: queuedSharesTotal.toString(),
    sitgPermanentSeedShares: readU128(v, 216).toString(),
    realizedEquityMicro: realizedEquityMicro.toString(),
    unrealizedPnlInvMicro: v.getBigInt64(240, true).toString(),
    pendingLossReserveMicro: v.getBigUint64(248, true).toString(),
    lockedExposureMicro: v.getBigUint64(256, true).toString(),
    instantCancelableClobCashMicro: instantCancelableClobCashMicro.toString(),
    shareEpoch,
    nextTicketId: Number(v.getBigUint64(280, true)),
    peakEquity24hMicro: v.getBigUint64(288, true).toString(),
    realizedLoss24hMicro: v.getBigUint64(296, true).toString(),
    lossWindowStartTsS: Number(v.getBigInt64(304, true)),
    lastEpochSettleTsS: Number(v.getBigInt64(312, true)),
    epochOutflowUsedMicro: v.getBigUint64(320, true).toString(),
    sitgBasisReserveMicro: sitgBasisReserveMicro.toString(),
    seniorLoanToMlpMicro: seniorLoanToMlpMicro.toString(),
    seniorBasisNotionalMicro: seniorBasisNotionalMicro.toString(),
    cumYieldRoutedMicro: v.getBigUint64(352, true).toString(),
    cumLossesAbsorbedMicro: v.getBigUint64(360, true).toString(),
    cumExitHaircutsMicro: v.getBigUint64(368, true).toString(),
    cumEpochSettledMicro: v.getBigUint64(376, true).toString(),
    cumDustSweptShares: v.getBigUint64(384, true).toString(),
    totalTicketsActive: Number(v.getBigUint64(392, true)),
    navPerShareMicro: navPerShareMicro.toString(),
    queueEscrowAta: readPubkey(buf, 400),
    activeMintEpoch,
    epochRotationPending: shareEpoch !== activeMintEpoch,
    seniorBasisEmaLastTsS: Number(v.getBigInt64(440, true)),
    seniorBasisEmaAprBps: v.getInt32(448, true),
    seniorMlpCreditLineBps,
    seniorBasisAllocBps,
    ...(mlpClobCashToEquityBps !== undefined ? { mlpClobCashToEquityBps } : {}),
    sitgBasisReserveRatioBps,
    queueUtilizationBps,
    queueHalvingActive:
      queueUtilizationBps > GATE_QUEUE_HALVING_BPS || endogenousGroupIvBps > GATE_IV_HALVING_BPS,
    depositTvlCapMicro: depositTvlCapMicro.toString(),
    tvlCapUtilizationBps,
  };
}

export interface DecodedWithdrawNoticeTicket {
  pubkey?: string;
  trancheVault: string;
  owner: string;
  shares: string;
  ticketId: number;
  requestedTsS: number;
  earliestSettleTsS: number;
  shareEpochAtReq: number;
  trancheKind: number;
  bump: number;
  status: number;
  flags: number;
  appliedHaircutBps: number;
}

export function decodeWithdrawNoticeTicket(buf: Uint8Array, pubkey?: string): DecodedWithdrawNoticeTicket {
  if (buf.byteLength < WITHDRAW_TICKET_SIZE) {
    throw new Error(`Invalid WithdrawNoticeTicket size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, WITHDRAW_TICKET_SIZE);
  const disc = v.getBigUint64(0, true);
  if (disc !== DISC_WITHDRAW_TICKET) {
    throw new Error(`Invalid WithdrawNoticeTicket discriminator: 0x${disc.toString(16)}`);
  }
  return {
    pubkey,
    trancheVault: readPubkey(buf, 8),
    owner: readPubkey(buf, 40),
    shares: readU128(v, 72).toString(),
    ticketId: Number(v.getBigUint64(88, true)),
    requestedTsS: Number(v.getBigInt64(96, true)),
    earliestSettleTsS: Number(v.getBigInt64(104, true)),
    shareEpochAtReq: Number(v.getBigUint64(112, true)),
    trancheKind: v.getUint8(120),
    bump: v.getUint8(121),
    status: v.getUint8(122),
    flags: v.getUint8(123),
    appliedHaircutBps: v.getUint16(124, true),
  };
}

export interface DecodedCollateralExt {
  pubkey?: string;
  marginAccount: string;
  receiptMint: string;
  sourceState: string;
  pledgedAmount: string;
  collateralValueMicro: string;
  haircutBps: number;
  sourceKind: number;
  bump: number;
  vaultBump: number;
  receiptDecimals: number;
  flags: number;
}

export function decodeCollateralExt(buf: Uint8Array, pubkey?: string): DecodedCollateralExt {
  if (buf.byteLength < COLLATERAL_EXT_SIZE) {
    throw new Error(`Invalid CollateralExt size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, COLLATERAL_EXT_SIZE);
  const disc = v.getBigUint64(0, true);
  if (disc !== DISC_COLLATERAL_EXT) {
    throw new Error(`Invalid CollateralExt discriminator: 0x${disc.toString(16)}`);
  }
  return {
    pubkey,
    marginAccount: readPubkey(buf, 8),
    receiptMint: readPubkey(buf, 40),
    sourceState: readPubkey(buf, 72),
    pledgedAmount: v.getBigUint64(104, true).toString(),
    collateralValueMicro: v.getBigUint64(112, true).toString(),
    haircutBps: v.getUint16(120, true),
    sourceKind: v.getUint8(122),
    bump: v.getUint8(123),
    vaultBump: v.getUint8(124),
    receiptDecimals: v.getUint8(125),
    flags: v.getUint8(126),
  };
}

export interface DecodedMarketRiskLedger {
  pubkey?: string;
  marketId: number;
  clusterId: number;
  dEffMicro: string;
  anomalyWindowStartTsS: number;
  lossWindowStartTsS: number;
  aggBadDebt10mMicro: string;
  sitgLoss24hMicro: string;
  mTailLoss24hMicro: string;
  mLpLoss24hMicro: string;
  feeResLoss24hMicro: string;
  adlExtinguishedTotalMicro: string;
  gradNetBurnedFeesMicro: string;
  gradActiveBondMicro: string;
  anomalyCooldownUntilTsS: number;
  bump: number;
  inAnomalyCooldown: boolean;
  marketTier: number;
  flags: number;
}

export function decodeMarketRiskLedger(buf: Uint8Array, pubkey?: string): DecodedMarketRiskLedger {
  if (buf.byteLength < MARKET_RISK_LEDGER_SIZE) {
    throw new Error(`Invalid MarketRiskLedger size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, MARKET_RISK_LEDGER_SIZE);
  const disc = v.getBigUint64(0, true);
  if (disc !== DISC_MARKET_RISK_LEDGER) {
    throw new Error(`Invalid MarketRiskLedger discriminator: 0x${disc.toString(16)}`);
  }
  return {
    pubkey,
    marketId: Number(v.getBigUint64(8, true)),
    clusterId: Number(v.getBigUint64(16, true)),
    dEffMicro: v.getBigUint64(24, true).toString(),
    anomalyWindowStartTsS: Number(v.getBigInt64(32, true)),
    lossWindowStartTsS: Number(v.getBigInt64(40, true)),
    aggBadDebt10mMicro: v.getBigUint64(48, true).toString(),
    sitgLoss24hMicro: v.getBigUint64(56, true).toString(),
    mTailLoss24hMicro: v.getBigUint64(64, true).toString(),
    mLpLoss24hMicro: v.getBigUint64(72, true).toString(),
    feeResLoss24hMicro: v.getBigUint64(80, true).toString(),
    adlExtinguishedTotalMicro: v.getBigUint64(88, true).toString(),
    gradNetBurnedFeesMicro: v.getBigUint64(96, true).toString(),
    gradActiveBondMicro: v.getBigUint64(104, true).toString(),
    anomalyCooldownUntilTsS: Number(v.getBigInt64(112, true)),
    bump: v.getUint8(120),
    inAnomalyCooldown: v.getUint8(121) !== 0,
    marketTier: v.getUint8(122),
    flags: v.getUint8(123),
  };
}

export interface DecodedCorrelationClusterState {
  pubkey?: string;
  clusterId: number;
  windowStartTsS: number;
  lastUpdateTsS: number;
  sitgClusterLoss24hMicro: string;
  mTailClusterLoss24hMicro: string;
  mLpClusterLoss24hMicro: string;
  clusterOiNotionalMicro: string;
  maxClusterOiMicro: string;
  clusterBackstopDrawnMicro: string;
  maxClusterLossOverrideBps: number;
  endogenousGroupIvBps: number;
  activeMarketCount: number;
  bump: number;
  flags: number;
}

export function decodeCorrelationClusterState(
  buf: Uint8Array,
  pubkey?: string
): DecodedCorrelationClusterState {
  if (buf.byteLength < CORRELATION_CLUSTER_SIZE) {
    throw new Error(`Invalid CorrelationClusterState size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, CORRELATION_CLUSTER_SIZE);
  const disc = v.getBigUint64(0, true);
  if (disc !== DISC_CORRELATION_CLUSTER) {
    throw new Error(`Invalid CorrelationClusterState discriminator: 0x${disc.toString(16)}`);
  }
  return {
    pubkey,
    clusterId: Number(v.getBigUint64(8, true)),
    windowStartTsS: Number(v.getBigInt64(16, true)),
    lastUpdateTsS: Number(v.getBigInt64(24, true)),
    sitgClusterLoss24hMicro: v.getBigUint64(32, true).toString(),
    mTailClusterLoss24hMicro: v.getBigUint64(40, true).toString(),
    mLpClusterLoss24hMicro: v.getBigUint64(48, true).toString(),
    clusterOiNotionalMicro: v.getBigUint64(56, true).toString(),
    maxClusterOiMicro: v.getBigUint64(64, true).toString(),
    clusterBackstopDrawnMicro: v.getBigUint64(72, true).toString(),
    maxClusterLossOverrideBps: v.getUint16(80, true),
    endogenousGroupIvBps: v.getUint16(82, true),
    activeMarketCount: v.getUint16(84, true),
    bump: v.getUint8(86),
    flags: v.getUint8(87),
  };
}

// ============================================================================
// STAGE 3 DECODERS (`OpAmmPoolState`, `StructuredNoteSeries`, `NoteReceiptAccount`,
// `FairGenesisAuction`, `GenesisBidReceipt`)
// ============================================================================

export interface DecodedOpAmmPoolState {
  pubkey?: string;
  authority: string;
  mlpVault: string;
  poolId: number;
  riskGroupId: number;
  bump: number;
  isPaused: boolean;
  minDigitalCliffTauMin: number;
  g0DeltaQ64: string;
  g0GammaQ64: string;
  g0VegaQ64: string;
  g0FundingQ64: string;
  g0JumpQ64: string;
  sviAQ64: string;
  sviBQ64: string;
  sviRhoQ64: string;
  sviMQ64: string;
  sviSigmaQ64: string;
  eMlpMicro: string;
  rfRateQ64: string;
  qYieldQ64: string;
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
  totalNotionalUnderwrittenMicro: string;
  totalSpreadEarnedMicro: string;
  totalUserDiscountMicro: string;
  lastSpotMicro: string;
  lastUpdateTsS: number;
  rfqReplayNonceEpoch: string;
  maxPoolTvlCapMicro: string;
  activeUnderwrittenPrincipalMicro: string;
  tvlCapUtilizationBps: number;
}

export function decodeOpAmmPoolState(buf: Uint8Array, pubkey?: string): DecodedOpAmmPoolState {
  if (buf.byteLength < OP_AMM_POOL_STATE_SIZE) {
    throw new Error(`Invalid OpAmmPoolState size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, OP_AMM_POOL_STATE_SIZE);
  const disc = v.getBigUint64(0x000, true);
  if (disc !== DISC_OP_AMM_POOL_STATE) {
    throw new Error(`Invalid OpAmmPoolState discriminator: 0x${disc.toString(16)}`);
  }
  const maxPoolTvlCapMicro = v.getBigUint64(0x170, true);
  const activeUnderwrittenPrincipalMicro = v.getBigUint64(0x178, true);
  const tvlCapUtilizationBps =
    maxPoolTvlCapMicro > 0n
      ? Number(
          (activeUnderwrittenPrincipalMicro * 10_000n) / maxPoolTvlCapMicro > 10_000n
            ? 10_000n
            : (activeUnderwrittenPrincipalMicro * 10_000n) / maxPoolTvlCapMicro
        )
      : 0;
  return {
    pubkey,
    authority: readPubkey(buf, 0x008),
    mlpVault: readPubkey(buf, 0x028),
    poolId: v.getUint16(0x048, true),
    riskGroupId: v.getUint8(0x04a),
    bump: v.getUint8(0x04b),
    isPaused: v.getUint8(0x04c) !== 0,
    minDigitalCliffTauMin: v.getUint8(0x04d),
    g0DeltaQ64: readQ64(v, 0x050).toString(),
    g0GammaQ64: readQ64(v, 0x060).toString(),
    g0VegaQ64: readQ64(v, 0x070).toString(),
    g0FundingQ64: readQ64(v, 0x080).toString(),
    g0JumpQ64: readQ64(v, 0x090).toString(),
    sviAQ64: readQ64(v, 0x0a0).toString(),
    sviBQ64: readQ64(v, 0x0b0).toString(),
    sviRhoQ64: readQ64(v, 0x0c0).toString(),
    sviMQ64: readQ64(v, 0x0d0).toString(),
    sviSigmaQ64: readQ64(v, 0x0e0).toString(),
    eMlpMicro: v.getBigUint64(0x0f0, true).toString(),
    rfRateQ64: readQ64(v, 0x0f8).toString(),
    qYieldQ64: readQ64(v, 0x108).toString(),
    sigmaSpotBps: v.getUint16(0x118, true),
    sigmaVolBps: v.getUint16(0x11a, true),
    sigmaFundingBps: v.getUint16(0x11c, true),
    lambdaDeltaBps: v.getUint16(0x11e, true),
    lambdaGammaBps: v.getUint16(0x120, true),
    lambdaVegaBps: v.getUint16(0x122, true),
    lambdaFundingBps: v.getUint16(0x124, true),
    lambdaJumpBps: v.getUint16(0x126, true),
    rhoDeltaVegaBps: v.getInt16(0x128, true),
    rhoDeltaFundingBps: v.getInt16(0x12a, true),
    etaMinBps: v.getUint16(0x12c, true),
    kappaTailBps: v.getUint16(0x12e, true),
    kappaPinE5: v.getUint16(0x130, true),
    kappaCliffBaseBps: v.getUint16(0x132, true),
    kappaCliffNearBps: v.getUint16(0x134, true),
    stressRadiusBps: v.getUint16(0x136, true),
    lockupFactorBps: v.getUint16(0x138, true),
    totalNotionalUnderwrittenMicro: v.getBigUint64(0x140, true).toString(),
    totalSpreadEarnedMicro: v.getBigUint64(0x148, true).toString(),
    totalUserDiscountMicro: v.getBigUint64(0x150, true).toString(),
    lastSpotMicro: v.getBigUint64(0x158, true).toString(),
    lastUpdateTsS: Number(v.getBigInt64(0x160, true)),
    rfqReplayNonceEpoch: v.getBigUint64(0x168, true).toString(),
    maxPoolTvlCapMicro: maxPoolTvlCapMicro.toString(),
    activeUnderwrittenPrincipalMicro: activeUnderwrittenPrincipalMicro.toString(),
    tvlCapUtilizationBps,
  };
}

export interface DecodedStructuredLeg {
  marketId: number;
  legKind: number;
  flags: number;
  baseSpreadBps: number;
  advSelBps: number;
  qtyPerShareE6: string;
  strikeMicro: string;
  tauDaysE4: number;
  extHedgeFloorBps: number;
  survivalWeightBps: number;
  isPut?: boolean;
  isAboveDig?: boolean;
  extinguished?: boolean;
  isExtinguished?: boolean;
  isJitoSol?: boolean;
  isBarrierDi?: boolean;
  isKnockOut?: boolean;
  isDcrCredit?: boolean;
  isEquationOrFundSwap?: boolean;
}

export interface DecodedStructuredNoteSeries {
  pubkey?: string;
  seriesId: string;
  creator: string;
  receiptMint: string;
  marginAccount: string;
  usdcVault: string;
  navPerShareMicro: string;
  totalSharesMinted: string;
  totalPrincipalUsdcMicro: string;
  reserveBufferUsdcMicro: string;
  unvestedDiscountPoolMicro: string;
  cliffVestEndTsS: number;
  expiryTsS: number;
  nextObsTsS: number;
  obsDeferStartTsS: number;
  lastFundingCheckTsS: number;
  strikePriceMicro: string;
  barrierKiMicro: string;
  couponBps: number;
  earlyExitFeeBps: number;
  seriesPoolBound: boolean;
  seriesPoolCapTracked: boolean;
  templateKind: number;
  templateName?: string;
  seriesType: number;
  status: number;
  statusName?: string;
  obsIndex: number;
  obsCount: number;
  negFundingStreak8h: number;
  legCount: number;
  bump: number;
  authBump: number;
  mintBump: number;
  legs: DecodedStructuredLeg[];
  settledSpotMicro: string;
  settledPayoutPerShareMicro: string;
  pythLazerFeedId: number;
  riskGroupId: number;
  knockInTriggered: boolean;
  knockOutTriggered?: boolean;
  dcrTriggered?: boolean;
  emergencyVoidTriggered?: boolean;
  knockOutBarrierMicro?: string;
  autocallBarrierMicro?: string;
  clnDefaultProbBps?: number;
  clnRecoveryBps?: number;
  couponsPaidCount: number;
  circuitBreakerTripped: boolean;
  spotCollateralVault: string;
  accruedSpreadUsdcMicro: string;
}

export function decodeStructuredNoteSeries(
  buf: Uint8Array,
  pubkey?: string
): DecodedStructuredNoteSeries {
  if (buf.byteLength < STRUCTURED_NOTE_SERIES_SIZE) {
    throw new Error(`Invalid StructuredNoteSeries size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, STRUCTURED_NOTE_SERIES_SIZE);
  const disc = v.getBigUint64(0x000, true);
  if (disc !== DISC_STRUCTURED_NOTE_SERIES) {
    throw new Error(`Invalid StructuredNoteSeries discriminator: 0x${disc.toString(16)}`);
  }
  const legCount = Math.min(6, v.getUint8(0x0fc));
  const legs: DecodedStructuredLeg[] = [];
  for (let i = 0; i < legCount; i++) {
    const off = 0x100 + i * 32;
    const legFlags = v.getUint8(off + 0x03);
    legs.push({
      marketId: v.getUint16(off + 0x00, true),
      legKind: v.getUint8(off + 0x02),
      flags: legFlags,
      baseSpreadBps: v.getUint16(off + 0x04, true),
      advSelBps: v.getUint16(off + 0x06, true),
      qtyPerShareE6: v.getBigInt64(off + 0x08, true).toString(),
      strikeMicro: v.getBigUint64(off + 0x10, true).toString(),
      tauDaysE4: v.getUint32(off + 0x18, true),
      extHedgeFloorBps: v.getUint16(off + 0x1c, true),
      survivalWeightBps: v.getUint16(off + 0x1e, true),
      isPut: (legFlags & LEG_FLAG_IS_PUT) !== 0,
      isAboveDig: (legFlags & LEG_FLAG_IS_ABOVE_DIG) !== 0,
      extinguished: (legFlags & LEG_FLAG_EXTINGUISHED) !== 0,
      isExtinguished: (legFlags & LEG_FLAG_EXTINGUISHED) !== 0,
      isJitoSol: (legFlags & LEG_FLAG_IS_JITOSOL) !== 0,
      isBarrierDi: (legFlags & LEG_FLAG_IS_BARRIER_DI) !== 0,
      isKnockOut: (legFlags & LEG_FLAG_IS_KNOCK_OUT) !== 0,
      isDcrCredit: (legFlags & LEG_FLAG_IS_DCR_CREDIT) !== 0,
      isEquationOrFundSwap: (legFlags & LEG_FLAG_IS_EQUATION_OR_FUND_SWAP) !== 0,
    });
  }
  const templateKind = v.getUint8(0x0f6);
  const status = v.getUint8(0x0f8);
  const rawFee = v.getUint16(0x0f4, true);
  const earlyExitFeeBps = rawFee & SERIES_EARLY_EXIT_FEE_BPS_MASK;
  const seriesPoolBound = (rawFee & SERIES_FEE_FLAG_POOL_BOUND) !== 0;
  const seriesPoolCapTracked = (rawFee & SERIES_FEE_FLAG_CAP_TRACKED) !== 0;
  const strikePriceMicro = v.getBigUint64(0x0e0, true).toString();
  const barrierKiMicro = v.getBigUint64(0x0e8, true).toString();
  const dcrLeg = legs.find((l) => (l.flags & LEG_FLAG_IS_DCR_CREDIT) !== 0);
  let clnDefaultProbBps: number | undefined;
  let clnRecoveryBps: number | undefined;
  if (templateKind === TEMPLATE_CLN && dcrLeg) {
    const packed = BigInt(dcrLeg.strikeMicro);
    const rawProb = Number((packed >> 16n) & 0xffffn);
    const rawRec = Number(packed & 0xffffn);
    clnDefaultProbBps = rawProb > 0 && rawProb < 10_000 ? rawProb : 350;
    clnRecoveryBps = rawRec < 10_000 && (rawRec > 0 || rawProb > 0) ? rawRec : 2_000;
  }
  return {
    pubkey,
    seriesId: v.getBigUint64(0x008, true).toString(),
    creator: readPubkey(buf, 0x010),
    receiptMint: readPubkey(buf, 0x030),
    marginAccount: readPubkey(buf, 0x050),
    usdcVault: readPubkey(buf, 0x070),
    navPerShareMicro: v.getBigUint64(0x090, true).toString(),
    totalSharesMinted: v.getBigUint64(0x098, true).toString(),
    totalPrincipalUsdcMicro: v.getBigUint64(0x0a0, true).toString(),
    reserveBufferUsdcMicro: v.getBigUint64(0x0a8, true).toString(),
    unvestedDiscountPoolMicro: v.getBigUint64(0x0b0, true).toString(),
    cliffVestEndTsS: Number(v.getBigInt64(0x0b8, true)),
    expiryTsS: Number(v.getBigInt64(0x0c0, true)),
    nextObsTsS: Number(v.getBigInt64(0x0c8, true)),
    obsDeferStartTsS: Number(v.getBigInt64(0x0d0, true)),
    lastFundingCheckTsS: Number(v.getBigInt64(0x0d8, true)),
    strikePriceMicro,
    barrierKiMicro,
    couponBps: v.getUint32(0x0f0, true),
    earlyExitFeeBps,
    seriesPoolBound,
    seriesPoolCapTracked,
    templateKind,
    templateName: STRUCTURED_TEMPLATE_NAMES[templateKind] ?? `Template-${templateKind}`,
    seriesType: v.getUint8(0x0f7),
    status,
    statusName: SERIES_STATUS_NAMES[status] ?? `Status-${status}`,
    obsIndex: v.getUint8(0x0f9),
    obsCount: v.getUint8(0x0fa),
    negFundingStreak8h: v.getUint8(0x0fb),
    legCount,
    bump: v.getUint8(0x0fd),
    authBump: v.getUint8(0x0fe),
    mintBump: v.getUint8(0x0ff),
    legs,
    settledSpotMicro: v.getBigUint64(0x1c0, true).toString(),
    settledPayoutPerShareMicro: v.getBigUint64(0x1c8, true).toString(),
    pythLazerFeedId: v.getUint32(0x1d0, true),
    riskGroupId: v.getUint8(0x1d4),
    knockInTriggered: v.getUint8(0x1d5) !== 0,
    knockOutTriggered: status === SERIES_STATUS_KNOCKED_OUT,
    dcrTriggered: status === SERIES_STATUS_CREDIT_DEFAULT,
    emergencyVoidTriggered: status === SERIES_STATUS_EMERGENCY_VOID,
    knockOutBarrierMicro: templateKind === TEMPLATE_SHARK_FIN ? barrierKiMicro : "0",
    autocallBarrierMicro: templateKind === TEMPLATE_SOL_AUTOCALLABLE ? strikePriceMicro : "0",
    clnDefaultProbBps,
    clnRecoveryBps,
    couponsPaidCount: v.getUint8(0x1d6),
    circuitBreakerTripped: v.getUint8(0x1d7) !== 0,
    spotCollateralVault: readPubkey(buf, 0x1d8),
    accruedSpreadUsdcMicro: v.getBigUint64(0x1f8, true).toString(),
  };
}

export interface DecodedNoteReceiptAccount {
  pubkey?: string;
  series: string;
  owner: string;
  seriesId: string;
  sharesMinted: string;
  sharesActive: string;
  sharesPledgedMargin: string;
  entryUsdcMicro: string;
  entryNavMicro: string;
  opammDiscountSavedMicro: string;
  noticeShares: string;
  noticeUnlockTsS: number;
  mintedTsS: number;
  couponsClaimedMicro: string;
  redeemedUsdcMicro: string;
  lastExecPriceMicro: string;
  execSource: number;
  bump: number;
  flags: number;
  boundPoolFlags: number;
  boundPoolId: number;
}

export function decodeNoteReceiptAccount(buf: Uint8Array, pubkey?: string): DecodedNoteReceiptAccount {
  if (buf.byteLength < NOTE_RECEIPT_ACCOUNT_SIZE) {
    throw new Error(`Invalid NoteReceiptAccount size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, NOTE_RECEIPT_ACCOUNT_SIZE);
  const disc = v.getBigUint64(0x00, true);
  if (disc !== DISC_NOTE_RECEIPT_ACCOUNT) {
    throw new Error(`Invalid NoteReceiptAccount discriminator: 0x${disc.toString(16)}`);
  }
  return {
    pubkey,
    series: readPubkey(buf, 0x08),
    owner: readPubkey(buf, 0x28),
    seriesId: v.getBigUint64(0x48, true).toString(),
    sharesMinted: v.getBigUint64(0x50, true).toString(),
    sharesActive: v.getBigUint64(0x58, true).toString(),
    sharesPledgedMargin: v.getBigUint64(0x60, true).toString(),
    entryUsdcMicro: v.getBigUint64(0x68, true).toString(),
    entryNavMicro: v.getBigUint64(0x70, true).toString(),
    opammDiscountSavedMicro: v.getBigUint64(0x78, true).toString(),
    noticeShares: v.getBigUint64(0x80, true).toString(),
    noticeUnlockTsS: Number(v.getBigInt64(0x88, true)),
    mintedTsS: Number(v.getBigInt64(0x90, true)),
    couponsClaimedMicro: v.getBigUint64(0x98, true).toString(),
    redeemedUsdcMicro: v.getBigUint64(0xa0, true).toString(),
    lastExecPriceMicro: v.getBigUint64(0xa8, true).toString(),
    execSource: v.getUint8(0xb0),
    bump: v.getUint8(0xb1),
    flags: v.getUint8(0xb2),
    boundPoolFlags: v.getUint8(0xb3),
    boundPoolId: v.getUint16(0xb4, true),
  };
}

export interface DecodedSeriesPoolBinding {
  pubkey?: string;
  seriesId: string;
  boundPoolId: number;
  flags: number;
  bump: number;
  activePrincipalMicro: string;
}

export function decodeSeriesPoolBinding(
  buf: Uint8Array,
  pubkey?: string
): DecodedSeriesPoolBinding {
  if (buf.byteLength < SERIES_POOL_BINDING_SIZE) {
    throw new Error(`Invalid SeriesPoolBinding size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, SERIES_POOL_BINDING_SIZE);
  const disc = v.getBigUint64(0x00, true);
  if (disc !== DISC_SERIES_POOL_BINDING) {
    throw new Error(`Invalid SeriesPoolBinding discriminator: 0x${disc.toString(16)}`);
  }
  return {
    pubkey,
    seriesId: v.getBigUint64(0x08, true).toString(),
    boundPoolId: v.getUint16(0x10, true),
    flags: v.getUint8(0x12),
    bump: v.getUint8(0x13),
    activePrincipalMicro: v.getBigUint64(0x18, true).toString(),
  };
}

export interface DecodedFairGenesisAuction {
  pubkey?: string;
  auctionId: string;
  creator: string;
  targetMintOrMarket: string;
  usdcVault: string;
  tokenVault: string;
  sumTreeRootHex: string;
  commitChainHashHex: string;
  totalSupplyLots: string;
  p1SupplyLots: string;
  p2SupplyLots: string;
  allocatedSupplyLots: string;
  anchorFloorPriceMicro: string;
  p1ClearingPriceMicro: string;
  lastClearingPriceMicro: string;
  organicQuorumMicro: string;
  totalEscrowedUsdcMicro: string;
  totalClearedUsdcMicro: string;
  polUsdcMicro: string;
  polTokenLots: string;
  maxBidUsdcMicro: string;
  antiSpamFeeMicro: string;
  teeBondMicro: string;
  startSlot: string;
  wMinSlot: string;
  wMaxSlot: string;
  p1CloseSlot: string;
  challengeEndSlot: string;
  p2EndSlot: string;
  vestEndSlot: string;
  minSlotDelay: string;
  rootTotalEscrowMicro: string;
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
  p1ClearedLots: string;
  p2RevealEndSlot: string;
  polReserveLots?: string;
  vestSlots?: string;
  treasuryUsdcMicro?: string;
  p2ClearingPriceMicro?: string;
  settlementBookbuildShares?: string;
  p1StrictFillBps?: number;
  p1MarginalFillBps?: number;
  p2StrictFillBps?: number;
  p2MarginalFillBps?: number;
  settlementDerivedBps?: number;
  p2ClearingLocked?: boolean;
  p1EndBidSeq?: number;
  p2RevealedPendingSettle?: number;
  p1RevealEndSlot?: string;
  effectiveP2RevealEndSlot?: string;
  unrevealedCommittedCount?: number;
  belowFloorEscrowMicro?: string;
  targetKindName?: string;
  phaseName?: string;
  vrfPayloadSizeBytes?: number;
  priceHistogramUsdc: string[];
  bucketTickPricesMicro: string[];
  epochClearingPrices: string[];
  epochAllocatedLots: string[];
  epochRaisedUsdc: string[];
  p2EpochDemandUsdc?: string[];
  bucketFillNumLots?: string[];
  bucketRolloverUsdc?: string[];
}

export function decodeFairGenesisAuction(buf: Uint8Array, pubkey?: string): DecodedFairGenesisAuction {
  if (buf.byteLength < FAIR_GENESIS_AUCTION_SIZE) {
    throw new Error(`Invalid FairGenesisAuction size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, FAIR_GENESIS_AUCTION_SIZE);
  const disc = v.getBigUint64(0x000, true);
  if (disc !== DISC_FAIR_GENESIS_AUCTION) {
    throw new Error(`Invalid FairGenesisAuction discriminator: 0x${disc.toString(16)}`);
  }
  const priceHistogramUsdc: string[] = [];
  const bucketTickPricesMicro: string[] = [];
  const bucketFillNumLots: string[] = [];
  const bucketRolloverUsdc: string[] = [];
  let histSumMicro = 0n;
  for (let i = 0; i < 128; i++) {
    const hVal = v.getBigUint64(0x200 + i * 8, true);
    histSumMicro += hVal;
    priceHistogramUsdc.push(hVal.toString());
    bucketTickPricesMicro.push(v.getBigUint64(0x880 + i * 8, true).toString());
    bucketFillNumLots.push(v.getBigUint64(0xc80 + i * 8, true).toString());
    bucketRolloverUsdc.push(v.getBigUint64(0x1080 + i * 8, true).toString());
  }
  const epochClearingPrices: string[] = [];
  const epochAllocatedLots: string[] = [];
  const epochRaisedUsdc: string[] = [];
  const p2EpochDemandUsdc: string[] = [];
  for (let e = 0; e < 20; e++) {
    epochClearingPrices.push(v.getBigUint64(0x600 + e * 8, true).toString());
    epochAllocatedLots.push(v.getBigUint64(0x6a0 + e * 8, true).toString());
    epochRaisedUsdc.push(v.getBigUint64(0x740 + e * 8, true).toString());
    p2EpochDemandUsdc.push(v.getBigUint64(0x7e0 + e * 8, true).toString());
  }
  const p1CloseSlotBig = v.getBigUint64(0x160, true);
  const challengeEndSlotBig = v.getBigUint64(0x168, true);
  const p2EndSlotBig = v.getBigUint64(0x170, true);
  const p2RevealEndSlotBig = v.getBigUint64(0x1b8, true);
  const effectiveP2RevealEndSlotBig =
    p2RevealEndSlotBig > p2EndSlotBig ? p2RevealEndSlotBig : p2EndSlotBig;
  const p1RevealEndSlotBig = p1CloseSlotBig > 0n ? challengeEndSlotBig + 50n : 0n;
  const rootTotalEscrowBig = v.getBigUint64(0x188, true);
  const belowFloorEscrowBig =
    rootTotalEscrowBig > histSumMicro ? rootTotalEscrowBig - histSumMicro : 0n;
  const bidCount = v.getUint32(0x190, true);
  const revealedCount = v.getUint32(0x198, true);
  const cancelledCount = v.getUint32(0x1ac, true);
  const phase = v.getUint8(0x1a4);
  const targetKind = v.getUint8(0x1a5);
  const unrevealedCommittedCount = Math.max(0, bidCount - cancelledCount - revealedCount);
  return {
    pubkey,
    auctionId: v.getBigUint64(0x008, true).toString(),
    creator: readPubkey(buf, 0x010),
    targetMintOrMarket: readPubkey(buf, 0x030),
    usdcVault: readPubkey(buf, 0x050),
    tokenVault: readPubkey(buf, 0x070),
    sumTreeRootHex: readHex(buf, 0x090, 32),
    commitChainHashHex: readHex(buf, 0x0b0, 32),
    totalSupplyLots: v.getBigUint64(0x0d0, true).toString(),
    p1SupplyLots: v.getBigUint64(0x0d8, true).toString(),
    p2SupplyLots: v.getBigUint64(0x0e0, true).toString(),
    allocatedSupplyLots: v.getBigUint64(0x0e8, true).toString(),
    anchorFloorPriceMicro: v.getBigUint64(0x0f0, true).toString(),
    p1ClearingPriceMicro: v.getBigUint64(0x0f8, true).toString(),
    lastClearingPriceMicro: v.getBigUint64(0x100, true).toString(),
    organicQuorumMicro: v.getBigUint64(0x108, true).toString(),
    totalEscrowedUsdcMicro: v.getBigUint64(0x110, true).toString(),
    totalClearedUsdcMicro: v.getBigUint64(0x118, true).toString(),
    polUsdcMicro: v.getBigUint64(0x120, true).toString(),
    polTokenLots: v.getBigUint64(0x128, true).toString(),
    maxBidUsdcMicro: v.getBigUint64(0x130, true).toString(),
    antiSpamFeeMicro: v.getBigUint64(0x138, true).toString(),
    teeBondMicro: v.getBigUint64(0x140, true).toString(),
    startSlot: v.getBigUint64(0x148, true).toString(),
    wMinSlot: v.getBigUint64(0x150, true).toString(),
    wMaxSlot: v.getBigUint64(0x158, true).toString(),
    p1CloseSlot: p1CloseSlotBig.toString(),
    challengeEndSlot: challengeEndSlotBig.toString(),
    p2EndSlot: p2EndSlotBig.toString(),
    vestEndSlot: v.getBigUint64(0x178, true).toString(),
    minSlotDelay: v.getBigUint64(0x180, true).toString(),
    rootTotalEscrowMicro: rootTotalEscrowBig.toString(),
    bidCount,
    rootBidCount: v.getUint32(0x194, true),
    revealedCount,
    p1FeeBps: v.getUint16(0x19c, true),
    p2FeeBps: v.getUint16(0x19e, true),
    skimTier1Bps: v.getUint16(0x1a0, true),
    skimTier2Bps: v.getUint16(0x1a2, true),
    phase,
    phaseName: GENESIS_PHASE_NAMES[phase] ?? `Phase-${phase}`,
    targetKind,
    targetKindName: GENESIS_TARGET_KIND_NAMES[targetKind] ?? `Target-${targetKind}`,
    currentP2Epoch: v.getUint8(0x1a6),
    teeSlashed: v.getUint8(0x1a7) !== 0,
    bump: v.getUint8(0x1a8),
    authBump: v.getUint8(0x1a9),
    p1QuorumMet: v.getUint8(0x1aa) !== 0,
    cancelledCount,
    p1ClearedLots: v.getBigUint64(0x1b0, true).toString(),
    p2RevealEndSlot: p2RevealEndSlotBig.toString(),
    polReserveLots: v.getBigUint64(0x1c0, true).toString(),
    vestSlots: v.getBigUint64(0x1c8, true).toString(),
    treasuryUsdcMicro: v.getBigUint64(0x1d0, true).toString(),
    p2ClearingPriceMicro: v.getBigUint64(0x1d8, true).toString(),
    settlementBookbuildShares: v.getBigUint64(0x1e0, true).toString(),
    p1StrictFillBps: v.getUint16(0x1e8, true),
    p1MarginalFillBps: v.getUint16(0x1ea, true),
    p2StrictFillBps: v.getUint16(0x1ec, true),
    p2MarginalFillBps: v.getUint16(0x1ee, true),
    settlementDerivedBps: v.getUint16(0x1f0, true),
    p2ClearingLocked: v.getUint8(0x1f2) !== 0,
    p1EndBidSeq: v.getUint32(0x1f4, true),
    p2RevealedPendingSettle: v.getUint32(0x1f8, true),
    p1RevealEndSlot: p1RevealEndSlotBig.toString(),
    effectiveP2RevealEndSlot: effectiveP2RevealEndSlotBig.toString(),
    unrevealedCommittedCount,
    belowFloorEscrowMicro: belowFloorEscrowBig.toString(),
    vrfPayloadSizeBytes: GENESIS_VRF_PAYLOAD_SIZE,
    priceHistogramUsdc,
    bucketTickPricesMicro,
    epochClearingPrices,
    epochAllocatedLots,
    epochRaisedUsdc,
    p2EpochDemandUsdc,
    bucketFillNumLots,
    bucketRolloverUsdc,
  };
}

export interface GenesisVrfPayloadFields {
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

const vrfTextEncoder = new TextEncoder();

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
  const domain = payload.domain ?? vrfTextEncoder.encode(GENESIS_VRF_DOMAIN_PREFIX);
  if (domain.length !== 16) throw new Error("Genesis VRF domain prefix must be 16 bytes");
  if (payload.auctionPda.length !== 32) throw new Error("Genesis VRF auctionPda must be 32 bytes");
  if (payload.sumTreeRoot.length !== 32) throw new Error("Genesis VRF sumTreeRoot must be 32 bytes");
  if (payload.histogramHash.length !== 32) throw new Error("Genesis VRF histogramHash must be 32 bytes");
  if (payload.commitChainHash.length !== 32) throw new Error("Genesis VRF commitChainHash must be 32 bytes");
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

export function decodeGenesisVrfPayload(bytes: Uint8Array): GenesisVrfPayloadFields {
  if (bytes.byteLength < GENESIS_VRF_PAYLOAD_SIZE) {
    throw new Error(`Invalid GenesisVrfPayload size: ${bytes.byteLength}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, GENESIS_VRF_PAYLOAD_SIZE);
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

export interface DecodedGenesisBidReceipt {
  pubkey?: string;
  bidder: string;
  bidCommitHex: string;
  auctionId: string;
  escrowUsdcMicro: string;
  allocatedLots: string;
  entryPriceMicro: string;
  refundUsdcMicro: string;
  commitSlot: string;
  bidSeq: number;
  bucketIdx: number;
  status: number;
  bump: number;
  phaseFilled: number;
}

export function decodeGenesisBidReceipt(buf: Uint8Array, pubkey?: string): DecodedGenesisBidReceipt {
  if (buf.byteLength < GENESIS_BID_RECEIPT_SIZE) {
    throw new Error(`Invalid GenesisBidReceipt size: ${buf.byteLength}`);
  }
  const v = new DataView(buf.buffer, buf.byteOffset, GENESIS_BID_RECEIPT_SIZE);
  const disc = v.getBigUint64(0x00, true);
  if (disc !== DISC_GENESIS_BID_RECEIPT) {
    throw new Error(`Invalid GenesisBidReceipt discriminator: 0x${disc.toString(16)}`);
  }
  return {
    pubkey,
    bidder: readPubkey(buf, 0x08),
    bidCommitHex: readHex(buf, 0x28, 32),
    auctionId: v.getBigUint64(0x48, true).toString(),
    escrowUsdcMicro: v.getBigUint64(0x50, true).toString(),
    allocatedLots: v.getBigUint64(0x58, true).toString(),
    entryPriceMicro: v.getBigUint64(0x60, true).toString(),
    refundUsdcMicro: v.getBigUint64(0x68, true).toString(),
    commitSlot: v.getBigUint64(0x70, true).toString(),
    bidSeq: v.getUint32(0x78, true),
    bucketIdx: v.getUint8(0x7c),
    status: v.getUint8(0x7d),
    bump: v.getUint8(0x7e),
    phaseFilled: v.getUint8(0x7f),
  };
}
