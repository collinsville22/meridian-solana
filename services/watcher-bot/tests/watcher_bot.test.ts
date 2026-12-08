import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  BID_PHASE_1,
  BID_PHASE_NONE,
  BID_STATUS_CANCELLED,
  BID_STATUS_COMMITTED,
  BID_STATUS_REVEALED,
  DCR_STATE_CIRCUIT_BREAKER_FROZEN,
  DCR_STATE_FAST_TRACK_PENDING,
  DCR_STATE_UNRESOLVED,
  DISC_FAIR_GENESIS_AUCTION,
  DISC_GENESIS_BID_RECEIPT,
  DISC_MARKET_STATE,
  DISC_STRUCTURED_NOTE_SERIES,
  DISC_TRANCHE_VAULT,
  DISC_WITHDRAW_TICKET,
  FinalizeEpoch,
  GENESIS_BID_DOMAIN,
  GENESIS_NUM_BUCKETS,
  GENESIS_TARGET_PREDICTION,
  GENESIS_TARGET_SPOT,
  GenesisPhase,
  INSTRUMENT_BINARY_OUTCOME,
  MARKET_STATUS_ACTIVE,
  MARKET_STATUS_FROZEN_DISPUTE,
  MICRO_ACTION_EMERGENCY_VOID,
  MeridianOpcode,
  NO_ED25519_IX,
  NoteTemplateKind,
  PROGRAM_ID,
  RESOLUTION_NON_PARAMETRIC_DCR,
  SERIES_STATUS_ACTIVE,
  SERIES_TYPE_FIXED,
  SPL_TOKEN_PROGRAM_ID,
  STRUCTURED_PROGRAM_ID,
  SUM_LEAF_DOMAIN,
  SUM_NODE_DOMAIN,
  SYSTEM_PROGRAM_ID,
  Stage2Opcode,
  StructuredOpcode,
  TICKET_STATUS_QUEUED,
  TRANCHE_SUBOP_PRUNE_STALE_OR_DUST,
  TRANCHE_SUBOP_ROTATE_EPOCH_MINT,
  TrancheKind,
  deriveAuctionAuthPda,
  deriveFairGenesisPda,
  deriveGenesisBidPda,
  deriveGlobalConfigPda,
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveStructuredSeriesPda,
  deriveTrancheQueueEscrowPda,
  deriveTrancheReceiptMintPda,
  deriveTrancheVaultPda,
  deriveWithdrawTicketPda,
  encodeChallengeTeeSettlementIx,
  u32LeBytes,
  u64LeBytes,
  type FairGenesisAuctionData,
  type GenesisBidReceiptData,
  type MarketStateAccount,
  type StructuredNoteSeriesData,
  type TrancheVaultStateData,
  type WithdrawNoticeTicketData,
} from "@meridian/sdk";
import {
  BOND_CUSTODY_MARGIN,
  BOND_CUSTODY_NONE,
  BOND_CUSTODY_SPL_VAULT,
  BUCKET_IDX_BELOW_FLOOR,
  CHALLENGE_MODE_GLOBAL_MISMATCH,
  CHALLENGE_MODE_LEAF_OMISSION_OR_SUBSTITUTION,
  CHALLENGE_MODE_MISBUCKET_REVEAL,
  CHALLENGE_MODE_PHANTOM_OR_CANCELLED_LEAF,
  DCR_EMERGENCY_VOID_ABANDONED_GRACE_S,
  DCR_EMERGENCY_VOID_FROZEN_GRACE_S,
  DEFAULT_CLEARING_PROGRAM_ID,
  DEFAULT_STRUCTURED_PROGRAM_ID,
  DEVNET_CLEARING_PROGRAM_ID,
  DEVNET_CLEARING_PROGRAM_ID_STR,
  DEVNET_STRUCTURED_PROGRAM_ID,
  DEVNET_STRUCTURED_PROGRAM_ID_STR,
  MAX_FALLBACK_REVEALS_NO_ALT,
  MAX_FALLBACK_REVEALS_WITH_ALT,
  MAX_REVEAL_ITEMS_PER_IX,
  MeridianWatcherBot,
  SOLANA_TX_MTU_BYTES,
  TRANCHE_DUST_SWEEP_SHARES,
  advanceCommitChainHash,
  auditFairGenesisSettlement,
  buildCanonicalSumTree,
  buildFallbackRevealBatches,
  buildSumTreeFromLeaves,
  bytesEqual,
  canonicalSumTreeDepth,
  computeBidCommitHash,
  evaluateAbortedPolSweep,
  evaluateMarketDcrLiveness,
  evaluateMtuveEpochLiveness,
  evaluateOfflineTeeTimeout,
  evaluateStructuredNoteLiveness,
  findBucketIdxForTarget,
  hashPriceHistogramUsdc,
  initBucketTickGrid,
  initBucketTickGridForTarget,
  makeEmptyLeaf,
  makeStructuredActiveLeaf,
  parseWatcherCliArgs,
  resolveWatcherProgramIds,
  sumTreeLeafHash,
  sumTreeNodeHash,
  verifySumTreeInclusion,
  verifySumTreeRawLeafInclusion,
  type FallbackRevealCandidate,
  type ObservedBidReceipt,
  type SumTreeLeafEntry,
  type WatcherActionSubmission,
  type WatcherChainSnapshot,
  type WatcherLogger,
} from "../src/index.js";

// ============================================================================
// DETERMINISTIC FIXTURE HELPERS
// ============================================================================

const SILENT_LOGGER: WatcherLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function makeSalt(seed: number): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    out[i] = (seed * 31 + i * 17 + 7) & 0xff;
  }
  return out;
}

function makeAuctionFixture(
  overrides: Partial<FairGenesisAuctionData> = {},
  structuredProgramId: PublicKey = STRUCTURED_PROGRAM_ID
): { readonly auctionPda: PublicKey; readonly auction: FairGenesisAuctionData } {
  const auctionId = overrides.auctionId ?? 42n;
  const { address: auctionPda, bump } = deriveFairGenesisPda(auctionId, structuredProgramId);
  const { bump: authBump } = deriveAuctionAuthPda(auctionId, structuredProgramId);
  const creator = Keypair.generate().publicKey;
  const targetMint = Keypair.generate().publicKey;
  const usdcVault = Keypair.generate().publicKey;
  const tokenVault = Keypair.generate().publicKey;
  const floorPrice = overrides.anchorFloorPriceMicro ?? 1_000_000n;
  const targetKind = overrides.targetKind ?? GENESIS_TARGET_SPOT;
  const tickGrid =
    overrides.bucketTickPricesMicro ?? initBucketTickGridForTarget(floorPrice, 250, targetKind);

  const auction: FairGenesisAuctionData = {
    discriminator: DISC_FAIR_GENESIS_AUCTION,
    auctionId,
    creator: creator.toBase58(),
    creatorBytes: creator.toBytes(),
    targetMintOrMarket: targetMint.toBase58(),
    targetMintOrMarketBytes: targetMint.toBytes(),
    usdcVault: usdcVault.toBase58(),
    usdcVaultBytes: usdcVault.toBytes(),
    tokenVault: tokenVault.toBase58(),
    tokenVaultBytes: tokenVault.toBytes(),
    sumTreeRoot: new Uint8Array(32),
    commitChainHash: new Uint8Array(32),
    totalSupplyLots: 1_000_000n,
    p1SupplyLots: 160_000n,
    p2SupplyLots: 640_000n,
    allocatedSupplyLots: 0n,
    anchorFloorPriceMicro: floorPrice,
    p1ClearingPriceMicro: floorPrice,
    lastClearingPriceMicro: floorPrice,
    organicQuorumMicro: 100_000_000n,
    totalEscrowedUsdcMicro: 0n,
    totalClearedUsdcMicro: 0n,
    polUsdcMicro: 0n,
    polTokenLots: 0n,
    maxBidUsdcMicro: 100_000_000_000n,
    antiSpamFeeMicro: 50_000n,
    teeBondMicro: 500_000_000n, // $500 USDC bond -> $250 bounty
    startSlot: 1_000n,
    wMinSlot: 1_150n,
    wMaxSlot: 1_270n,
    p1CloseSlot: 1_200n,
    challengeEndSlot: 1_250n,
    p2EndSlot: 1_650n,
    vestEndSlot: 2_500n,
    minSlotDelay: 10n,
    rootTotalEscrowMicro: 0n,
    bidCount: 0,
    rootBidCount: 0,
    revealedCount: 0,
    p1FeeBps: 0,
    p2FeeBps: 50,
    skimTier1Bps: 2_000,
    skimTier2Bps: 6_500,
    phase: GenesisPhase.P1Challenge,
    targetKind,
    currentP2Epoch: 0,
    teeSlashed: false,
    bump,
    authBump,
    p1QuorumMet: true,
    cancelledCount: 0,
    p1ClearedLots: 0n,
    p2RevealEndSlot: 1_760n,
    polReserveLots: 200_000n,
    vestSlots: 740n,
    treasuryUsdcMicro: 0n,
    p2ClearingPriceMicro: 0n,
    settlementBookbuildShares: 0n,
    p1StrictFillBps: 10_000,
    p1MarginalFillBps: 10_000,
    p2StrictFillBps: 0,
    p2MarginalFillBps: 0,
    settlementDerivedBps: 0,
    p2ClearingLocked: false,
    p1EndBidSeq: 0,
    p2RevealedPendingSettle: 0,
    effectiveP2RevealEndSlot: 1_760n,
    unrevealedCommittedCount: 0,
    priceHistogramUsdc: new Array<bigint>(GENESIS_NUM_BUCKETS).fill(0n),
    epochClearingPrices: new Array<bigint>(20).fill(0n),
    epochAllocatedLots: new Array<bigint>(20).fill(0n),
    epochRaisedUsdc: new Array<bigint>(20).fill(0n),
    p2EpochDemandUsdc: new Array<bigint>(20).fill(0n),
    bucketTickPricesMicro: tickGrid,
    bucketFillNumLots: new Array<bigint>(GENESIS_NUM_BUCKETS).fill(0n),
    bucketRolloverUsdc: new Array<bigint>(GENESIS_NUM_BUCKETS).fill(0n),
    ...overrides,
  };

  return { auctionPda, auction };
}

function makeBidReceipt(params: {
  readonly auctionPda: PublicKey;
  readonly auctionId: bigint;
  readonly bidder: PublicKey;
  readonly bidSeq: number;
  readonly escrowUsdcMicro: bigint;
  readonly maxPriceMicro: bigint;
  readonly salt: Uint8Array;
  readonly commitSlot?: bigint;
  readonly status?: number;
  readonly structuredProgramId?: PublicKey;
}): ObservedBidReceipt {
  const prog = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const { address, bump } = deriveGenesisBidPda(
    params.auctionPda,
    params.bidder,
    params.bidSeq,
    prog
  );
  const bidCommit = computeBidCommitHash(
    params.auctionPda,
    params.bidder,
    params.bidSeq,
    params.maxPriceMicro,
    params.escrowUsdcMicro,
    params.salt
  );
  const status = params.status ?? BID_STATUS_COMMITTED;
  const receipt: GenesisBidReceiptData = {
    discriminator: DISC_GENESIS_BID_RECEIPT,
    bidder: params.bidder.toBase58(),
    bidderBytes: params.bidder.toBytes(),
    bidCommit,
    auctionId: params.auctionId,
    escrowUsdcMicro: status === BID_STATUS_CANCELLED ? 0n : params.escrowUsdcMicro,
    allocatedLots: 0n,
    entryPriceMicro: 0n,
    refundUsdcMicro: status === BID_STATUS_CANCELLED ? params.escrowUsdcMicro : 0n,
    commitSlot: params.commitSlot ?? 1_050n,
    bidSeq: params.bidSeq,
    bucketIdx: 0xff,
    status,
    bump,
    phaseFilled: status === BID_STATUS_COMMITTED ? BID_PHASE_1 : BID_PHASE_NONE,
  };
  return {
    address,
    receipt,
    reveal: {
      bidSeq: params.bidSeq,
      maxPriceMicro: params.maxPriceMicro,
      salt: params.salt,
    },
  };
}

function buildHonestP1Scenario(structuredProgramId: PublicKey = STRUCTURED_PROGRAM_ID): {
  readonly auctionPda: PublicKey;
  readonly auction: FairGenesisAuctionData;
  readonly observedBids: ObservedBidReceipt[];
  readonly canonicalLeaves: readonly SumTreeLeafEntry[];
  readonly challenger: PublicKey;
  readonly challengerUsdcAta: PublicKey;
} {
  const { auctionPda, auction: baseAuction } = makeAuctionFixture(
    { auctionId: 77n, anchorFloorPriceMicro: 1_000_000n },
    structuredProgramId
  );
  const bidders = [
    Keypair.generate().publicKey,
    Keypair.generate().publicKey,
    Keypair.generate().publicKey,
  ];
  const tick10 = baseAuction.bucketTickPricesMicro[10]!;
  const tick20 = baseAuction.bucketTickPricesMicro[20]!;

  const b0 = makeBidReceipt({
    auctionPda,
    auctionId: 77n,
    bidder: bidders[0]!,
    bidSeq: 0,
    escrowUsdcMicro: 50_000_000n,
    maxPriceMicro: tick10,
    salt: makeSalt(1),
    structuredProgramId,
  });
  const b1 = makeBidReceipt({
    auctionPda,
    auctionId: 77n,
    bidder: bidders[1]!,
    bidSeq: 1,
    escrowUsdcMicro: 80_000_000n,
    maxPriceMicro: tick20,
    salt: makeSalt(2),
    structuredProgramId,
  });
  const b2 = makeBidReceipt({
    auctionPda,
    auctionId: 77n,
    bidder: bidders[2]!,
    bidSeq: 2,
    escrowUsdcMicro: 30_000_000n,
    maxPriceMicro: 500_000n, // Below anchor floor -> canonical BUCKET_IDX_BELOW_FLOOR (0xFF)!
    salt: makeSalt(3),
    structuredProgramId,
  });
  const observedBids = [b0, b1, b2];

  const preAuction: FairGenesisAuctionData = {
    ...baseAuction,
    bidCount: 3,
    p1EndBidSeq: 3,
    cancelledCount: 0,
    totalEscrowedUsdcMicro: 160_000_000n,
  };
  const canonical = buildCanonicalSumTree({ auctionPda, auction: preAuction, observedBids });
  const auction: FairGenesisAuctionData = {
    ...preAuction,
    sumTreeRoot: canonical.tree.rootHash,
    rootBidCount: canonical.tree.rootCount,
    rootTotalEscrowMicro: canonical.tree.rootSum,
    priceHistogramUsdc: [...canonical.priceHistogramUsdc],
    commitChainHash: canonical.commitChainHash,
  };

  return {
    auctionPda,
    auction,
    observedBids,
    canonicalLeaves: canonical.tree.leaves,
    challenger: Keypair.generate().publicKey,
    challengerUsdcAta: Keypair.generate().publicKey,
  };
}

function makeTrancheVaultFixture(
  overrides: Partial<TrancheVaultStateData> = {},
  clearingProgramId: PublicKey = PROGRAM_ID
): { readonly trancheVaultPda: PublicKey; readonly vault: TrancheVaultStateData } {
  const trancheKind = overrides.trancheKind ?? TrancheKind.MLp;
  const { address: trancheVaultPda, bump } = deriveTrancheVaultPda(trancheKind, clearingProgramId);
  const oldMint = deriveTrancheReceiptMintPda(trancheKind, clearingProgramId, 1n);
  const oldEscrow = deriveTrancheQueueEscrowPda(trancheKind, clearingProgramId, 1n);
  const usdcVault = Keypair.generate().publicKey;
  const cpiProg = STRUCTURED_PROGRAM_ID;
  const cpiAuth = Keypair.generate().publicKey;

  const vault: TrancheVaultStateData = {
    discriminator: DISC_TRANCHE_VAULT,
    usdcTokenVault: usdcVault.toBase58(),
    usdcTokenVaultBytes: usdcVault.toBytes(),
    receiptMint: oldMint.address.toBase58(),
    receiptMintBytes: oldMint.address.toBytes(),
    authorizedCpiProgram: cpiProg.toBase58(),
    authorizedCpiProgramBytes: cpiProg.toBytes(),
    authorizedCpiAuthority: cpiAuth.toBase58(),
    authorizedCpiAuthorityBytes: cpiAuth.toBytes(),
    noticeSec: 86_400,
    epochSec: 86_400,
    maxEpochOutflowBps: 2_500,
    baseExitFeeBps: 10,
    utilKinkBps: 7_000,
    maxUtilHaircutBps: 500,
    queueKinkBps: 2_000,
    maxQueueHaircutBps: 300,
    ivCatalystAddonBps: 50,
    stressAddonBps: 200,
    maxSingleMarketLossBps: 500,
    maxClusterLossBps: 1_500,
    globalDdHaltBps: 2_500,
    maxUtilCapBps: 8_000,
    endogenousGroupIvBps: 6_000,
    trancheKind,
    bump,
    tokenVaultBump: 254,
    receiptMintBump: oldMint.bump,
    inStressMode: false,
    allowDeposit: false,
    queueEscrowBump: oldEscrow.bump,
    flags: 0,
    isSeniorTbillMode: false,
    totalShares: 0n,
    queuedSharesTotal: 0n,
    sitgPermanentSeedShares: 0n,
    realizedEquityMicro: 0n,
    unrealizedPnlInvMicro: 0n,
    pendingLossReserveMicro: 0n,
    lockedExposureMicro: 0n,
    instantCancelableClobCashMicro: 0n,
    shareEpoch: 2n,
    nextTicketId: 5n,
    peakEquity24hMicro: 0n,
    realizedLoss24hMicro: 0n,
    lossWindowStartTsS: 0n,
    lastEpochSettleTsS: 0n,
    epochOutflowUsedMicro: 0n,
    sitgBasisReserveMicro: 0n,
    seniorLoanToMlpMicro: 0n,
    seniorBasisNotionalMicro: 0n,
    cumYieldRoutedMicro: 0n,
    cumLossesAbsorbedMicro: 0n,
    cumExitHaircutsMicro: 0n,
    cumEpochSettledMicro: 0n,
    cumDustSweptShares: 0n,
    totalTicketsActive: 0n,
    queueEscrowAta: oldEscrow.address.toBase58(),
    queueEscrowAtaBytes: oldEscrow.address.toBytes(),
    activeMintEpoch: 1n,
    seniorBasisEmaLastTsS: 0n,
    seniorBasisEmaAprBps: 0,
    depositTvlCapMicro: 0n,
    ...overrides,
  };
  return { trancheVaultPda, vault };
}

function makeDcrMarketFixture(
  overrides: Partial<MarketStateAccount> = {},
  clearingProgramId: PublicKey = PROGRAM_ID
): { readonly marketPda: PublicKey; readonly market: MarketStateAccount } {
  const marketId = overrides.marketId ?? 0x8001;
  const { address: marketPda, bump } = deriveMarketStatePda(marketId, clearingProgramId);
  const slab = Keypair.generate().publicKey;
  const usdcVault = Keypair.generate().publicKey;
  const pythAcc = Keypair.generate().publicKey;
  const proposer = Keypair.generate().publicKey;
  const challenger = Keypair.generate().publicKey;

  const market: MarketStateAccount = {
    discriminator: DISC_MARKET_STATE,
    marketId,
    instrumentKind: INSTRUMENT_BINARY_OUTCOME,
    riskGroupId: 0,
    marketStatus: MARKET_STATUS_ACTIVE,
    resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
    bump,
    vaultBump: 253,
    orderbookSlab: slab.toBase58(),
    usdcVault: usdcVault.toBase58(),
    pythPullPriceAccount: pythAcc.toBase58(),
    pythLazerFeedId: 0,
    baseTakerFeeBps: 15,
    baseMakerRebateBps: 0,
    lotSizeMicroUsdc: 1_000_000n,
    lastLazerTsUs: 0n,
    expiryTsS: 1_750_000_000n,
    markPriceQ64: 0n,
    indexPriceQ64: 0n,
    emaPrice300sQ64: 0n,
    parametricStrikeQ64: 0n,
    ammYesReserveQ64: 0n,
    ammNoReserveQ64: 0n,
    ammL0Q64: 0n,
    ammLEffQ64: 0n,
    ammScoreZQ64: 0n,
    ammPhiZQ64: 0n,
    accUsdcPerShareQ64: 0n,
    accYesPerShareQ64: 0n,
    accNoPerShareQ64: 0n,
    ammTotalLpShares: 0n,
    ammLastDecayTsS: 0n,
    ammBledUsdcMicro: 0n,
    ammBledYesLots: 0n,
    ammBledNoLots: 0n,
    vaultMintedPairsLots: 0n,
    restingBidCollateralMicro: 0n,
    dEffMicroUsdc: 0n,
    dRawLastMicroUsdc: 0n,
    dEffLastTsS: 0n,
    openInterestLots: 0n,
    oiWindowStartLots: 0n,
    cumFundingLongQ64: 0n,
    cumFundingShortQ64: 0n,
    cumTailFundingQ64: 0n,
    lastFundingTsS: 0n,
    vwapNum300s: 0n,
    vwapDen300s: 0n,
    vwapPrice300sBps: 5_000,
    oracleConfBps: 0,
    ammFBaseBps: 30,
    resolutionSpecHash: new Uint8Array(32),
    dcrProposer: proposer.toBase58(),
    dcrChallenger: challenger.toBase58(),
    dcrEvidenceHash: new Uint8Array(32),
    proposerBondMicroUsdc: 500_000_000n,
    challengerBondMicroUsdc: 0n,
    fastTrackUnlockTsS: 1_750_000_900n,
    proposedOutcomeBps: 10_000,
    resolvedOutcomeBps: 0,
    dcrState: DCR_STATE_FAST_TRACK_PENDING,
    teeAttestationMask: 0,
    comparisonOp: 0,
    bondInMargin: 1,
    challengerOutcomeBps: 0,
    tickSizeMicroUsdc: 10_000,
    ammEpochAnchor: {
      epochXQ64: 0n,
      epochYQ64: 0n,
      epochLQ64: 0n,
      epochTauS: 0n,
      epochMergedUsdcMicro: 0n,
      epochBledYesLots: 0n,
      epochBledNoLots: 0n,
      epochAccUsdcQ64: 0n,
      epochAccYesQ64: 0n,
      epochAccNoQ64: 0n,
    },
    protocolFeeMicroUsdc: 0n,
    ammLpFeeMicroUsdc: 0n,
    tailVaultBackedMicroUsdc: 0n,
    collarEscrowMicroUsdc: 0n,
    redeemedPayoutMicroUsdc: 0n,
    collarMintedLots: 0n,
    netFundingEscrowMicro: 0n,
    vwapWindowStartTsS: 0n,
    expiryPrintFrozen: false,
    contingentEventMarketId: 0,
    contingentTriggerOutcome: 0,
    contingentTargetPerpMarketId: 0,
    isContingentPerp: false,
    contingentVoidQuoteMicro: 0n,
    contingentVoidBaseLots: 0n,
    impliedVolBps: 5_000,
    orZOffsetQ64: 0n,
    orRvLastSpotMicro: 0n,
    orRvLastTsS: 0,
    orAnchorPoolZQ28: 0,
    orAnchorPoolZQ64: 0n,
    orFlags: 0,
    orEnabled: false,
    orAsymFeeEnabled: false,
    orRvEwmaEnabled: false,
    orSigmaBps: 6_000,
    orRebalFeeBps: 10,
    orSkewSlopeBps: 20,
    cashbackPoolMicroUsdc: 0n,
    anomalyAnchorPxFp32: 0,
    anomalyAnchorPxMicro: 0n,
    anomalyAnchorAgeS: 0,
    anomalyCooldownRemS: 0,
    eqFeedBId: 0,
    eqOp: 0,
    eqLinkedEventMktId: 0,
    eqSpreadBiasUsd: 0,
    eqScaleExp: 0,
    isEquationMarket: false,
    isProbWeightedEquation: false,
    isFundingRateEmaEquation: false,
    fundingParUsd: 100,
    fundingParMicroUsdc: 100_000_000n,
    fundingUnit100PctMicroUsdc: 100_000_000n,
    fundingSourceMarketId: 0,
    fundingDGateMicroUsdc: 0n,
    microSlabModeFlags: 0x01,
    isMicroSlab: true,
    isMicroSlabIsolated: true,
    isMicroSlabGraduated: false,
    isMicroSlabWindDown: false,
    simplexGroupId: 0,
    simplexNOutcomes: 0,
    simplexOutcomeIdx: 0,
    simplexAnchorMktId: 0,
    simplexFlags: 0,
    simplexResolvedNoMask: 0,
    simplexWinnerIdx: 0xff,
    simplexNetCompleteSetsLots: 0n,
    isSimplexMarket: false,
    simplexInitMask: 0,
    upperStrikeMicroUsdc: 0n,
    simplexLastBoundaryMicro: 0n,
    simplexSettledSpotMicro: 0n,
    simplexCreatorPrefix: 0n,
    simplexEmergencyVoid: false,
    isEmergencyVoided: false,
    ...overrides,
  };
  return { marketPda, market };
}

function makeStructuredNoteFixture(
  overrides: Partial<StructuredNoteSeriesData> = {},
  structuredProgramId: PublicKey = STRUCTURED_PROGRAM_ID
): { readonly seriesPda: PublicKey; readonly series: StructuredNoteSeriesData } {
  const seriesId = overrides.seriesId ?? 9001n;
  const { address: seriesPda, bump } = deriveStructuredSeriesPda(seriesId, structuredProgramId);
  const creator = Keypair.generate().publicKey;
  const receiptMint = Keypair.generate().publicKey;
  const marginAccount = Keypair.generate().publicKey;
  const usdcVault = Keypair.generate().publicKey;
  const spotVault = Keypair.generate().publicKey;

  const series: StructuredNoteSeriesData = {
    discriminator: DISC_STRUCTURED_NOTE_SERIES,
    seriesId,
    creator: creator.toBase58(),
    creatorBytes: creator.toBytes(),
    receiptMint: receiptMint.toBase58(),
    receiptMintBytes: receiptMint.toBytes(),
    marginAccount: marginAccount.toBase58(),
    marginAccountBytes: marginAccount.toBytes(),
    usdcVault: usdcVault.toBase58(),
    usdcVaultBytes: usdcVault.toBytes(),
    navPerShareMicro: 1_000_000n,
    totalSharesMinted: 100_000n,
    totalPrincipalUsdcMicro: 100_000_000_000n,
    reserveBufferUsdcMicro: 0n,
    unvestedDiscountPoolMicro: 0n,
    cliffVestEndTsS: 0n,
    expiryTsS: 1_760_000_000n,
    nextObsTsS: 1_755_000_000n,
    obsDeferStartTsS: 0n,
    lastFundingCheckTsS: 0n,
    strikePriceMicro: 100_000_000n,
    barrierKiMicro: 80_000_000n,
    couponBps: 1_200,
    earlyExitFeeBps: 50,
    templateKind: NoteTemplateKind.SolAutocallable,
    seriesType: SERIES_TYPE_FIXED,
    status: SERIES_STATUS_ACTIVE,
    obsIndex: 0,
    obsCount: 4,
    negFundingStreak8h: 0,
    legCount: 2,
    bump,
    authBump: 254,
    mintBump: 253,
    legs: [],
    settledSpotMicro: 0n,
    settledPayoutPerShareMicro: 0n,
    pythLazerFeedId: 6,
    riskGroupId: 0,
    knockInTriggered: false,
    couponsPaidCount: 0,
    circuitBreakerTripped: false,
    spotCollateralVault: spotVault.toBase58(),
    spotCollateralVaultBytes: spotVault.toBytes(),
    accruedSpreadUsdcMicro: 0n,
    ...overrides,
  };
  return { seriesPda, series };
}

// ============================================================================
// TEST SUITE 1: EXACT SUM-TREE MERKLE HASH & RUST PARITY
// ============================================================================

describe("Sum-Tree Merkle Hash & Rust Parity (genesis.rs)", () => {
  test("exact domain-separated leaf, node, commit, and histogram SHA-256 parity", () => {
    const auctionPk = Keypair.generate().publicKey;
    const bidderPk = Keypair.generate().publicKey;
    const salt = makeSalt(99);
    const bidSeq = 7;
    const maxPriceMicro = 2_500_000n;
    const escrowMicro = 15_000_000n;
    const bucketIdx = 12;

    // Independent SHA-256 reference matching `genesis.rs:1142-1162`
    const expectedCommit = new Uint8Array(
      createHash("sha256")
        .update(new TextEncoder().encode(GENESIS_BID_DOMAIN))
        .update(auctionPk.toBytes())
        .update(bidderPk.toBytes())
        .update(u32LeBytes(bidSeq))
        .update(u64LeBytes(maxPriceMicro))
        .update(u64LeBytes(escrowMicro))
        .update(salt)
        .digest()
    );
    const gotCommit = computeBidCommitHash(
      auctionPk,
      bidderPk,
      bidSeq,
      maxPriceMicro,
      escrowMicro,
      salt
    );
    expect(bytesEqual(gotCommit, expectedCommit)).toBe(true);

    // Independent SHA-256 reference matching `genesis.rs:1207-1225`
    const expectedLeaf = new Uint8Array(
      createHash("sha256")
        .update(new TextEncoder().encode(SUM_LEAF_DOMAIN))
        .update(bidderPk.toBytes())
        .update(u32LeBytes(bidSeq))
        .update(Uint8Array.of(bucketIdx))
        .update(u64LeBytes(escrowMicro))
        .update(gotCommit)
        .digest()
    );
    const gotLeaf = sumTreeLeafHash(bidderPk, bidSeq, bucketIdx, escrowMicro, gotCommit);
    expect(bytesEqual(gotLeaf, expectedLeaf)).toBe(true);

    // Independent SHA-256 reference matching `genesis.rs:1229-1250`
    const rightHash = new Uint8Array(32).fill(0xab);
    const expectedNode = new Uint8Array(
      createHash("sha256")
        .update(new TextEncoder().encode(SUM_NODE_DOMAIN))
        .update(gotLeaf)
        .update(u32LeBytes(1))
        .update(u64LeBytes(escrowMicro))
        .update(rightHash)
        .update(u32LeBytes(0))
        .update(u64LeBytes(0n))
        .digest()
    );
    const gotNode = sumTreeNodeHash(gotLeaf, 1, escrowMicro, rightHash, 0, 0n);
    expect(bytesEqual(gotNode, expectedNode)).toBe(true);

    // Histogram hash parity (`genesis.rs:196-204`)
    const hist = new Array<bigint>(GENESIS_NUM_BUCKETS).fill(0n);
    hist[0] = 1_234_567n;
    hist[127] = 9_876_543n;
    const hRef = createHash("sha256");
    for (const v of hist) hRef.update(u64LeBytes(v));
    expect(bytesEqual(hashPriceHistogramUsdc(hist), new Uint8Array(hRef.digest()))).toBe(true);
  });

  test("canonicalSumTreeDepth and prediction target tick grid parity", () => {
    expect(canonicalSumTreeDepth(0)).toBe(0);
    expect(canonicalSumTreeDepth(1)).toBe(0);
    expect(canonicalSumTreeDepth(2)).toBe(1);
    expect(canonicalSumTreeDepth(3)).toBe(2);
    expect(canonicalSumTreeDepth(4)).toBe(2);
    expect(canonicalSumTreeDepth(5)).toBe(3);
    expect(canonicalSumTreeDepth(65_536)).toBe(16);

    const spotGrid = initBucketTickGrid(1_000_000n, 250);
    expect(spotGrid[0]).toBe(1_000_000n);
    expect(spotGrid[1]).toBe(1_025_000n);
    expect(spotGrid.length).toBe(GENESIS_NUM_BUCKETS);

    const predGrid = initBucketTickGridForTarget(100_000n, 250, GENESIS_TARGET_PREDICTION);
    expect(predGrid[0]).toBe(100_000n);
    for (const px of predGrid) {
      expect(px <= 1_000_000n).toBe(true);
    }
    expect(findBucketIdxForTarget(predGrid, 1_000_001n, GENESIS_TARGET_PREDICTION)).toBeNull();
    expect(findBucketIdxForTarget(predGrid, 50_000n, GENESIS_TARGET_PREDICTION)).toBeNull();
    expect(findBucketIdxForTarget(predGrid, 100_000n, GENESIS_TARGET_PREDICTION)).toBe(0);
  });

  test("Sum-Tree inclusion verifier rejects high-bit leafIndex aliasing and tampered sums", () => {
    const bidder = Keypair.generate().publicKey;
    const commit = makeSalt(5);
    const leaf0 = makeStructuredActiveLeaf({
      leafIndex: 0,
      bidderBytes: bidder.toBytes(),
      bidSeq: 0,
      bucketIdx: 4,
      escrowUsdcMicro: 10_000_000n,
      bidCommit: commit,
    });
    const tree = buildSumTreeFromLeaves([leaf0, makeEmptyLeaf(1)], 1);
    const sibs = tree.getSiblings(0);

    expect(
      verifySumTreeInclusion({
        rootHash: tree.rootHash,
        rootCount: tree.rootCount,
        rootSum: tree.rootSum,
        bidder,
        bidSeq: 0,
        bucketIdx: 4,
        escrowUsdcMicro: 10_000_000n,
        bidCommit: commit,
        siblings: sibs,
        leafIndex: 0,
      })
    ).toBe(true);

    // High-bit alias (`leafIndex = 2` on depth-1 tree) MUST fail (`idx != 0` after loop)
    expect(
      verifySumTreeRawLeafInclusion({
        rootHash: tree.rootHash,
        rootCount: tree.rootCount,
        rootSum: tree.rootSum,
        leafHash: leaf0.hash,
        leafCount: 1,
        leafSum: 10_000_000n,
        siblings: sibs,
        leafIndex: 2,
      })
    ).toBe(false);

    // Tampered root sum MUST fail
    expect(
      verifySumTreeRawLeafInclusion({
        rootHash: tree.rootHash,
        rootCount: tree.rootCount,
        rootSum: tree.rootSum + 1n,
        leafHash: leaf0.hash,
        leafCount: 1,
        leafSum: 10_000_000n,
        siblings: sibs,
        leafIndex: 0,
      })
    ).toBe(false);
  });
});

// ============================================================================
// TEST SUITE 2: ALL 4 `0x8C` FRAUD MODES + 50-SLOT WINDOW + SDK BYTE PARITY
// ============================================================================

describe("0x8C ChallengeTeeSettlement 4-Mode Detector & 50-Slot Window", () => {
  test("honest settlement including below-floor (0xFF) bid yields zero false positives", () => {
    const s = buildHonestP1Scenario();
    const res = auditFairGenesisSettlement({
      auctionPda: s.auctionPda,
      auction: s.auction,
      observedBids: s.observedBids,
      teePublishedLeaves: s.canonicalLeaves,
      currentSlot: s.auction.challengeEndSlot - 10n,
      challenger: s.challenger,
      challengerUsdcAta: s.challengerUsdcAta,
    });
    expect(res.windowStatus).toBe("OPEN");
    expect(res.slotsRemainingInWindow).toBe(10n);
    expect(res.rootMatchesCanonical).toBe(true);
    expect(res.teeTreeMatchesOnChainRoot).toBe(true);
    expect(res.histogramAudit.isConsistent).toBe(true);
    expect(res.histogramAudit.expectedBelowFloorMicro).toBe(30_000_000n);
    expect(res.detectedFrauds.length).toBe(0);
    expect(res.bestChallenge).toBeNull();
  });

  test("Mode 0: global rootBidCount / rootTotalEscrowMicro mismatch + byte-exact 0x8C encoding", () => {
    const s = buildHonestP1Scenario();
    const tamperedAuction: FairGenesisAuctionData = {
      ...s.auction,
      rootBidCount: 2, // actual active = 3
    };
    const res = auditFairGenesisSettlement({
      auctionPda: s.auctionPda,
      auction: tamperedAuction,
      observedBids: s.observedBids,
      currentSlot: s.auction.challengeEndSlot - 1n,
      challenger: s.challenger,
      challengerUsdcAta: s.challengerUsdcAta,
    });

    expect(res.bestChallenge).not.toBeNull();
    const fraud = res.bestChallenge!;
    expect(fraud.mode).toBe(CHALLENGE_MODE_GLOBAL_MISMATCH);
    expect(fraud.code).toBe("MODE0_GLOBAL_COUNT_OR_SUM_MISMATCH");
    expect(fraud.estimatedBountyMicro).toBe(250_000_000n); // 50% of $500 bond
    expect(fraud.instruction.data[0]).toBe(StructuredOpcode.ChallengeTeeSettlement);
    expect(fraud.instruction.keys.length).toBe(7);
    expect(
      bytesEqual(
        new Uint8Array(fraud.instruction.data),
        encodeChallengeTeeSettlementIx(fraud.challengeArgs)
      )
    ).toBe(true);
  });

  test("Mode 1A (omitted dummy), Mode 1B (wrong escrow), and Mode 1C (substituted/invalid bucket)", () => {
    const s = buildHonestP1Scenario();

    // --- Mode 1A: TEE replaces active bid seq=1 with empty leaf (count=0, sum=0) ---
    const leaves1A = [...s.canonicalLeaves];
    leaves1A[1] = makeEmptyLeaf(1);
    const tree1A = buildSumTreeFromLeaves(leaves1A, 2);
    const res1A = auditFairGenesisSettlement({
      auctionPda: s.auctionPda,
      auction: {
        ...s.auction,
        sumTreeRoot: tree1A.rootHash,
        rootBidCount: tree1A.rootCount,
        rootTotalEscrowMicro: tree1A.rootSum,
      },
      observedBids: s.observedBids,
      teePublishedLeaves: leaves1A,
      currentSlot: s.auction.challengeEndSlot - 5n,
      challenger: s.challenger,
      challengerUsdcAta: s.challengerUsdcAta,
    });
    const f1A = res1A.detectedFrauds.find((f) => f.code === "MODE1_ACTIVE_BID_OMITTED_DUMMY");
    expect(f1A).toBeDefined();
    expect(f1A!.mode).toBe(CHALLENGE_MODE_LEAF_OMISSION_OR_SUBSTITUTION);
    expect(f1A!.leafIndex).toBe(1);
    expect(f1A!.challengeArgs.claimedLeafCount).toBe(0);
    expect(
      bytesEqual(
        new Uint8Array(f1A!.instruction.data),
        encodeChallengeTeeSettlementIx(f1A!.challengeArgs)
      )
    ).toBe(true);

    // --- Mode 1B: TEE deflates bid seq=0 escrow from 50M to 49M and inflates seq=1 to 81M (global sum matches!) ---
    const leaves1B = [...s.canonicalLeaves];
    const r0 = s.observedBids[0]!.receipt;
    const r1 = s.observedBids[1]!.receipt;
    leaves1B[0] = makeStructuredActiveLeaf({
      leafIndex: 0,
      bidderBytes: r0.bidderBytes,
      bidSeq: 0,
      bucketIdx: 10,
      escrowUsdcMicro: 49_000_000n,
      bidCommit: r0.bidCommit,
    });
    leaves1B[1] = makeStructuredActiveLeaf({
      leafIndex: 1,
      bidderBytes: r1.bidderBytes,
      bidSeq: 1,
      bucketIdx: 20,
      escrowUsdcMicro: 81_000_000n,
      bidCommit: r1.bidCommit,
    });
    const tree1B = buildSumTreeFromLeaves(leaves1B, 2);
    const res1B = auditFairGenesisSettlement({
      auctionPda: s.auctionPda,
      auction: {
        ...s.auction,
        sumTreeRoot: tree1B.rootHash,
        rootBidCount: tree1B.rootCount,
        rootTotalEscrowMicro: tree1B.rootSum,
      },
      observedBids: s.observedBids,
      teePublishedLeaves: leaves1B,
      currentSlot: s.auction.challengeEndSlot - 5n,
      challenger: s.challenger,
      challengerUsdcAta: s.challengerUsdcAta,
    });
    const f1B = res1B.detectedFrauds.find((f) => f.code === "MODE1_ACTIVE_BID_WRONG_ESCROW");
    expect(f1B).toBeDefined();
    expect(f1B!.mode).toBe(1);
    expect(f1B!.challengeArgs.claimedEscrowMicro).toBe(49_000_000n);
    expect(
      bytesEqual(
        new Uint8Array(f1B!.instruction.data),
        encodeChallengeTeeSettlementIx(f1B!.challengeArgs)
      )
    ).toBe(true);

    // --- Mode 1C: TEE puts invalid bucketIdx = 200 (neither < 128 nor 0xFF) with exact escrow ---
    const leaves1C = [...s.canonicalLeaves];
    leaves1C[0] = makeStructuredActiveLeaf({
      leafIndex: 0,
      bidderBytes: r0.bidderBytes,
      bidSeq: 0,
      bucketIdx: 200,
      escrowUsdcMicro: 50_000_000n,
      bidCommit: r0.bidCommit,
    });
    const tree1C = buildSumTreeFromLeaves(leaves1C, 2);
    const res1C = auditFairGenesisSettlement({
      auctionPda: s.auctionPda,
      auction: {
        ...s.auction,
        sumTreeRoot: tree1C.rootHash,
        rootBidCount: tree1C.rootCount,
        rootTotalEscrowMicro: tree1C.rootSum,
      },
      observedBids: s.observedBids,
      teePublishedLeaves: leaves1C,
      currentSlot: s.auction.challengeEndSlot - 5n,
      challenger: s.challenger,
      challengerUsdcAta: s.challengerUsdcAta,
    });
    const f1C = res1C.detectedFrauds.find(
      (f) => f.code === "MODE1_ACTIVE_BID_SUBSTITUTED_OR_INVALID_BUCKET"
    );
    expect(f1C).toBeDefined();
    expect(f1C!.mode).toBe(1);
    expect(f1C!.challengeArgs.claimedBucketIdx).toBe(200);
    // 1 opcode + 24 hdr + 2*48 siblings + 68 trailing (commit32 + bidder32 + bidSeq4) = 189 B
    expect(f1C!.instruction.data.length).toBe(1 + 24 + 2 * 48 + 68);
    expect(
      bytesEqual(
        new Uint8Array(f1C!.instruction.data),
        encodeChallengeTeeSettlementIx(f1C!.challengeArgs)
      )
    ).toBe(true);
  });

  test("Mode 2A (structured mis-bucket reveal) and Mode 2B (raw leaf hash corruption)", () => {
    const s = buildHonestP1Scenario();
    const r0 = s.observedBids[0]!.receipt;

    // --- Mode 2A: TEE shifts bid seq=0 from canonical bucket 10 -> bucket 2 ---
    const leaves2A = [...s.canonicalLeaves];
    leaves2A[0] = makeStructuredActiveLeaf({
      leafIndex: 0,
      bidderBytes: r0.bidderBytes,
      bidSeq: 0,
      bucketIdx: 2,
      escrowUsdcMicro: 50_000_000n,
      bidCommit: r0.bidCommit,
    });
    const tree2A = buildSumTreeFromLeaves(leaves2A, 2);
    const res2A = auditFairGenesisSettlement({
      auctionPda: s.auctionPda,
      auction: {
        ...s.auction,
        sumTreeRoot: tree2A.rootHash,
        rootBidCount: tree2A.rootCount,
        rootTotalEscrowMicro: tree2A.rootSum,
      },
      observedBids: s.observedBids,
      teePublishedLeaves: leaves2A,
      currentSlot: s.auction.challengeEndSlot - 5n,
      challenger: s.challenger,
      challengerUsdcAta: s.challengerUsdcAta,
    });
    const f2A = res2A.detectedFrauds.find((f) => f.code === "MODE2_MISBUCKET_STRUCTURED_REVEAL");
    expect(f2A).toBeDefined();
    expect(f2A!.mode).toBe(CHALLENGE_MODE_MISBUCKET_REVEAL);
    expect(f2A!.challengeArgs.claimedBucketIdx).toBe(2);
    // 1 opcode + 24 hdr + 2*48 siblings + 40 reveal = 161 B
    expect(f2A!.instruction.data.length).toBe(1 + 24 + 2 * 48 + 40);
    expect(
      bytesEqual(
        new Uint8Array(f2A!.instruction.data),
        encodeChallengeTeeSettlementIx(f2A!.challengeArgs)
      )
    ).toBe(true);

    // --- Mode 2B: TEE puts raw garbage 32B hash at seq=0 (count=1, sum=50M) ---
    const leaves2B = [...s.canonicalLeaves];
    const fakeRawHash = new Uint8Array(32).fill(0xfe);
    leaves2B[0] = {
      leafIndex: 0,
      hash: fakeRawHash,
      count: 1,
      sumUsdcMicro: 50_000_000n,
    };
    const tree2B = buildSumTreeFromLeaves(leaves2B, 2);
    const res2B = auditFairGenesisSettlement({
      auctionPda: s.auctionPda,
      auction: {
        ...s.auction,
        sumTreeRoot: tree2B.rootHash,
        rootBidCount: tree2B.rootCount,
        rootTotalEscrowMicro: tree2B.rootSum,
      },
      observedBids: s.observedBids,
      teePublishedLeaves: leaves2B,
      currentSlot: s.auction.challengeEndSlot - 5n,
      challenger: s.challenger,
      challengerUsdcAta: s.challengerUsdcAta,
    });
    const f2B = res2B.detectedFrauds.find((f) => f.code === "MODE2_MISBUCKET_RAW_LEAF_CORRUPTION");
    expect(f2B).toBeDefined();
    expect(f2B!.mode).toBe(2);
    // 1 opcode + 24 hdr + 2*48 siblings + 40 reveal + 32 rawLeafHash = 193 B
    expect(f2B!.instruction.data.length).toBe(1 + 24 + 2 * 48 + 72);
    expect(
      bytesEqual(
        new Uint8Array(f2B!.instruction.data),
        encodeChallengeTeeSettlementIx(f2B!.challengeArgs)
      )
    ).toBe(true);
  });

  test("Mode 3A (phantom leaf >= p1EndBidSeq) and Mode 3B (cancelled bid included)", () => {
    const s = buildHonestP1Scenario();

    // --- Mode 3A: Phantom non-zero leaf at padding slot leafIndex = 3 >= p1EndBidSeq = 3 ---
    const leaves3A = [...s.canonicalLeaves];
    leaves3A[3] = {
      leafIndex: 3,
      hash: new Uint8Array(32).fill(0x55),
      count: 1,
      sumUsdcMicro: 10_000_000n,
    };
    const tree3A = buildSumTreeFromLeaves(leaves3A, 2);
    const res3A = auditFairGenesisSettlement({
      auctionPda: s.auctionPda,
      auction: {
        ...s.auction,
        sumTreeRoot: tree3A.rootHash,
        rootBidCount: tree3A.rootCount,
        rootTotalEscrowMicro: tree3A.rootSum,
      },
      observedBids: s.observedBids,
      teePublishedLeaves: leaves3A,
      currentSlot: s.auction.challengeEndSlot - 5n,
      challenger: s.challenger,
      challengerUsdcAta: s.challengerUsdcAta,
    });
    const f3A = res3A.detectedFrauds.find((f) => f.code === "MODE3_PHANTOM_LEAF_OUT_OF_RANGE");
    expect(f3A).toBeDefined();
    expect(f3A!.mode).toBe(CHALLENGE_MODE_PHANTOM_OR_CANCELLED_LEAF);
    expect(f3A!.leafIndex).toBe(3);
    // `genesis_handlers.rs:746`: `need_receipt = false` -> placeholder `auctionPda` at key [4]
    expect(f3A!.instruction.keys[4]!.pubkey.equals(s.auctionPda)).toBe(true);
    expect(
      bytesEqual(
        new Uint8Array(f3A!.instruction.data),
        encodeChallengeTeeSettlementIx(f3A!.challengeArgs)
      )
    ).toBe(true);

    // --- Mode 3B: Cancelled receipt at seq=1 included by TEE with non-zero escrow ---
    const cancelledBidder = Keypair.generate().publicKey;
    const cancelledObs = makeBidReceipt({
      auctionPda: s.auctionPda,
      auctionId: s.auction.auctionId,
      bidder: cancelledBidder,
      bidSeq: 1,
      escrowUsdcMicro: 80_000_000n,
      maxPriceMicro: s.auction.bucketTickPricesMicro[20]!,
      salt: makeSalt(22),
      status: BID_STATUS_CANCELLED,
    });
    const observedWithCancelled: ObservedBidReceipt[] = [
      s.observedBids[0]!,
      cancelledObs,
      s.observedBids[2]!,
    ];
    const leaves3B = [...s.canonicalLeaves];
    leaves3B[1] = {
      leafIndex: 1,
      hash: new Uint8Array(32).fill(0x77),
      count: 1,
      sumUsdcMicro: 80_000_000n,
    };
    const tree3B = buildSumTreeFromLeaves(leaves3B, 2);
    const res3B = auditFairGenesisSettlement({
      auctionPda: s.auctionPda,
      auction: {
        ...s.auction,
        cancelledCount: 1,
        totalEscrowedUsdcMicro: 80_000_000n,
        sumTreeRoot: tree3B.rootHash,
        rootBidCount: tree3B.rootCount,
        rootTotalEscrowMicro: tree3B.rootSum,
      },
      observedBids: observedWithCancelled,
      teePublishedLeaves: leaves3B,
      currentSlot: s.auction.challengeEndSlot - 5n,
      challenger: s.challenger,
      challengerUsdcAta: s.challengerUsdcAta,
    });
    const f3B = res3B.detectedFrauds.find((f) => f.code === "MODE3_CANCELLED_BID_INCLUDED");
    expect(f3B).toBeDefined();
    expect(f3B!.mode).toBe(3);
    expect(f3B!.leafIndex).toBe(1);
    expect(f3B!.instruction.keys[4]!.pubkey.equals(cancelledObs.address!)).toBe(true);
    expect(
      bytesEqual(
        new Uint8Array(f3B!.instruction.data),
        encodeChallengeTeeSettlementIx(f3B!.challengeArgs)
      )
    ).toBe(true);
  });

  test("strictly respects 50-slot challenge window (fires inside, skips at/after expiry or teeSlashed)", () => {
    const s = buildHonestP1Scenario();
    const fraudulentAuction: FairGenesisAuctionData = {
      ...s.auction,
      rootBidCount: 0, // blatant Mode 0 fraud
    };

    // Inside window (`challengeEndSlot - 1`) -> fires
    const inside = auditFairGenesisSettlement({
      auctionPda: s.auctionPda,
      auction: fraudulentAuction,
      observedBids: s.observedBids,
      currentSlot: fraudulentAuction.challengeEndSlot - 1n,
      challenger: s.challenger,
      challengerUsdcAta: s.challengerUsdcAta,
    });
    expect(inside.windowStatus).toBe("OPEN");
    expect(inside.bestChallenge).not.toBeNull();

    // Exact boundary (`currentSlot === challengeEndSlot`) -> EXPIRED, skips!
    const atBoundary = auditFairGenesisSettlement({
      auctionPda: s.auctionPda,
      auction: fraudulentAuction,
      observedBids: s.observedBids,
      currentSlot: fraudulentAuction.challengeEndSlot,
      challenger: s.challenger,
      challengerUsdcAta: s.challengerUsdcAta,
    });
    expect(atBoundary.windowStatus).toBe("EXPIRED");
    expect(atBoundary.detectedFrauds.length).toBe(0);
    expect(atBoundary.bestChallenge).toBeNull();

    // Already slashed (`teeSlashed === true`) -> ALREADY_SLASHED, skips!
    const slashed = auditFairGenesisSettlement({
      auctionPda: s.auctionPda,
      auction: { ...fraudulentAuction, teeSlashed: true },
      observedBids: s.observedBids,
      currentSlot: fraudulentAuction.challengeEndSlot - 10n,
      challenger: s.challenger,
      challengerUsdcAta: s.challengerUsdcAta,
    });
    expect(slashed.windowStatus).toBe("ALREADY_SLASHED");
    expect(slashed.detectedFrauds.length).toBe(0);
    expect(slashed.bestChallenge).toBeNull();
  });
});

// ============================================================================
// TEST SUITE 3: FAIR-GENESIS LIVENESS (`0x8D:5`, `0x8D` MTU, `0x90`)
// ============================================================================

describe("Fair-Genesis Liveness (Offline TEE 0x8D:5, Fallback Reveal MTU, Aborted POL 0x90)", () => {
  test("offline TEE timeout 0x8D:5 fires strictly after wMaxSlot + 50 with callerUsdcAta bounty", () => {
    const caller = Keypair.generate().publicKey;
    const callerAta = Keypair.generate().publicKey;
    const { auctionPda, auction } = makeAuctionFixture({
      phase: GenesisPhase.P1Open,
      wMaxSlot: 2_000n,
      teeBondMicro: 500_000_000n,
    });

    // At exact boundary `wMaxSlot + 50` -> MUST NOT fire (`current_slot <= timeout_slot` rejects on-chain)
    expect(
      evaluateOfflineTeeTimeout({
        auctionPda,
        auction,
        currentSlot: 2_050n,
        caller,
        callerUsdcAta: callerAta,
      })
    ).toBeNull();

    // At `wMaxSlot + 51` -> fires `0x8D (finalizeEpoch = 5)`
    const plan = evaluateOfflineTeeTimeout({
      auctionPda,
      auction,
      currentSlot: 2_051n,
      caller,
      callerUsdcAta: callerAta,
    });
    expect(plan).not.toBeNull();
    expect(plan!.estimatedBountyMicro).toBe(250_000_000n);
    expect(plan!.instruction.data[0]).toBe(StructuredOpcode.RevealAndClearGenesisBatch);
    expect(plan!.instruction.data[1]).toBe(0); // item_count lo
    expect(plan!.instruction.data[2]).toBe(0); // item_count hi
    expect(plan!.instruction.data[3]).toBe(FinalizeEpoch.TeeOfflineSlash); // 5
    expect(plan!.instruction.keys.length).toBe(6);
    expect(plan!.instruction.keys[5]!.pubkey.equals(callerAta)).toBe(true);
    expect(plan!.instruction.keys[5]!.isWritable).toBe(true);
  });

  test("fallback reveal batcher chunks <= 16 (No-ALT) / <= 40 (ALT) strictly under 1,232 B MTU", () => {
    const caller = Keypair.generate().publicKey;
    const { auctionPda, auction } = makeAuctionFixture({
      auctionId: 88n,
      phase: GenesisPhase.TeeFallbackReveal,
      teeSlashed: true,
      minSlotDelay: 10n,
      p2EndSlot: 3_000n,
      effectiveP2RevealEndSlot: 3_110n,
      bidCount: 25,
      unrevealedCommittedCount: 25,
    });

    const candidates: FallbackRevealCandidate[] = [];
    for (let seq = 0; seq < 25; seq += 1) {
      const bidder = Keypair.generate().publicKey;
      const obs = makeBidReceipt({
        auctionPda,
        auctionId: 88n,
        bidder,
        bidSeq: seq,
        escrowUsdcMicro: 5_000_000n,
        maxPriceMicro: auction.bucketTickPricesMicro[5]!,
        salt: makeSalt(100 + seq),
        commitSlot: 2_500n,
      });
      candidates.push({
        bidReceiptPda: obs.address,
        bidderUsdcAta: Keypair.generate().publicKey,
        receipt: obs.receipt,
        reveal: obs.reveal,
      });
    }

    // Add 2 adversarial candidates that MUST be excluded:
    // (a) violates `minSlotDelay` (`commitSlot = 3_050 > 3_050 - 10`)
    const tooFresh = makeBidReceipt({
      auctionPda,
      auctionId: 88n,
      bidder: Keypair.generate().publicKey,
      bidSeq: 25,
      escrowUsdcMicro: 5_000_000n,
      maxPriceMicro: auction.bucketTickPricesMicro[5]!,
      salt: makeSalt(200),
      commitSlot: 3_045n,
    });
    candidates.push({
      bidReceiptPda: tooFresh.address,
      bidderUsdcAta: Keypair.generate().publicKey,
      receipt: tooFresh.receipt,
      reveal: tooFresh.reveal,
    });
    // (b) corrupted reveal salt
    const badSalt = makeBidReceipt({
      auctionPda,
      auctionId: 88n,
      bidder: Keypair.generate().publicKey,
      bidSeq: 26,
      escrowUsdcMicro: 5_000_000n,
      maxPriceMicro: auction.bucketTickPricesMicro[5]!,
      salt: makeSalt(201),
      commitSlot: 2_500n,
    });
    candidates.push({
      bidReceiptPda: badSalt.address,
      bidderUsdcAta: Keypair.generate().publicKey,
      receipt: badSalt.receipt,
      reveal: { ...badSalt.reveal!, salt: makeSalt(999) },
    });

    // No-ALT chunking (post p2EndSlot, multi-group >16 committed bids before p2ClearingLocked):
    // MUST emit FinalizeEpoch.Partial (0) on all reveal batches so genesis_handlers.rs:1769 never reverts!
    const noAltBatches = buildFallbackRevealBatches({
      auctionPda,
      auction,
      candidates,
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });
    const noAltTotal = noAltBatches.reduce((acc, b) => acc + b.totalItems, 0);
    expect(noAltTotal).toBe(25);
    expect(noAltBatches.length).toBeGreaterThan(1);
    for (const batch of noAltBatches) {
      expect(batch.totalItems).toBeLessThanOrEqual(MAX_FALLBACK_REVEALS_NO_ALT);
      expect(batch.estimatedBytes).toBeLessThanOrEqual(SOLANA_TX_MTU_BYTES);
      expect(batch.finalizeEpoch).toBe(FinalizeEpoch.Partial);
      for (const ix of batch.instructions) {
        const itemCount = ix.data[1]! | (ix.data[2]! << 8);
        expect(itemCount).toBeLessThanOrEqual(MAX_REVEAL_ITEMS_PER_IX);
        expect(ix.data[3]).toBe(FinalizeEpoch.Partial);
      }
    }

    // Subsequent settle pass after `p2ClearingLocked = true` on BID_STATUS_REVEALED bids -> emits P2ToSettled (2) on final ix!
    const revealedCandidates: FallbackRevealCandidate[] = candidates
      .slice(0, 25)
      .map((c) => ({
        ...c,
        receipt: {
          ...c.receipt,
          status: BID_STATUS_REVEALED,
          entryPriceMicro: auction.bucketTickPricesMicro[5]!,
        },
      }));
    const settleBatches = buildFallbackRevealBatches({
      auctionPda,
      auction: {
        ...auction,
        p2ClearingLocked: true,
        p2ClearingPriceMicro: auction.anchorFloorPriceMicro,
        p2StrictFillBps: 10_000,
        p2MarginalFillBps: 10_000,
        unrevealedCommittedCount: 0,
      },
      candidates: revealedCandidates,
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });
    expect(settleBatches.length).toBeGreaterThan(1);
    expect(settleBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);
    expect(settleBatches[settleBatches.length - 1]!.finalizeEpoch).toBe(
      FinalizeEpoch.P2ToSettled
    );

    // Single-group (<= 16 committed bids) with unlocked clearing & organicQuorumMicro > 0n:
    // Clean 2-step flow ([Adv P1-3] + [Adv P1-2]):
    // Step 1 (!p2ClearingLocked) unconditionally emits Partial (0) so on-chain locks exact clearing;
    // Step 2 (p2ClearingLocked === true, ready === [], p2RevealedPendingSettle === 0, quorum met)
    // emits 0-item 0x8D(2) (P2ToSettled)!
    const singleGroupStep1 = buildFallbackRevealBatches({
      auctionPda,
      auction: {
        ...auction,
        bidCount: 5,
        unrevealedCommittedCount: 5,
        p2ClearingLocked: false,
        organicQuorumMicro: 20_000_000n,
        totalClearedUsdcMicro: 0n,
      },
      candidates: candidates.slice(0, 5),
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });
    expect(singleGroupStep1.length).toBe(1);
    expect(singleGroupStep1[0]!.instructions.length).toBe(1);
    expect(singleGroupStep1[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);
    expect(singleGroupStep1[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.Partial);

    const singleGroupStep2 = buildFallbackRevealBatches({
      auctionPda,
      auction: {
        ...auction,
        bidCount: 5,
        revealedCount: 5,
        unrevealedCommittedCount: 0,
        p2RevealedPendingSettle: 0,
        p2ClearingLocked: true,
        p2ClearingPriceMicro: auction.anchorFloorPriceMicro,
        organicQuorumMicro: 20_000_000n,
        totalClearedUsdcMicro: 24_000_000n,
      },
      candidates: [],
      currentSlot: 3_051n,
      caller,
      useAlt: false,
    });
    expect(singleGroupStep2.length).toBe(1);
    expect(singleGroupStep2[0]!.totalItems).toBe(0);
    expect(singleGroupStep2[0]!.bidSeqs).toEqual([]);
    expect(singleGroupStep2[0]!.finalizeEpoch).toBe(FinalizeEpoch.P2ToSettled);
    expect(singleGroupStep2[0]!.instructions.length).toBe(1);
    expect(singleGroupStep2[0]!.instructions[0]!.data[0]).toBe(
      StructuredOpcode.RevealAndClearGenesisBatch
    );
    expect(
      singleGroupStep2[0]!.instructions[0]!.data[1]! |
        (singleGroupStep2[0]!.instructions[0]!.data[2]! << 8)
    ).toBe(0);
    expect(singleGroupStep2[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.P2ToSettled);
    expect(singleGroupStep2[0]!.instructions[0]!.keys.length).toBe(5);

    // ALT chunking: packs strictly more items/tx than No-ALT, <= 40 items/tx, <= 16/ix, <= 1,232 B
    const altBatches = buildFallbackRevealBatches({
      auctionPda,
      auction,
      candidates,
      currentSlot: 2_900n, // pre-p2EndSlot -> FinalizeEpoch.RevealOnly (4)
      caller,
      useAlt: true,
    });
    const altTotal = altBatches.reduce((acc, b) => acc + b.totalItems, 0);
    expect(altTotal).toBe(25);
    expect(altBatches.length).toBeLessThan(noAltBatches.length);
    for (const batch of altBatches) {
      expect(batch.totalItems).toBeLessThanOrEqual(MAX_FALLBACK_REVEALS_WITH_ALT);
      expect(batch.estimatedBytes).toBeLessThanOrEqual(SOLANA_TX_MTU_BYTES);
      expect(batch.finalizeEpoch).toBe(FinalizeEpoch.RevealOnly);
      for (const ix of batch.instructions) {
        const itemCount = ix.data[1]! | (ix.data[2]! << 8);
        expect(itemCount).toBeLessThanOrEqual(MAX_REVEAL_ITEMS_PER_IX);
      }
    }
  });

  test("aborted POL sweep emits permissionless 0x90 ClaimTeeBond with [globalConfig, insuranceVault]", () => {
    const caller = Keypair.generate().publicKey;
    const callerAta = Keypair.generate().publicKey;
    const globalConfig = deriveGlobalConfigPda().address;
    const insuranceVault = Keypair.generate().publicKey;

    const { auctionPda, auction } = makeAuctionFixture({
      auctionId: 99n,
      phase: GenesisPhase.Aborted,
      allocatedSupplyLots: 0n,
      totalEscrowedUsdcMicro: 0n,
      polUsdcMicro: 125_000_000n,
    });

    // Blocked while escrow still unrefunded
    expect(
      evaluateAbortedPolSweep({
        auctionPda,
        auction: { ...auction, totalEscrowedUsdcMicro: 1n },
        caller,
        callerUsdcAta: callerAta,
        globalConfig,
        insuranceVault,
      })
    ).toBeNull();

    const sweep = evaluateAbortedPolSweep({
      auctionPda,
      auction,
      caller,
      callerUsdcAta: callerAta,
      globalConfig,
      insuranceVault,
    });
    expect(sweep).not.toBeNull();
    expect(sweep!.polUsdcMicro).toBe(125_000_000n);
    expect(sweep!.instruction.data.length).toBe(1);
    expect(sweep!.instruction.data[0]).toBe(StructuredOpcode.ClaimTeeBond);
    expect(sweep!.instruction.keys.length).toBe(8);
    expect(sweep!.instruction.keys[6]!.pubkey.equals(globalConfig)).toBe(true);
    expect(sweep!.instruction.keys[6]!.isWritable).toBe(false);
    expect(sweep!.instruction.keys[7]!.pubkey.equals(insuranceVault)).toBe(true);
    expect(sweep!.instruction.keys[7]!.isWritable).toBe(true);
  });
});

// ============================================================================
// TEST SUITE 4: MTUVE STALE-TICKET PRUNE (`0x35:3`) -> EPOCH ROTATION (`0x35:6`)
// ============================================================================

describe("MTUVE Epoch-Rotation & Stale-Ticket Liveness (0x35:3 -> 0x35:6)", () => {
  test("prunes stale tickets via 0x35:3 while blocking 0x35:6, then emits 3-seed 0x35:6 once drained", () => {
    const caller = Keypair.generate().publicKey;
    const callerAta = Keypair.generate().publicKey;
    const admin = Keypair.generate().publicKey;
    const owner = Keypair.generate().publicKey;
    const { trancheVaultPda, vault } = makeTrancheVaultFixture({
      trancheKind: TrancheKind.MLp,
      shareEpoch: 2n,
      activeMintEpoch: 1n,
      realizedEquityMicro: 0n,
      queuedSharesTotal: 5_000_000n,
      totalTicketsActive: 1n,
    });

    const { address: ticketPda, bump: ticketBump } = deriveWithdrawTicketPda(
      trancheVaultPda,
      owner,
      4n
    );
    const staleTicket: WithdrawNoticeTicketData = {
      discriminator: DISC_WITHDRAW_TICKET,
      trancheVault: trancheVaultPda.toBase58(),
      trancheVaultBytes: trancheVaultPda.toBytes(),
      owner: owner.toBase58(),
      ownerBytes: owner.toBytes(),
      shares: 5_000_000n,
      ticketId: 4n,
      requestedTsS: 1_750_000_000n,
      earliestSettleTsS: 1_750_086_400n,
      shareEpochAtReq: 1n, // Stale (< vault.shareEpoch = 2n)!
      trancheKind: TrancheKind.MLp,
      bump: ticketBump,
      status: TICKET_STATUS_QUEUED,
      flags: 0,
      appliedHaircutBps: 0,
    };

    // Step 1: Ticket still active -> emits 0x35:3 prune, blocks 0x35:6 rotation
    // Stale-epoch ticket (`shareEpochAtReq < vault.shareEpoch`) is immediately prunable even BEFORE `earliestSettleTsS`!
    const step1 = evaluateMtuveEpochLiveness({
      trancheVaultPda,
      vault,
      tickets: [{ address: ticketPda, ticket: staleTicket }],
      nowTsS: staleTicket.earliestSettleTsS - 10_000n,
      caller,
      callerUsdcAta: callerAta,
      adminAuthority: admin,
    });
    expect(step1.epochRotationPending).toBe(true);
    expect(step1.staleTicketPrunes.length).toBe(1);
    expect(step1.epochRotation).toBeNull();
    expect(step1.rotationBlockedReasons.length).toBe(2);

    const pruneIx = step1.staleTicketPrunes[0]!.instruction;
    expect(pruneIx.data[0]).toBe(Stage2Opcode.ManageTrancheVault);
    expect(pruneIx.data[1]).toBe(TRANCHE_SUBOP_PRUNE_STALE_OR_DUST);
    expect(pruneIx.keys.length).toBe(9);
    expect(pruneIx.keys[3]!.pubkey.equals(ticketPda)).toBe(true);
    expect(pruneIx.keys[8]!.pubkey.equals(SPL_TOKEN_PROGRAM_ID)).toBe(true);

    // Step 2: Queue drained -> emits 0x35:6 with canonical 3-seed PDAs for shareEpoch = 2n!
    const drainedVault: TrancheVaultStateData = {
      ...vault,
      realizedEquityMicro: 0n,
      queuedSharesTotal: 0n,
      totalTicketsActive: 0n,
    };
    const step2 = evaluateMtuveEpochLiveness({
      trancheVaultPda,
      vault: drainedVault,
      tickets: [],
      nowTsS: 1_750_100_000n,
      caller,
      callerUsdcAta: callerAta,
      adminAuthority: admin,
    });
    expect(step2.staleTicketPrunes.length).toBe(0);
    expect(step2.epochRotation).not.toBeNull();
    const rot = step2.epochRotation!;
    const expectedNewMint = deriveTrancheReceiptMintPda(TrancheKind.MLp, PROGRAM_ID, 2n);
    const expectedNewEscrow = deriveTrancheQueueEscrowPda(TrancheKind.MLp, PROGRAM_ID, 2n);

    expect(rot.newReceiptMint.equals(expectedNewMint.address)).toBe(true);
    expect(rot.newQueueEscrow.equals(expectedNewEscrow.address)).toBe(true);
    expect(rot.requiresAdminSigner).toBe(true);
    expect(rot.instruction.data[0]).toBe(Stage2Opcode.ManageTrancheVault);
    expect(rot.instruction.data[1]).toBe(TRANCHE_SUBOP_ROTATE_EPOCH_MINT);
    expect(rot.instruction.data[2]).toBe(TrancheKind.MLp);
    expect(rot.instruction.data[3]).toBe(expectedNewMint.bump);
    expect(rot.instruction.data[4]).toBe(expectedNewEscrow.bump);
    expect(rot.instruction.keys.length).toBe(7);
    expect(rot.instruction.keys[1]!.pubkey.equals(admin)).toBe(true);
    expect(rot.instruction.keys[3]!.pubkey.equals(expectedNewMint.address)).toBe(true);
    expect(rot.instruction.keys[4]!.pubkey.equals(expectedNewEscrow.address)).toBe(true);
    expect(rot.instruction.keys[6]!.pubkey.equals(SYSTEM_PROGRAM_ID)).toBe(true);
  });

  test("MTUVE dust sweep enforces TRANCHE_DUST_SWEEP_SHARES = 1_000_000n and earliestSettleTsS maturity guard", () => {
    expect(TRANCHE_DUST_SWEEP_SHARES).toBe(1_000_000n);
    const caller = Keypair.generate().publicKey;
    const callerAta = Keypair.generate().publicKey;
    const owner = Keypair.generate().publicKey;
    const { trancheVaultPda, vault } = makeTrancheVaultFixture({
      trancheKind: TrancheKind.MLp,
      shareEpoch: 2n,
      activeMintEpoch: 2n,
      queuedSharesTotal: 1_000_000n,
      totalTicketsActive: 1n,
    });
    const { address: ticketPda, bump: ticketBump } = deriveWithdrawTicketPda(
      trancheVaultPda,
      owner,
      9n
    );
    const dustTicket: WithdrawNoticeTicketData = {
      discriminator: DISC_WITHDRAW_TICKET,
      trancheVault: trancheVaultPda.toBase58(),
      trancheVaultBytes: trancheVaultPda.toBytes(),
      owner: owner.toBase58(),
      ownerBytes: owner.toBytes(),
      shares: 1_000_000n, // Exact DUST_SWEEP_SHARES boundary (1.0 share)
      ticketId: 9n,
      requestedTsS: 1_750_000_000n,
      earliestSettleTsS: 1_750_086_400n,
      shareEpochAtReq: 2n, // Current epoch (NOT stale!)
      trancheKind: TrancheKind.MLp,
      bump: ticketBump,
      status: TICKET_STATUS_QUEUED,
      flags: 0,
      appliedHaircutBps: 0,
    };

    // Before maturity (`nowTsS < earliestSettleTsS`) -> MUST NOT sweep dust!
    const preMature = evaluateMtuveEpochLiveness({
      trancheVaultPda,
      vault,
      tickets: [{ address: ticketPda, ticket: dustTicket }],
      nowTsS: dustTicket.earliestSettleTsS - 1n,
      caller,
      callerUsdcAta: callerAta,
    });
    expect(preMature.staleTicketPrunes.length).toBe(0);

    // At maturity (`nowTsS === earliestSettleTsS`) -> sweeps `<= 1_000_000n` as DUST_SWEEP!
    const atMature = evaluateMtuveEpochLiveness({
      trancheVaultPda,
      vault,
      tickets: [{ address: ticketPda, ticket: dustTicket }],
      nowTsS: dustTicket.earliestSettleTsS,
      caller,
      callerUsdcAta: callerAta,
    });
    expect(atMature.staleTicketPrunes.length).toBe(1);
    expect(atMature.staleTicketPrunes[0]!.reason).toBe("DUST_SWEEP");

    // Above threshold (`1_000_001n`) even when matured -> NOT dust!
    const nonDust = evaluateMtuveEpochLiveness({
      trancheVaultPda,
      vault,
      tickets: [{ address: ticketPda, ticket: { ...dustTicket, shares: 1_000_001n } }],
      nowTsS: dustTicket.earliestSettleTsS + 100n,
      caller,
      callerUsdcAta: callerAta,
    });
    expect(nonDust.staleTicketPrunes.length).toBe(0);
  });
});

// ============================================================================
// TEST SUITE 5: DCR & STRUCTURED NOTE LIVENESS (`0x23`, `0x47:7`, `0x83`)
// ============================================================================

describe("DCR & Structured Note Liveness (0x23, 0x47:7, 0x83:0/2/3/4)", () => {
  test("DCR fast-track past unlock -> 0x23; disputed frozen past 14d -> 0x47:7; unresolved past 7d -> 0x47:7", () => {
    const caller = Keypair.generate().publicKey;
    const { marketPda, market } = makeDcrMarketFixture({
      dcrState: DCR_STATE_FAST_TRACK_PENDING,
      fastTrackUnlockTsS: 1_750_000_900n,
      expiryTsS: 1_750_000_000n,
    });

    // Before unlock -> null
    expect(
      evaluateMarketDcrLiveness({ marketPda, market, nowTsS: 1_750_000_899n, caller })
    ).toBeNull();

    // At/after unlock -> 0x23 FinalizeDcrResolution
    const fin = evaluateMarketDcrLiveness({ marketPda, market, nowTsS: 1_750_000_900n, caller });
    expect(fin).not.toBeNull();
    expect(fin!.kind).toBe("DCR_FINALIZE_FAST_TRACK");
    expect(fin!.instruction.data[0]).toBe(MeridianOpcode.FinalizeDcrResolution);
    expect(fin!.instruction.data[1]).toBe(0);

    // Disputed frozen market: blocked before 14d, emits 0x47:7 at expiry + 14d
    const frozenMarket: MarketStateAccount = {
      ...market,
      marketStatus: MARKET_STATUS_FROZEN_DISPUTE,
      dcrState: DCR_STATE_CIRCUIT_BREAKER_FROZEN,
      challengerBondMicroUsdc: 1_000_000_000n,
    };
    expect(
      evaluateMarketDcrLiveness({
        marketPda,
        market: frozenMarket,
        nowTsS: frozenMarket.expiryTsS + DCR_EMERGENCY_VOID_FROZEN_GRACE_S - 1n,
        caller,
      })
    ).toBeNull();

    const voidFrozen = evaluateMarketDcrLiveness({
      marketPda,
      market: frozenMarket,
      nowTsS: frozenMarket.expiryTsS + DCR_EMERGENCY_VOID_FROZEN_GRACE_S,
      caller,
    });
    expect(voidFrozen).not.toBeNull();
    expect(voidFrozen!.kind).toBe("DCR_EMERGENCY_VOID_TIMEOUT");
    expect(voidFrozen!.instruction.data[0]).toBe(MeridianOpcode.ManageMicroSlab);
    expect(voidFrozen!.instruction.data[1]).toBe(MICRO_ACTION_EMERGENCY_VOID);

    // Abandoned unresolved DCR: emits 0x47:7 at expiry + 7d
    const unresolvedMarket: MarketStateAccount = {
      ...market,
      dcrState: DCR_STATE_UNRESOLVED,
      proposerBondMicroUsdc: 0n,
    };
    const voidAbandoned = evaluateMarketDcrLiveness({
      marketPda,
      market: unresolvedMarket,
      nowTsS: unresolvedMarket.expiryTsS + DCR_EMERGENCY_VOID_ABANDONED_GRACE_S,
      caller,
    });
    expect(voidAbandoned).not.toBeNull();
    expect(voidAbandoned!.kind).toBe("DCR_EMERGENCY_VOID_TIMEOUT");
    expect(voidAbandoned!.instruction.data[1]).toBe(MICRO_ACTION_EMERGENCY_VOID);
  });

  test("DCR bond custody enum parity: BOND_CUSTODY_SPL_VAULT (2) vs BOND_CUSTODY_MARGIN (1) vs NONE (0) on 0x23 & 0x47:7", () => {
    expect(BOND_CUSTODY_NONE).toBe(0);
    expect(BOND_CUSTODY_MARGIN).toBe(1);
    expect(BOND_CUSTODY_SPL_VAULT).toBe(2);

    const caller = Keypair.generate().publicKey;
    const insuranceVault = Keypair.generate().publicKey;
    const proposerUsdcAta = Keypair.generate().publicKey;
    const challengerUsdcAta = Keypair.generate().publicKey;
    const simplexAnchorPda = Keypair.generate().publicKey;

    // 1. `0x23` Fast-Track with `bondInMargin = BOND_CUSTODY_SPL_VAULT (2)`:
    //    requires proposer USDC ATA + insuranceVault, appends SPL CPI accounts!
    const { marketPda, market: splFastTrack } = makeDcrMarketFixture({
      dcrState: DCR_STATE_FAST_TRACK_PENDING,
      fastTrackUnlockTsS: 1_750_000_900n,
      bondInMargin: BOND_CUSTODY_SPL_VAULT,
      proposerBondMicroUsdc: 500_000_000n,
    });
    expect(
      evaluateMarketDcrLiveness({
        marketPda,
        market: splFastTrack,
        nowTsS: 1_750_000_900n,
        caller,
      })
    ).toBeNull();

    const finSpl = evaluateMarketDcrLiveness({
      marketPda,
      market: splFastTrack,
      nowTsS: 1_750_000_900n,
      caller,
      insuranceVault,
      proposerUsdcAta,
    });
    expect(finSpl).not.toBeNull();
    expect(finSpl!.kind).toBe("DCR_FINALIZE_FAST_TRACK");
    expect(finSpl!.instruction.keys[4]!.pubkey.equals(proposerUsdcAta)).toBe(true);
    expect(finSpl!.instruction.keys[5]!.pubkey.equals(insuranceVault)).toBe(true);
    expect(finSpl!.instruction.keys[7]!.pubkey.equals(SPL_TOKEN_PROGRAM_ID)).toBe(true);

    // 2. `0x23` Fast-Track with `bondInMargin = BOND_CUSTODY_NONE (0)` is NOT SPL custody:
    const finNone = evaluateMarketDcrLiveness({
      marketPda,
      market: { ...splFastTrack, bondInMargin: BOND_CUSTODY_NONE },
      nowTsS: 1_750_000_900n,
      caller,
    });
    expect(finNone).not.toBeNull();
    expect(finNone!.instruction.keys.some((k) => k.pubkey.equals(SPL_TOKEN_PROGRAM_ID))).toBe(false);

    // 3. `0x47:7` Emergency Void with `bondInMargin = BOND_CUSTODY_SPL_VAULT (2)`:
    //    must NOT pass MarginAccounts, must return null if ATAs missing, and must pass writable anchorMarket + splVoidRefundAccounts!
    const splFrozen: MarketStateAccount = {
      ...splFastTrack,
      marketStatus: MARKET_STATUS_FROZEN_DISPUTE,
      dcrState: DCR_STATE_CIRCUIT_BREAKER_FROZEN,
      bondInMargin: BOND_CUSTODY_SPL_VAULT,
      proposerBondMicroUsdc: 500_000_000n,
      challengerBondMicroUsdc: 1_000_000_000n,
      isSimplexMarket: true,
      simplexOutcomeIdx: 1,
      simplexAnchorMktId: 0x8000,
    };
    const voidNow = splFrozen.expiryTsS + DCR_EMERGENCY_VOID_FROZEN_GRACE_S;

    // Missing challengerUsdcAta -> returns null
    expect(
      evaluateMarketDcrLiveness({
        marketPda,
        market: splFrozen,
        nowTsS: voidNow,
        caller,
        proposerUsdcAta,
        simplexAnchorMarketPda: simplexAnchorPda,
      })
    ).toBeNull();

    // Both ATAs supplied -> emits 0x47:7 with writable anchorMarket + splVoidRefundAccounts (and NO Margin PDAs)
    const voidSpl = evaluateMarketDcrLiveness({
      marketPda,
      market: splFrozen,
      nowTsS: voidNow,
      caller,
      proposerUsdcAta,
      challengerUsdcAta,
      simplexAnchorMarketPda: simplexAnchorPda,
    });
    expect(voidSpl).not.toBeNull();
    const splKeys = voidSpl!.instruction.keys;
    const expectedProposerMargin = deriveMarginAccountPda(splFrozen.dcrProposer, 0).address;
    const expectedChallengerMargin = deriveMarginAccountPda(splFrozen.dcrChallenger, 0).address;
    expect(splKeys.some((k) => k.pubkey.equals(expectedProposerMargin))).toBe(false);
    expect(splKeys.some((k) => k.pubkey.equals(expectedChallengerMargin))).toBe(false);
    expect(splKeys[4]!.pubkey.equals(simplexAnchorPda)).toBe(true);
    expect(splKeys[4]!.isWritable).toBe(true);
    expect(splKeys[5]!.pubkey.equals(new PublicKey(splFrozen.usdcVault))).toBe(true);
    expect(splKeys[5]!.isWritable).toBe(true);
    expect(splKeys[6]!.pubkey.equals(SPL_TOKEN_PROGRAM_ID)).toBe(true);
    expect(splKeys[6]!.isWritable).toBe(false);
    expect(splKeys[7]!.pubkey.equals(proposerUsdcAta)).toBe(true);
    expect(splKeys[7]!.isWritable).toBe(true);
    expect(splKeys[8]!.pubkey.equals(challengerUsdcAta)).toBe(true);
    expect(splKeys[8]!.isWritable).toBe(true);

    // 4. `0x47:7` Emergency Void with `bondInMargin = BOND_CUSTODY_MARGIN (1)`:
    //    passes MarginAccount PDAs and NO SPL refund accounts!
    const marginFrozen: MarketStateAccount = {
      ...splFrozen,
      bondInMargin: BOND_CUSTODY_MARGIN,
    };
    const voidMargin = evaluateMarketDcrLiveness({
      marketPda,
      market: marginFrozen,
      nowTsS: voidNow,
      caller,
      simplexAnchorMarketPda: simplexAnchorPda,
    });
    expect(voidMargin).not.toBeNull();
    const mKeys = voidMargin!.instruction.keys;
    expect(mKeys[4]!.pubkey.equals(simplexAnchorPda)).toBe(true);
    expect(mKeys[4]!.isWritable).toBe(true);
    expect(mKeys[5]!.pubkey.equals(expectedProposerMargin)).toBe(true);
    expect(mKeys[5]!.isWritable).toBe(true);
    expect(mKeys[6]!.pubkey.equals(expectedChallengerMargin)).toBe(true);
    expect(mKeys[6]!.isWritable).toBe(true);
    expect(mKeys.some((k) => k.pubkey.equals(SPL_TOKEN_PROGRAM_ID))).toBe(false);
  });

  test("buildCanonicalSumTree advances commitChainHash across cancelled bids and tracks commitChainComplete", () => {
    const { auctionPda, auction: baseAuction } = makeAuctionFixture({
      auctionId: 555n,
      bidCount: 3,
      p1EndBidSeq: 3,
      cancelledCount: 1,
    });
    const b0 = makeBidReceipt({
      auctionPda,
      auctionId: 555n,
      bidder: Keypair.generate().publicKey,
      bidSeq: 0,
      escrowUsdcMicro: 50_000_000n,
      maxPriceMicro: baseAuction.bucketTickPricesMicro[5]!,
      salt: makeSalt(11),
    });
    const b1CancelledOrigEscrow = 80_000_000n;
    const b1Cancelled = makeBidReceipt({
      auctionPda,
      auctionId: 555n,
      bidder: Keypair.generate().publicKey,
      bidSeq: 1,
      escrowUsdcMicro: b1CancelledOrigEscrow,
      maxPriceMicro: baseAuction.bucketTickPricesMicro[10]!,
      salt: makeSalt(12),
      status: BID_STATUS_CANCELLED,
    });
    const b2 = makeBidReceipt({
      auctionPda,
      auctionId: 555n,
      bidder: Keypair.generate().publicKey,
      bidSeq: 2,
      escrowUsdcMicro: 30_000_000n,
      maxPriceMicro: baseAuction.bucketTickPricesMicro[15]!,
      salt: makeSalt(13),
    });

    // Exact on-chain commitChainHash computed at commit time across seq 0, 1 (before cancel), 2
    let expectedChain: Uint8Array = new Uint8Array(32);
    expectedChain = advanceCommitChainHash(
      expectedChain,
      0,
      50_000_000n,
      b0.receipt.bidCommit
    );
    expectedChain = advanceCommitChainHash(
      expectedChain,
      1,
      b1CancelledOrigEscrow,
      b1Cancelled.receipt.bidCommit
    );
    expectedChain = advanceCommitChainHash(
      expectedChain,
      2,
      30_000_000n,
      b2.receipt.bidCommit
    );

    // Case A: `originalEscrowUsdcMicro` provided for cancelled bid -> exact chain match & commitChainComplete === true
    const completeRes = buildCanonicalSumTree({
      auctionPda,
      auction: baseAuction,
      observedBids: [
        b0,
        { ...b1Cancelled, originalEscrowUsdcMicro: b1CancelledOrigEscrow },
        b2,
      ],
    });
    expect(completeRes.commitChainComplete).toBe(true);
    expect(bytesEqual(completeRes.commitChainHash, expectedChain)).toBe(true);
    expect(completeRes.activeBidCount).toBe(2);

    // Case B: `originalEscrowUsdcMicro` omitted for cancelled bid -> commitChainComplete === false
    const incompleteRes = buildCanonicalSumTree({
      auctionPda,
      auction: baseAuction,
      observedBids: [b0, b1Cancelled, b2],
    });
    expect(incompleteRes.commitChainComplete).toBe(false);
    expect(incompleteRes.activeBidCount).toBe(2);

    // Case C: Missing seq=1 altogether -> commitChainComplete === false
    const missingSeqRes = buildCanonicalSumTree({
      auctionPda,
      auction: baseAuction,
      observedBids: [b0, b2],
    });
    expect(missingSeqRes.commitChainComplete).toBe(false);
  });

  test("StructuredNoteSeries liveness emits 0x83:0 (autocall), 0x83:2 (Shark-Fin KO), 0x83:4 (maturity), and 0x83:3 (CLN 14d void)", () => {
    const caller = Keypair.generate().publicKey;
    const { seriesPda, series } = makeStructuredNoteFixture({
      templateKind: NoteTemplateKind.SolAutocallable,
      nextObsTsS: 1_755_000_000n,
      expiryTsS: 1_760_000_000n,
    });

    // Autocallable observation due -> 0x83:0
    const obs0 = evaluateStructuredNoteLiveness({
      seriesPda,
      series,
      nowTsS: 1_755_000_000n,
      caller,
    });
    expect(obs0).not.toBeNull();
    expect(obs0!.action).toBe(0);
    expect(obs0!.instruction.data[0]).toBe(StructuredOpcode.ObserveAutocallOrBreaker);
    expect(obs0!.instruction.data[2]).toBe(0);

    // Maturity reached -> 0x83:4
    const mat4 = evaluateStructuredNoteLiveness({
      seriesPda,
      series,
      nowTsS: 1_760_000_000n,
      caller,
    });
    expect(mat4).not.toBeNull();
    expect(mat4!.action).toBe(4);
    expect(mat4!.instruction.data[2]).toBe(4);

    // Shark-Fin KO barrier breach -> 0x83:2
    const sf = makeStructuredNoteFixture({
      seriesId: 9002n,
      templateKind: NoteTemplateKind.SharkFin,
      barrierKiMicro: 150_000_000n,
      nextObsTsS: 0n,
      expiryTsS: 1_760_000_000n,
    });
    const ko2 = evaluateStructuredNoteLiveness({
      seriesPda: sf.seriesPda,
      series: sf.series,
      nowTsS: 1_755_000_000n,
      caller,
      observedSpotMicro: 151_000_000n,
    });
    expect(ko2).not.toBeNull();
    expect(ko2!.action).toBe(2);
    expect(ko2!.instruction.data[2]).toBe(2);

    // CLN 14d post-expiry emergency void -> 0x83:3 with NO_ED25519_IX
    const cln = makeStructuredNoteFixture({
      seriesId: 9003n,
      templateKind: NoteTemplateKind.Cln,
      expiryTsS: 1_760_000_000n,
    });
    const clnVoid = evaluateStructuredNoteLiveness({
      seriesPda: cln.seriesPda,
      series: cln.series,
      nowTsS: 1_760_000_000n + 14n * 86_400n,
      caller,
    });
    expect(clnVoid).not.toBeNull();
    expect(clnVoid!.action).toBe(3);
    expect(clnVoid!.instruction.data[1]).toBe(NO_ED25519_IX);
    expect(clnVoid!.instruction.data[2]).toBe(3);
  });
});

// ============================================================================
// TEST SUITE 6: DEVNET / MAINNET PROGRAM ID PARITY & WATCHER ORCHESTRATOR
// ============================================================================

describe("Devnet & Mainnet Program ID Parity + MeridianWatcherBot Lifecycle", () => {
  test("exact Devnet (6MG9Lp... / 6GDnut...) and Mainnet/Default program ID resolution", () => {
    const devnet = resolveWatcherProgramIds("devnet");
    expect(devnet.clearingProgramId.toBase58()).toBe(DEVNET_CLEARING_PROGRAM_ID_STR);
    expect(devnet.clearingProgramId.toBase58()).toBe("6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG");
    expect(devnet.structuredProgramId.toBase58()).toBe(DEVNET_STRUCTURED_PROGRAM_ID_STR);
    expect(devnet.structuredProgramId.toBase58()).toBe(
      "6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq"
    );

    const mainnet = resolveWatcherProgramIds("mainnet");
    expect(mainnet.clearingProgramId.equals(DEFAULT_CLEARING_PROGRAM_ID)).toBe(true);
    expect(mainnet.structuredProgramId.equals(DEFAULT_STRUCTURED_PROGRAM_ID)).toBe(true);
    expect(mainnet.clearingProgramId.toBase58()).toBe(
      "Merd1anPerpPred1ct1onCLoB111111111111111111"
    );
    expect(mainnet.structuredProgramId.toBase58()).toBe(
      "MerdStruc1111111111111111111111111111111111"
    );

    const cliDevnet = parseWatcherCliArgs(["--devnet", "--dry-run", "--alt", "--interval", "1500"]);
    expect(cliDevnet.network).toBe("devnet");
    expect(cliDevnet.dryRun).toBe(true);
    expect(cliDevnet.useAlt).toBe(true);
    expect(cliDevnet.pollIntervalMs).toBe(1_500);
  });

  test("MeridianWatcherBot end-to-end scan on Devnet IDs updates all telemetry and deduplicates", async () => {
    const caller = Keypair.generate().publicKey;
    const callerAta = Keypair.generate().publicKey;
    const insuranceVault = Keypair.generate().publicKey;
    const admin = Keypair.generate().publicKey;

    // 1. Fraudulent P1 auction (Mode 0) using DEVNET structured program ID
    const fraudScenario = buildHonestP1Scenario(DEVNET_STRUCTURED_PROGRAM_ID);
    const fraudAuction: FairGenesisAuctionData = {
      ...fraudScenario.auction,
      rootBidCount: 1,
    };

    // 2. Aborted auction ready for POL sweep (`0x90`)
    const aborted = makeAuctionFixture(
      {
        auctionId: 101n,
        phase: GenesisPhase.Aborted,
        allocatedSupplyLots: 0n,
        totalEscrowedUsdcMicro: 0n,
        polUsdcMicro: 50_000_000n,
      },
      DEVNET_STRUCTURED_PROGRAM_ID
    );

    // 3. Fallback reveal auction (`0x8D`)
    const fallback = makeAuctionFixture(
      {
        auctionId: 102n,
        phase: GenesisPhase.TeeFallbackReveal,
        teeSlashed: true,
        p2EndSlot: 1_200n,
        effectiveP2RevealEndSlot: 1_260n,
        minSlotDelay: 5n,
        bidCount: 1,
        unrevealedCommittedCount: 1,
      },
      DEVNET_STRUCTURED_PROGRAM_ID
    );
    const fbBid = makeBidReceipt({
      auctionPda: fallback.auctionPda,
      auctionId: 102n,
      bidder: Keypair.generate().publicKey,
      bidSeq: 0,
      escrowUsdcMicro: 10_000_000n,
      maxPriceMicro: fallback.auction.bucketTickPricesMicro[3]!,
      salt: makeSalt(50),
      commitSlot: 1_100n,
      structuredProgramId: DEVNET_STRUCTURED_PROGRAM_ID,
    });

    // 4. MTUVE Vault A (has stale ticket -> 0x35:3) & Vault B (drained -> 0x35:6 ready)
    const vaultA = makeTrancheVaultFixture(
      {
        trancheKind: TrancheKind.MTail,
        shareEpoch: 2n,
        activeMintEpoch: 1n,
        queuedSharesTotal: 1_000_000n,
        totalTicketsActive: 1n,
      },
      DEVNET_CLEARING_PROGRAM_ID
    );
    const ticketOwner = Keypair.generate().publicKey;
    const { address: staleTicketPda, bump: staleTicketBump } = deriveWithdrawTicketPda(
      vaultA.trancheVaultPda,
      ticketOwner,
      0n,
      DEVNET_CLEARING_PROGRAM_ID
    );
    const vaultB = makeTrancheVaultFixture(
      {
        trancheKind: TrancheKind.MLp,
        shareEpoch: 3n,
        activeMintEpoch: 2n,
        realizedEquityMicro: 0n,
        queuedSharesTotal: 0n,
        totalTicketsActive: 0n,
      },
      DEVNET_CLEARING_PROGRAM_ID
    );

    // 5. DCR market past unlock (`0x23`) + Structured Note past expiry (`0x83:4`)
    const dcr = makeDcrMarketFixture(
      { fastTrackUnlockTsS: 1_750_000_500n },
      DEVNET_CLEARING_PROGRAM_ID
    );
    const note = makeStructuredNoteFixture(
      { expiryTsS: 1_750_000_000n },
      DEVNET_STRUCTURED_PROGRAM_ID
    );

    const snapshot: WatcherChainSnapshot = {
      currentSlot: 1_240n,
      nowTsS: 1_750_001_000n,
      genesisAuctions: [
        {
          address: fraudScenario.auctionPda,
          auction: fraudAuction,
          observedBids: fraudScenario.observedBids,
        },
        {
          address: aborted.auctionPda,
          auction: aborted.auction,
          observedBids: [],
        },
        {
          address: fallback.auctionPda,
          auction: fallback.auction,
          observedBids: [fbBid],
          bidderUsdcAtas: new Map([[0, Keypair.generate().publicKey]]),
        },
      ],
      trancheVaults: [
        {
          address: vaultA.trancheVaultPda,
          vault: vaultA.vault,
          tickets: [
            {
              address: staleTicketPda,
              ticket: {
                discriminator: DISC_WITHDRAW_TICKET,
                trancheVault: vaultA.trancheVaultPda.toBase58(),
                trancheVaultBytes: vaultA.trancheVaultPda.toBytes(),
                owner: ticketOwner.toBase58(),
                ownerBytes: ticketOwner.toBytes(),
                shares: 1_000_000n,
                ticketId: 0n,
                requestedTsS: 1_749_000_000n,
                earliestSettleTsS: 1_749_086_400n,
                shareEpochAtReq: 1n,
                trancheKind: TrancheKind.MTail,
                bump: staleTicketBump,
                status: TICKET_STATUS_QUEUED,
                flags: 0,
                appliedHaircutBps: 0,
              },
            },
          ],
        },
        {
          address: vaultB.trancheVaultPda,
          vault: vaultB.vault,
          tickets: [],
        },
      ],
      markets: [{ address: dcr.marketPda, market: dcr.market }],
      structuredNotes: [{ address: note.seriesPda, series: note.series }],
    };

    const sent: WatcherActionSubmission[] = [];
    const bot = new MeridianWatcherBot({
      network: "devnet",
      dryRun: false,
      caller,
      callerUsdcAta: callerAta,
      adminAuthority: admin,
      insuranceVault,
      logger: SILENT_LOGGER,
      snapshotProvider: { fetchSnapshot: async () => snapshot },
      txSender: {
        send: async (sub) => {
          sent.push(sub);
          return { signature: `sig_${sent.length}`, submitted: true };
        },
      },
    });

    // Verify Devnet program IDs wired to every emitted instruction
    const report1 = await bot.scanOnce();
    expect(report1.telemetry.challengesFired).toBe(1);
    expect(report1.telemetry.bountiesEstimatedMicro).toBe(250_000_000n);
    expect(report1.telemetry.staleTicketsPruned).toBe(1);
    expect(report1.telemetry.epochRotationsReady).toBe(1);
    expect(report1.telemetry.fallbackBatchesSubmitted).toBe(1);
    expect(report1.telemetry.polSweepsFired).toBe(1);
    expect(report1.telemetry.dcrActionsFired).toBe(1);
    expect(report1.telemetry.noteObservationsFired).toBe(1);
    expect(report1.telemetry.lastScanSlot).toBe(1_240n);

    // Admin-only 0x35:6 is flagged ready in telemetry but NOT auto-submitted by default
    expect(sent.some((s) => s.kind === "MTUVE_ROTATE_EPOCH_MINT")).toBe(false);
    expect(report1.teeChallenges[0]!.instruction.programId.equals(DEVNET_STRUCTURED_PROGRAM_ID)).toBe(
      true
    );
    expect(
      report1.staleTicketPrunes[0]!.instruction.programId.equals(DEVNET_CLEARING_PROGRAM_ID)
    ).toBe(true);
    expect(
      report1.epochRotations[0]!.instruction.programId.equals(DEVNET_CLEARING_PROGRAM_ID)
    ).toBe(true);

    // Second scan on unchanged snapshot MUST NOT duplicate already-submitted txs
    const sentCountAfterFirst = sent.length;
    await bot.scanOnce();
    expect(sent.length).toBe(sentCountAfterFirst);
    expect(bot.getTelemetry().challengesFired).toBe(1);
    expect(bot.getTelemetry().scansCompleted).toBe(2);

    // Clean start/stop lifecycle
    bot.start();
    expect(bot.isRunning()).toBe(true);
    bot.stop();
    expect(bot.isRunning()).toBe(false);
  });

  test("[Adv P1-5] early 0x8D(4) pre-revealed bid alongside >16 committed bids strips REVEALED items and emits Partial (0)", () => {
    const caller = Keypair.generate().publicKey;
    const { auctionPda, auction } = makeAuctionFixture({
      auctionId: 808n,
      phase: GenesisPhase.TeeFallbackReveal,
      teeSlashed: true,
      minSlotDelay: 10n,
      p2EndSlot: 3_000n,
      effectiveP2RevealEndSlot: 3_110n,
      bidCount: 21,
      revealedCount: 1,
      unrevealedCommittedCount: 20,
      p2RevealedPendingSettle: 1,
      p2ClearingLocked: false,
      organicQuorumMicro: 50_000_000n,
    });

    const candidates: FallbackRevealCandidate[] = [];
    // Griefer pre-revealed bid #0 via 0x8D(4) BEFORE p2ClearingLocked
    const griefer = makeBidReceipt({
      auctionPda,
      auctionId: 808n,
      bidder: Keypair.generate().publicKey,
      bidSeq: 0,
      escrowUsdcMicro: 5_000_000n,
      maxPriceMicro: auction.bucketTickPricesMicro[5]!,
      salt: makeSalt(300),
      commitSlot: 2_500n,
      status: BID_STATUS_REVEALED,
    });
    candidates.push({
      bidReceiptPda: griefer.address,
      bidderUsdcAta: Keypair.generate().publicKey,
      receipt: { ...griefer.receipt, entryPriceMicro: auction.bucketTickPricesMicro[5]! },
      reveal: griefer.reveal,
    });

    // 20 committed bids (> MAX_REVEAL_ITEMS_PER_IX = 16)
    for (let seq = 1; seq <= 20; seq += 1) {
      const obs = makeBidReceipt({
        auctionPda,
        auctionId: 808n,
        bidder: Keypair.generate().publicKey,
        bidSeq: seq,
        escrowUsdcMicro: 5_000_000n,
        maxPriceMicro: auction.bucketTickPricesMicro[5]!,
        salt: makeSalt(300 + seq),
        commitSlot: 2_500n,
        status: BID_STATUS_COMMITTED,
      });
      candidates.push({
        bidReceiptPda: obs.address,
        bidderUsdcAta: Keypair.generate().publicKey,
        receipt: obs.receipt,
        reveal: obs.reveal,
      });
    }

    const batches = buildFallbackRevealBatches({
      auctionPda,
      auction,
      candidates,
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });

    expect(batches.length).toBeGreaterThan(1);
    const allSeqs = batches.flatMap((b) => [...b.bidSeqs]);
    // Pre-revealed bidSeq=0 MUST be stripped so genesis_handlers.rs:1515 never reverts
    expect(allSeqs).not.toContain(0);
    expect(allSeqs.length).toBe(20);
    for (const batch of batches) {
      expect(batch.finalizeEpoch).toBe(FinalizeEpoch.Partial);
      for (const ix of batch.instructions) {
        expect(ix.data[3]).toBe(FinalizeEpoch.Partial);
      }
    }
  });

  test("[Adv P1-5] unmet organicQuorumMicro or revealedCount < p2RevealedPendingSettle emits Partial (0), not P2ToSettled (2)", () => {
    const caller = Keypair.generate().publicKey;
    const { auctionPda, auction } = makeAuctionFixture({
      auctionId: 809n,
      phase: GenesisPhase.TeeFallbackReveal,
      teeSlashed: true,
      minSlotDelay: 10n,
      p2EndSlot: 3_000n,
      effectiveP2RevealEndSlot: 3_110n,
      bidCount: 5,
      unrevealedCommittedCount: 5,
      p2ClearingLocked: false,
      organicQuorumMicro: 100_000_000n, // $100 quorum
      totalEscrowedUsdcMicro: 25_000_000n, // Only $25 escrowed -> cannot meet quorum
    });

    const committedCands: FallbackRevealCandidate[] = [];
    for (let seq = 0; seq < 5; seq += 1) {
      const obs = makeBidReceipt({
        auctionPda,
        auctionId: 809n,
        bidder: Keypair.generate().publicKey,
        bidSeq: seq,
        escrowUsdcMicro: 5_000_000n,
        maxPriceMicro: auction.bucketTickPricesMicro[5]!,
        salt: makeSalt(400 + seq),
        commitSlot: 2_500n,
      });
      committedCands.push({
        bidReceiptPda: obs.address,
        bidderUsdcAta: Keypair.generate().publicKey,
        receipt: obs.receipt,
        reveal: obs.reveal,
      });
    }

    // Case 1: Unmet organic quorum -> MUST emit Partial (0) instead of P2ToSettled (2)
    const unmetQuorumBatches = buildFallbackRevealBatches({
      auctionPda,
      auction,
      candidates: committedCands,
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });
    expect(unmetQuorumBatches.length).toBe(1);
    expect(unmetQuorumBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);
    expect(unmetQuorumBatches[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.Partial);

    // Case 2: p2ClearingLocked === true, quorum met, BUT revealedSelectedCount (5) < p2RevealedPendingSettle (6) -> Partial (0)!
    const revealedCands: FallbackRevealCandidate[] = committedCands.map((c) => ({
      ...c,
      receipt: {
        ...c.receipt,
        status: BID_STATUS_REVEALED,
        entryPriceMicro: auction.bucketTickPricesMicro[5]!,
      },
    }));
    const missingRevealedBatches = buildFallbackRevealBatches({
      auctionPda,
      auction: {
        ...auction,
        p2ClearingLocked: true,
        p2ClearingPriceMicro: auction.anchorFloorPriceMicro,
        p2StrictFillBps: 10_000,
        p2MarginalFillBps: 10_000,
        unrevealedCommittedCount: 0,
        p2RevealedPendingSettle: 6, // 1 revealed bid missing from snapshot!
        organicQuorumMicro: 20_000_000n,
        totalEscrowedUsdcMicro: 30_000_000n,
      },
      candidates: revealedCands,
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });
    expect(missingRevealedBatches.length).toBe(1);
    expect(missingRevealedBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);

    // Once all 5 pending revealed bids are present (`p2RevealedPendingSettle === 5`) and quorum met -> P2ToSettled (2)!
    const completeSettleBatches = buildFallbackRevealBatches({
      auctionPda,
      auction: {
        ...auction,
        p2ClearingLocked: true,
        p2ClearingPriceMicro: auction.anchorFloorPriceMicro,
        p2StrictFillBps: 10_000,
        p2MarginalFillBps: 10_000,
        unrevealedCommittedCount: 0,
        p2RevealedPendingSettle: 5,
        organicQuorumMicro: 20_000_000n,
        totalEscrowedUsdcMicro: 25_000_000n,
      },
      candidates: revealedCands,
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });
    expect(completeSettleBatches.length).toBe(1);
    expect(completeSettleBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.P2ToSettled);
  });

  test("[Adv P1-6] >32 bid two-pass reveal -> settle in MeridianWatcherBot has zero dispatchedKeys collision", async () => {
    const caller = Keypair.generate().publicKey;
    const callerAta = Keypair.generate().publicKey;
    const { auctionPda, auction: baseAuction } = makeAuctionFixture({
      auctionId: 810n,
      phase: GenesisPhase.TeeFallbackReveal,
      teeSlashed: true,
      minSlotDelay: 10n,
      p2EndSlot: 3_000n,
      effectiveP2RevealEndSlot: 3_110n,
      bidCount: 35,
      unrevealedCommittedCount: 35,
      p2RevealedPendingSettle: 0,
      p2ClearingLocked: false,
      organicQuorumMicro: 100_000_000n,
      totalEscrowedUsdcMicro: 175_000_000n,
    });

    const observedCommitted: ObservedBidReceipt[] = [];
    const bidderUsdcAtas = new Map<number, PublicKey>();
    for (let seq = 0; seq < 35; seq += 1) {
      const obs = makeBidReceipt({
        auctionPda,
        auctionId: 810n,
        bidder: Keypair.generate().publicKey,
        bidSeq: seq,
        escrowUsdcMicro: 5_000_000n,
        maxPriceMicro: baseAuction.bucketTickPricesMicro[5]!,
        salt: makeSalt(500 + seq),
        commitSlot: 2_500n,
        status: BID_STATUS_COMMITTED,
      });
      observedCommitted.push(obs);
      bidderUsdcAtas.set(seq, Keypair.generate().publicKey);
    }

    let currentSnapshot: WatcherChainSnapshot = {
      currentSlot: 3_050n,
      nowTsS: 1_750_001_000n,
      genesisAuctions: [
        {
          address: auctionPda,
          auction: baseAuction,
          observedBids: observedCommitted,
          bidderUsdcAtas,
        },
      ],
      trancheVaults: [],
      markets: [],
      structuredNotes: [],
    };

    const sent: WatcherActionSubmission[] = [];
    const bot = new MeridianWatcherBot({
      dryRun: false,
      useAlt: false,
      caller,
      callerUsdcAta: callerAta,
      logger: SILENT_LOGGER,
      snapshotProvider: { fetchSnapshot: async () => currentSnapshot },
      txSender: {
        send: async (sub) => {
          sent.push(sub);
          return { signature: `sig_${sent.length}`, submitted: true };
        },
      },
    });

    // Pass 1 (reveal, p2ClearingLocked === false): 35 committed bids plan >=3 No-ALT chunks;
    // [Adv P1-2] serializes 1 chunk per scan/confirmation cycle until all reveal chunks confirm.
    const pass1InitialPlan = await bot.scanOnce();
    const pass1BatchCount = pass1InitialPlan.fallbackBatches.length;
    expect(pass1BatchCount).toBeGreaterThanOrEqual(3);
    expect(sent.length).toBe(1);
    expect(sent[0]!.idempotencyKey.includes(":reveal:")).toBe(true);

    let remainingCommitted = observedCommitted.slice(pass1InitialPlan.fallbackBatches[0]!.totalItems);
    let slotCursor = 3_050n;
    while (remainingCommitted.length > 0) {
      slotCursor += 1n;
      currentSnapshot = {
        ...currentSnapshot,
        currentSlot: slotCursor,
        genesisAuctions: [
          {
            address: auctionPda,
            auction: {
              ...baseAuction,
              revealedCount: 35 - remainingCommitted.length,
              unrevealedCommittedCount: remainingCommitted.length,
            },
            observedBids: remainingCommitted,
            bidderUsdcAtas,
          },
        ],
      };
      const prevSent = sent.length;
      const step = await bot.scanOnce();
      expect(sent.length).toBe(prevSent + 1);
      remainingCommitted = remainingCommitted.slice(step.fallbackBatches[0]!.totalItems);
    }
    expect(sent.length).toBe(pass1BatchCount);
    expect(sent.every((s) => s.idempotencyKey.includes(":reveal:"))).toBe(true);

    // Pass 2 (settle, p2ClearingLocked === true, 1 slot later -> well within 150-slot TTL):
    // MUST sequentially submit ALL settle chunks (including identical bidSeq chunks with finalizeEpoch = 0)
    // with ZERO dispatchedKeys collision against Pass 1's `:reveal:` keys!
    let remainingRevealed: ObservedBidReceipt[] = observedCommitted.map((obs) => ({
      ...obs,
      receipt: {
        ...obs.receipt,
        status: BID_STATUS_REVEALED,
        entryPriceMicro: baseAuction.bucketTickPricesMicro[5]!,
      },
    }));
    let settleSteps = 0;
    let lastSettleFinalizeEpoch = -1;
    while (remainingRevealed.length > 0) {
      slotCursor += 1n;
      currentSnapshot = {
        ...currentSnapshot,
        currentSlot: slotCursor,
        genesisAuctions: [
          {
            address: auctionPda,
            auction: {
              ...baseAuction,
              p2ClearingLocked: true,
              p2ClearingPriceMicro: baseAuction.anchorFloorPriceMicro,
              p2StrictFillBps: 10_000,
              p2MarginalFillBps: 10_000,
              revealedCount: 35,
              unrevealedCommittedCount: 0,
              p2RevealedPendingSettle: remainingRevealed.length,
              totalClearedUsdcMicro: BigInt(35 - remainingRevealed.length) * 4_000_000n,
            },
            observedBids: remainingRevealed,
            bidderUsdcAtas,
          },
        ],
      };
      const prevSent = sent.length;
      const step = await bot.scanOnce();
      if (settleSteps === 0) {
        expect(step.fallbackBatches.length).toBe(pass1BatchCount);
      }
      expect(sent.length).toBe(prevSent + 1);
      lastSettleFinalizeEpoch = step.fallbackBatches[0]!.finalizeEpoch;
      remainingRevealed = remainingRevealed.slice(step.fallbackBatches[0]!.totalItems);
      settleSteps += 1;
    }

    expect(settleSteps).toBe(pass1BatchCount);
    expect(sent.length).toBe(pass1BatchCount * 2);
    const pass2Sent = sent.slice(pass1BatchCount);
    expect(pass2Sent.every((s) => s.idempotencyKey.includes(":settle:"))).toBe(true);
    expect(lastSettleFinalizeEpoch).toBe(FinalizeEpoch.P2ToSettled);
  });

  test("[Adv P1-6] 0x83 retries immediately on obsDeferStartTsS/nextObsTsS change and retries after dispatchTtlSlots expiry", async () => {
    const caller = Keypair.generate().publicKey;
    const callerAta = Keypair.generate().publicKey;
    const { seriesPda, series: baseSeries } = makeStructuredNoteFixture({
      seriesId: 9100n,
      templateKind: NoteTemplateKind.SolAutocallable,
      obsIndex: 1,
      obsDeferStartTsS: 0n,
      nextObsTsS: 1_755_000_000n,
      expiryTsS: 1_760_000_000n,
    });

    let currentSnapshot: WatcherChainSnapshot = {
      currentSlot: 5_000n,
      nowTsS: 1_755_000_010n,
      genesisAuctions: [],
      trancheVaults: [],
      markets: [],
      structuredNotes: [{ address: seriesPda, series: baseSeries }],
    };

    const sent: WatcherActionSubmission[] = [];
    const bot = new MeridianWatcherBot({
      dryRun: false,
      dispatchTtlSlots: 150n,
      caller,
      callerUsdcAta: callerAta,
      logger: SILENT_LOGGER,
      snapshotProvider: { fetchSnapshot: async () => currentSnapshot },
      txSender: {
        send: async (sub) => {
          sent.push(sub);
          return { signature: `sig_${sent.length}`, submitted: true };
        },
      },
    });

    // Scan 1 at slot 5_000 -> dispatches 0x83:0
    await bot.scanOnce();
    expect(sent.length).toBe(1);
    expect(sent[0]!.idempotencyKey).toBe("0x83:0:9100:1:0:1755000000");

    // Scan 2 at slot 5_100 (within 150-slot TTL, unchanged state) -> deduplicated
    currentSnapshot = { ...currentSnapshot, currentSlot: 5_100n };
    await bot.scanOnce();
    expect(sent.length).toBe(1);

    // Scan 3 at slot 5_150 (exact 150-slot TTL elapsed for dropped tx) -> automatically retries!
    currentSnapshot = { ...currentSnapshot, currentSlot: 5_150n };
    await bot.scanOnce();
    expect(sent.length).toBe(2);

    // Scan 4 at slot 5_160 (within new TTL, BUT anomaly deferral updated obsDeferStartTsS while obsIndex stayed 1!) ->
    // MUST immediately retry without waiting for TTL!
    currentSnapshot = {
      ...currentSnapshot,
      currentSlot: 5_160n,
      nowTsS: 1_755_000_600n,
      structuredNotes: [
        {
          address: seriesPda,
          series: {
            ...baseSeries,
            obsIndex: 1,
            obsDeferStartTsS: 1_755_000_010n,
            nextObsTsS: 1_755_000_310n,
          },
        },
      ],
    };
    await bot.scanOnce();
    expect(sent.length).toBe(3);
    expect(sent[2]!.idempotencyKey).toBe("0x83:0:9100:1:1755000010:1755000310");
  });

  test("[For P1-2] evaluateOfflineTeeTimeout via SDK 0x8D:5 emits exact 6 metas with writable callerUsdcAta at [5] and 5 metas without bounty", () => {
    const caller = Keypair.generate().publicKey;
    const callerAta = Keypair.generate().publicKey;
    const { auctionPda, auction } = makeAuctionFixture({
      auctionId: 811n,
      phase: GenesisPhase.P1Open,
      wMaxSlot: 4_000n,
      teeBondMicro: 500_000_000n,
    });

    const withBounty = evaluateOfflineTeeTimeout({
      auctionPda,
      auction,
      currentSlot: 4_051n,
      caller,
      callerUsdcAta: callerAta,
    });
    expect(withBounty).not.toBeNull();
    expect(withBounty!.instruction.keys.length).toBe(6);
    expect(withBounty!.instruction.keys[5]!.pubkey.equals(callerAta)).toBe(true);
    expect(withBounty!.instruction.keys[5]!.isWritable).toBe(true);
    expect(withBounty!.instruction.keys[5]!.isSigner).toBe(false);

    // Zero bond -> 5 metas (omits callerUsdcAta)
    const zeroBond = evaluateOfflineTeeTimeout({
      auctionPda,
      auction: { ...auction, teeBondMicro: 0n },
      currentSlot: 4_051n,
      caller,
      callerUsdcAta: callerAta,
    });
    expect(zeroBond).not.toBeNull();
    expect(zeroBond!.estimatedBountyMicro).toBe(0n);
    expect(zeroBond!.instruction.keys.length).toBe(5);
  });

  test("[Adv P1-2] supply-capped locked & unlocked auctions emit Partial (0), NOT P2ToSettled (2)", () => {
    const caller = Keypair.generate().publicKey;
    const { auctionPda, auction: baseAuction } = makeAuctionFixture({
      auctionId: 812n,
      phase: GenesisPhase.TeeFallbackReveal,
      teeSlashed: true,
      minSlotDelay: 10n,
      p2EndSlot: 3_000n,
      effectiveP2RevealEndSlot: 3_110n,
      anchorFloorPriceMicro: 1_000_000n,
      p2SupplyLots: 5n,
      allocatedSupplyLots: 0n,
      p1ClearedLots: 0n,
      organicQuorumMicro: 10_000_000n, // $10 quorum, but max supply spend = 5 * $1 = $5!
      totalEscrowedUsdcMicro: 25_000_000n, // $25 escrowed (> quorum if uncapped!)
      totalClearedUsdcMicro: 0n,
      bidCount: 5,
      unrevealedCommittedCount: 0,
      p2RevealedPendingSettle: 5,
      p2ClearingLocked: true,
      p2ClearingPriceMicro: 1_000_000n,
      p2StrictFillBps: 10_000,
      p2MarginalFillBps: 10_000,
    });

    const revealedCands: FallbackRevealCandidate[] = [];
    const committedCands: FallbackRevealCandidate[] = [];
    for (let seq = 0; seq < 5; seq += 1) {
      const bidder = Keypair.generate().publicKey;
      const ata = Keypair.generate().publicKey;
      const obs = makeBidReceipt({
        auctionPda,
        auctionId: 812n,
        bidder,
        bidSeq: seq,
        escrowUsdcMicro: 5_000_000n,
        maxPriceMicro: baseAuction.bucketTickPricesMicro[5]!,
        salt: makeSalt(600 + seq),
        commitSlot: 2_500n,
        status: BID_STATUS_COMMITTED,
      });
      committedCands.push({
        bidReceiptPda: obs.address,
        bidderUsdcAta: ata,
        receipt: obs.receipt,
        reveal: obs.reveal,
      });
      revealedCands.push({
        bidReceiptPda: obs.address,
        bidderUsdcAta: ata,
        receipt: {
          ...obs.receipt,
          status: BID_STATUS_REVEALED,
          entryPriceMicro: baseAuction.bucketTickPricesMicro[5]!,
          bucketIdx: 5,
        },
        reveal: obs.reveal,
      });
    }

    // 1. Locked auction capped at 5 lots * $1.00 = $5.00 < $10.00 quorum -> MUST emit Partial (0)
    const lockedBatches = buildFallbackRevealBatches({
      auctionPda,
      auction: baseAuction,
      candidates: revealedCands,
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });
    expect(lockedBatches.length).toBe(1);
    expect(lockedBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);
    expect(lockedBatches[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.Partial);

    // 2. Unlocked auction with p2ClearingPriceMicro === 0n and supply-constrained 5 lots -> MUST emit Partial (0)
    const unlockedBatches = buildFallbackRevealBatches({
      auctionPda,
      auction: {
        ...baseAuction,
        p2ClearingLocked: false,
        p2ClearingPriceMicro: 0n,
        p2StrictFillBps: 0,
        p2MarginalFillBps: 0,
        unrevealedCommittedCount: 5,
        p2RevealedPendingSettle: 0,
      },
      candidates: committedCands,
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });
    expect(unlockedBatches.length).toBe(1);
    expect(unlockedBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);
    expect(unlockedBatches[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.Partial);
  });

  test("[Adv P1-2] pro-rata p2StrictFillBps / p2MarginalFillBps haircut below organicQuorumMicro emits Partial (0)", () => {
    const caller = Keypair.generate().publicKey;
    const { auctionPda, auction: baseAuction } = makeAuctionFixture({
      auctionId: 813n,
      phase: GenesisPhase.TeeFallbackReveal,
      teeSlashed: true,
      minSlotDelay: 10n,
      p2EndSlot: 3_000n,
      effectiveP2RevealEndSlot: 3_110n,
      anchorFloorPriceMicro: 1_000_000n,
      p2SupplyLots: 640_000n,
      organicQuorumMicro: 18_000_000n, // $18 quorum
      totalEscrowedUsdcMicro: 25_000_000n, // 5 * $5 = $25 escrowed
      totalClearedUsdcMicro: 0n,
      bidCount: 5,
      unrevealedCommittedCount: 0,
      p2RevealedPendingSettle: 5,
      p2ClearingLocked: true,
      p2ClearingPriceMicro: 1_000_000n,
    });

    const strictCands: FallbackRevealCandidate[] = [];
    const marginalCands: FallbackRevealCandidate[] = [];
    for (let seq = 0; seq < 5; seq += 1) {
      const bidder = Keypair.generate().publicKey;
      const ata = Keypair.generate().publicKey;
      const obs = makeBidReceipt({
        auctionPda,
        auctionId: 813n,
        bidder,
        bidSeq: seq,
        escrowUsdcMicro: 5_000_000n,
        maxPriceMicro: baseAuction.bucketTickPricesMicro[5]!,
        salt: makeSalt(650 + seq),
        commitSlot: 2_500n,
        status: BID_STATUS_REVEALED,
      });
      strictCands.push({
        bidReceiptPda: obs.address,
        bidderUsdcAta: ata,
        receipt: {
          ...obs.receipt,
          entryPriceMicro: baseAuction.bucketTickPricesMicro[5]!, // > 1_000_000n (strict)
          bucketIdx: 5,
        },
      });
      marginalCands.push({
        bidReceiptPda: obs.address,
        bidderUsdcAta: ata,
        receipt: {
          ...obs.receipt,
          entryPriceMicro: 1_000_000n, // === p2ClearingPriceMicro (marginal)
          bucketIdx: 0,
        },
      });
    }

    // Strict bids with 50% p2StrictFillBps -> 5 * 2 lots * $1 = $10 < $18 quorum -> Partial (0)
    const strictHaircutBatches = buildFallbackRevealBatches({
      auctionPda,
      auction: { ...baseAuction, p2StrictFillBps: 5_000, p2MarginalFillBps: 10_000 },
      candidates: strictCands,
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });
    expect(strictHaircutBatches.length).toBe(1);
    expect(strictHaircutBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);

    // Marginal bids with 50% p2MarginalFillBps -> 5 * 2 lots * $1 = $10 < $18 quorum -> Partial (0)
    const marginalHaircutBatches = buildFallbackRevealBatches({
      auctionPda,
      auction: { ...baseAuction, p2StrictFillBps: 10_000, p2MarginalFillBps: 5_000 },
      candidates: marginalCands,
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });
    expect(marginalHaircutBatches.length).toBe(1);
    expect(marginalHaircutBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);

    // Control: full 10_000 bps fill -> 5 * 4 lots * $1 = $20 >= $18 quorum -> P2ToSettled (2)
    const fullFillBatches = buildFallbackRevealBatches({
      auctionPda,
      auction: { ...baseAuction, p2StrictFillBps: 10_000, p2MarginalFillBps: 10_000 },
      candidates: marginalCands,
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });
    expect(fullFillBatches.length).toBe(1);
    expect(fullFillBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.P2ToSettled);
  });

  test("[Adv P1-2] MeridianWatcherBot skips remaining fallback chunks for same auction after chunk 0 failure or throw", async () => {
    const caller = Keypair.generate().publicKey;
    const callerAta = Keypair.generate().publicKey;

    const makeLockedAuction = (auctionId: bigint, numBids: number) => {
      const { auctionPda, auction } = makeAuctionFixture({
        auctionId,
        phase: GenesisPhase.TeeFallbackReveal,
        teeSlashed: true,
        minSlotDelay: 10n,
        p2EndSlot: 3_000n,
        effectiveP2RevealEndSlot: 3_110n,
        anchorFloorPriceMicro: 1_000_000n,
        p2SupplyLots: 640_000n,
        organicQuorumMicro: 10_000_000n,
        totalEscrowedUsdcMicro: BigInt(numBids) * 5_000_000n,
        bidCount: numBids,
        revealedCount: numBids,
        unrevealedCommittedCount: 0,
        p2RevealedPendingSettle: numBids,
        p2ClearingLocked: true,
        p2ClearingPriceMicro: 1_000_000n,
        p2StrictFillBps: 10_000,
        p2MarginalFillBps: 10_000,
      });
      const observedBids: ObservedBidReceipt[] = [];
      const bidderUsdcAtas = new Map<number, PublicKey>();
      for (let seq = 0; seq < numBids; seq += 1) {
        const obs = makeBidReceipt({
          auctionPda,
          auctionId,
          bidder: Keypair.generate().publicKey,
          bidSeq: seq,
          escrowUsdcMicro: 5_000_000n,
          maxPriceMicro: auction.bucketTickPricesMicro[5]!,
          salt: makeSalt(700 + Number(auctionId % 100n) * 30 + seq),
          commitSlot: 2_500n,
          status: BID_STATUS_REVEALED,
        });
        observedBids.push({
          ...obs,
          receipt: {
            ...obs.receipt,
            entryPriceMicro: auction.bucketTickPricesMicro[5]!,
            bucketIdx: 5,
          },
        });
        bidderUsdcAtas.set(seq, Keypair.generate().publicKey);
      }
      return { address: auctionPda, auction, observedBids, bidderUsdcAtas };
    };

    // Auction 814 has 25 bids -> >= 2 No-ALT chunks (chunk 0 Partial, final chunk P2ToSettled)
    // Auction 815 has 5 bids -> 1 chunk (independent auction MUST still submit!)
    const a1 = makeLockedAuction(814n, 25);
    const a2 = makeLockedAuction(815n, 5);

    const snapshot: WatcherChainSnapshot = {
      currentSlot: 3_050n,
      nowTsS: 1_750_001_000n,
      genesisAuctions: [a1, a2],
      trancheVaults: [],
      markets: [],
      structuredNotes: [],
    };

    // Case 1: Chunk 0 of auction 814 returns `{ submitted: false }` -> chunk 1+ (P2ToSettled) skipped, auction 815 still sent!
    const sentCase1: WatcherActionSubmission[] = [];
    const bot1 = new MeridianWatcherBot({
      dryRun: false,
      useAlt: false,
      caller,
      callerUsdcAta: callerAta,
      logger: SILENT_LOGGER,
      snapshotProvider: { fetchSnapshot: async () => snapshot },
      txSender: {
        send: async (sub) => {
          sentCase1.push(sub);
          if (sub.auctionId === 814n) {
            return { signature: "", submitted: false };
          }
          return { signature: `sig_${sentCase1.length}`, submitted: true };
        },
      },
    });
    const report1 = await bot1.scanOnce();
    const plannedA1 = report1.fallbackBatches.filter((b) => b.auctionId === 814n);
    expect(plannedA1.length).toBeGreaterThanOrEqual(2);
    expect(plannedA1[plannedA1.length - 1]!.finalizeEpoch).toBe(FinalizeEpoch.P2ToSettled);
    const attemptedA1Case1 = sentCase1.filter((s) => s.auctionId === 814n);
    const attemptedA2Case1 = sentCase1.filter((s) => s.auctionId === 815n);
    expect(attemptedA1Case1.length).toBe(1); // Only chunk 0 attempted; P2ToSettled chunk skipped!
    expect(attemptedA1Case1[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.Partial);
    expect(attemptedA2Case1.length).toBe(1); // Independent auction 815 unaffected!
    expect(report1.signatures.length).toBe(1);

    // Case 2: Chunk 0 of auction 814 throws -> chunk 1+ (P2ToSettled) skipped, errorsEncountered === 1, auction 815 still sent!
    const sentCase2: WatcherActionSubmission[] = [];
    const bot2 = new MeridianWatcherBot({
      dryRun: false,
      useAlt: false,
      caller,
      callerUsdcAta: callerAta,
      logger: SILENT_LOGGER,
      snapshotProvider: { fetchSnapshot: async () => snapshot },
      txSender: {
        send: async (sub) => {
          sentCase2.push(sub);
          if (sub.auctionId === 814n) {
            throw new Error("RPC blockhash expired on chunk 0");
          }
          return { signature: `sig_throw_${sentCase2.length}`, submitted: true };
        },
      },
    });
    const report2 = await bot2.scanOnce();
    const attemptedA1Case2 = sentCase2.filter((s) => s.auctionId === 814n);
    const attemptedA2Case2 = sentCase2.filter((s) => s.auctionId === 815n);
    expect(attemptedA1Case2.length).toBe(1); // Only chunk 0 attempted; P2ToSettled chunk skipped!
    expect(attemptedA2Case2.length).toBe(1); // Independent auction 815 unaffected!
    expect(report2.telemetry.errorsEncountered).toBe(1);
    expect(report2.signatures.length).toBe(1);
  });

  test("[Adv P1-2] empty 0-item 0x8D(2) finalization after Partial(0) settles all bids and guards quorum / pending reveals", async () => {
    const caller = Keypair.generate().publicKey;
    const callerAta = Keypair.generate().publicKey;
    const { auctionPda, auction: baseAuction } = makeAuctionFixture({
      auctionId: 820n,
      phase: GenesisPhase.TeeFallbackReveal,
      teeSlashed: true,
      minSlotDelay: 10n,
      p2EndSlot: 3_000n,
      effectiveP2RevealEndSlot: 3_110n,
      bidCount: 4,
      revealedCount: 4,
      unrevealedCommittedCount: 0,
      p2RevealedPendingSettle: 0,
      p2ClearingLocked: true,
      p2ClearingPriceMicro: 1_000_000n,
      organicQuorumMicro: 20_000_000n,
      totalClearedUsdcMicro: 25_000_000n,
    });

    // 1. All bids settled via prior Partial (0), quorum met -> emits single 0-item 0x8D(2)
    const emptyFinal = buildFallbackRevealBatches({
      auctionPda,
      auction: baseAuction,
      candidates: [],
      currentSlot: 3_050n,
      caller,
      useAlt: false,
    });
    expect(emptyFinal.length).toBe(1);
    expect(emptyFinal[0]!.totalItems).toBe(0);
    expect(emptyFinal[0]!.bidSeqs).toEqual([]);
    expect(emptyFinal[0]!.finalizeEpoch).toBe(FinalizeEpoch.P2ToSettled);
    expect(emptyFinal[0]!.estimatedBytes).toBeLessThanOrEqual(SOLANA_TX_MTU_BYTES);
    expect(emptyFinal[0]!.instructions.length).toBe(1);
    const ix = emptyFinal[0]!.instructions[0]!;
    expect(ix.data[0]).toBe(StructuredOpcode.RevealAndClearGenesisBatch);
    expect(ix.data[1]! | (ix.data[2]! << 8)).toBe(0);
    expect(ix.data[3]).toBe(FinalizeEpoch.P2ToSettled);
    expect(ix.keys.length).toBe(5);

    // 2. Unmet quorum (`totalClearedUsdcMicro < organicQuorumMicro`) -> returns [] (lets 0x8D(0xFF) abort proceed!)
    expect(
      buildFallbackRevealBatches({
        auctionPda,
        auction: { ...baseAuction, totalClearedUsdcMicro: 19_999_999n },
        candidates: [],
        currentSlot: 3_050n,
        caller,
      })
    ).toEqual([]);

    // 3. Unsettled revealed bids remaining (`p2RevealedPendingSettle > 0`) -> returns [] (never reverts InvalidGenesisPhase)
    expect(
      buildFallbackRevealBatches({
        auctionPda,
        auction: { ...baseAuction, p2RevealedPendingSettle: 1 },
        candidates: [],
        currentSlot: 3_050n,
        caller,
      })
    ).toEqual([]);

    // 4. Unrevealed committed bids still within reveal window -> returns []; after effectiveP2RevealEndSlot -> emits 0-item 0x8D(2)
    expect(
      buildFallbackRevealBatches({
        auctionPda,
        auction: { ...baseAuction, unrevealedCommittedCount: 2 },
        candidates: [],
        currentSlot: 3_109n,
        caller,
      })
    ).toEqual([]);
    const afterRevealWindow = buildFallbackRevealBatches({
      auctionPda,
      auction: { ...baseAuction, unrevealedCommittedCount: 2 },
      candidates: [],
      currentSlot: 3_110n,
      caller,
    });
    expect(afterRevealWindow.length).toBe(1);
    expect(afterRevealWindow[0]!.totalItems).toBe(0);
    expect(afterRevealWindow[0]!.finalizeEpoch).toBe(FinalizeEpoch.P2ToSettled);

    // 5. P1 already met quorum (`!p2ClearingLocked`, 0 P2 bids, P2_CCA with teeSlashed) -> emits 0-item 0x8D(2)
    const p1MetQuorum = buildFallbackRevealBatches({
      auctionPda,
      auction: {
        ...baseAuction,
        phase: GenesisPhase.P2Cca,
        p2ClearingLocked: false,
        unrevealedCommittedCount: 0,
        p2RevealedPendingSettle: 0,
      },
      candidates: [],
      currentSlot: 3_050n,
      caller,
    });
    expect(p1MetQuorum.length).toBe(1);
    expect(p1MetQuorum[0]!.totalItems).toBe(0);
    expect(p1MetQuorum[0]!.finalizeEpoch).toBe(FinalizeEpoch.P2ToSettled);

    // 6. Verify MeridianWatcherBot idempotency key for 0-item final settlement uses `:empty` suffix
    const sent: WatcherActionSubmission[] = [];
    const bot = new MeridianWatcherBot({
      dryRun: false,
      caller,
      callerUsdcAta: callerAta,
      logger: SILENT_LOGGER,
      snapshotProvider: {
        fetchSnapshot: async () => ({
          currentSlot: 3_050n,
          nowTsS: 1_750_001_000n,
          genesisAuctions: [
            {
              address: auctionPda,
              auction: baseAuction,
              observedBids: [],
            },
          ],
          trancheVaults: [],
          markets: [],
          structuredNotes: [],
        }),
      },
      txSender: {
        send: async (sub) => {
          sent.push(sub);
          return { signature: `sig_empty_${sent.length}`, submitted: true };
        },
      },
    });
    await bot.scanOnce();
    expect(sent.length).toBe(1);
    expect(sent[0]!.idempotencyKey).toBe("0x8D:fallback:820:settle:2:empty");
    expect(sent[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.P2ToSettled);
    // Second scan within TTL deduplicates cleanly
    await bot.scanOnce();
    expect(sent.length).toBe(1);
  });

  test("[Adv P1-3] unlocked !p2ClearingLocked quorum over-projection cases ALWAYS emit Partial (0), never reverting 0x8D(2)", () => {
    const caller = Keypair.generate().publicKey;

    // Case 1: Lot-floor truncation (`anchorFloor=2_000_000n, escrow=1_909_500n`, `organicQuorum=1_900_000n`)
    // Net budget = 1_909_500 * 10_000 / 10_050 = 1_900_000n, lots = 1_900_000 / 2_000_000 = 0 lots ($0 cleared)!
    const lotFloor = makeAuctionFixture({
      auctionId: 821n,
      phase: GenesisPhase.TeeFallbackReveal,
      teeSlashed: true,
      minSlotDelay: 10n,
      p2EndSlot: 3_000n,
      effectiveP2RevealEndSlot: 3_110n,
      anchorFloorPriceMicro: 2_000_000n,
      organicQuorumMicro: 1_900_000n,
      totalEscrowedUsdcMicro: 1_909_500n,
      totalClearedUsdcMicro: 0n,
      bidCount: 1,
      unrevealedCommittedCount: 1,
      p2ClearingLocked: false,
      p2ClearingPriceMicro: 0n,
    });
    const lotFloorBid = makeBidReceipt({
      auctionPda: lotFloor.auctionPda,
      auctionId: 821n,
      bidder: Keypair.generate().publicKey,
      bidSeq: 0,
      escrowUsdcMicro: 1_909_500n,
      maxPriceMicro: 2_000_000n,
      salt: makeSalt(821),
      commitSlot: 2_500n,
    });
    const lotFloorBatches = buildFallbackRevealBatches({
      auctionPda: lotFloor.auctionPda,
      auction: lotFloor.auction,
      candidates: [
        {
          bidReceiptPda: lotFloorBid.address,
          bidderUsdcAta: Keypair.generate().publicKey,
          receipt: lotFloorBid.receipt,
          reveal: lotFloorBid.reveal,
        },
      ],
      currentSlot: 3_050n,
      caller,
    });
    expect(lotFloorBatches.length).toBe(1);
    expect(lotFloorBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);
    expect(lotFloorBatches[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.Partial);

    // Case 2: Gross-escrow clearing-price push-up (gross escrow pushes clearing tick higher,
    // cutting off lower-bucket bid -> actual cleared < naive projection)
    const grossPush = makeAuctionFixture({
      auctionId: 822n,
      phase: GenesisPhase.TeeFallbackReveal,
      teeSlashed: true,
      minSlotDelay: 10n,
      p2EndSlot: 3_000n,
      effectiveP2RevealEndSlot: 3_110n,
      anchorFloorPriceMicro: 1_000_000n,
      p2SupplyLots: 10n,
      organicQuorumMicro: 10_000_000n,
      totalEscrowedUsdcMicro: 10_050_000n,
      totalClearedUsdcMicro: 0n,
      bidCount: 2,
      unrevealedCommittedCount: 2,
      p2ClearingLocked: false,
      p2ClearingPriceMicro: 0n,
    });
    const gpBid0 = makeBidReceipt({
      auctionPda: grossPush.auctionPda,
      auctionId: 822n,
      bidder: Keypair.generate().publicKey,
      bidSeq: 0,
      escrowUsdcMicro: 5_025_000n,
      maxPriceMicro: grossPush.auction.bucketTickPricesMicro[10]!,
      salt: makeSalt(822),
      commitSlot: 2_500n,
    });
    const gpBid1 = makeBidReceipt({
      auctionPda: grossPush.auctionPda,
      auctionId: 822n,
      bidder: Keypair.generate().publicKey,
      bidSeq: 1,
      escrowUsdcMicro: 5_025_000n,
      maxPriceMicro: grossPush.auction.bucketTickPricesMicro[0]!,
      salt: makeSalt(823),
      commitSlot: 2_500n,
    });
    const grossPushBatches = buildFallbackRevealBatches({
      auctionPda: grossPush.auctionPda,
      auction: grossPush.auction,
      candidates: [
        {
          bidReceiptPda: gpBid0.address,
          bidderUsdcAta: Keypair.generate().publicKey,
          receipt: gpBid0.receipt,
          reveal: gpBid0.reveal,
        },
        {
          bidReceiptPda: gpBid1.address,
          bidderUsdcAta: Keypair.generate().publicKey,
          receipt: gpBid1.receipt,
          reveal: gpBid1.reveal,
        },
      ],
      currentSlot: 3_050n,
      caller,
    });
    expect(grossPushBatches.length).toBe(1);
    expect(grossPushBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);

    // Case 3: Prediction auction bid with maxPriceMicro > $1.00 (`1_500_000n`)
    // On-chain `find_bucket_idx_for_target` rejects > $1.00 and refunds 100% ($0 cleared)!
    const pred = makeAuctionFixture({
      auctionId: 823n,
      phase: GenesisPhase.TeeFallbackReveal,
      targetKind: GENESIS_TARGET_PREDICTION,
      teeSlashed: true,
      minSlotDelay: 10n,
      p2EndSlot: 3_000n,
      effectiveP2RevealEndSlot: 3_110n,
      anchorFloorPriceMicro: 100_000n,
      organicQuorumMicro: 5_000_000n,
      totalEscrowedUsdcMicro: 10_000_000n,
      totalClearedUsdcMicro: 0n,
      bidCount: 1,
      unrevealedCommittedCount: 1,
      p2ClearingLocked: false,
      p2ClearingPriceMicro: 0n,
    });
    const predBid = makeBidReceipt({
      auctionPda: pred.auctionPda,
      auctionId: 823n,
      bidder: Keypair.generate().publicKey,
      bidSeq: 0,
      escrowUsdcMicro: 10_000_000n,
      maxPriceMicro: 1_500_000n, // > $1.00 -> invalid bucket on Prediction target -> immediate refund!
      salt: makeSalt(824),
      commitSlot: 2_500n,
    });
    const predBatches = buildFallbackRevealBatches({
      auctionPda: pred.auctionPda,
      auction: pred.auction,
      candidates: [
        {
          bidReceiptPda: predBid.address,
          bidderUsdcAta: Keypair.generate().publicKey,
          receipt: predBid.receipt,
          reveal: predBid.reveal,
        },
      ],
      currentSlot: 3_050n,
      caller,
    });
    expect(predBatches.length).toBe(1);
    expect(predBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);

    // Case 4: Non-zero unlocked `p2ClearingPriceMicro` while `!p2ClearingLocked` -> STILL Partial (0)!
    const staleUnlockedPxBatches = buildFallbackRevealBatches({
      auctionPda: lotFloor.auctionPda,
      auction: {
        ...lotFloor.auction,
        p2ClearingLocked: false,
        p2ClearingPriceMicro: 1_000_000n,
      },
      candidates: [
        {
          bidReceiptPda: lotFloorBid.address,
          bidderUsdcAta: Keypair.generate().publicKey,
          receipt: lotFloorBid.receipt,
          reveal: lotFloorBid.reveal,
        },
      ],
      currentSlot: 3_050n,
      caller,
    });
    expect(staleUnlockedPxBatches.length).toBe(1);
    expect(staleUnlockedPxBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);

    // Control: When `organicQuorumMicro === 0n` or `totalClearedUsdcMicro >= organicQuorumMicro`
    // already on-chain, single-group unlocked pass CAN emit P2ToSettled (2) directly!
    const alreadyMetBatches = buildFallbackRevealBatches({
      auctionPda: lotFloor.auctionPda,
      auction: {
        ...lotFloor.auction,
        totalClearedUsdcMicro: lotFloor.auction.organicQuorumMicro,
      },
      candidates: [
        {
          bidReceiptPda: lotFloorBid.address,
          bidderUsdcAta: Keypair.generate().publicKey,
          receipt: lotFloorBid.receipt,
          reveal: lotFloorBid.reveal,
        },
      ],
      currentSlot: 3_050n,
      caller,
    });
    expect(alreadyMetBatches.length).toBe(1);
    expect(alreadyMetBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.P2ToSettled);
  });

  test("[Adv P2-1] MeridianWatcherBot blocks later fallback chunk (P2ToSettled) while earlier chunk (Partial) is in-flight until confirm or TTL expiry", async () => {
    const caller = Keypair.generate().publicKey;
    const callerAta = Keypair.generate().publicKey;

    const makeLockedMultiChunk = (auctionId: bigint, numBids: number) => {
      const { auctionPda, auction } = makeAuctionFixture({
        auctionId,
        phase: GenesisPhase.TeeFallbackReveal,
        teeSlashed: true,
        minSlotDelay: 10n,
        p2EndSlot: 3_000n,
        effectiveP2RevealEndSlot: 3_110n,
        anchorFloorPriceMicro: 1_000_000n,
        p2SupplyLots: 640_000n,
        organicQuorumMicro: 10_000_000n,
        totalEscrowedUsdcMicro: BigInt(numBids) * 5_000_000n,
        bidCount: numBids,
        revealedCount: numBids,
        unrevealedCommittedCount: 0,
        p2RevealedPendingSettle: numBids,
        p2ClearingLocked: true,
        p2ClearingPriceMicro: 1_000_000n,
        p2StrictFillBps: 10_000,
        p2MarginalFillBps: 10_000,
      });
      const observedBids: ObservedBidReceipt[] = [];
      const bidderUsdcAtas = new Map<number, PublicKey>();
      for (let seq = 0; seq < numBids; seq += 1) {
        const obs = makeBidReceipt({
          auctionPda,
          auctionId,
          bidder: Keypair.generate().publicKey,
          bidSeq: seq,
          escrowUsdcMicro: 5_000_000n,
          maxPriceMicro: auction.bucketTickPricesMicro[5]!,
          salt: makeSalt(850 + Number(auctionId % 50n) * 30 + seq),
          commitSlot: 2_500n,
          status: BID_STATUS_REVEALED,
        });
        observedBids.push({
          ...obs,
          receipt: {
            ...obs.receipt,
            entryPriceMicro: auction.bucketTickPricesMicro[5]!,
            bucketIdx: 5,
          },
        });
        bidderUsdcAtas.set(seq, Keypair.generate().publicKey);
      }
      return { address: auctionPda, auction, observedBids, bidderUsdcAtas };
    };

    const aMulti = makeLockedMultiChunk(830n, 25); // >= 2 No-ALT chunks (Chunk 0 Partial, final chunk P2ToSettled)
    const aIndep = makeLockedMultiChunk(831n, 3); // Independent single-chunk auction

    let currentSnapshot: WatcherChainSnapshot = {
      currentSlot: 3_050n,
      nowTsS: 1_750_001_000n,
      genesisAuctions: [aMulti, aIndep],
      trancheVaults: [],
      markets: [],
      structuredNotes: [],
    };

    const sent: WatcherActionSubmission[] = [];
    const bot = new MeridianWatcherBot({
      dryRun: false,
      useAlt: false,
      dispatchTtlSlots: 150n,
      caller,
      callerUsdcAta: callerAta,
      logger: SILENT_LOGGER,
      snapshotProvider: { fetchSnapshot: async () => currentSnapshot },
      txSender: {
        send: async (sub) => {
          sent.push(sub);
          return { signature: `sig_p21_${sent.length}`, submitted: true };
        },
      },
    });

    // Scan 1 (slot 3_050): [Adv P1-2] Auction 830 plans >=2 chunks (Chunk 0 Partial, final chunk P2ToSettled),
    // yet submits ONLY Chunk 0 (`Partial (0)`) and blocks Chunks 1..N-1 in the same scan!
    // Independent auction 831 dispatches concurrently in the SAME scan!
    const scan1 = await bot.scanOnce();
    const planned830 = scan1.fallbackBatches.filter((b) => b.auctionId === 830n);
    const plannedCount = planned830.length;
    expect(plannedCount).toBeGreaterThanOrEqual(2);
    expect(planned830[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);
    expect(planned830[plannedCount - 1]!.finalizeEpoch).toBe(FinalizeEpoch.P2ToSettled);
    expect(sent.filter((s) => s.auctionId === 830n).length).toBe(1);
    expect(sent.filter((s) => s.auctionId === 830n)[0]!.instructions[0]!.data[3]).toBe(
      FinalizeEpoch.Partial
    );
    expect(sent.filter((s) => s.auctionId === 831n).length).toBe(1);
    expect(scan1.signatures.length).toBe(2);

    // Scan 2 (slot 3_055, well within 150-slot TTL): Chunk 0 of 830 is STILL unconfirmed (snapshot unchanged).
    // Chunk 0 hits `hasActiveDispatch` -> MUST block all subsequent chunks (including `P2ToSettled (2)`)!
    currentSnapshot = {
      ...currentSnapshot,
      currentSlot: 3_055n,
      genesisAuctions: [aMulti],
    };
    const sentBeforeScan2 = sent.length;
    const scan2 = await bot.scanOnce();
    expect(sent.slice(sentBeforeScan2).length).toBe(0);
    expect(scan2.signatures.length).toBe(0);

    // Subsequent scans (slots 3_058+): As each earlier `Partial (0)` chunk confirms on-chain and drops
    // from `observedBids`, each scan submits strictly 1 chunk at a time until the final chunk (`P2ToSettled (2)`).
    let remainingBids = aMulti.observedBids.slice(planned830[0]!.totalItems);
    let confirmedCount = planned830[0]!.totalItems;
    let nextSlot = 3_058n;
    let completedChunks = 1;
    let finalDispatchedEpoch = -1;
    while (remainingBids.length > 0) {
      currentSnapshot = {
        ...currentSnapshot,
        currentSlot: nextSlot,
        genesisAuctions: [
          {
            ...aMulti,
            auction: {
              ...aMulti.auction,
              p2RevealedPendingSettle: remainingBids.length,
              totalClearedUsdcMicro: BigInt(confirmedCount) * 4_000_000n,
            },
            observedBids: remainingBids,
          },
        ],
      };
      const prevSent = sent.length;
      const stepScan = await bot.scanOnce();
      const stepSent = sent.slice(prevSent);
      expect(stepSent.length).toBe(1);
      expect(stepScan.signatures.length).toBe(1);
      const emittedBatch = stepScan.fallbackBatches[0]!;
      finalDispatchedEpoch = stepSent[0]!.instructions[0]!.data[3]!;
      confirmedCount += emittedBatch.totalItems;
      remainingBids = remainingBids.slice(emittedBatch.totalItems);
      completedChunks += 1;
      nextSlot += 2n;
    }
    expect(completedChunks).toBe(plannedCount);
    expect(finalDispatchedEpoch).toBe(FinalizeEpoch.P2ToSettled);

    // TTL expiry test (separate bot): If Chunk 0 is dropped and NEVER confirms, once 150-slot TTL expires
    // (slot 3_050 + 150 = 3_200), ONLY Chunk 0 retries (`Partial (0)`), still holding back later chunks until confirm!
    let ttlSnapshot: WatcherChainSnapshot = {
      currentSlot: 3_050n,
      nowTsS: 1_750_001_000n,
      genesisAuctions: [aMulti],
      trancheVaults: [],
      markets: [],
      structuredNotes: [],
    };
    const ttlSent: WatcherActionSubmission[] = [];
    const ttlBot = new MeridianWatcherBot({
      dryRun: false,
      useAlt: false,
      dispatchTtlSlots: 150n,
      caller,
      callerUsdcAta: callerAta,
      logger: SILENT_LOGGER,
      snapshotProvider: { fetchSnapshot: async () => ttlSnapshot },
      txSender: {
        send: async (sub) => {
          ttlSent.push(sub);
          return { signature: `sig_ttl_${ttlSent.length}`, submitted: true };
        },
      },
    });
    await ttlBot.scanOnce(); // slot 3_050: ONLY Chunk 0 dispatched, later chunks held back
    expect(ttlSent.length).toBe(1);
    expect(ttlSent[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.Partial);

    // Slot 3_199 (149 slots elapsed -> still within TTL): STILL blocked!
    const before199 = ttlSent.length;
    ttlSnapshot = { ...ttlSnapshot, currentSlot: 3_199n };
    await ttlBot.scanOnce();
    expect(ttlSent.length).toBe(before199);

    // Slot 3_200 (exact 150-slot TTL elapsed): Chunk 0 expires and retries ONLY Chunk 0 (`Partial (0)`)!
    const before200 = ttlSent.length;
    ttlSnapshot = { ...ttlSnapshot, currentSlot: 3_200n };
    await ttlBot.scanOnce();
    const retried = ttlSent.slice(before200);
    expect(retried.length).toBe(1);
    expect(retried[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.Partial);
  });

  test("[Adv P1-1] post-grace unlocked auction with 20 committed bids caps to strictly 1 tx with 1 0x8D(0) ix (both ALT and No-ALT)", () => {
    const caller = Keypair.generate().publicKey;
    const { auctionPda, auction } = makeAuctionFixture({
      auctionId: 840n,
      phase: GenesisPhase.TeeFallbackReveal,
      teeSlashed: true,
      minSlotDelay: 10n,
      p2EndSlot: 3_000n,
      effectiveP2RevealEndSlot: 3_110n,
      bidCount: 20,
      unrevealedCommittedCount: 20,
      p2RevealedPendingSettle: 0,
      p2ClearingLocked: false,
      organicQuorumMicro: 50_000_000n,
      totalEscrowedUsdcMicro: 100_000_000n,
      totalClearedUsdcMicro: 0n,
    });

    const candidates: FallbackRevealCandidate[] = [];
    for (let seq = 0; seq < 20; seq += 1) {
      const obs = makeBidReceipt({
        auctionPda,
        auctionId: 840n,
        bidder: Keypair.generate().publicKey,
        bidSeq: seq,
        escrowUsdcMicro: 5_000_000n,
        maxPriceMicro: auction.bucketTickPricesMicro[5]!,
        salt: makeSalt(900 + seq),
        commitSlot: 2_500n,
        status: BID_STATUS_COMMITTED,
      });
      candidates.push({
        bidReceiptPda: obs.address,
        bidderUsdcAta: Keypair.generate().publicKey,
        receipt: obs.receipt,
        reveal: obs.reveal,
      });
    }

    // 1. Post-grace (`currentSlot >= effectiveP2RevealEndSlot`) with ALT (`useAlt = true`):
    //    MUST emit strictly 1 tx with strictly 1 `0x8D(0)` instruction (<= Math.min(16, 40) = 16 items),
    //    NEVER a self-reverting 2nd committed instruction group!
    for (const postGraceSlot of [3_110n, 3_150n]) {
      const altBatches = buildFallbackRevealBatches({
        auctionPda,
        auction,
        candidates,
        currentSlot: postGraceSlot,
        caller,
        useAlt: true,
      });
      expect(altBatches.length).toBe(1);
      expect(altBatches[0]!.instructions.length).toBe(1);
      expect(altBatches[0]!.totalItems).toBe(MAX_REVEAL_ITEMS_PER_IX);
      expect(altBatches[0]!.totalItems).toBeLessThanOrEqual(
        Math.min(MAX_REVEAL_ITEMS_PER_IX, MAX_FALLBACK_REVEALS_WITH_ALT)
      );
      expect(altBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);
      expect(altBatches[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.Partial);
      expect(altBatches[0]!.estimatedBytes).toBeLessThanOrEqual(SOLANA_TX_MTU_BYTES);

      // 2. Post-grace with No-ALT (`useAlt = false`):
      //    MUST emit strictly 1 tx with strictly 1 `0x8D(0)` instruction (<= Math.min(16, 16) and MTU-fitting),
      //    NEVER a self-reverting 2nd committed tx chunk!
      const noAltBatches = buildFallbackRevealBatches({
        auctionPda,
        auction,
        candidates,
        currentSlot: postGraceSlot,
        caller,
        useAlt: false,
      });
      expect(noAltBatches.length).toBe(1);
      expect(noAltBatches[0]!.instructions.length).toBe(1);
      expect(noAltBatches[0]!.totalItems).toBeGreaterThan(0);
      expect(noAltBatches[0]!.totalItems).toBeLessThanOrEqual(
        Math.min(MAX_REVEAL_ITEMS_PER_IX, MAX_FALLBACK_REVEALS_NO_ALT)
      );
      expect(noAltBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);
      expect(noAltBatches[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.Partial);
      expect(noAltBatches[0]!.estimatedBytes).toBeLessThanOrEqual(SOLANA_TX_MTU_BYTES);
    }

    // 3. Respects tighter `maxItemsPerTxOverride` (e.g. 10 < 16) in post-grace ALT lock pass
    const cappedOverrideBatches = buildFallbackRevealBatches({
      auctionPda,
      auction,
      candidates,
      currentSlot: 3_110n,
      caller,
      useAlt: true,
      maxItemsPerTxOverride: 10,
    });
    expect(cappedOverrideBatches.length).toBe(1);
    expect(cappedOverrideBatches[0]!.instructions.length).toBe(1);
    expect(cappedOverrideBatches[0]!.totalItems).toBe(10);

    // 4. Control: Inside reveal grace window (`currentSlot = 3_109n < effectiveP2RevealEndSlot`),
    //    multi-group ALT (e.g. 18 bids -> 1 tx with 2 ix: 16 + 2; 20 bids -> all 20 across 2 ix in batch 0 + remainder)
    //    and multi-chunk No-ALT remain valid because on-chain `can_lock_after` stays `false` until
    //    the last committed bid is revealed!
    const graceAlt18 = buildFallbackRevealBatches({
      auctionPda,
      auction: { ...auction, bidCount: 18, unrevealedCommittedCount: 18 },
      candidates: candidates.slice(0, 18),
      currentSlot: 3_109n,
      caller,
      useAlt: true,
    });
    expect(graceAlt18.length).toBe(1);
    expect(graceAlt18[0]!.instructions.length).toBe(2);
    expect(graceAlt18[0]!.totalItems).toBe(18);

    const graceAlt20 = buildFallbackRevealBatches({
      auctionPda,
      auction,
      candidates,
      currentSlot: 3_109n,
      caller,
      useAlt: true,
    });
    expect(graceAlt20[0]!.instructions.length).toBe(2);
    expect(graceAlt20.reduce((sum, b) => sum + b.totalItems, 0)).toBe(20);

    const graceNoAltBatches = buildFallbackRevealBatches({
      auctionPda,
      auction,
      candidates,
      currentSlot: 3_109n,
      caller,
      useAlt: false,
    });
    expect(graceNoAltBatches.length).toBeGreaterThan(1);
    expect(graceNoAltBatches.reduce((sum, b) => sum + b.totalItems, 0)).toBe(20);
  });

  test("[Adv P1-2] multi-chunk locked auction (2 chunks) serializes 1 chunk per scan in live and dryRun modes while concurrent auctions proceed", async () => {
    const caller = Keypair.generate().publicKey;
    const callerAta = Keypair.generate().publicKey;

    const makeLockedAuction = (auctionId: bigint, numBids: number) => {
      const { auctionPda, auction } = makeAuctionFixture({
        auctionId,
        phase: GenesisPhase.TeeFallbackReveal,
        teeSlashed: true,
        minSlotDelay: 10n,
        p2EndSlot: 3_000n,
        effectiveP2RevealEndSlot: 3_110n,
        anchorFloorPriceMicro: 1_000_000n,
        p2SupplyLots: 640_000n,
        organicQuorumMicro: 10_000_000n,
        totalEscrowedUsdcMicro: BigInt(numBids) * 5_000_000n,
        bidCount: numBids,
        revealedCount: numBids,
        unrevealedCommittedCount: 0,
        p2RevealedPendingSettle: numBids,
        p2ClearingLocked: true,
        p2ClearingPriceMicro: 1_000_000n,
        p2StrictFillBps: 10_000,
        p2MarginalFillBps: 10_000,
      });
      const observedBids: ObservedBidReceipt[] = [];
      const bidderUsdcAtas = new Map<number, PublicKey>();
      for (let seq = 0; seq < numBids; seq += 1) {
        const obs = makeBidReceipt({
          auctionPda,
          auctionId,
          bidder: Keypair.generate().publicKey,
          bidSeq: seq,
          escrowUsdcMicro: 5_000_000n,
          maxPriceMicro: auction.bucketTickPricesMicro[5]!,
          salt: makeSalt(950 + Number(auctionId % 10n) * 20 + seq),
          commitSlot: 2_500n,
          status: BID_STATUS_REVEALED,
        });
        observedBids.push({
          ...obs,
          receipt: {
            ...obs.receipt,
            entryPriceMicro: auction.bucketTickPricesMicro[5]!,
            bucketIdx: 5,
          },
        });
        bidderUsdcAtas.set(seq, Keypair.generate().publicKey);
      }
      return { address: auctionPda, auction, observedBids, bidderUsdcAtas };
    };

    // Auction 841: 14 revealed bids -> strictly 2 No-ALT chunks (Chunk 0 = 8 bids Partial(0), Chunk 1 = 6 bids P2ToSettled(2))
    // Auction 842: 3 revealed bids -> 1 No-ALT chunk (P2ToSettled(2))
    const aTwoChunk = makeLockedAuction(841n, 14);
    const aSingleChunk = makeLockedAuction(842n, 3);

    // --- Mode A: Live (`dryRun: false`, `res.submitted === true`) ---
    let liveSnapshot: WatcherChainSnapshot = {
      currentSlot: 3_050n,
      nowTsS: 1_750_001_000n,
      genesisAuctions: [aTwoChunk, aSingleChunk],
      trancheVaults: [],
      markets: [],
      structuredNotes: [],
    };
    const liveSent: WatcherActionSubmission[] = [];
    const liveBot = new MeridianWatcherBot({
      dryRun: false,
      useAlt: false,
      dispatchTtlSlots: 150n,
      caller,
      callerUsdcAta: callerAta,
      logger: SILENT_LOGGER,
      snapshotProvider: { fetchSnapshot: async () => liveSnapshot },
      txSender: {
        send: async (sub) => {
          liveSent.push(sub);
          return { signature: `sig_live_${liveSent.length}`, submitted: true };
        },
      },
    });

    // Scan 1 (Live): Plans 2 chunks for 841, sends ONLY Chunk 0 (`Partial(0)`) for 841 + Chunk 0 for 842!
    const liveScan1 = await liveBot.scanOnce();
    const planned841 = liveScan1.fallbackBatches.filter((b) => b.auctionId === 841n);
    expect(planned841.length).toBe(2);
    expect(planned841[0]!.finalizeEpoch).toBe(FinalizeEpoch.Partial);
    expect(planned841[1]!.finalizeEpoch).toBe(FinalizeEpoch.P2ToSettled);
    const liveSent841Scan1 = liveSent.filter((s) => s.auctionId === 841n);
    const liveSent842Scan1 = liveSent.filter((s) => s.auctionId === 842n);
    expect(liveSent841Scan1.length).toBe(1);
    expect(liveSent841Scan1[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.Partial);
    expect(liveSent842Scan1.length).toBe(1);
    expect(liveSent842Scan1[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.P2ToSettled);
    expect(liveScan1.signatures.length).toBe(2);

    // Scan 2 (Live, Chunk 0 of 841 still unconfirmed): Chunk 1 (`P2ToSettled(2)`) remains held back!
    liveSnapshot = { ...liveSnapshot, currentSlot: 3_052n, genesisAuctions: [aTwoChunk] };
    const beforeLiveScan2 = liveSent.length;
    await liveBot.scanOnce();
    expect(liveSent.length).toBe(beforeLiveScan2);

    // Scan 3 (Live, Chunk 0 of 841 confirms and drops from ready): Chunk 1 (`P2ToSettled(2)`) submits!
    const chunk0Len = planned841[0]!.totalItems;
    const remBids841 = aTwoChunk.observedBids.slice(chunk0Len);
    liveSnapshot = {
      ...liveSnapshot,
      currentSlot: 3_055n,
      genesisAuctions: [
        {
          ...aTwoChunk,
          auction: {
            ...aTwoChunk.auction,
            p2RevealedPendingSettle: remBids841.length,
            totalClearedUsdcMicro: BigInt(chunk0Len) * 4_000_000n,
          },
          observedBids: remBids841,
        },
      ],
    };
    const beforeLiveScan3 = liveSent.length;
    const liveScan3 = await liveBot.scanOnce();
    const liveSentScan3 = liveSent.slice(beforeLiveScan3);
    expect(liveSentScan3.length).toBe(1);
    expect(liveSentScan3[0]!.auctionId).toBe(841n);
    expect(liveSentScan3[0]!.instructions[0]!.data[3]).toBe(FinalizeEpoch.P2ToSettled);
    expect(liveScan3.signatures.length).toBe(1);

    // --- Mode B: Dry-Run (`dryRun: true`) ---
    let drySnapshot: WatcherChainSnapshot = {
      currentSlot: 3_050n,
      nowTsS: 1_750_001_000n,
      genesisAuctions: [aTwoChunk, aSingleChunk],
      trancheVaults: [],
      markets: [],
      structuredNotes: [],
    };
    const dryBot = new MeridianWatcherBot({
      dryRun: true,
      useAlt: false,
      dispatchTtlSlots: 150n,
      caller,
      callerUsdcAta: callerAta,
      logger: SILENT_LOGGER,
      snapshotProvider: { fetchSnapshot: async () => drySnapshot },
    });

    // Scan 1 (Dry-Run): 841 plans 2 chunks + 842 plans 1 chunk -> ONLY 1 chunk dispatched for 841 + 1 for 842 (= 2 total, NOT 3!)
    const dryScan1 = await dryBot.scanOnce();
    expect(dryScan1.fallbackBatches.filter((b) => b.auctionId === 841n).length).toBe(2);
    expect(dryScan1.telemetry.fallbackBatchesSubmitted).toBe(2);

    // Scan 2 (Dry-Run, unchanged snapshot): Chunk 0 of 841 active -> Chunk 1 stays held back (0 new dispatches)!
    drySnapshot = { ...drySnapshot, currentSlot: 3_052n, genesisAuctions: [aTwoChunk] };
    const dryScan2 = await dryBot.scanOnce();
    expect(dryScan2.telemetry.fallbackBatchesSubmitted).toBe(2);

    // Scan 3 (Dry-Run, Chunk 0 confirmed & dropped from ready): Chunk 1 (`P2ToSettled(2)`) dispatches -> count becomes 3!
    drySnapshot = {
      ...drySnapshot,
      currentSlot: 3_055n,
      genesisAuctions: [
        {
          ...aTwoChunk,
          auction: {
            ...aTwoChunk.auction,
            p2RevealedPendingSettle: remBids841.length,
            totalClearedUsdcMicro: BigInt(chunk0Len) * 4_000_000n,
          },
          observedBids: remBids841,
        },
      ],
    };
    const dryScan3 = await dryBot.scanOnce();
    expect(dryScan3.fallbackBatches.length).toBe(1);
    expect(dryScan3.fallbackBatches[0]!.finalizeEpoch).toBe(FinalizeEpoch.P2ToSettled);
    expect(dryScan3.telemetry.fallbackBatchesSubmitted).toBe(3);
  });
});
