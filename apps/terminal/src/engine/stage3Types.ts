/**
 * Stage 3 Canonical Contracts (`packages/sdk` <-> `services/indexer-api` <-> `apps/terminal`).
 * Mirrors exact Stage 2 `meridian-clearing` & `meridian-structured` zero-copy POD layouts
 * and REST DTO schemas from `PROJECT.md`.
 *
 * Strictly typed contracts, zero hex color literals.
 */

export const MERIDIAN_CLEARING_PROGRAM_ID_STR = "Merd1anPerpPred1ct1onCLoB111111111111111111";
export const MERIDIAN_STRUCTURED_PROGRAM_ID_STR = "MerdStruc1111111111111111111111111111111111";
export const ED25519_SIG_VERIFY_PROGRAM_ID_STR = "Ed25519SigVerify111111111111111111111111111";

export const MARGIN_ACTIVE_PLEDGE_BIT = 1n << 63n;
/** Default CollateralExt haircut floor for Senior / Structured Notes (`1_000` bps = 10% haircut = 90% LTV). */
export const COLLATERAL_EXT_SENIOR_NOTE_HAIRCUT_BPS = 1_000;
/** Default CollateralExt haircut floor for Junior Tranches (`mTAIL` / `mLP`: `3_500` bps = 35% haircut = 65% LTV). */
export const COLLATERAL_EXT_JUNIOR_TRANCHE_HAIRCUT_BPS = 3_500;
export const COLLATERAL_EXT_DEFAULT_HAIRCUT_BPS = COLLATERAL_EXT_SENIOR_NOTE_HAIRCUT_BPS;

export const TRANCHE_SITG = 0 as const;
export const TRANCHE_MTAIL = 1 as const;
export const TRANCHE_MLP = 2 as const;
export const TRANCHE_MUSD_SENIOR = 3 as const;

export const TRANCHE_FLAG_SENIOR_TBILL_MODE = 1 << 0;
export const TRANCHE_ADMIN_SET_TVL_CAP = 3n;
export const GLOBAL_FLAG_FLOAT_DOLLAR_SCALE = 1 << 7;
export const BAM_FLAG_ENABLED = 1 << 0;
export const BAM_FLAG_PRIORITY_REBATE = 1 << 1;
export const BAM_FLAG_REQUIRE_TIP_FLOOR = 1 << 2;
export const BAM_MAX_MAKER_REBATE_BOOST_BPS = 10;
export const DEFI_COLLATERAL_LTV_MUSD_SENIOR_BPS = 8_500; // 85% NavOracle LTV
export const DEFI_COLLATERAL_LTV_MLP_BPS = 6_000; // 60% NavOracle LTV
export const DEFI_COLLATERAL_LTV_MBASIS_BPS = 8_000; // 80% NavOracle LTV
export const SENIOR_TBILL_EMA_THRESHOLD_BPS = 420;
export const SENIOR_MLP_CREDIT_CAP_BPS = 1_320; // <= 13.2% mLP credit line covenant
export const SENIOR_LOAN_TO_CLOB_CASH_CAP_BPS = 8_500; // <= 85% of mLP instant-cancelable CLOB cash covenant
export const MLP_CLOB_CASH_FLOOR_BPS = SENIOR_LOAN_TO_CLOB_CASH_CAP_BPS; // legacy alias
export const SITG_BASIS_RESERVE_TARGET_BPS = 3_000; // 30% ring-fenced basis reserve ratio

export const TEMPLATE_MBASIS_SOL = 0 as const;
export const TEMPLATE_SOL_AUTOCALLABLE = 1 as const;
export const TEMPLATE_SOL_COVERED_CALL = 2 as const;
export const TEMPLATE_BASIS_TRADE = 3 as const;
export const TEMPLATE_REVERSE_CONVERTIBLE = 4 as const;
export const TEMPLATE_PPN = 5 as const;
export const TEMPLATE_DCI = 6 as const;
export const TEMPLATE_SHARK_FIN = 7 as const;
export const TEMPLATE_LEVERAGED_BOOSTER = 8 as const;
export const TEMPLATE_CLN = 9 as const;
export const TEMPLATE_ETN = 10 as const;
export const TEMPLATE_RANGE_ACCRUAL = 11 as const;
export const TEMPLATE_FIXED_YIELD = 12 as const;
export const TEMPLATE_DELTA_NEUTRAL_YIELD = 13 as const;

export const GENESIS_TARGET_SPOT = 0 as const;
export const GENESIS_TARGET_PERP = 1 as const;
export const GENESIS_TARGET_PREDICTION = 2 as const;
export const GENESIS_TARGET_STRUCTURED_NOTE = 3 as const;
export const GENESIS_VRF_PAYLOAD_SIZE_BYTES = 176 as const;

export const SERIES_STATUS_LABELS: Readonly<Record<StructuredSeriesStatus, string>> = {
  0: "Initializing",
  1: "Active",
  2: "Autocalled Early",
  3: "Knocked In",
  4: "Matured at Par",
  5: "Breaker Unwound",
  6: "Settled",
  7: "Knocked Out",
  8: "Credit Default",
  9: "Emergency Void",
};

export const COLLATERAL_SOURCE_TRANCHE_VAULT_SPL = 1 as const;
export const COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL = 2 as const;

export type Stage3DataSource = "gateway" | "offline-sim";

export type TrancheKind = 0 | 1 | 2 | 3;
export type TrancheKindSlug = "sitg" | "m-tail" | "m-lp" | "musd-senior";
export type StructuredTemplateKind = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13;
export type StructuredSeriesStatus = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export type StructuredGoalCategory = "delta-neutral" | "protected" | "covered" | "pro-custom";
export type GenesisPhase = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export type GenesisTargetKind = 0 | 1 | 2 | 3;

export interface TrancheVaultDto {
  kind: TrancheKind;
  slug: TrancheKindSlug;
  name: string;
  subtitle: string;
  pubkey: string;
  usdcTokenVault: string;
  receiptMint: string;
  realizedEquityMicro: string;
  unrealizedPnlInvMicro: string;
  pendingLossReserveMicro: string;
  lockedExposureMicro: string;
  instantCancelableClobCashMicro: string;
  totalShares: string;
  queuedSharesTotal: string;
  sitgPermanentSeedShares: string;
  sitgBasisReserveMicro: string;
  seniorLoanToMlpMicro: string;
  seniorBasisNotionalMicro: string;
  cumYieldRoutedMicro: string;
  cumLossesAbsorbedMicro: string;
  cumExitHaircutsMicro: string;
  cumEpochSettledMicro: string;
  cumDustSweptShares: string;
  totalTicketsActive: number;
  shareEpoch: number;
  nextTicketId: number;
  navPerShareMicro: string;
  estApyBps: number;
  noticeSec: number;
  epochSec: number;
  maxEpochOutflowBps: number;
  baseExitFeeBps: number;
  utilKinkBps: number;
  maxUtilHaircutBps: number;
  queueKinkBps: number;
  maxQueueHaircutBps: number;
  ivCatalystAddonBps?: number;
  stressAddonBps?: number;
  maxSingleMarketLossBps: number;
  maxClusterLossBps: number;
  globalDdHaltBps: number;
  maxUtilCapBps: number;
  endogenousGroupIvBps: number;
  inStressMode: boolean;
  allowDeposit: boolean;
  utilizationBps: number;
  queueUtilizationBps: number;
  effectiveExitHaircutBps: number;
  sharePriceUsd: number;
  flags?: number;
  isSeniorTbillMode?: boolean;
  queueEscrowAta?: string;
  activeMintEpoch?: number;
  epochRotationPending?: boolean;
  seniorBasisEmaLastTsS?: number;
  seniorBasisEmaAprBps?: number;
  seniorMlpCreditLineBps?: number;
  seniorClobCashRatioBps?: number;
  seniorLoanToClobCashBps?: number;
  mlpClobCashToEquityBps?: number;
  sitgBasisReserveRatioBps?: number;
  depositTvlCapMicro?: string;
  capInvalid?: boolean;
}

export interface WithdrawNoticeTicketDto {
  ticketId: number;
  pubkey: string;
  trancheVault: string;
  trancheKind: TrancheKind;
  owner: string;
  shares: string;
  requestedTsS: number;
  earliestSettleTsS: number;
  shareEpochAtReq: number;
  status: 0 | 1 | 2;
  flags: number;
  appliedHaircutBps: number;
  estPayoutMicro: string;
}

export interface MarketRiskLedgerDto {
  marketId: number;
  pubkey: string;
  symbol: string;
  clusterId: number;
  marketTier: 0 | 1 | 2;
  dEffMicro: string;
  aggBadDebt10mMicro: string;
  sitgLoss24hMicro: string;
  mTailLoss24hMicro: string;
  mLpLoss24hMicro: string;
  feeResLoss24hMicro: string;
  adlExtinguishedTotalMicro: string;
  gradNetBurnedFeesMicro: string;
  gradActiveBondMicro: string;
  inAnomalyCooldown: boolean;
  anomalyCooldownUntilTsS: number;
  seniorExemptConfirmed: boolean;
}

export interface CorrelationClusterDto {
  clusterId: number;
  pubkey: string;
  name: string;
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
  frozen: boolean;
  anomalyHalt: boolean;
}

export interface TranchesSnapshotResponse {
  vaults: TrancheVaultDto[];
  tickets: WithdrawNoticeTicketDto[];
  clusters: CorrelationClusterDto[];
  riskLedgers: MarketRiskLedgerDto[];
  tsMs: number;
  source: Stage3DataSource;
}

export interface StructuredLegDto {
  index: number;
  marketId: number;
  legKind: 0 | 1 | 2 | 3 | 4;
  legKindLabel: "SPOT" | "PERP" | "OPTION" | "DIGITAL_SIMPLEX" | "FIXED_YIELD";
  flags: number;
  isPut: boolean;
  isBarrierDi: boolean;
  isAboveDig: boolean;
  isJitoSol: boolean;
  extinguished: boolean;
  isKnockOut?: boolean;
  isDcrCredit?: boolean;
  isEquationOrFundSwap?: boolean;
  baseSpreadBps: number;
  advSelBps: number;
  qtyPerShareE6: string;
  strikeMicro: string;
  tauDaysE4: number;
  extHedgeFloorBps: number;
  survivalWeightBps: number;
  label: string;
  q64FairUsdMicro: string;
}

export interface OptionSeriesTelemetryDto {
  pubkey: string;
  seriesId: number;
  optionStyle: 0 | 1 | 2;
  isCall: boolean;
  status: 0 | 1 | 2 | 3;
  strikeMicro: string;
  barrierMicro: string;
  spotRefMicro: string;
  markIvBps: number;
  impliedSkewBps: number;
  callMarkMicro: string;
  putMarkMicro: string;
  digitalCallMarkMicro: string;
  barrierDiPutMarkMicro: string;
  deltaQ64: string;
  gammaQ64: string;
  vegaQ64: string;
  thetaQ64: string;
  sviA: number;
  sviB: number;
  sviRho: number;
  sviM: number;
  sviSigma: number;
}

export interface OpAmmPoolDto {
  pubkey: string;
  poolId: number;
  riskGroupId: number;
  isPaused: boolean;
  minDigitalCliffTauMin: number;
  eMlpMicro: string;
  sviA: number;
  sviB: number;
  sviRho: number;
  sviM: number;
  sviSigma: number;
  g0DeltaUsd: number;
  g0GammaUsd: number;
  g0VegaUsd: number;
  g0FundingUsd: number;
  g0JumpUsd: number;
  sigmaSpotBps: number;
  sigmaVolBps: number;
  sigmaFundingBps: number;
  lambdaDeltaBps: number;
  lambdaGammaBps: number;
  lambdaVegaBps: number;
  lambdaFundingBps: number;
  lambdaJumpBps: number;
  kappaTailBps: number;
  kappaPinE5: number;
  kappaCliffBaseBps: number;
  lockupFactorBps: number;
  totalNotionalUnderwrittenMicro: string;
  totalSpreadEarnedMicro: string;
  totalUserDiscountMicro: string;
  lastSpotMicro: string;
  lastUpdateTsS: number;
  rfqReplayNonceEpoch: string;
  maxPoolTvlCapMicro?: string;
  activeUnderwrittenPrincipalMicro?: string;
  capInvalid?: boolean;
}

export interface BamAceConfigDto {
  enabled: boolean;
  tierFlags: number;
  makerRebateBoostBps: number;
  minTipLamportsK: number;
}

export interface DefiNavFeedEntryDto {
  symbol: string;
  mint: string;
  sourceState: string;
  sourceKind: "tranche-vault" | "structured-series";
  navPerShareMicro: string;
  maxLtvBps: number;
  protocols: readonly ("Jupiter" | "Kamino" | "Marginfi")[];
  classicSpl: boolean;
  stale: boolean;
  updatedTsS: number;
}

export interface WatcherReadinessDto {
  active: boolean;
  online: boolean;
  healthy: boolean;
  actionRequiredCount: number;
  monitoredAuctions: number;
  pendingChallenges: number;
  slashedBondsCount: number;
  bountyShareBps: number;
  lastCheckTsS: number;
  pendingEpochRotationCount?: number;
  staleWithdrawTicketCount?: number;
  observationDueCount?: number;
  offlineTeeTimeoutCandidateCount?: number;
  abortedPolSweepCandidateCount?: number;
}

export interface Phase2EndpointsStatusDto {
  protocolConfigOk: boolean;
  defiNavFeedsOk: boolean;
  watcherStatusOk: boolean;
}

export interface ProtocolPhase2StatusDto {
  dollarFloatScaleEnabled: boolean;
  floatCeilingUsd: string;
  bamAce: BamAceConfigDto;
  defiNavFeeds: DefiNavFeedEntryDto[];
  watcher: WatcherReadinessDto;
  endpoints: Phase2EndpointsStatusDto;
  tsMs: number;
  source: Stage3DataSource;
}

export interface StructuredSeriesDto {
  seriesId: number;
  slug: string;
  pubkey: string;
  creator: string;
  receiptMint: string;
  marginAccount: string;
  usdcVault: string;
  templateKind: StructuredTemplateKind;
  seriesType: 0 | 1;
  status: StructuredSeriesStatus;
  statusLabel: string;
  title: string;
  institutionalName: string;
  subtitle: string;
  goalCategory: StructuredGoalCategory;
  phaseTag?: "phase-0" | "phase-1";
  navPerShareMicro: string;
  totalSharesMinted: string;
  totalPrincipalUsdcMicro: string;
  reserveBufferUsdcMicro: string;
  unvestedDiscountPoolMicro: string;
  cliffVestEndTsS: number;
  expiryTsS: number;
  nextObsTsS: number;
  obsIndex: number;
  obsCount: number;
  obsDeferStartTsS: number;
  lastFundingCheckTsS: number;
  negFundingStreak8h: number;
  circuitBreakerTripped: boolean;
  knockInTriggered: boolean;
  knockOutTriggered?: boolean;
  dcrTriggered?: boolean;
  strikePriceMicro: string;
  barrierKiMicro: string;
  knockOutBarrierMicro?: string;
  autocallBarrierMicro?: string;
  couponBps: number;
  earlyExitFeeBps: number;
  seriesPoolBound?: boolean;
  seriesPoolCapTracked?: boolean;
  boundPoolId?: number;
  bindingActivePrincipalMicro?: string;
  noticePeriodSec: number;
  pythLazerFeedId: number;
  riskGroupId: number;
  settledSpotMicro: string;
  settledPayoutPerShareMicro: string;
  accruedSpreadUsdcMicro: string;
  legs: StructuredLegDto[];
  optionSeries: OptionSeriesTelemetryDto | null;
  spotRefMicro: string;
  apyMinBps: number;
  apyMaxBps: number;
  legByLegBps: number;
  bundledOpAmmBps: number;
  deltaCancelPct: number;
  solscanSeriesUrl: string;
}

export interface NoteReceiptDto {
  pubkey: string;
  seriesPubkey: string;
  seriesId: number;
  owner: string;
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
  execSource: 0 | 1;
  flags: number;
  boundPoolFlags?: number;
  boundPoolId?: number;
}

export interface StructuredSnapshotResponse {
  pools: OpAmmPoolDto[];
  series: StructuredSeriesDto[];
  receipts: NoteReceiptDto[];
  tsMs: number;
  source: Stage3DataSource;
}

export interface RfqQuoteRequest {
  seriesId?: number | string;
  seriesPubkey: string;
  poolId?: number;
  side: 0 | 1;
  shares: string;
  takerPubkey?: string;
}

export interface RfqEd25519VerifyIxDto {
  programId: string;
  keys: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
  dataBase64: string;
}

export interface RfqQuoteResponse {
  makerPubkey: string;
  seriesPubkey: string;
  poolId?: number;
  side: 0 | 1;
  shares: string;
  quoteSpreadMicro: string;
  opAmmSpreadMicro: string;
  legByLegSpreadMicro: string;
  winningSpreadMicro: string;
  savingsMicro: string;
  savingsPct: number;
  winningSource: "MAKER_RFQ" | "OP_AMM";
  expiryTsS: number;
  nonce: string;
  messageHex: string;
  signatureHex: string;
  ed25519VerifyIx: RfqEd25519VerifyIxDto;
  expiresAtMs: number;
  source: Stage3DataSource;
}

export interface GraduationGatesDto {
  feeReserveMet: boolean;
  feeReserveMicro: string;
  activeDepthHours: number;
  requiredDepthHours: number;
  uniqueTraders: number;
  requiredUniqueTraders: number;
  creatorBondDays: number;
  requiredBondDays: number;
  backstopCapMicro: string;
}

export interface FairGenesisAuctionDto {
  auctionId: number;
  pubkey: string;
  slug: string;
  title: string;
  symbol: string;
  targetKind: GenesisTargetKind;
  targetKindLabel: "Spot" | "Perp" | "Prediction" | "Structured Note";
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
  p1ClearedLots: string;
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
  startSlot: number;
  wMinSlot: number;
  wMaxSlot: number;
  p1CloseSlot: number;
  challengeEndSlot: number;
  p2EndSlot: number;
  vestEndSlot: number;
  p2RevealEndSlot: number;
  minSlotDelay: number;
  currentSlot: number;
  rootTotalEscrowMicro: string;
  bidCount: number;
  rootBidCount: number;
  revealedCount: number;
  cancelledCount: number;
  unrevealedCommittedCount: number;
  p1FeeBps: number;
  p2FeeBps: number;
  skimTier1Bps: number;
  skimTier2Bps: number;
  phase: GenesisPhase;
  currentP2Epoch: number;
  teeSlashed: boolean;
  p1QuorumMet: boolean;
  epochClearingPrices: string[];
  epochAllocatedLots: string[];
  epochRaisedUsdc: string[];
  p2EpochDemandUsdc: string[];
  bucketTickPricesMicro: string[];
  priceHistogramUsdc?: string[];
  p1EndBidSeq?: number;
  p1RevealEndSlot?: number;
  p2ClearingLocked?: boolean;
  p2RevealedPendingSettle?: number;
  polReserveLots?: string;
  treasuryUsdcMicro?: string;
  belowFloorEscrowMicro?: string;
  vrfPayloadSizeBytes?: number;
  graduationGates: GraduationGatesDto;
}

export interface GenesisBidReceiptDto {
  pubkey: string;
  auctionId: number;
  bidder: string;
  bidCommitHex: string;
  escrowUsdcMicro: string;
  allocatedLots: string;
  entryPriceMicro: string;
  maxPriceMicro?: string;
  refundUsdcMicro: string;
  commitSlot: number;
  bidSeq: number;
  bucketIdx: number;
  status: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  phaseFilled: 0 | 1 | 2 | 3;
  currentPriceMicro: string;
}

export type Stage3GenesisReceiptDto = GenesisBidReceiptDto;

export interface GenesisSnapshotResponse {
  auctions: FairGenesisAuctionDto[];
  receipts: GenesisBidReceiptDto[];
  tsMs: number;
  source: Stage3DataSource;
}

export interface CollateralExtPledgeItem {
  id: string;
  sourceKind: 1 | 2;
  sourceLabel: "TrancheVault SPL" | "StructuredNote SPL";
  receiptMint: string;
  sourceStatePubkey: string;
  symbol: string;
  title: string;
  balanceRaw: string;
  pledgedRaw: string;
  decimals: number;
  navPerUnitMicro: string;
  haircutBps: number;
  pledgedValueMicro: string;
  maxValueMicro: string;
}

export interface Stage3WalletSigner {
  publicKey: { toBase58(): string; toBytes(): Uint8Array };
  signMessage?: (message: Uint8Array) => Promise<Uint8Array | { signature: Uint8Array }>;
  signTransaction?: (
    tx: import("@solana/web3.js").VersionedTransaction
  ) => Promise<import("@solana/web3.js").VersionedTransaction>;
  signAllTransactions?: (
    txs: import("@solana/web3.js").VersionedTransaction[]
  ) => Promise<import("@solana/web3.js").VersionedTransaction[]>;
}

export type Stage3ActionKind =
  | "mintStructuredNote"
  | "requestNoteExitNotice"
  | "redeemStructuredNote"
  | "observeAutocallOrBreaker"
  | "pledgeCollateralExt"
  | "unpledgeCollateralExt"
  | "depositTrancheVault"
  | "requestTrancheWithdraw"
  | "executeTrancheWithdraw"
  | "rotateTrancheEpochMint"
  | "commitGenesisBid"
  | "cancelGenesisBid"
  | "revealGenesisBid"
  | "challengeTeeSettlement"
  | "disposeUnrevealedGenesisBids"
  | "abortRefundGenesisBid"
  | "earlySellGenesis"
  | "claimVestedGenesis"
  | "claimTeeBond";

export interface Stage3GenesisBidPairInput {
  bidSeq: number;
  bidderPubkey: string;
  maxPriceMicro?: string;
  saltHex?: string;
}

export interface Stage3ActionRequest {
  kind: Stage3ActionKind;
  ownerPubkey?: string;
  subaccountId?: number;
  seriesId?: number;
  poolId?: number;
  trancheKind?: TrancheKind;
  subOp?: 2 | 3 | 6;
  shareEpoch?: number;
  ticketId?: number;
  ticketOwner?: string;
  auctionId?: number;
  bidSeq?: number;
  bidderPubkey?: string;
  bidPairs?: readonly Stage3GenesisBidPairInput[];
  saltHex?: string;
  claimedBucketIdx?: number;
  claimedEscrowMicro?: string;
  leafIndex?: number;
  challengeMode?: 0 | 1 | 2 | 3;
  sourceKind?: 1 | 2;
  receiptMint?: string;
  sourceStatePubkey?: string;
  amountRaw?: string;
  minUsdcOutMicro?: string;
  maxTotalDebitMicro?: string;
  maxPriceMicro?: string;
  instantExit?: boolean;
  useRfq?: boolean;
  rfqQuote?: RfqQuoteResponse | null;
  actionCode?: 0 | 1 | 2 | 3 | 4;
  fundingAprBps?: number;
  finalizeEpoch?: 0 | 1 | 2 | 3 | 4 | 5 | 0xfe | 0xff;
}

export interface Stage3ActionResult {
  ok: boolean;
  opcodeHex: string;
  signature: string;
  slot: number;
  cuEstimate: number;
  driftMicro: string;
  source: Stage3DataSource;
  summary: string;
  errorMsg?: string;
}
