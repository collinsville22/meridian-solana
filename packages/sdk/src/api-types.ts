/**
 * Shared Wire DTOs & REST/WebSocket Contracts across `@meridian/sdk`,
 * `services/indexer-api`, `services/keeper-mesh`, `services/mm-bot`, and `apps/terminal`.
 */

export type WsChannelTopic =
  | `book:${number}`
  | `cone:${number}`
  | `trades:${number}`
  | "oracle:lazer"
  | "markets"
  | "activity"
  | "tranches"
  | `dcr:${number}`
  | `margin:${string}`
  | `structured:${string}`
  | `genesis:${string}`
  | `rfq:${string}`;

export type ActivitySignerRole = "user" | "keeper" | "mm" | "tee" | "admin" | "warmup";

export interface ActivityEventDto {
  seq: number;
  tsMs: number;
  slot: number;
  marketId: number;
  marketSymbol: string;
  opcodeHex: string;
  actionName: string;
  signerRole: ActivitySignerRole;
  summary: string;
  cuEstimate: number;
  driftMicroUsdc: string;
}

export type CandleSource = "pyth-benchmarks" | "meridian-svm" | "simulated-offline";

export interface GatewayCandleDto {
  tsMs: number;
  slot: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeLots: number;
  source?: CandleSource;
}

export type OracleSourceKind = "pyth-hermes" | "pyth-benchmarks" | "gbm-offline" | "svm-local";

export type JitoSolApySource = "onchain-accrual" | "fixture-no-accrual" | "warming";

export interface WsClientMessage {
  op: "subscribe" | "unsubscribe" | "ping";
  topics?: WsChannelTopic[];
  ts?: number;
}

export interface HybridBookLevelDto {
  priceBps: number;
  clobDirectLots: string;
  clobSyntheticNoLots: string;
  oraclePeggedLots: string;
  pmAmmCurveLots: string;
  cumulativeTotalLots: string;
}

export interface UnifiedBookSnapshotFrame {
  topic: `book:${number}`;
  type: "snapshot" | "delta";
  slot: number;
  seqNo: string;
  marketId: number;
  instrumentKind: 0 | 1 | 2;
  markPriceQ64: string;
  indexPriceQ64: string;
  ammScoreZQ64: string;
  ammLEffQ64: string;
  ammDynamicFeeBps: number;
  dEffMicroUsdc: string;
  openInterestLots: string;
  vaultConservationOk: boolean;
  tickSizeMicroUsdc?: number;
  oraclePegCount?: number;
  /** Invention #3A: Monotonic TEE-VRF batch sequence counter (`SlabHeader._reserved[4]`) */
  vrfBatchSeq?: string;
  /** Invention #3A: Number of resting `ORDER_FLAG_RPI` quotes currently on this slab */
  rpiOrderCount?: number;
  /** Enriched live Super-Weapon & funding/session telemetry on WS `book:<id>` frames */
  orPmAmm?: GatewayOrPmAmmDto;
  anomalyCooldown?: GatewayAnomalyCooldownDto;
  simplex?: GatewaySimplexDto;
  microSlab?: GatewayMicroSlabDto;
  fundingRate?: GatewayFundingRateDto;
  printJitoYield?: GatewayPrintJitoYieldDto;
  fundingRateHourlyBps?: number | null;
  premiumBps?: number;
  sessionOpenMarkMicro?: string;
  sessionChangeBps?: number | null;
  sessionStartTsMs?: number;
  liveSeamTsMs?: number;
  liveSeamSlot?: number;
  rpiCashbackPoolMicroUsdc?: string;
  bids: HybridBookLevelDto[];
  asks: HybridBookLevelDto[];
  topBidMakerMargins: string[];
  topAskMakerMargins: string[];
}

export interface ProbabilityConePointDto {
  tsS: number;
  medianBps: number;
  upper1SigmaBps: number;
  lower1SigmaBps: number;
  upper2SigmaBps: number;
  lower2SigmaBps: number;
  projectedLEffRatioBps: number;
}

export interface ProbabilityConeFrame {
  topic: `cone:${number}`;
  slot: number;
  marketId: number;
  expiryTsS: number;
  tauEffSec: number;
  currentProbBps: number;
  ammAskEffBps: number;
  ammBidEffBps: number;
  bledMergedUsdcMicro: string;
  points: ProbabilityConePointDto[];
}

export interface SpanGroupTelemetryDto {
  riskGroupId: number;
  spotPriceQ64: string;
  worstNodeLabel: string;
  scenarioPnlNodesMicro: string[];
  scenarioNodeSpotsMicro?: string[];
  oiMultiplierInitBps: number;
  oiMultiplierMaintBps: number;
  groupLossMaintMicro: string;
}

export interface SpanTelemetryDto {
  marginPubkey: string;
  owner: string;
  slot: number;
  weightedCollateralInitMicro: string;
  weightedCollateralMaintMicro: string;
  jitosolApyBps: number | null;
  jitosolApySource?: JitoSolApySource;
  unrealizedPnlMicro: string;
  totalInitReqMicro: string;
  totalMaintReqMicro: string;
  healthInitQ64: string;
  healthMaintQ64: string;
  groups: SpanGroupTelemetryDto[];
}

export interface TradeFillDto {
  slot: number;
  tsMs: number;
  marketId: number;
  side: "buy" | "sell";
  outcome: "PERP" | "YES" | "NO";
  matchKind: "DIRECT_YES" | "DIRECT_NO" | "MINT" | "MERGE" | "PM_AMM" | "TAIL_LIQ" | "PERP";
  priceBps: number;
  priceMicro: string;
  lots: string;
  maker?: string;
  taker?: string;
  isRpi?: boolean;
}

export interface GatewayTxInstructionDto {
  programId: string;
  accounts: Array<{
    pubkey: string;
    isSigner: boolean;
    isWritable: boolean;
  }>;
  /** Hex or base64 encoded raw instruction bytes */
  dataHex?: string;
  dataBase64?: string;
}

export interface GatewayTxSignatureDto {
  pubkey: string;
  signatureHex: string;
  signature?: string;
}

export type GatewayTxSignerInput =
  | string
  | {
      pubkey: string;
      signature?: string;
      signatureHex?: string;
    };

export interface GatewayTxRequest {
  instructions: GatewayTxInstructionDto[];
  signers?: GatewayTxSignerInput[];
  signatures?: GatewayTxSignatureDto[];
  aceOrdered?: boolean;
  nonce?: string;
  /** Local Rust-FFI arena mode ONLY: server-side signing for `demoTrader` without exposing secrets to browsers. */
  demoSignAs?: "demoTrader";
}

export interface GatewayTxResponse {
  ok: boolean;
  slot: number;
  signature: string;
  computeUnits?: number;
  conservationDriftMicro?: string;
  errorCode?: number;
  errorName?: string;
  errorMessage?: string;
  logs?: string[];
}

export interface SimulateTxRequest {
  instructions?: GatewayTxRequest["instructions"];
  marginPubkey?: string;
  owner?: string;
  subaccountId?: number;
  spotShockBpsByGroup?: Record<string, number>;
  demoSignAs?: "demoTrader";
  nowTsS?: number;
}

export interface SimulateTxResponse {
  ok: boolean;
  errorCode: number;
  errorMessage?: string;
  slot: string;
  marginPubkey: string;
  preSpan: SpanTelemetryDto | null;
  postSpan: SpanTelemetryDto | null;
  postMargin: GatewayMarginResponse | null;
}

export interface GatewayHealthResponse {
  ok: boolean;
  slot: number;
  rssBytes: number;
  rssMb: number;
  activeMarkets: number;
  conservationDriftMicro: string;
  vaultConservationOk: boolean;
  uptimeSec: number;
}

export interface GatewayOrPmAmmDto {
  enabled: boolean;
  asymFeeEnabled: boolean;
  rvEwmaEnabled: boolean;
  orFlags: number;
  zOffsetQ64: string;
  sigmaBps: number;
  rebalFeeBps: number;
  skewSlopeBps: number;
  rvLastSpotMicro: string;
  rvLastTsS: number;
}

export interface GatewayAnomalyCooldownDto {
  anchorPxMicro: string;
  anchorAgeS: number;
  cooldownRemS: number;
  liveCooldownRemS: number;
}

export interface GatewayEquationDto {
  eqOp: number;
  feedBId: number;
  linkedEventMktId: number;
  spreadBiasUsd: number;
  scaleExp: number;
  formula?: string;
}

export type EquationOpKind = 1 | 2 | 3 | 4 | 5;

export interface EquationTelemetryDto {
  eqOp: EquationOpKind;
  feedBId: number;
  linkedEventMktId: number;
  spreadBiasUsd: number;
  scaleExp: number;
  formula?: string;
}

export interface GatewaySimplexDto {
  groupId: number;
  nOutcomes: number;
  outcomeIdx: number;
  anchorMktId: number;
  flags: number;
  resolvedNoMask: number;
  winnerIdx: number;
  netCompleteSetsLots: string;
  /** V6.2: Bitmask of initialized Simplex legs (`_reserved[31]` bits `0..8`) */
  initMask?: number;
  /** V6.2: Locked canonical Pyth expiry print `S*` in micro-USDC (`_reserved[34]`) */
  settledSpotMicro?: string;
  /** V6.2: True when `SIMPLEX_FLAG_EMERGENCY_VOID (0x04)` is set */
  emergencyVoid?: boolean;
  /** V6.2: Exclusive upper strike `K_hi` in micro-USDC (`_reserved[32]`) for `COMPARE_IN_RANGE` */
  upperStrikeMicroUsdc?: string;
}

/** Gate 5 `#7` + V6.2: Permissionless Isolated Micro-Slab telemetry (`MarketState._pad_dcr` + `SlabHeader[5..=11, 15]`) */
export interface GatewayMicroSlabDto {
  isolated: boolean;
  graduated: boolean;
  windDown: boolean;
  flags: number;
  modeFlags: number;
  creatorMarginKeyPrefix: string;
  bondMicroUsdc: string;
  creatorFeeAccruedMicro: string;
  cumRealFeesMicro: string;
  isoPoolMicro: string;
  uncoveredLossMicro: string;
  gradLastCkptTsS: number;
  minDepthKusd: number;
  gradCkptCount: number;
  gradMinCkpts: number;
  gradMinRealFeesMicro: string;
  /** V6.2: Immutable creation unix timestamp in seconds (`SlabHeader._reserved[15]`) */
  microCreatedTsS?: number;
  /** V6.2: True when `MICRO_FLAG_EMERGENCY_VOIDED (0x20)` is set */
  emergencyVoided?: boolean;
}

/** Gate 5 `#6B`: Manipulation-proof `Boros-Native` Funding-Rate Perp telemetry (`eqOp === 5` + `SlabHeader[12..=14]`) */
export interface GatewayFundingRateDto {
  sourceMarketId: number;
  parUsd: number;
  parMicroUsdc: string;
  unit100PctMicroUsdc: string;
  scaleExp: number;
  emaQ64: string;
  emaAprBps: number;
  impliedAprBps: number;
  dGateMicroUsdc: string;
  lastTsS: number;
  initialized: boolean;
  sampleCount: number;
}

/** Gate 5 + V2 P0-1: Zero-byte `Print-Jito` resting-order collateral yield readout (honest on-chain accrual only, zero hardcoded 850 estimate) */
export interface GatewayPrintJitoYieldDto {
  jitosolExchangeRateQ64: string;
  jitosolExchangeRateBps: number;
  jitosolApyBps: number | null;
  jitosolApySource: JitoSolApySource;
  observationCount: number;
  /** Legacy numeric mirror (`jitosolApyBps ?? 0` — never a fabricated estimate). */
  jitosolStakingApyBps: number;
  baseMakerRebateBps: number;
  effectiveRestingYieldApyBps: number;
}

export type PrintJitoYieldDto = GatewayPrintJitoYieldDto;

export interface GatewayMarketDto {
  marketId: number;
  pubkey: string;
  slabPubkey: string;
  usdcVaultPubkey: string;
  symbol: string;
  title: string;
  resolutionSummary?: string;
  instrumentKind: 0 | 1 | 2;
  riskGroupId: number;
  marketStatus: number;
  resolutionKind: number;
  markPriceQ64: string;
  indexPriceQ64: string;
  parametricStrikeQ64: string;
  expiryTsS: number;
  ammScoreZQ64: string;
  ammLEffQ64: string;
  ammL0Q64: string;
  ammDynamicFeeBps: number;
  dEffMicroUsdc: string;
  openInterestLots: string;
  vaultConservationOk: boolean;
  totalVaultUsdcMicro: string;
  comparisonOp?: number;
  tickSizeMicroUsdc?: number;
  impliedVolBps?: number;
  isContingentPerp?: boolean;
  contingentEventMarketId?: number;
  contingentTriggerOutcome?: number;
  contingentTargetPerpMarketId?: number;
  /** Gate 3.8 Choice-1 Super-Weapon telemetry fields */
  orPmAmm?: GatewayOrPmAmmDto;
  cashbackPoolMicroUsdc?: string;
  anomalyCooldown?: GatewayAnomalyCooldownDto;
  equation?: GatewayEquationDto;
  simplex?: GatewaySimplexDto;
  /** Gate 5 Super-Weapon telemetry fields (`#6B`, `#7`, `Print-Jito`) */
  microSlab?: GatewayMicroSlabDto;
  fundingRate?: GatewayFundingRateDto;
  printJitoYield?: GatewayPrintJitoYieldDto;
  /** Honest Core Perp hourly funding rate derived from `cum_funding_long_q64` deltas (`null` until >=2 observations with `dtS > 0`). */
  fundingRateHourlyBps?: number | null;
  /** Mark-vs-Index basis in bps (for Depth-2 Inspector only, never mislabeled as Funding). */
  premiumBps?: number;
  /** First observed non-zero live mark price in micro-USDC since server session boot. */
  sessionOpenMarkMicro?: string;
  /** Honest bps change since `sessionOpenMarkMicro` (`null` if unchanged or uninitialized). */
  sessionChangeBps?: number | null;
  /** Unix epoch milliseconds when live session tracking started for this market. */
  sessionStartTsMs?: number;
  /** V2 Data Richness fields */
  change24hBps?: number | null;
  sessionVolumeMicroUsdc?: string;
  sparkline?: number[];
  oracleSource?: OracleSourceKind;
  oracleConfBps?: number;
  linkedMarketId?: number | null;
  lpFeeApyBps?: number | null;
  rawMarketBase64?: string;
  /** V6.2 Permissionless Market Metadata & Telemetry fields */
  slug?: string;
  category?: string;
  isCommunity?: boolean;
  creatorPubkey?: string;
  clusterHeading?: string;
  outcomeLabel?: string;
  upperStrikeMicroUsdc?: string;
  simplexInitMask?: number;
  simplexSettledSpotMicro?: string;
  microCreatedTsS?: number;
  emergencyVoided?: boolean;
  pythLazerFeedId?: number;
  lastLazerTsUs?: string;
  /** V7.4 Market Image Metadata (strictly optional — omit when absent to preserve SHA-256 hash) */
  imageUrl?: string;
  imageSha256?: string;
  imageAttribution?: string;
}

export interface CommunityResolutionSpecV1 {
  version: "ResolutionSpecV1" | "ResolutionSpecV2";
  marketId: number;
  symbol: string;
  question: string;
  sourceUrl: string;
  /** V7.6 Verdict multi-source list (2+ independent authoritative HTTPS sources). */
  sources?: string[];
  selector: string;
  cutoffTsS: number;
  /** V7.6 Exact ISO-8601 UTC cutoff timestamp (e.g. "2026-06-01T23:59:00Z"). */
  cutoffUtcIso?: string;
  comparisonOp: string;
  thresholdBpsOrValue: string;
  /** V7.6 Explicit YES / Winner resolution predicate. */
  yesCriteria?: string;
  /** V7.6 Explicit NO resolution predicate. */
  noCriteria?: string;
  /** V7.6 First-class TOO_EARLY handling rule (defer round; never fabricate NO). */
  tooEarlyRule?: string;
  /** V7.6 First-class AMBIGUOUS handling rule (escalate to Human Council 0x23). */
  ambiguousRule?: string;
  voidCondition: string;
  quorumRule: string;
  /** V7.6 Verdict pinned SHA-256 of canonical rules text (`rules_hash`). */
  rulesHashHex?: string;
  /** V7.6 Verdict pinned SHA-256 of resolver system prompt (`prompt_template_hash`). */
  promptTemplateHashHex?: string;
  /** V7.6 Active resolution oracle panel identifier. */
  resolverPanel?: "verdict-tdx-nras-v1" | "switchboard-tee-v1" | "pyth-lazer-v1";
  /** V7.6 Cluster topology tag distinguishing Categorical Multi-Choice from Price Range Simplex. */
  clusterType?: "binary" | "categorical_simplex" | "range_simplex";
  /** V7.6 Zero-based candidate index inside a Categorical Simplex cluster (0..7). */
  candidateIndex?: number;
  /** V7.6 Total mutually exclusive candidates inside a Categorical Simplex cluster (2..8). */
  candidateCount?: number;
  /** V7.6 Named candidate/outcome label (e.g. "Real Madrid"). */
  candidateLabel?: string;
  /** V7.6 Complete ordered list of all mutually exclusive candidates committed into every leg's hash. */
  allCandidates?: string[];
}

/**
 * Canonical off-chain metadata record committed on-chain via
 * `MarketState.resolution_spec_hash = sha256(canonicalJson(metadata))`.
 */
export interface CommunityMarketMetadataV1 {
  version: "MeridianMarketMetaV1";
  marketId: number;
  marketPubkey: string;
  symbol: string;
  title: string;
  question?: string;
  slug: string;
  category: string;
  resolutionSummary?: string;
  resolutionSpec?: CommunityResolutionSpecV1;
  outcomeLabel?: string;
  clusterHeading?: string;
  imageUrl?: string;
  imageSha256?: string;
  imageAttribution?: string;
  creatorPubkey: string;
  createdAtTsS: number;
}

export type MarketMediaMimeType = "image/webp" | "image/png" | "image/jpeg";

export interface UploadMarketMediaResponse {
  ok: boolean;
  sha256: string;
  url: string;
  mimeType: MarketMediaMimeType;
  bytes: number;
  deduplicated: boolean;
  error?: string;
}

export interface WikimediaMediaSearchItem {
  title: string;
  thumbUrl: string;
  width: number;
  height: number;
  mimeType: MarketMediaMimeType;
  license: string;
  attribution: string;
  descriptionUrl?: string;
}

export interface WikimediaMediaSearchResponse {
  ok: boolean;
  query: string;
  items: WikimediaMediaSearchItem[];
  cached?: boolean;
  error?: string;
}

export interface ImportWikimediaMediaRequest {
  url: string;
  attribution?: string;
}

export interface ImportWikimediaMediaResponse {
  ok: boolean;
  sha256: string;
  url: string;
  mimeType: MarketMediaMimeType;
  bytes: number;
  deduplicated: boolean;
  attribution?: string;
  error?: string;
}

export interface RegisterMarketMetadataRequest {
  metadata: CommunityMarketMetadataV1;
  /** Optional Ed25519 signature over `MERIDIAN_META_V1|<marketId>|<sha256Hex>` (required ONLY when on-chain `resolution_spec_hash == 0x00..00`). */
  signatureHex?: string;
  creatorSubaccountId?: number;
}

export interface RegisterMarketMetadataResponse {
  ok: boolean;
  marketId: number;
  slug: string;
  sha256Hex: string;
  hashVerifiedOnChain: boolean;
  error?: string;
}

export interface NextMarketIdResponse {
  ok: boolean;
  startMarketId: number;
  count: number;
  marketIds: number[];
  /** For Simplex clusters (`count >= 2`), `simplexGroupId === startMarketId` (`#214 #5`). */
  simplexGroupId: number;
}

export type MarketSummaryDto = GatewayMarketDto;
export type MarketSummaryExtendedDto = GatewayMarketDto;

export interface GatewayRestingOrderDto {
  slotIdx: number;
  priceTick: number;
  qtyLots: string;
  clientOrderId: string;
  ownerMarginPrefix: string;
  makerMarginPubkey?: string;
  flags: number;
  pegOrTtl?: number;
  isBid: boolean;
  isSyntheticNo: boolean;
  isOraclePegged: boolean;
  isRpi?: boolean;
}

export interface GatewayMarketBookResponse {
  market: GatewayMarketDto;
  book: UnifiedBookSnapshotFrame;
  cone?: ProbabilityConeFrame;
  recentTrades?: TradeFillDto[];
  candles?: GatewayCandleDto[];
  liveSeamTsMs?: number;
  liveSeamSlot?: number;
  rpiCashbackPoolMicroUsdc?: string;
  restingOrders?: GatewayRestingOrderDto[];
  rawMarketBase64?: string;
  rawSlabBase64?: string;
}

export interface GatewayDemoAccountsResponse {
  programId: string;
  globalConfigPubkey: string;
  backstopMlpVault: string;
  juniorTailVault: string;
  jitoStakePool: string;
  pythLazerStorage: string;
  lazerSignerPubkey: string;
  teeEnclavePubkeys: string[];
  adminPubkey: string;
  demoTraderPubkey: string;
  demoMarginPubkey: string;
  mmMakerPubkey: string;
  mmMarginPubkey: string;
  usdcMint?: string;
  jitosolMint?: string;
  insuranceVault?: string;
  solVault?: string;
  jitosolVault?: string;
  isDollarFloatScale?: boolean;
  floatScaleCapUsd?: number;
  bamAceConfig?: BamAceConfigDto;
}

export interface BamAceConfigDto {
  enabled: boolean;
  tierFlags: number;
  makerRebateBoostBps: number;
  minTipLamportsK: number;
}

export interface GatewayFaucetRequest {
  owner: string;
  usdcAmountMicro?: string;
  solLamports?: string;
  jitosolAmountLamports?: string;
}

export interface GatewayFaucetResponse {
  ok: boolean;
  owner: string;
  usdcMint: string;
  jitosolMint: string;
  insuranceVault: string;
  solVault: string;
  jitosolVault: string;
  userUsdcAccount: string;
  userJitosolAccount: string;
  usdcAmountMicro: string;
  solLamports: string;
  jitosolAmountLamports: string;
}

export interface GatewayMakerResolveResponse {
  marketId: number;
  side: "buy" | "sell";
  makerMarginPubkeys: string[];
}

export interface GatewayPerpPositionDto {
  slotIndex?: number;
  marketId: number;
  riskGroupId?: number;
  baseLots: string;
  quoteEntryMicroUsdc?: string;
  entryMarkQ64?: string;
  cachedMarkPriceQ64?: string;
  lockedBidLots?: string;
  lockedAskLots?: string;
  realizedPnlMicro?: string;
  isContingentSlot?: boolean;
  isAnomalyProfitSlot?: boolean;
  oiMultInitBps?: number;
  oiMultMaintBps?: number;
}

export interface GatewayOutcomePositionDto {
  slotIndex?: number;
  marketId: number;
  riskGroupId?: number;
  yesLots: string;
  noLots: string;
  lockedOrderLots?: string;
  leverageMode?: number;
  collarFloorBps?: number;
  collarLiqBufferBps?: number;
  trancheTraderCollateralMicro?: string;
  trancheTailDebtMicro?: string;
  cachedMarkProbBps?: number;
  expiryTsS?: number;
}

export interface GatewayMarginResponse {
  marginPubkey: string;
  owner: string;
  subaccountId?: number;
  slot: number;
  rawMarginBase64?: string;
  usdcBalanceMicro: string;
  solLamports: string;
  jitosolLamports: string;
  lockedOrderUsdcMicro: string;
  openOrderCount?: number;
  anomalyProfitMask?: number;
  perpPositions?: GatewayPerpPositionDto[];
  outcomePositions?: GatewayOutcomePositionDto[];
  span: SpanTelemetryDto;
}

export interface MarginSubaccountEntryDto extends GatewayMarginResponse {
  subaccountId: number;
  marginPubkey: string;
}

export interface UserMarginsListResponse {
  owner: string;
  subaccounts: MarginSubaccountEntryDto[];
}

export interface UserRestingOrderDto {
  subaccountId: number;
  marginPubkey: string;
  marketId: number;
  ticker: string;
  orderId: string;
  slotIdx: number;
  side: "buy" | "sell";
  tickIdx: number;
  priceMicroUsdc: string;
  qtyLots: string;
  flags: number;
  pegOrTtl?: number;
  isSyntheticNo: boolean;
  isOraclePegged: boolean;
  isRpi: boolean;
}

export interface UserOrdersResponse {
  owner: string;
  orders: UserRestingOrderDto[];
}

export interface UserLpPositionDto {
  lpPubkey: string;
  marketId: number;
  ticker: string;
  marketPubkey: string;
  ammShares: string;
  totalPoolShares: string;
  shareOfPoolBps: number;
  rewardDebtUsdcQ64: string;
  rewardDebtYesQ64: string;
  rewardDebtNoQ64: string;
  pendingUsdcMicro: string;
  pendingYesLots: string;
  pendingNoLots: string;
}

export interface UserLpResponse {
  owner: string;
  positions: UserLpPositionDto[];
}

export interface WsMarginBalancesDto {
  usdcBalanceMicro: string;
  solLamports: string;
  jitosolLamports: string;
  lockedOrderUsdcMicro: string;
}

/**
 * Enriched `<= 4 Hz` diff-gated WS `margin:<pk>` payload.
 * Spreads `SpanTelemetryDto` fields at top level for 100% backward compatibility with legacy consumers.
 */
export interface WsMarginPayload extends SpanTelemetryDto {
  subaccountId: number;
  usdcBalanceMicro: string;
  solLamports: string;
  jitosolLamports: string;
  lockedOrderUsdcMicro: string;
  openOrderCount: number;
  anomalyProfitMask: number;
  balances: WsMarginBalancesDto;
  perpPositions: GatewayPerpPositionDto[];
  outcomePositions: GatewayOutcomePositionDto[];
  span: SpanTelemetryDto;
}

export interface GatewayWsFrame {
  type:
    | "snapshot"
    | "delta"
    | "book"
    | "trade"
    | "oracle"
    | "margin"
    | "dcr"
    | "cone"
    | "markets"
    | "activity"
    | "tranches"
    | "structured"
    | "genesis"
    | "rfq"
    | "pong";
  topic?: string;
  slot?: number;
  data?: unknown;
}

// ============================================================================
// STAGE 3 TRANCHES, STRUCTURED NOTES, RFQ & FAIR-GENESIS REST / WS DTOS
// ============================================================================

export interface TrancheSummaryDto {
  trancheKind: 0 | 1 | 2 | 3;
  name: string;
  vaultPda: string;
  receiptMint: string;
  usdcVault: string;
  queueEscrow: string;
  totalShares: string;
  queuedSharesTotal: string;
  realizedEquityMicro: string;
  pendingLossReserveMicro: string;
  lockedExposureMicro: string;
  instantCancelableClobCashMicro: string;
  seniorLoanToMlpMicro: string;
  utilizationBps: number;
  queueRatioBps: number;
  currentExitHaircutBps: number;
  maxEpochOutflowBps: number;
  epochOutflowUsedMicro: string;
  noticeSec: number;
  epochSec: number;
  shareEpoch: string;
  endogenousGroupIvBps: number;
  inStressMode: boolean;
  allowDeposit: boolean;
  depositTvlCapMicro?: string;
}

export interface TranchesResponseDto {
  tranches: TrancheSummaryDto[];
  seniorToMlpLoanMicro: string;
  mlpInstantCancelableClobCashMicro: string;
  covenantRatioBps: number;
}

export interface WithdrawTicketDto {
  ticketPda: string;
  trancheVault: string;
  trancheKind: number;
  owner: string;
  ticketId: string;
  shares: string;
  requestedTsS: number;
  earliestSettleTsS: number;
  shareEpochAtReq: string;
  status: number;
  appliedHaircutBps: number;
}

export interface StructuredLegDto {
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
}

export type StructuredTemplateKind =
  | 0
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8
  | 9
  | 10
  | 11
  | 12
  | 13;

export interface StructuredSeriesDto {
  seriesPda: string;
  seriesAuthPda: string;
  seriesMarginPda: string;
  receiptMint: string;
  usdcVault: string;
  seriesId: string;
  templateKind: StructuredTemplateKind;
  seriesType: number;
  status: number;
  riskGroupId: number;
  pythLazerFeedId: number;
  navPerShareMicro: string;
  totalSharesMinted: string;
  totalPrincipalUsdcMicro: string;
  reserveBufferUsdcMicro: string;
  strikePriceMicro: string;
  barrierKiMicro: string;
  couponBps: number;
  earlyExitFeeBps: number;
  seriesPoolBound?: boolean;
  seriesPoolCapTracked?: boolean;
  expiryTsS: number;
  nextObsTsS: number;
  cliffVestEndTsS: number;
  obsIndex: number;
  obsCount: number;
  couponsPaidCount: number;
  knockInTriggered: boolean;
  circuitBreakerTripped: boolean;
  legs: StructuredLegDto[];
}

export interface StructuredSeriesResponseDto {
  series: StructuredSeriesDto[];
  opAmmPoolPda?: string;
}

export interface StructuredReceiptDto {
  receiptPda: string;
  seriesPda: string;
  seriesId: string;
  owner: string;
  sharesMinted: string;
  sharesActive: string;
  sharesPledgedMargin: string;
  entryUsdcMicro: string;
  entryNavMicro: string;
  opammDiscountSavedMicro: string;
  noticeShares: string;
  noticeUnlockTsS: number;
  couponsClaimedMicro: string;
  redeemedUsdcMicro: string;
  lastExecPriceMicro: string;
  execSource: number;
  flags: number;
  boundPoolFlags?: number;
  boundPoolId?: number;
}

export interface RfqQuoteRequestDto {
  seriesId: string;
  side: "mint" | "redeem" | 0 | 1;
  shares: string;
  takerPubkey?: string;
  ttlSeconds?: number;
}

export interface RfqQuoteResponseDto {
  seriesId: string;
  seriesPda: string;
  opAmmPoolPda: string;
  side: 0 | 1;
  shares: string;
  opAmmSpreadMicro: string;
  rfqSpreadMicro: string | null;
  execSource: "OP_AMM" | "MAKER_RFQ";
  winningSpreadMicro: string;
  rfqSavedMicro: string;
  rfqQuoteMsgBase64?: string;
  makerSignatureBase64?: string;
  makerPubkey?: string;
  rfqNonce?: string;
  rfqExpiryTsS?: number;
}

export interface GenesisBucketDto {
  bucketIdx: number;
  tickPriceMicro: string;
  demandUsdcMicro: string;
  fillNumLots: string;
  rolloverUsdcMicro: string;
}

export interface FairGenesisAuctionDto {
  auctionPda: string;
  auctionAuthPda: string;
  usdcVault: string;
  tokenVault: string;
  auctionId: string;
  creator: string;
  targetMintOrMarket: string;
  phase: number;
  targetKind: number;
  currentP2Epoch: number;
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
  teeBondMicro: string;
  teeSlashed: boolean;
  p1QuorumMet: boolean;
  startSlot: string;
  wMinSlot: string;
  wMaxSlot: string;
  p1CloseSlot: string;
  challengeEndSlot: string;
  p2EndSlot: string;
  p2RevealEndSlot: string;
  effectiveP2RevealEndSlot: string;
  vestEndSlot: string;
  minSlotDelay: string;
  bidCount: number;
  rootBidCount: number;
  revealedCount: number;
  cancelledCount: number;
  unrevealedCommittedCount: number;
  skimTier1Bps: number;
  skimTier2Bps: number;
  sumTreeRootHex: string;
  buckets?: GenesisBucketDto[];
}

export interface GenesisAuctionsResponseDto {
  auctions: FairGenesisAuctionDto[];
}

export interface GenesisBidDto {
  bidPda: string;
  auctionId: string;
  bidder: string;
  bidSeq: number;
  bucketIdx: number;
  status: number;
  phaseFilled: number;
  escrowUsdcMicro: string;
  allocatedLots: string;
  entryPriceMicro: string;
  refundUsdcMicro: string;
  commitSlot: string;
  bidCommitHex: string;
}

export interface GenesisVrfProofResponseDto {
  auctionId: string;
  auctionPda: string;
  bidSeq: number;
  leafIndex: number;
  sumTreeRootHex: string;
  rootBidCount: number;
  rootTotalEscrowMicro: string;
  siblings: Array<{
    hashHex: string;
    count: number;
    sumUsdcMicro: string;
  }>;
}

// ============================================================================
// PHASE 2 DEFI COLLATERAL NAV FEEDS & WATCHER READINESS DTOS
// ============================================================================

export interface DefiTrancheNavFeedDto {
  trancheKind: number;
  kindName: string;
  vaultPubkey: string;
  receiptMint: string;
  navPerShareMicro: string;
  conservativeCollateralPriceMicro: string;
  recommendedLtvBps: number;
  kaminoLtvBps: number;
  marginfiAssetWeightInitBps: number;
  depositTvlCapMicro: string;
  tvlCapUtilizationBps: number;
  realizedEquityMicro: string;
  totalShares: string;
  shareEpoch: number;
  activeMintEpoch: number;
  epochRotationPending: boolean;
  isSeniorTbillMode: boolean;
  inStressMode: boolean;
  allowDeposit: boolean;
}

export interface DefiStructuredNavFeedDto {
  seriesId: string;
  seriesPubkey: string;
  receiptMint: string;
  templateKind: number;
  templateName: string;
  status: number;
  statusName: string;
  navPerShareMicro: string;
  conservativeCollateralPriceMicro: string;
  recommendedLtvBps: number;
  kaminoLtvBps: number;
  marginfiAssetWeightInitBps: number;
  totalPrincipalUsdcMicro: string;
  totalSharesMinted: string;
  expiryTsS: number;
  nextObsTsS: number;
  circuitBreakerTripped: boolean;
  knockInTriggered: boolean;
}

export interface DefiOpAmmPoolCapDto {
  poolId: number;
  poolPubkey: string;
  riskGroupId: number;
  isPaused: boolean;
  maxPoolTvlCapMicro: string;
  activeUnderwrittenPrincipalMicro: string;
  tvlCapUtilizationBps: number;
}

export interface DefiNavFeedsResponseDto {
  activeStructuredProgramId: string;
  slot: number;
  tsMs: number;
  tranches: DefiTrancheNavFeedDto[];
  structuredNotes: DefiStructuredNavFeedDto[];
  opAmmPools: DefiOpAmmPoolCapDto[];
}

export interface WatcherReadinessDto {
  slot: number;
  nowTsS: number;
  tsMs: number;
  healthy: boolean;
  actionRequiredCount: number;
  genesis: {
    totalAuctions: number;
    challengeWindowActiveCount: number;
    teeSlashedCount: number;
    offlineTeeTimeoutCandidateCount: number;
    abortedPolSweepCandidateCount: number;
    challengeWindowActiveIds: string[];
    offlineTeeTimeoutCandidateIds: string[];
    abortedPolSweepCandidateIds: string[];
  };
  tranches: {
    totalVaults: number;
    pendingEpochRotationCount: number;
    pendingEpochRotationKinds: number[];
    staleWithdrawTicketCount: number;
    staleWithdrawTicketPubkeys: string[];
  };
  structured: {
    activeSeriesCount: number;
    observationDueCount: number;
    observationDueSeriesIds: string[];
  };
}

// ============================================================================
// HYPER-SIMPLEX (2..=64 OUTCOMES), OPTIONS & CHAOS VERIFICATION DTOS
// ============================================================================

export type HyperSimplexStatus = 0 | 1 | 2 | 3 | 4;

export interface HyperSimplexMarketDto {
  pubkey: string;
  eventId: number;
  creator: string;
  resolutionSpecHashHex?: string;
  /** Number of mutually exclusive outcomes (`2..=64`). */
  nOutcomes: number;
  winnerIdx: number;
  /** Convenience alias matching `winnerIdx` when resolved (`255` = unresolved). */
  winningOutcome?: number;
  marketStatus: number;
  /** Semantic status mirror (`0=Init, 1=Active, 2=Frozen/DCR, 3=Resolved, 4=Void`). */
  status?: HyperSimplexStatus;
  resolutionKind: number;
  dcrState: number;
  riskGroupId?: number;
  pythLazerFeedId?: number;
  takerFeeBps: number;
  lpFeeShareBps: number;
  bMicroQ64: string;
  /** Alias for `bMicroQ64` LMSR liquidity parameter. */
  lmsrB?: string;
  /** Decimal u64 bitmask (`0..63`) of eliminated outcomes (`0x08` mode 4). */
  eliminatedMask: string;
  promotedClobMask?: string;
  totalMintedMicroSets: string;
  totalLpShares: string;
  totalVolumeMicroUsdc: string;
  expiryTsS: number;
  createdTsS?: number;
  poolYesMicro: string[];
  cachedProbBps: number[];
  strikeLoMicro?: string[];
  strikeHiMicro?: string[];
  outcomeVolumeMicro?: string[];
  title?: string;
  slug?: string;
  outcomeLabels?: string[];
}

export interface HyperSimplexPositionDto {
  pubkey: string;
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

export interface OptionSeriesTelemetryDto {
  pubkey: string;
  seriesId: number;
  /** `0=European`, `1=BinaryDigital`, `2=KnockInBarrier` */
  optionStyle: 0 | 1 | 2;
  isCall: boolean;
  /** `0=Init, 1=Active, 2=KnockedIn, 3=Settled` */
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

export type ChaosCategory =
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

export interface ChaosScenarioDto {
  id: string;
  title: string;
  subtitle: string;
  category: ChaosCategory;
  opcodes: string[];
  description: string;
}

export interface ChaosScenarioMetricDto {
  label: string;
  before?: string;
  after?: string;
  value: string;
  tone?: "pass" | "warn" | "info" | "fail";
}

export interface ChaosScenarioStepDto {
  label: string;
  opcode?: string;
  ok: boolean;
  detail: string;
}

export interface ChaosRunResultDto {
  id: string;
  title: string;
  category: ChaosCategory;
  passed: boolean;
  durationMs: number;
  driftMicroUsdc: string;
  vaultOk: boolean;
  ammOk: boolean;
  slabOk: boolean;
  opcodesExecuted: string[];
  metrics: ChaosScenarioMetricDto[];
  steps: ChaosScenarioStepDto[];
  error?: string;
}
