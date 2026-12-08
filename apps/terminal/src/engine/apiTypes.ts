import type {
  ActivityEventDto,
  ActivitySignerRole,
  CandleSource,
  GatewayCandleDto,
  GatewayMarketDto,
  GatewayPrintJitoYieldDto,
  GatewayWsFrame,
  JitoSolApySource,
  OracleSourceKind,
  ProbabilityConeFrame,
  SpanTelemetryDto,
  TradeFillDto,
  UnifiedBookSnapshotFrame,
} from "@meridian/sdk/api-types";

export type {
  ActivityEventDto,
  ActivitySignerRole,
  CandleSource,
  GatewayCandleDto,
  GatewayPrintJitoYieldDto,
  GatewayWsFrame,
  JitoSolApySource,
  OracleSourceKind,
};

export type ActivityResponseDto = ActivityEventDto[];

export interface ExtendedMarketDto extends GatewayMarketDto {
  ammYesReserveQ64?: string;
  ammNoReserveQ64?: string;
  ammBledUsdcMicro?: string;
  ammTotalLpShares?: string;
  oiWindowStartLots?: string;
  vwapPrice300sBps?: number;
  dcrState?: number;
  teeAttestationMask?: number;
  proposedOutcomeBps?: number;
  resolvedOutcomeBps?: number;
  fastTrackUnlockTsS?: number;
  proposerBondMicroUsdc?: string;
  challengerBondMicroUsdc?: string;
  resolutionSpecHashHex?: string;
  comparisonOp?: number;
}

export interface RestingOrderDto {
  slotIdx: number;
  priceTick: number;
  qtyLots: string;
  clientOrderId: string;
  ownerMarginPrefix: string;
  makerMarginPubkey: string | null;
  flags: number;
  isBid: boolean;
  isSyntheticNo: boolean;
  isOraclePegged: boolean;
  isRpi?: boolean;
}

export interface CandleDto {
  tsMs: number;
  slot: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeLots: number;
  source?: CandleSource;
}

export interface ExtendedBookResponse {
  market: ExtendedMarketDto;
  book: UnifiedBookSnapshotFrame;
  cone?: ProbabilityConeFrame;
  recentTrades?: TradeFillDto[];
  candles?: CandleDto[];
  liveSeamTsMs?: number;
  liveSeamSlot?: number;
  rpiCashbackPoolMicroUsdc?: string;
  restingOrders?: RestingOrderDto[];
  rawMarketBase64?: string;
  rawSlabBase64?: string;
}

export interface PerpPositionDto {
  slotIndex: number;
  marketId: number;
  riskGroupId: number;
  baseLots: string;
  quoteEntryMicroUsdc: string;
  entryMarkQ64: string;
  cachedMarkPriceQ64: string;
  lockedBidLots: string;
  lockedAskLots: string;
  realizedPnlMicro: string;
  isContingentSlot?: boolean;
  isAnomalyProfitSlot?: boolean;
  oiMultInitBps: number;
  oiMultMaintBps: number;
}

export interface OutcomePositionDto {
  slotIndex: number;
  marketId: number;
  riskGroupId: number;
  yesLots: string;
  noLots: string;
  lockedOrderLots: string;
  leverageMode: number;
  collarFloorBps: number;
  collarLiqBufferBps: number;
  trancheTraderCollateralMicro: string;
  trancheTailDebtMicro: string;
  cachedMarkProbBps: number;
  expiryTsS: number;
}

export interface ExtendedMarginResponse {
  marginPubkey: string;
  owner: string;
  subaccountId?: number;
  slot: number;
  usdcBalanceMicro: string;
  solLamports: string;
  jitosolLamports: string;
  lockedOrderUsdcMicro: string;
  openOrderCount: number;
  anomalyProfitMask?: number;
  perpPositions: PerpPositionDto[];
  outcomePositions: OutcomePositionDto[];
  span: SpanTelemetryDto;
  rawMarginBase64?: string;
}

export interface ResolutionSpecV1 {
  version: string;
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

export interface DcrVerdictProtocolDto {
  version: string;
  resolverPanel: string;
  sources: string[];
  cutoffUtcIso: string | null;
  yesCriteria: string | null;
  noCriteria: string | null;
  tooEarlyRule: string;
  ambiguousRule: string;
  rulesHashHex: string | null;
  promptTemplateHashHex: string | null;
  clusterType: string;
  candidateIndex: number | null;
  candidateCount: number | null;
  candidateLabel: string | null;
  allCandidates: string[] | null;
}

export interface DcrSimplexClusterDto {
  groupId: number;
  nOutcomes: number;
  outcomeIdx: number;
  anchorMarketId: number;
  winnerIdx: number;
  resolvedNoMask: number;
  emergencyVoid: boolean;
}

export interface DcrExplorerDto {
  marketId: number;
  symbol: string;
  title: string;
  marketPubkey: string;
  resolutionKind: number;
  dcrState: number;
  marketStatus: number;
  teeQuorumThreshold: number;
  teeAttestationMask: number;
  teeAttestationCount: number;
  teeEnclaveSigners: string[];
  resolutionSpec: ResolutionSpecV1 | null;
  resolutionSpecCanonicalJson: string | null;
  verdictProtocol?: DcrVerdictProtocolDto | null;
  simplexCluster?: DcrSimplexClusterDto | null;
  expectedSpecHashHex: string;
  onChainSpecHashHex: string;
  hashVerified: boolean;
  dcrProposer: string;
  dcrChallenger: string;
  dcrEvidenceHashHex: string;
  proposerBondMicroUsdc: string;
  challengerBondMicroUsdc: string;
  fastTrackUnlockTsS: number;
  proposedOutcomeBps: number;
  resolvedOutcomeBps: number;
  vwapPrice300sBps: number;
  openInterestLots: string;
  oiWindowStartLots: string;
}

export interface VaultSummaryDto {
  name: string;
  pubkey: string;
  vaultKind: number;
  usdcTokenVault: string;
  totalEquityMicroUsdc: string;
  lockedExposureMicroUsdc: string;
  totalLpShares: string;
  maxSingleMarketCapBps: number;
  maxGroupCapBps: number;
  maxUtilizationBps: number;
  cooldownSeconds: number;
  marketExposureMicroUsdc: string[];
  groupExposureMicroUsdc: string[];
}

export interface DemoAccountsDto {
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
}

export interface ExtendedHealthDto {
  ok: boolean;
  slot: number;
  rssBytes: number;
  rssMb: number;
  activeMarkets: number;
  conservationDriftMicro: string;
  vaultConservationOk: boolean;
  pmAmmSolvencyOk?: boolean;
  slabIntegrityOk?: boolean;
  sumTraderUsdcMicro?: string;
  sumMarketVaultUsdcMicro?: string;
  sumLiquidityVaultUsdcMicro?: string;
  uptimeSec: number;
  rpcMode?: string;
}

export interface AtRiskCollarTargetDto {
  marketId: number;
  symbol: string;
  slotIndex: number;
  lots: string;
  floorBps: number;
  markProbBps: number;
}

export interface AtRiskAccountDto {
  marginPubkey: string;
  owner: string;
  subaccountId?: number;
  healthMaintBps: number;
  equityMicroUsdc: string;
  maintReqMicroUsdc: string;
  breachedCollars?: readonly AtRiskCollarTargetDto[];
}

export interface TxReceiptItem {
  id: string;
  tsMs: number;
  opcodeHex: string;
  label: string;
  ok: boolean;
  slot: number;
  signature: string;
  solscanUrl?: string;
  driftMicro: string;
  byteLen: number;
  computeUnits?: number;
  aceTier?: number;
  errorMsg?: string;
}
