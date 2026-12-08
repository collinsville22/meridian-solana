import { describe, expect, test } from "bun:test";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  DISC_NOTE_RECEIPT_ACCOUNT,
  DISC_SERIES_POOL_BINDING,
  DISC_STRUCTURED_NOTE_SERIES,
  DISC_TRANCHE_VAULT,
  NO_ED25519_IX,
  NoteTemplateKind,
  RECEIPT_POOL_FLAG_BOUND,
  RECEIPT_POOL_FLAG_CAP_TRACKED,
  SERIES_STATUS_ACTIVE,
  SERIES_STATUS_SETTLED,
  SERIES_TYPE_FIXED,
  SERIES_TYPE_OPEN_ENDED_VAULT,
  STRUCTURED_NOTE_SERIES_SIZE,
  TRANCHE_FLAG_SENIOR_TBILL_MODE,
  TRANCHE_SUBOP_DEPOSIT,
  TRANCHE_VAULT_SIZE,
  TrancheKind,
  U64_MAX,
  deriveOpAmmPoolPda,
  deriveSeriesPoolBindingPda,
  deriveStructuredSeriesPda,
  pubkeyToBytes,
} from "@meridian/sdk";
import type {
  FairGenesisAuctionData,
  NoteReceiptAccountData,
  OpAmmPoolStateData,
  SeriesPoolBindingData,
  StructuredLegDescData,
  StructuredNoteSeriesData,
  TrancheVaultStateData,
} from "@meridian/sdk";
import {
  BAM_ACE_MAX_TIP_LAMPORTS,
  BAM_FLAG_ENABLED,
  BAM_FLAG_PRIORITY_REBATE,
  BAM_FLAG_REQUIRE_TIP_FLOOR,
  DEVNET_CLEARING_PROGRAM_ID_STR,
  DEVNET_INSURANCE_VAULT_STR,
  DEVNET_STRUCTURED_PROGRAM_ID_STR,
  DEVNET_USDC_MINT_STR,
  ETN_DEFAULT_EQUATION_MARKET_ID,
  HAIRCUT_FLOOR_JUNIOR_TRANCHE_BPS,
  HAIRCUT_FLOOR_SENIOR_AND_NOTE_BPS,
  JITO_DEVNET_BLOCK_ENGINE_URLS,
  JITO_DEVNET_TIP_ACCOUNTS,
  JITO_MAINNET_BLOCK_ENGINE_URLS,
  JITO_MAINNET_TIP_ACCOUNTS,
  KAMINO_LEND_PROGRAM_ID_STR,
  MAINNET_CLEARING_PROGRAM_ID_STR,
  MAINNET_STRUCTURED_PROGRAM_ID_STR,
  MAINNET_USDC_MINT_STR,
  MARGINFI_V2_PROGRAM_ID_STR,
  MeridianJupiterAmm,
  NonRetryableJitoError,
  RECOMMENDED_LTV_JUNIOR_TRANCHE_BPS,
  RECOMMENDED_LTV_SENIOR_AND_NOTE_BPS,
  buildJitoTipInstruction,
  buildKaminoReserveConfig,
  buildMarginfiBankConfig,
  computeBamAceTipLamports,
  computeEtnMtmNavMicro,
  computeGenesisProfitOnlySkimMicro,
  computeKaminoCollateralHealth,
  computeMarginfiAccountHealth,
  decodeAndQuoteCollateralAccount,
  decodeOnChainBamAceConfigWord,
  estimateOpAmmSpreadBps,
  formatExternalOraclePayloads,
  formatPythCompatiblePriceFeed,
  getJitoClusterConfig,
  quoteGenesisPolEarlySell,
  quoteStructuredNoteMint,
  quoteStructuredNoteNav,
  quoteStructuredNoteRedeem,
  quoteTrancheDeposit,
  quoteTrancheVaultNav,
  selectJitoTipAccount,
  serializeKaminoReserveConfigJson,
  serializeMarginfiBankConfigJson,
  submitWithBamAceTiering,
} from "../src/index.js";
import type { BamAceTransport, JitoHttpResponse } from "../src/index.js";

// ============================================================================
// DETERMINISTIC TEST FIXTURES (ZERO `any`)
// ============================================================================

const NOW_TS = 1_770_000_000n;
const ZERO_PK_BYTES = new Uint8Array(32);

function makePubkeyStr(seedByte: number): string {
  const buf = new Uint8Array(32);
  buf.fill(seedByte & 0xff);
  buf[0] = (seedByte + 1) & 0xff;
  return new PublicKey(buf).toBase58();
}

function emptyLeg(): StructuredLegDescData {
  return {
    marketId: 0,
    legKind: 0,
    flags: 0,
    baseSpreadBps: 0,
    advSelBps: 0,
    qtyPerShareE6: 0n,
    strikeMicro: 0n,
    tauDaysE4: 0,
    extHedgeFloorBps: 0,
    survivalWeightBps: 0,
  };
}

function makeTrancheVault(
  overrides: Partial<TrancheVaultStateData> = {}
): TrancheVaultStateData {
  const receiptMint = overrides.receiptMint ?? makePubkeyStr(11);
  const usdcVault = overrides.usdcTokenVault ?? makePubkeyStr(12);
  return {
    discriminator: DISC_TRANCHE_VAULT,
    usdcTokenVault: usdcVault,
    usdcTokenVaultBytes: pubkeyToBytes(usdcVault),
    receiptMint,
    receiptMintBytes: pubkeyToBytes(receiptMint),
    authorizedCpiProgram: DEVNET_CLEARING_PROGRAM_ID_STR,
    authorizedCpiProgramBytes: pubkeyToBytes(DEVNET_CLEARING_PROGRAM_ID_STR),
    authorizedCpiAuthority: makePubkeyStr(13),
    authorizedCpiAuthorityBytes: pubkeyToBytes(makePubkeyStr(13)),
    noticeSec: 86_400,
    epochSec: 86_400,
    maxEpochOutflowBps: 2_500,
    baseExitFeeBps: 25,
    utilKinkBps: 7_500,
    maxUtilHaircutBps: 200,
    queueKinkBps: 5_000,
    maxQueueHaircutBps: 200,
    ivCatalystAddonBps: 50,
    stressAddonBps: 100,
    maxSingleMarketLossBps: 500,
    maxClusterLossBps: 1_000,
    globalDdHaltBps: 1_500,
    maxUtilCapBps: 8_500,
    endogenousGroupIvBps: 6_000,
    trancheKind: TrancheKind.MusdSenior,
    bump: 255,
    tokenVaultBump: 254,
    receiptMintBump: 253,
    inStressMode: false,
    allowDeposit: true,
    queueEscrowBump: 252,
    flags: 0,
    isSeniorTbillMode: false,
    totalShares: 10_000_000_000_000n, // 10M shares
    queuedSharesTotal: 0n,
    sitgPermanentSeedShares: 0n,
    realizedEquityMicro: 10_500_000_000_000n, // $10.5M ($1.05/share)
    unrealizedPnlInvMicro: 0n,
    pendingLossReserveMicro: 0n,
    lockedExposureMicro: 0n,
    instantCancelableClobCashMicro: 0n,
    shareEpoch: 3n,
    nextTicketId: 1n,
    peakEquity24hMicro: 10_500_000_000_000n,
    realizedLoss24hMicro: 0n,
    lossWindowStartTsS: NOW_TS - 3_600n,
    lastEpochSettleTsS: NOW_TS - 3_600n,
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
    queueEscrowAta: makePubkeyStr(14),
    queueEscrowAtaBytes: pubkeyToBytes(makePubkeyStr(14)),
    activeMintEpoch: 3n,
    seniorBasisEmaLastTsS: NOW_TS - 600n,
    seniorBasisEmaAprBps: 850,
    depositTvlCapMicro: 0n,
    ...overrides,
  };
}

function encodeRawTrancheVaultBuffer(vault: TrancheVaultStateData): Uint8Array {
  const buf = new Uint8Array(TRANCHE_VAULT_SIZE);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0x000, DISC_TRANCHE_VAULT, true);
  buf.set(pubkeyToBytes(vault.usdcTokenVault), 0x008);
  buf.set(pubkeyToBytes(vault.receiptMint), 0x028);
  buf.set(pubkeyToBytes(vault.authorizedCpiProgram), 0x048);
  buf.set(pubkeyToBytes(vault.authorizedCpiAuthority), 0x068);
  view.setUint32(0x0a8, vault.endogenousGroupIvBps, true);
  view.setUint8(0x0ac, vault.trancheKind);
  view.setUint8(0x0b0, vault.inStressMode ? 1 : 0);
  view.setUint8(0x0b1, vault.allowDeposit ? 1 : 0);
  view.setUint8(0x0b3, vault.flags);
  // u128 totalShares @ 0x0b8 (LE)
  view.setBigUint64(0x0b8, vault.totalShares & U64_MAX, true);
  view.setBigUint64(0x0c0, vault.totalShares >> 64n, true);
  view.setBigInt64(0x0e8, vault.realizedEquityMicro, true);
  view.setBigInt64(0x0f0, vault.unrealizedPnlInvMicro, true);
  view.setBigUint64(0x0f8, vault.pendingLossReserveMicro, true);
  view.setBigUint64(0x110, vault.shareEpoch, true);
  buf.set(pubkeyToBytes(vault.queueEscrowAta), 0x190);
  view.setBigUint64(0x1b0, vault.activeMintEpoch, true);
  view.setBigInt64(0x1b8, vault.seniorBasisEmaLastTsS, true);
  view.setInt32(0x1c0, vault.seniorBasisEmaAprBps, true);
  return buf;
}

function makeStructuredSeries(
  overrides: Partial<StructuredNoteSeriesData> = {}
): StructuredNoteSeriesData {
  const receiptMint = overrides.receiptMint ?? makePubkeyStr(21);
  const creator = makePubkeyStr(22);
  const marginAccount = makePubkeyStr(23);
  const usdcVault = makePubkeyStr(24);
  const spotCollateralVault = makePubkeyStr(25);
  return {
    discriminator: DISC_STRUCTURED_NOTE_SERIES,
    seriesId: 101n,
    creator,
    creatorBytes: pubkeyToBytes(creator),
    receiptMint,
    receiptMintBytes: pubkeyToBytes(receiptMint),
    marginAccount,
    marginAccountBytes: pubkeyToBytes(marginAccount),
    usdcVault,
    usdcVaultBytes: pubkeyToBytes(usdcVault),
    navPerShareMicro: 1_040_000n, // $1.04
    totalSharesMinted: 5_000_000_000_000n,
    totalPrincipalUsdcMicro: 5_000_000_000_000n, // $5M
    reserveBufferUsdcMicro: 100_000_000_000n,
    unvestedDiscountPoolMicro: 0n,
    cliffVestEndTsS: NOW_TS - 1_000n,
    expiryTsS: 0n,
    nextObsTsS: 0n,
    obsDeferStartTsS: 0n,
    lastFundingCheckTsS: NOW_TS - 1_800n,
    strikePriceMicro: 150_000_000n,
    barrierKiMicro: 120_000_000n,
    couponBps: 1_200,
    earlyExitFeeBps: 50,
    templateKind: NoteTemplateKind.MbasisSol,
    seriesType: SERIES_TYPE_OPEN_ENDED_VAULT,
    status: SERIES_STATUS_ACTIVE,
    obsIndex: 0,
    obsCount: 0,
    negFundingStreak8h: 0,
    legCount: 1,
    bump: 255,
    authBump: 254,
    mintBump: 253,
    legs: [
      {
        ...emptyLeg(),
        marketId: 1,
        baseSpreadBps: 15,
        advSelBps: 5,
        survivalWeightBps: 10_000,
      },
      emptyLeg(),
      emptyLeg(),
      emptyLeg(),
      emptyLeg(),
      emptyLeg(),
    ],
    settledSpotMicro: 0n,
    settledPayoutPerShareMicro: 0n,
    pythLazerFeedId: 6,
    riskGroupId: 0,
    knockInTriggered: false,
    couponsPaidCount: 0,
    circuitBreakerTripped: false,
    spotCollateralVault,
    spotCollateralVaultBytes: pubkeyToBytes(spotCollateralVault),
    accruedSpreadUsdcMicro: 0n,
    ...overrides,
  };
}

function encodeRawStructuredSeriesBuffer(
  series: StructuredNoteSeriesData
): Uint8Array {
  const buf = new Uint8Array(STRUCTURED_NOTE_SERIES_SIZE);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0x000, DISC_STRUCTURED_NOTE_SERIES, true);
  view.setBigUint64(0x008, series.seriesId, true);
  buf.set(pubkeyToBytes(series.creator), 0x010);
  buf.set(pubkeyToBytes(series.receiptMint), 0x030);
  buf.set(pubkeyToBytes(series.marginAccount), 0x050);
  buf.set(pubkeyToBytes(series.usdcVault), 0x070);
  view.setBigUint64(0x090, series.navPerShareMicro, true);
  view.setBigUint64(0x098, series.totalSharesMinted, true);
  view.setBigUint64(0x0a0, series.totalPrincipalUsdcMicro, true);
  view.setBigUint64(0x0a8, series.reserveBufferUsdcMicro, true);
  view.setBigUint64(0x0b0, series.unvestedDiscountPoolMicro, true);
  view.setBigInt64(0x0b8, series.cliffVestEndTsS, true);
  view.setBigInt64(0x0c0, series.expiryTsS, true);
  view.setBigInt64(0x0c8, series.nextObsTsS, true);
  view.setBigInt64(0x0d0, series.obsDeferStartTsS, true);
  view.setBigInt64(0x0d8, series.lastFundingCheckTsS, true);
  view.setBigUint64(0x0e0, series.strikePriceMicro, true);
  view.setBigUint64(0x0e8, series.barrierKiMicro, true);
  view.setUint32(0x0f0, series.couponBps, true);
  view.setUint16(0x0f4, series.earlyExitFeeBps, true);
  view.setUint8(0x0f6, series.templateKind);
  view.setUint8(0x0f7, series.seriesType);
  view.setUint8(0x0f8, series.status);
  view.setUint8(0x0fc, series.legCount);
  view.setUint8(0x1d4, series.riskGroupId);
  view.setUint8(0x1d7, series.circuitBreakerTripped ? 1 : 0);
  return buf;
}

function makeOpAmmPool(
  overrides: Partial<OpAmmPoolStateData> = {}
): OpAmmPoolStateData {
  const auth = makePubkeyStr(31);
  const mlp = makePubkeyStr(32);
  return {
    discriminator: 0n,
    authority: auth,
    authorityBytes: pubkeyToBytes(auth),
    mlpVault: mlp,
    mlpVaultBytes: pubkeyToBytes(mlp),
    poolId: 0,
    riskGroupId: 0,
    bump: 255,
    isPaused: false,
    minDigitalCliffTauMin: 15,
    g0DeltaQ64: 0n,
    g0GammaQ64: 0n,
    g0VegaQ64: 0n,
    g0FundingQ64: 0n,
    g0JumpQ64: 0n,
    sviAQ64: 0n,
    sviBQ64: 0n,
    sviRhoQ64: 0n,
    sviMQ64: 0n,
    sviSigmaQ64: 0n,
    eMlpMicro: 10_000_000_000_000n,
    rfRateQ64: 0n,
    qYieldQ64: 0n,
    sigmaSpotBps: 7_000,
    sigmaVolBps: 1_500,
    sigmaFundingBps: 500,
    lambdaDeltaBps: 100,
    lambdaGammaBps: 100,
    lambdaVegaBps: 100,
    lambdaFundingBps: 100,
    lambdaJumpBps: 100,
    rhoDeltaVegaBps: -2_000,
    rhoDeltaFundingBps: 1_000,
    etaMinBps: 10,
    kappaTailBps: 50,
    kappaPinE5: 10,
    kappaCliffBaseBps: 25,
    kappaCliffNearBps: 100,
    stressRadiusBps: 1_500,
    lockupFactorBps: 100,
    totalNotionalUnderwrittenMicro: 0n,
    totalSpreadEarnedMicro: 0n,
    totalUserDiscountMicro: 0n,
    lastSpotMicro: 150_000_000n,
    lastUpdateTsS: NOW_TS,
    rfqReplayNonceEpoch: 1n,
    maxPoolTvlCapMicro: 0n,
    activeUnderwrittenPrincipalMicro: 0n,
    ...overrides,
  };
}

function makeFairGenesisAuction(
  overrides: Partial<FairGenesisAuctionData> = {}
): FairGenesisAuctionData {
  const targetMint = overrides.targetMintOrMarket ?? makePubkeyStr(41);
  const creator = makePubkeyStr(42);
  const usdcVault = makePubkeyStr(43);
  const tokenVault = makePubkeyStr(44);
  return {
    discriminator: 0n,
    auctionId: 7n,
    creator,
    creatorBytes: pubkeyToBytes(creator),
    targetMintOrMarket: targetMint,
    targetMintOrMarketBytes: pubkeyToBytes(targetMint),
    usdcVault,
    usdcVaultBytes: pubkeyToBytes(usdcVault),
    tokenVault,
    tokenVaultBytes: pubkeyToBytes(tokenVault),
    sumTreeRoot: ZERO_PK_BYTES,
    commitChainHash: ZERO_PK_BYTES,
    totalSupplyLots: 1_000_000n,
    p1SupplyLots: 400_000n,
    p2SupplyLots: 400_000n,
    allocatedSupplyLots: 800_000n,
    anchorFloorPriceMicro: 1_000_000n,
    p1ClearingPriceMicro: 1_000_000n,
    lastClearingPriceMicro: 1_000_000n,
    organicQuorumMicro: 100_000_000_000n,
    totalEscrowedUsdcMicro: 500_000_000_000n,
    totalClearedUsdcMicro: 500_000_000_000n,
    polUsdcMicro: 1_000_000_000_000n, // $1,000,000 USDC
    polTokenLots: 500_000n, // $2.00/lot spot => 2.0x over $1.00 cost basis
    maxBidUsdcMicro: 50_000_000_000n,
    antiSpamFeeMicro: 1_000_000n,
    teeBondMicro: 10_000_000_000n,
    startSlot: 100n,
    wMinSlot: 200n,
    wMaxSlot: 300n,
    p1CloseSlot: 400n,
    challengeEndSlot: 500n,
    p2EndSlot: 600n,
    vestEndSlot: 10_000n,
    minSlotDelay: 10n,
    rootTotalEscrowMicro: 0n,
    bidCount: 10,
    rootBidCount: 10,
    revealedCount: 10,
    p1FeeBps: 50,
    p2FeeBps: 100, // 1.00%
    skimTier1Bps: 2_000, // 20% on (1.0x..1.5x]
    skimTier2Bps: 6_500, // 65% on > 1.5x
    phase: 5,
    targetKind: 0,
    currentP2Epoch: 1,
    teeSlashed: false,
    bump: 255,
    authBump: 254,
    p1QuorumMet: true,
    cancelledCount: 0,
    p1ClearedLots: 400_000n,
    p2RevealEndSlot: 650n,
    polReserveLots: 500_000n,
    vestSlots: 9_400n,
    treasuryUsdcMicro: 0n,
    p2ClearingPriceMicro: 1_000_000n,
    settlementBookbuildShares: 0n,
    p1StrictFillBps: 10_000,
    p1MarginalFillBps: 10_000,
    p2StrictFillBps: 10_000,
    p2MarginalFillBps: 10_000,
    settlementDerivedBps: 10_000,
    p2ClearingLocked: true,
    p1EndBidSeq: 10,
    p2RevealedPendingSettle: 0,
    effectiveP2RevealEndSlot: 650n,
    unrevealedCommittedCount: 0,
    priceHistogramUsdc: [],
    epochClearingPrices: [],
    epochAllocatedLots: [],
    epochRaisedUsdc: [],
    p2EpochDemandUsdc: [],
    bucketTickPricesMicro: [],
    bucketFillNumLots: [],
    bucketRolloverUsdc: [],
    ...overrides,
  };
}

// ============================================================================
// 1. NAV ORACLE TESTS
// ============================================================================

describe("nav_oracle.ts — Tranche & Structured Note NAV Quotes", () => {
  test("quotes mUSD-Senior, mLP, and mTAIL with exact LTV floors (90% vs 65%) and T-bill mode", () => {
    const seniorVault = makeTrancheVault({
      trancheKind: TrancheKind.MusdSenior,
      flags: TRANCHE_FLAG_SENIOR_TBILL_MODE,
      isSeniorTbillMode: true,
      realizedEquityMicro: 10_500_000_000_000n,
      unrealizedPnlInvMicro: 200_000_000_000n, // positive uPnL excluded from conservative collateral
      pendingLossReserveMicro: 50_000_000_000n,
    });
    const seniorQuote = quoteTrancheVaultNav(seniorVault, {
      slot: 123_456n,
      tsS: NOW_TS,
    });
    expect(seniorQuote.assetSymbol).toBe("mUSD-Senior");
    expect(seniorQuote.isSeniorTbillMode).toBe(true);
    expect(seniorQuote.confidenceBps).toBe(10); // T-bill mode tight confidence
    expect(seniorQuote.recommendedLtvBps).toBe(RECOMMENDED_LTV_SENIOR_AND_NOTE_BPS);
    expect(seniorQuote.recommendedLtvBps).toBe(9_000);
    expect(seniorQuote.haircutFloorBps).toBe(HAIRCUT_FLOOR_SENIOR_AND_NOTE_BPS);
    expect(seniorQuote.haircutFloorBps).toBe(1_000);
    // Conservative price excludes positive uPnL (+$200k) and deducts pendingLossReserve ($50k):
    // ($10.45M + 1e6) * 1e6 / (10M + 1e6) = 1_044_999n
    expect(seniorQuote.conservativeCollateralPriceMicro).toBe(1_044_999n);
    // Deposit/mark NAV includes positive uPnL ($10.65M):
    expect(seniorQuote.navPerShareMicro).toBeGreaterThan(
      seniorQuote.conservativeCollateralPriceMicro
    );
    expect(seniorQuote.isStaleOrFrozen).toBe(false);

    const mlpVault = makeTrancheVault({
      trancheKind: TrancheKind.MLp,
      realizedEquityMicro: 2_000_000_000_000n,
      totalShares: 2_000_000_000_000n,
    });
    const mlpQuote = quoteTrancheVaultNav(mlpVault, { slot: 123_456n, tsS: NOW_TS });
    expect(mlpQuote.assetSymbol).toBe("mLP");
    expect(mlpQuote.recommendedLtvBps).toBe(RECOMMENDED_LTV_JUNIOR_TRANCHE_BPS);
    expect(mlpQuote.recommendedLtvBps).toBe(6_500);
    expect(mlpQuote.haircutFloorBps).toBe(HAIRCUT_FLOOR_JUNIOR_TRANCHE_BPS);
    expect(mlpQuote.haircutFloorBps).toBe(3_500);

    const mtailVault = makeTrancheVault({
      trancheKind: TrancheKind.MTail,
      realizedEquityMicro: 1_000_000_000_000n,
      totalShares: 1_000_000_000_000n,
    });
    const mtailQuote = quoteTrancheVaultNav(mtailVault, { slot: 123_456n, tsS: NOW_TS });
    expect(mtailQuote.assetSymbol).toBe("mTAIL");
    expect(mtailQuote.recommendedLtvBps).toBe(6_500);
    expect(mtailQuote.haircutFloorBps).toBe(3_500);
  });

  test("fails closed to $0 on shareEpoch !== activeMintEpoch & formats HALTED external oracle payloads", () => {
    const unrotatedVault = makeTrancheVault({
      shareEpoch: 4n,
      activeMintEpoch: 3n,
    });
    const rawBuf = encodeRawTrancheVaultBuffer(unrotatedVault);
    const quote = decodeAndQuoteCollateralAccount(rawBuf, {
      slot: 500n,
      tsS: NOW_TS,
    });

    expect(quote.epochRotationPending).toBe(true);
    expect(quote.isStaleOrFrozen).toBe(true);
    expect(quote.freezeReason).toBe("EPOCH_ROTATION_PENDING");
    expect(quote.conservativeCollateralPriceMicro).toBe(0n);
    expect(quote.confidenceBps).toBe(10_000);

    const ext = formatExternalOraclePayloads(quote);
    expect(ext.pyth.status).toBe("HALTED");
    expect(ext.pyth.price).toBe("0");
    expect(ext.pyth.emaPrice).toBe("0");
    expect(ext.pyth.emaConf).toBe("0");
    expect(ext.switchboard.isStale).toBe(true);
    expect(ext.switchboard.mantissa).toBe(0n);
  });

  test("fails closed on missing/zero liveSpotMicro for active ETN and all 6 downside-exposed fixed templates, rejects tranche future-skew, and zeroes frozen Pyth emaPrice", () => {
    // 1. Active ETN fails closed when liveSpotMicro is omitted or 0n
    const activeEtn = makeStructuredSeries({
      templateKind: NoteTemplateKind.Etn,
      seriesType: SERIES_TYPE_OPEN_ENDED_VAULT,
      navPerShareMicro: 1_500_000n,
      legCount: 2,
      legs: [
        emptyLeg(),
        {
          ...emptyLeg(),
          marketId: ETN_DEFAULT_EQUATION_MARKET_ID,
          strikeMicro: 100_000_000n,
        },
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
      ],
    });
    for (const spot of [undefined, 0n] as const) {
      const q = quoteStructuredNoteNav(activeEtn, {
        slot: 100n,
        tsS: NOW_TS,
        liveSpotMicro: spot,
      });
      expect(q.conservativeCollateralPriceMicro).toBe(0n);
      expect(q.isStaleOrFrozen).toBe(true);
      expect(q.confidenceBps).toBe(10_000);
      expect(q.freezeReason).toBe("MISSING_LIVE_SPOT_ORACLE");
      const pyth = formatPythCompatiblePriceFeed(q);
      expect(pyth.status).toBe("HALTED");
      expect(pyth.price).toBe("0");
      expect(pyth.emaPrice).toBe("0");
    }

    // 2. All 6 downside-exposed fixed templates fail closed when liveSpotMicro is omitted or 0n
    const downsideTemplates: readonly number[] = [
      NoteTemplateKind.SolAutocallable,
      NoteTemplateKind.SolCoveredCall,
      NoteTemplateKind.ReverseConvertible,
      NoteTemplateKind.Dci,
      NoteTemplateKind.LeveragedBooster,
      NoteTemplateKind.DeltaNeutralYield,
    ];
    for (const tpl of downsideTemplates) {
      const fixedSeries = makeStructuredSeries({
        templateKind: tpl,
        seriesType: SERIES_TYPE_FIXED,
        navPerShareMicro: 1_000_000n,
        expiryTsS: NOW_TS + 30n * 86_400n,
        strikePriceMicro: 160_000_000n,
        barrierKiMicro: 120_000_000n,
      });
      for (const spot of [undefined, 0n] as const) {
        const q = quoteStructuredNoteNav(fixedSeries, {
          slot: 101n,
          tsS: NOW_TS,
          liveSpotMicro: spot,
        });
        expect(q.conservativeCollateralPriceMicro).toBe(0n);
        expect(q.isStaleOrFrozen).toBe(true);
        expect(q.confidenceBps).toBe(10_000);
        expect(q.freezeReason).toBe("MISSING_LIVE_SPOT_ORACLE");
        expect(formatPythCompatiblePriceFeed(q).emaPrice).toBe("0");
      }
    }

    // 3. Explicit liveSpotMicro === 0n fails closed even on principal-protected active notes
    const fixedYield = makeStructuredSeries({
      templateKind: NoteTemplateKind.FixedYield,
      seriesType: SERIES_TYPE_FIXED,
      navPerShareMicro: 1_000_000n,
      expiryTsS: NOW_TS + 30n * 86_400n,
    });
    const qZeroSpot = quoteStructuredNoteNav(fixedYield, {
      slot: 102n,
      tsS: NOW_TS,
      liveSpotMicro: 0n,
    });
    expect(qZeroSpot.conservativeCollateralPriceMicro).toBe(0n);
    expect(qZeroSpot.isStaleOrFrozen).toBe(true);
    expect(qZeroSpot.freezeReason).toBe("MISSING_LIVE_SPOT_ORACLE");

    // 4. quoteTrancheVaultNav rejects future-timestamp skew (lastSyncTsS > tsS + 30n) matching mBASIS-SOL
    const healthyVault = makeTrancheVault();
    const qAtSkewBound = quoteTrancheVaultNav(healthyVault, {
      slot: 103n,
      tsS: NOW_TS,
      lastSyncTsS: NOW_TS + 30n,
      maxQuoteAgeS: 300n,
    });
    expect(qAtSkewBound.isStaleOrFrozen).toBe(false);
    expect(qAtSkewBound.conservativeCollateralPriceMicro).toBeGreaterThan(0n);
    expect(formatPythCompatiblePriceFeed(qAtSkewBound).emaPrice).toBe(
      qAtSkewBound.navPerShareMicro.toString()
    );

    const qFutureSkew = quoteTrancheVaultNav(healthyVault, {
      slot: 104n,
      tsS: NOW_TS,
      lastSyncTsS: NOW_TS + 31n,
      maxQuoteAgeS: 300n,
    });
    expect(qFutureSkew.isStaleOrFrozen).toBe(true);
    expect(qFutureSkew.conservativeCollateralPriceMicro).toBe(0n);
    expect(qFutureSkew.confidenceBps).toBe(10_000);
    expect(qFutureSkew.freezeReason).toBe("ORACLE_SYNC_STALE");
    expect(formatPythCompatiblePriceFeed(qFutureSkew).emaPrice).toBe("0");

    // Future skew is caught even if maxQuoteAgeS is omitted
    const qFutureSkewNoAge = quoteTrancheVaultNav(healthyVault, {
      slot: 105n,
      tsS: NOW_TS,
      lastSyncTsS: NOW_TS + 120n,
    });
    expect(qFutureSkewNoAge.isStaleOrFrozen).toBe(true);
    expect(qFutureSkewNoAge.conservativeCollateralPriceMicro).toBe(0n);
  });

  test("quotes mBASIS-SOL freshness gates (10h soft -10%, 24h hard $0) and quadratic #9 SOL^2 ETN", () => {
    const freshBasis = makeStructuredSeries({
      templateKind: NoteTemplateKind.MbasisSol,
      seriesType: SERIES_TYPE_OPEN_ENDED_VAULT,
      navPerShareMicro: 1_100_000n,
      lastFundingCheckTsS: NOW_TS - 1_000n,
    });
    const qFresh = decodeAndQuoteCollateralAccount(
      encodeRawStructuredSeriesBuffer(freshBasis),
      { slot: 1n, tsS: NOW_TS }
    );
    expect(qFresh.conservativeCollateralPriceMicro).toBe(1_100_000n);
    expect(qFresh.isStaleOrFrozen).toBe(false);
    expect(qFresh.recommendedLtvBps).toBe(9_000);

    // 12h stale -> 10% markdown (990_000n) & frozen flag
    const softStaleBasis = makeStructuredSeries({
      ...freshBasis,
      lastFundingCheckTsS: NOW_TS - 43_200n,
    });
    const qSoft = quoteStructuredNoteNav(softStaleBasis, { slot: 2n, tsS: NOW_TS });
    expect(qSoft.conservativeCollateralPriceMicro).toBe(990_000n);
    expect(qSoft.isStaleOrFrozen).toBe(true);
    expect(qSoft.freezeReason).toBe("MBASIS_FUNDING_SOFT_STALE_10H");

    // 25h stale -> hard $0
    const hardStaleBasis = makeStructuredSeries({
      ...freshBasis,
      lastFundingCheckTsS: NOW_TS - 90_000n,
    });
    const qHard = quoteStructuredNoteNav(hardStaleBasis, { slot: 3n, tsS: NOW_TS });
    expect(qHard.conservativeCollateralPriceMicro).toBe(0n);
    expect(qHard.isStaleOrFrozen).toBe(true);
    expect(qHard.freezeReason).toBe("MBASIS_FUNDING_HARD_STALE_24H");

    // Quadratic #9 SOL^2 ETN: S0 = $100, liveSpot = $150 -> (1.5)^2 = $2.25
    const etnSeries = makeStructuredSeries({
      templateKind: NoteTemplateKind.Etn,
      seriesType: SERIES_TYPE_OPEN_ENDED_VAULT,
      legCount: 2,
      legs: [
        emptyLeg(),
        {
          ...emptyLeg(),
          marketId: ETN_DEFAULT_EQUATION_MARKET_ID,
          strikeMicro: 100_000_000n,
        },
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
      ],
    });
    expect(computeEtnMtmNavMicro(100_000_000n, 150_000_000n, true)).toBe(
      2_250_000n
    );
    const qEtn = quoteStructuredNoteNav(etnSeries, {
      slot: 4n,
      tsS: NOW_TS,
      liveSpotMicro: 150_000_000n,
    });
    expect(qEtn.assetSymbol).toBe("ETN");
    expect(qEtn.conservativeCollateralPriceMicro).toBe(2_250_000n);
    expect(qEtn.isStaleOrFrozen).toBe(false);
  });

  test("fails closed to 0n on SharkFin malformed barrier even when liveSpotMicro is undefined", () => {
    const malformedCases: readonly {
      readonly name: string;
      readonly strikePriceMicro: bigint;
      readonly barrierKiMicro: bigint;
    }[] = [
      {
        name: "barrier equal to strike",
        strikePriceMicro: 150_000_000n,
        barrierKiMicro: 150_000_000n,
      },
      {
        name: "barrier strictly below strike",
        strikePriceMicro: 150_000_000n,
        barrierKiMicro: 120_000_000n,
      },
      {
        name: "zero strike price",
        strikePriceMicro: 0n,
        barrierKiMicro: 180_000_000n,
      },
    ];

    for (const c of malformedCases) {
      const badSharkFin = makeStructuredSeries({
        templateKind: NoteTemplateKind.SharkFin,
        seriesType: SERIES_TYPE_FIXED,
        navPerShareMicro: 1_000_000n,
        expiryTsS: NOW_TS + 30n * 86_400n,
        strikePriceMicro: c.strikePriceMicro,
        barrierKiMicro: c.barrierKiMicro,
      });

      const qNoSpot = quoteStructuredNoteNav(badSharkFin, {
        slot: 10n,
        tsS: NOW_TS,
      });
      expect(qNoSpot.conservativeCollateralPriceMicro, c.name).toBe(0n);
      expect(qNoSpot.isStaleOrFrozen, c.name).toBe(true);
      expect(qNoSpot.isWipedOrSettledZero, c.name).toBe(true);
      expect(qNoSpot.confidenceBps, c.name).toBe(10_000);
      expect(qNoSpot.freezeReason, c.name).toBe("INVALID_SHARK_FIN_BARRIER");
      expect(formatPythCompatiblePriceFeed(qNoSpot).status, c.name).toBe("HALTED");
    }

    // Valid SharkFin (barrierKiMicro > strikePriceMicro > 0n) still quotes conservatively without liveSpotMicro
    const validSharkFin = makeStructuredSeries({
      templateKind: NoteTemplateKind.SharkFin,
      seriesType: SERIES_TYPE_FIXED,
      navPerShareMicro: 1_020_000n,
      expiryTsS: NOW_TS + 30n * 86_400n,
      strikePriceMicro: 150_000_000n,
      barrierKiMicro: 180_000_000n,
    });
    const qValidNoSpot = quoteStructuredNoteNav(validSharkFin, {
      slot: 11n,
      tsS: NOW_TS,
    });
    expect(qValidNoSpot.conservativeCollateralPriceMicro).toBe(1_000_000n);
    expect(qValidNoSpot.isStaleOrFrozen).toBe(false);
    expect(qValidNoSpot.freezeReason).toBeUndefined();
  });
});

// ============================================================================
// 2. JUPITER AMM ADAPTER TESTS
// ============================================================================

describe("jupiter_amm.ts — ERC-4626 Parity, Instruction Building (Devnet + Mainnet), & POL Skim", () => {
  test("matches Rust ERC-4626 virtual-share floor math & enforces TVL cap and fail-closed guards", () => {
    const vault = makeTrancheVault({
      totalShares: 5_000_000_000n,
      realizedEquityMicro: 6_000_000_000n,
      unrealizedPnlInvMicro: 250_000_000n,
      pendingLossReserveMicro: 50_000_000n,
      allowDeposit: true,
      shareEpoch: 2n,
      activeMintEpoch: 2n,
    });
    // depositNav = 6_000_000_000 + 250_000_000 - 50_000_000 = 6_200_000_000
    // sharesOut = floor(100_000_000 * (5_000_000_000 + 1_000_000) / (6_200_000_000 + 1_000_000))
    const expectedShares =
      (100_000_000n * (5_000_000_000n + 1_000_000n)) /
      (6_200_000_000n + 1_000_000n);
    const quote = quoteTrancheDeposit(vault, 100_000_000n, 10_000_000_000n);
    expect(quote.sharesOut).toBe(expectedShares);
    expect(quote.depositNavMicro).toBe(6_200_000_000n);

    // Deposit TVL cap checks `max(realizedEquityMicro, 0) + amountMicro` (matching Rust stage2_clearing.rs),
    // NOT `depositNavMicro + amountMicro`: 6.0B + 0.1B = 6.1B <= 6.25B succeeds even though depositNav + amount = 6.3B.
    const withinRealizedCap = quoteTrancheDeposit(vault, 100_000_000n, 6_250_000_000n);
    expect(withinRealizedCap.sharesOut).toBe(expectedShares);

    // Exceeding realized equity cap (6.0B + 0.1B = 6.1B > 6.05B) throws DepositTvlCapExceeded
    expect(() =>
      quoteTrancheDeposit(vault, 100_000_000n, 6_050_000_000n)
    ).toThrow(/DepositTvlCapExceeded/);

    // On-chain `vault.depositTvlCapMicro` is honored automatically even when override is omitted or looser
    const onChainCappedVault = { ...vault, depositTvlCapMicro: 6_050_000_000n };
    expect(() =>
      quoteTrancheDeposit(onChainCappedVault, 100_000_000n)
    ).toThrow(/DepositTvlCapExceeded/);
    expect(() =>
      quoteTrancheDeposit(onChainCappedVault, 100_000_000n, 9_000_000_000n)
    ).toThrow(/DepositTvlCapExceeded/);

    // MeridianJupiterAmm.quote combines on-chain `depositTvlCapMicro` with off-chain override via min()
    const capAmm = new MeridianJupiterAmm({ cluster: "mainnet-beta" });
    capAmm.registerTrancheVault(onChainCappedVault, 9_000_000_000n); // looser override cannot weaken on-chain cap
    expect(() =>
      capAmm.quote({
        sourceMint: capAmm.usdcMint,
        destinationMint: new PublicKey(onChainCappedVault.receiptMint),
        amount: 100_000_000n,
        nowTsS: NOW_TS,
      })
    ).toThrow(/DepositTvlCapExceeded/);

    // Stricter off-chain override tightens a higher on-chain cap
    const higherOnChainVault = {
      ...vault,
      receiptMint: makePubkeyStr(19),
      depositTvlCapMicro: 9_000_000_000n,
    };
    capAmm.registerTrancheVault(higherOnChainVault, 6_050_000_000n);
    expect(() =>
      capAmm.quote({
        sourceMint: capAmm.usdcMint,
        destinationMint: new PublicKey(higherOnChainVault.receiptMint),
        amount: 100_000_000n,
        nowTsS: NOW_TS,
      })
    ).toThrow(/DepositTvlCapExceeded/);

    // Fail-closed on un-rotated epoch
    expect(() =>
      quoteTrancheDeposit(
        { ...vault, shareEpoch: 3n, activeMintEpoch: 2n },
        100_000_000n
      )
    ).toThrow(/epoch rotation pending/);

    // Fail-closed when allowDeposit is false
    expect(() =>
      quoteTrancheDeposit({ ...vault, allowDeposit: false }, 100_000_000n)
    ).toThrow(/allowDeposit is false/);
  });

  test("builds 0x35:0, 0x82, 0x85, and 0x8E instructions for BOTH Devnet & Mainnet program IDs", () => {
    const user = Keypair.generate().publicKey;
    const vault = makeTrancheVault();
    const activeSeries = makeStructuredSeries({
      seriesId: 42n,
      navPerShareMicro: 1_000_000n,
      earlyExitFeeBps: 50,
    });
    const opPool = makeOpAmmPool({ poolId: 0, etaMinBps: 10 });
    const auction = makeFairGenesisAuction({ auctionId: 7n });

    for (const cluster of ["devnet", "mainnet-beta"] as const) {
      const amm = new MeridianJupiterAmm({
        cluster,
        insuranceVault: new PublicKey(DEVNET_INSURANCE_VAULT_STR),
      });
      amm.registerTrancheVault(vault);
      amm.registerStructuredSeries(activeSeries);
      amm.registerOpAmmPool(opPool);
      amm.registerFairGenesisAuction(auction);

      const expectedClearing =
        cluster === "devnet"
          ? DEVNET_CLEARING_PROGRAM_ID_STR
          : MAINNET_CLEARING_PROGRAM_ID_STR;
      const expectedStructured =
        cluster === "devnet"
          ? DEVNET_STRUCTURED_PROGRAM_ID_STR
          : MAINNET_STRUCTURED_PROGRAM_ID_STR;
      const expectedUsdc =
        cluster === "devnet" ? DEVNET_USDC_MINT_STR : MAINNET_USDC_MINT_STR;

      expect(amm.programId.toBase58()).toBe(expectedClearing);
      expect(amm.structuredProgramId.toBase58()).toBe(expectedStructured);
      expect(amm.usdcMint.toBase58()).toBe(expectedUsdc);

      // 1. 0x35:0 Tranche Deposit
      const depositIxs = amm.createSwapInstructions({
        sourceMint: amm.usdcMint,
        destinationMint: new PublicKey(vault.receiptMint),
        amount: 50_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
      });
      expect(depositIxs).toHaveLength(1);
      expect(depositIxs[0]!.programId.toBase58()).toBe(expectedClearing);
      expect(depositIxs[0]!.data[0]).toBe(0x35);
      expect(depositIxs[0]!.data[1]).toBe(TRANCHE_SUBOP_DEPOSIT);

      // 2. 0x82 Structured Note Mint (requires valid lazerEd25519Ix and mints q.outAmount, NOT minOut)
      const mintQuote = amm.quote({
        sourceMint: amm.usdcMint,
        destinationMint: new PublicKey(activeSeries.receiptMint),
        amount: 100_000_000n,
        slippageBps: 100, // 1% slippage -> minOut < outAmount
        nowTsS: NOW_TS,
      });
      expect(mintQuote.minOutAmount).toBeLessThan(mintQuote.outAmount);

      const mintIxs = amm.createSwapInstructions({
        sourceMint: amm.usdcMint,
        destinationMint: new PublicKey(activeSeries.receiptMint),
        amount: 100_000_000n,
        slippageBps: 100,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
        lazerEd25519Ix: 0,
      });
      expect(mintIxs).toHaveLength(1);
      expect(mintIxs[0]!.programId.toBase58()).toBe(expectedStructured);
      expect(mintIxs[0]!.data[0]).toBe(0x82);
      const mintView = new DataView(
        mintIxs[0]!.data.buffer,
        mintIxs[0]!.data.byteOffset,
        mintIxs[0]!.data.byteLength
      );
      expect(mintView.getBigUint64(1, true)).toBe(mintQuote.outAmount);
      expect(mintView.getBigUint64(9, true)).toBe(100_000_000n);
      expect(mintIxs[0]!.data[17]).toBe(0);

      // 3. 0x85 Structured Note Redeem (instantExit + trailing writable opAmmPool PDA)
      const redeemIxs = amm.createSwapInstructions({
        sourceMint: new PublicKey(activeSeries.receiptMint),
        destinationMint: amm.usdcMint,
        amount: 50_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
        instantExit: true,
      });
      expect(redeemIxs).toHaveLength(1);
      expect(redeemIxs[0]!.programId.toBase58()).toBe(expectedStructured);
      expect(redeemIxs[0]!.data[0]).toBe(0x85);
      const expectedPoolPda = deriveOpAmmPoolPda(
        opPool.poolId,
        amm.structuredProgramId
      ).address;
      const lastKey = redeemIxs[0]!.keys[redeemIxs[0]!.keys.length - 1]!;
      expect(lastKey.pubkey.equals(expectedPoolPda)).toBe(true);
      expect(lastKey.isWritable).toBe(true);

      // 4. 0x8E Fair-Genesis POL Early Sell
      const genesisIxs = amm.createSwapInstructions({
        sourceMint: new PublicKey(auction.targetMintOrMarket),
        destinationMint: amm.usdcMint,
        amount: 1_000n,
        userTransferAuthority: user,
        genesisBidSeq: 1,
        genesisEntryPriceMicro: 1_000_000n,
      });
      expect(genesisIxs).toHaveLength(1);
      expect(genesisIxs[0]!.programId.toBase58()).toBe(expectedStructured);
      expect(genesisIxs[0]!.data[0]).toBe(0x8e);
    }
  });

  test("enforces exact profit-only anti-windfall POL skim tiers (0% / 20% / 65%) and x*y=k", () => {
    const costBasis = 1_000_000_000n; // $1,000
    // 0% skim at or below cost basis
    expect(
      computeGenesisProfitOnlySkimMicro(900_000_000n, costBasis, 2_000, 6_500)
    ).toBe(0n);
    expect(
      computeGenesisProfitOnlySkimMicro(1_000_000_000n, costBasis, 2_000, 6_500)
    ).toBe(0n);

    // 20% skim on profit within (1.0x..1.5x]: gross = $1,400 -> profit $400 * 20% = $80
    expect(
      computeGenesisProfitOnlySkimMicro(1_400_000_000n, costBasis, 2_000, 6_500)
    ).toBe(80_000_000n);

    // 20% on [$1,000..$1,500] ($500 * 20% = $100) + 65% on > $1,500 ($500 * 65% = $325) = $425
    expect(
      computeGenesisProfitOnlySkimMicro(2_000_000_000n, costBasis, 2_000, 6_500)
    ).toBe(425_000_000n);

    // Constant-product POL quote verification
    const auction = makeFairGenesisAuction({
      polUsdcMicro: 1_000_000_000_000n, // $1M
      polTokenLots: 500_000n, // $2.00/lot
      p2FeeBps: 100, // 1%
      skimTier1Bps: 2_000,
      skimTier2Bps: 6_500,
    });
    const sellQ = quoteGenesisPolEarlySell(auction, 10_000n, 1_000_000n, 50);
    // Verify k never decreases
    const newT = auction.polTokenLots + 10_000n;
    const newU = auction.polUsdcMicro - sellQ.rawUsdcOutMicro;
    expect(newU * newT).toBeGreaterThanOrEqual(
      auction.polUsdcMicro * auction.polTokenLots
    );
    expect(sellQ.profitSkimMicro).toBeGreaterThan(0n);
    expect(sellQ.netPayoutMicro).toBe(
      sellQ.grossUsdcMicro - sellQ.profitSkimMicro
    );
  });

  test("enforces OP-AMM riskGroup pool matching, maxPoolTvlCapMicro parity, 0x82 lazerEd25519Ix guard, & 0x85 opAmmPool release", () => {
    const user = Keypair.generate().publicKey;
    const seriesRg2 = makeStructuredSeries({
      seriesId: 77n,
      receiptMint: makePubkeyStr(61),
      riskGroupId: 2,
      navPerShareMicro: 1_000_000n,
      totalSharesMinted: 0n,
      earlyExitFeeBps: 50,
    });
    const poolRg0 = makeOpAmmPool({
      poolId: 0,
      riskGroupId: 0,
      etaMinBps: 10,
      maxPoolTvlCapMicro: 1_000_000_000n,
      activeUnderwrittenPrincipalMicro: 0n,
    });
    const poolRg2 = makeOpAmmPool({
      poolId: 3,
      riskGroupId: 2,
      etaMinBps: 25,
      maxPoolTvlCapMicro: 500_000_000n,
      activeUnderwrittenPrincipalMicro: 450_000_000n, // only $50 headroom left
    });

    // Direct quoteStructuredNoteMint enforces maxPoolTvlCapMicro (matching Rust notes_handlers.rs:876-882)
    expect(() =>
      quoteStructuredNoteMint(seriesRg2, 60_000_000n, {
        pool: poolRg2,
        nowTsS: NOW_TS,
      })
    ).toThrow(/BidCapExceeded/);

    const okDirect = quoteStructuredNoteMint(seriesRg2, 40_000_000n, {
      pool: poolRg2,
      nowTsS: NOW_TS,
    });
    expect(okDirect.sharesOut).toBeGreaterThan(0n);

    // Adapter matches poolRg2 (poolId=3) for riskGroupId=2 instead of blindly picking defaultOpAmmPoolId=0
    const amm = new MeridianJupiterAmm({
      cluster: "mainnet-beta",
      defaultOpAmmPoolId: 0,
      insuranceVault: new PublicKey(DEVNET_INSURANCE_VAULT_STR),
    });
    amm.registerStructuredSeries(seriesRg2);
    amm.registerOpAmmPool(poolRg0);
    amm.registerOpAmmPool(poolRg2);

    // Enforces poolRg2's TVL cap ($450 active + ~$59.7 > $500 cap)
    expect(() =>
      amm.quote({
        sourceMint: amm.usdcMint,
        destinationMint: new PublicKey(seriesRg2.receiptMint),
        amount: 60_000_000n,
        nowTsS: NOW_TS,
      })
    ).toThrow(/BidCapExceeded/);

    // 0x82 rejects missing lazerEd25519Ix and 0xFF (NO_ED25519_IX)
    expect(() =>
      amm.createSwapInstructions({
        sourceMint: amm.usdcMint,
        destinationMint: new PublicKey(seriesRg2.receiptMint),
        amount: 40_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
      })
    ).toThrow(/lazerEd25519Ix/);

    expect(() =>
      amm.createSwapInstructions({
        sourceMint: amm.usdcMint,
        destinationMint: new PublicKey(seriesRg2.receiptMint),
        amount: 40_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
        lazerEd25519Ix: NO_ED25519_IX,
      })
    ).toThrow(/lazerEd25519Ix/);

    // 0x82 rejects minOutAmountOverride > q.outAmount
    const qMint = amm.quote({
      sourceMint: amm.usdcMint,
      destinationMint: new PublicKey(seriesRg2.receiptMint),
      amount: 40_000_000n,
      nowTsS: NOW_TS,
    });
    expect(() =>
      amm.createSwapInstructions({
        sourceMint: amm.usdcMint,
        destinationMint: new PublicKey(seriesRg2.receiptMint),
        amount: 40_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
        lazerEd25519Ix: 1,
        minOutAmountOverride: qMint.outAmount + 1n,
      })
    ).toThrow(/SlippageExceeded/);

    // 0x82 routes to poolId=3 (riskGroupId=2) and encodes sharesToMint === qMint.outAmount
    const mintIxs = amm.createSwapInstructions({
      sourceMint: amm.usdcMint,
      destinationMint: new PublicKey(seriesRg2.receiptMint),
      amount: 40_000_000n,
      userTransferAuthority: user,
      nowTsS: NOW_TS,
      lazerEd25519Ix: 1,
    });
    const expectedRg2PoolPda = deriveOpAmmPoolPda(
      3,
      amm.structuredProgramId
    ).address;
    // Account index 8 in 0x82 is `opAmmPool`
    expect(mintIxs[0]!.keys[8]!.pubkey.equals(expectedRg2PoolPda)).toBe(true);
    const mintView = new DataView(
      mintIxs[0]!.data.buffer,
      mintIxs[0]!.data.byteOffset,
      mintIxs[0]!.data.byteLength
    );
    expect(mintView.getBigUint64(1, true)).toBe(qMint.outAmount);
    expect(mintView.getBigUint64(9, true)).toBe(40_000_000n);

    // Post-mint state: seriesRg2 now holds minted shares and is bound + cap-tracked on poolId=3.
    // 0x85 resolves the unique matching riskGroupId=2 opAmmPool (poolId=3) + seriesPoolBinding as trailing writable accounts.
    amm.registerStructuredSeries({
      ...seriesRg2,
      totalSharesMinted: qMint.outAmount,
      seriesPoolBound: true,
      seriesPoolCapTracked: true,
    });
    const redeemIxs = amm.createSwapInstructions({
      sourceMint: new PublicKey(seriesRg2.receiptMint),
      destinationMint: amm.usdcMint,
      amount: 10_000_000n,
      userTransferAuthority: user,
      nowTsS: NOW_TS,
      instantExit: true,
    });
    const rg2SeriesPda = deriveStructuredSeriesPda(
      seriesRg2.seriesId,
      amm.structuredProgramId
    ).address;
    const expectedRg2BindingPda = deriveSeriesPoolBindingPda(
      rg2SeriesPda,
      amm.structuredProgramId
    ).address;
    const redeemKeys = redeemIxs[0]!.keys;
    const redeemPoolKey = redeemKeys[redeemKeys.length - 2]!;
    const redeemBindingKey = redeemKeys[redeemKeys.length - 1]!;
    expect(redeemPoolKey.pubkey.equals(expectedRg2PoolPda)).toBe(true);
    expect(redeemPoolKey.isWritable).toBe(true);
    expect(redeemBindingKey.pubkey.equals(expectedRg2BindingPda)).toBe(true);
    expect(redeemBindingKey.isWritable).toBe(true);
  });

  test("computes realistic OP-AMM spread when etaMinBps = 2_500 (dimensionless multiplier, NOT 25% additive fee)", () => {
    const realisticPool = makeOpAmmPool({ poolId: 0, etaMinBps: 2_500 });

    // Single-leg series: baseSpread=15, advSel=5, weight=10_000, eta=0.25 => 15 + ceil(5*0.25)=17 bps
    const singleLegSeries = makeStructuredSeries({
      legCount: 1,
      legs: [
        {
          ...emptyLeg(),
          baseSpreadBps: 15,
          advSelBps: 5,
          survivalWeightBps: 10_000,
        },
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
      ],
    });
    const singleSpread = estimateOpAmmSpreadBps(singleLegSeries, realisticPool);
    expect(singleSpread).toBe(17);
    expect(singleSpread).toBeLessThan(100);

    // 5-leg Autocallable with canonical Rust leg params & etaMinBps = 2_500 => 29 bps (NOT 2,500 bps!)
    const autocall5Legs = makeStructuredSeries({
      templateKind: NoteTemplateKind.SolAutocallable,
      seriesType: SERIES_TYPE_FIXED,
      expiryTsS: NOW_TS + 90n * 86_400n,
      legCount: 5,
      legs: [
        { ...emptyLeg(), baseSpreadBps: 2, advSelBps: 8, survivalWeightBps: 10_000 },
        { ...emptyLeg(), baseSpreadBps: 2, advSelBps: 8, survivalWeightBps: 10_000 },
        { ...emptyLeg(), baseSpreadBps: 3, advSelBps: 16, survivalWeightBps: 10_000 },
        { ...emptyLeg(), baseSpreadBps: 3, advSelBps: 16, survivalWeightBps: 10_000 },
        { ...emptyLeg(), baseSpreadBps: 3, advSelBps: 16, survivalWeightBps: 10_000 },
        emptyLeg(),
      ],
    });
    const multiSpread = estimateOpAmmSpreadBps(autocall5Legs, realisticPool);
    expect(multiSpread).toBe(29);
    expect(multiSpread).toBeGreaterThanOrEqual(10);
    expect(multiSpread).toBeLessThan(100);
  });

  test("enforces fixed-note fairMintMicro pricing, cap-aware pool selection, seriesPoolBinding wiring, bound paused pool redeem routing, and active 0x85 Lazer + slippage guards", () => {
    const user = Keypair.generate().publicKey;
    const tenorS = 90n * 86_400n;
    const expiryTsS = NOW_TS + 1n; // 1s before expiry => full accrued coupon on FixedYield!
    const fixedYieldSeries = makeStructuredSeries({
      seriesId: 201n,
      receiptMint: makePubkeyStr(71),
      templateKind: NoteTemplateKind.FixedYield,
      seriesType: SERIES_TYPE_FIXED,
      navPerShareMicro: 1_000_000n,
      totalSharesMinted: 0n,
      couponBps: 800, // 8%
      expiryTsS,
      riskGroupId: 0,
      legCount: 1,
      legs: [
        {
          ...emptyLeg(),
          baseSpreadBps: 10,
          advSelBps: 10,
          tauDaysE4: 90 * 10_000,
          survivalWeightBps: 10_000,
        },
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
      ],
    });

    // 1. Fixed-note fairMintMicro prevents late minting at $1.00 par (charges $1.08/share)
    const fyMintQuote = quoteStructuredNoteMint(fixedYieldSeries, 108_000_000n, {
      pool: makeOpAmmPool({ poolId: 0, etaMinBps: 2_500 }),
      nowTsS: NOW_TS,
      liveSpotMicro: 150_000_000n,
    });
    expect(fyMintQuote.effectiveNavPerShareMicro).toBe(1_080_000n);
    const fyPrincipal =
      (fyMintQuote.sharesOut * fyMintQuote.effectiveNavPerShareMicro + 999_999n) /
      1_000_000n;
    expect(fyPrincipal + fyMintQuote.spreadFeeMicro).toBeLessThanOrEqual(
      108_000_000n
    );

    // 2. Cap-aware resolveOpAmmPoolForMint skips full poolId=0 and routes to poolId=1 with headroom,
    //    and attaches trailing writable seriesPoolBinding PDA on capped 0x82!
    const fullPool0 = makeOpAmmPool({
      poolId: 0,
      riskGroupId: 0,
      etaMinBps: 2_500,
      maxPoolTvlCapMicro: 500_000_000n,
      activeUnderwrittenPrincipalMicro: 490_000_000n, // only $10 headroom
    });
    const roomyPool1 = makeOpAmmPool({
      poolId: 1,
      riskGroupId: 0,
      etaMinBps: 2_500,
      maxPoolTvlCapMicro: 1_000_000_000n,
      activeUnderwrittenPrincipalMicro: 100_000_000n, // $900 headroom
    });

    const amm = new MeridianJupiterAmm({
      cluster: "mainnet-beta",
      defaultOpAmmPoolId: 0,
      insuranceVault: new PublicKey(DEVNET_INSURANCE_VAULT_STR),
    });
    amm.registerStructuredSeries(fixedYieldSeries);
    amm.registerOpAmmPool(fullPool0);
    amm.registerOpAmmPool(roomyPool1);

    const mintIxs = amm.createSwapInstructions({
      sourceMint: amm.usdcMint,
      destinationMint: new PublicKey(fixedYieldSeries.receiptMint),
      amount: 100_000_000n, // exceeds pool 0's $10 headroom, fits pool 1!
      userTransferAuthority: user,
      nowTsS: NOW_TS,
      liveSpotMicro: 150_000_000n,
      lazerEd25519Ix: 0,
    });
    const expectedPool1Pda = deriveOpAmmPoolPda(1, amm.structuredProgramId).address;
    const fySeriesPda = deriveStructuredSeriesPda(
      fixedYieldSeries.seriesId,
      amm.structuredProgramId
    ).address;
    const expectedFyBindingPda = deriveSeriesPoolBindingPda(
      fySeriesPda,
      amm.structuredProgramId
    ).address;
    expect(mintIxs[0]!.keys[8]!.pubkey.equals(expectedPool1Pda)).toBe(true);
    expect(
      mintIxs[0]!.keys[mintIxs[0]!.keys.length - 1]!.pubkey.equals(
        expectedFyBindingPda
      )
    ).toBe(true);
    expect(mintIxs[0]!.keys[mintIxs[0]!.keys.length - 1]!.isWritable).toBe(true);

    // 3. Active downside-exposed fixed note (SolAutocallable) live MTM redeem + Lazer guard +
    //    minOutAmountOverride guard + paused bound pool routing via seriesPoolBinding & noteReceipt!
    const autocallSeries = makeStructuredSeries({
      seriesId: 202n,
      receiptMint: makePubkeyStr(72),
      templateKind: NoteTemplateKind.SolAutocallable,
      seriesType: SERIES_TYPE_FIXED,
      navPerShareMicro: 1_000_000n,
      strikePriceMicro: 160_000_000n,
      barrierKiMicro: 115_000_000n,
      couponBps: 750,
      earlyExitFeeBps: 5,
      expiryTsS: NOW_TS + tenorS,
      nextObsTsS: NOW_TS + 45n * 86_400n,
      seriesPoolBound: true,
      seriesPoolCapTracked: true,
      riskGroupId: 0,
      legCount: 1,
      legs: [
        {
          ...emptyLeg(),
          legKind: 0,
          strikeMicro: 150_000_000n, // S0 = $150
          tauDaysE4: 90 * 10_000,
          survivalWeightBps: 10_000,
        },
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
      ],
    });
    const pausedBoundPool5 = makeOpAmmPool({
      poolId: 5,
      riskGroupId: 0,
      isPaused: true,
      maxPoolTvlCapMicro: 1_000_000_000n,
      activeUnderwrittenPrincipalMicro: 250_000_000n,
    });
    amm.registerStructuredSeries(autocallSeries);
    amm.registerOpAmmPool(pausedBoundPool5);

    // Underwater spot $105 / $150 = $0.70 conservative exit (NOT stale $1.00 par!)
    const acRedeemQ = quoteStructuredNoteRedeem(autocallSeries, 100_000_000n, {
      nowTsS: NOW_TS,
      instantExit: true,
      liveSpotMicro: 105_000_000n,
    });
    expect(acRedeemQ.effectiveUnitPayoutMicro).toBe(700_000n);
    expect(acRedeemQ.grossPayoutMicro).toBe(70_000_000n);

    // Missing liveSpotMicro throws on active downside-exposed note redeem
    expect(() =>
      quoteStructuredNoteRedeem(autocallSeries, 100_000_000n, {
        nowTsS: NOW_TS,
        instantExit: true,
      })
    ).toThrow(/InvalidOracleAttestation/);

    // 0x85 rejects missing or 0xFF lazerEd25519Ix for active downside-exposed note
    expect(() =>
      amm.createSwapInstructions({
        sourceMint: new PublicKey(autocallSeries.receiptMint),
        destinationMint: amm.usdcMint,
        amount: 100_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
        instantExit: true,
        liveSpotMicro: 105_000_000n,
      })
    ).toThrow(/lazerEd25519Ix/);

    expect(() =>
      amm.createSwapInstructions({
        sourceMint: new PublicKey(autocallSeries.receiptMint),
        destinationMint: amm.usdcMint,
        amount: 100_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
        instantExit: true,
        liveSpotMicro: 105_000_000n,
        lazerEd25519Ix: NO_ED25519_IX,
      })
    ).toThrow(/lazerEd25519Ix/);

    // 0x85 rejects minOutAmountOverride > quoted net payout
    expect(() =>
      amm.createSwapInstructions({
        sourceMint: new PublicKey(autocallSeries.receiptMint),
        destinationMint: amm.usdcMint,
        amount: 100_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
        instantExit: true,
        liveSpotMicro: 105_000_000n,
        lazerEd25519Ix: 0,
        minOutAmountOverride: acRedeemQ.netPayoutMicro + 1n,
      })
    ).toThrow(/SlippageExceeded/);

    // 0x85 honors paused bound pool via seriesPoolBinding AND appends trailing seriesPoolBinding PDA!
    const binding: SeriesPoolBindingData = {
      discriminator: DISC_SERIES_POOL_BINDING,
      seriesId: autocallSeries.seriesId,
      boundPoolId: 5,
      flags: RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED,
      bump: 254,
      activePrincipalMicro: 250_000_000n,
      isBound: true,
      isCapTracked: true,
    };
    const redeemWithBinding = amm.createSwapInstructions({
      sourceMint: new PublicKey(autocallSeries.receiptMint),
      destinationMint: amm.usdcMint,
      amount: 100_000_000n,
      userTransferAuthority: user,
      nowTsS: NOW_TS,
      instantExit: true,
      liveSpotMicro: 105_000_000n,
      lazerEd25519Ix: 0,
      seriesPoolBinding: binding,
    });
    const expectedPool5Pda = deriveOpAmmPoolPda(5, amm.structuredProgramId).address;
    const acSeriesPda = deriveStructuredSeriesPda(
      autocallSeries.seriesId,
      amm.structuredProgramId
    ).address;
    const expectedAcBindingPda = deriveSeriesPoolBindingPda(
      acSeriesPda,
      amm.structuredProgramId
    ).address;
    const rKeys = redeemWithBinding[0]!.keys;
    expect(rKeys[rKeys.length - 2]!.pubkey.equals(expectedPool5Pda)).toBe(true);
    expect(rKeys[rKeys.length - 2]!.isWritable).toBe(true);
    expect(rKeys[rKeys.length - 1]!.pubkey.equals(expectedAcBindingPda)).toBe(true);
    expect(rKeys[rKeys.length - 1]!.isWritable).toBe(true);

    // 0x85 also honors paused bound pool via noteReceipt.boundPoolId when seriesPoolBinding omitted
    const receipt: NoteReceiptAccountData = {
      discriminator: DISC_NOTE_RECEIPT_ACCOUNT,
      series: acSeriesPda.toBase58(),
      seriesBytes: pubkeyToBytes(acSeriesPda),
      owner: user.toBase58(),
      ownerBytes: pubkeyToBytes(user),
      seriesId: autocallSeries.seriesId,
      sharesMinted: 100_000_000n,
      sharesActive: 100_000_000n,
      sharesPledgedMargin: 0n,
      entryUsdcMicro: 100_000_000n,
      entryNavMicro: 1_000_000n,
      opammDiscountSavedMicro: 0n,
      noticeShares: 0n,
      noticeUnlockTsS: 0n,
      mintedTsS: NOW_TS - 3_600n,
      couponsClaimedMicro: 0n,
      redeemedUsdcMicro: 0n,
      lastExecPriceMicro: 0n,
      execSource: 0,
      bump: 253,
      flags: 0,
      boundPoolFlags: RECEIPT_POOL_FLAG_BOUND,
      boundPoolId: 5,
    };
    const redeemWithReceipt = amm.createSwapInstructions({
      sourceMint: new PublicKey(autocallSeries.receiptMint),
      destinationMint: amm.usdcMint,
      amount: 100_000_000n,
      userTransferAuthority: user,
      nowTsS: NOW_TS,
      instantExit: true,
      liveSpotMicro: 105_000_000n,
      lazerEd25519Ix: 0,
      noteReceipt: receipt,
    });
    const rrKeys = redeemWithReceipt[0]!.keys;
    expect(rrKeys[rrKeys.length - 2]!.pubkey.equals(expectedPool5Pda)).toBe(true);
    expect(rrKeys[rrKeys.length - 1]!.pubkey.equals(expectedAcBindingPda)).toBe(true);
  });

  test("evaluates pool-specific etaMinBps headroom in resolveOpAmmPoolForMint and pins actively bound series strictly to boundPoolId", () => {
    const user = Keypair.generate().publicKey;
    // baseSpread=10, advSel=200, weight=10_000:
    // - Pool-agnostic eta=5_000 => spread=110 bps => on $100 input, mintedPrincipal=$98.90
    // - Actual pool etaMinBps=2_500 => spread=60 bps => on $100 input, mintedPrincipal=$99.40
    // Pool 0 headroom = $99.10: fits under buggy pool-agnostic 5_000 spread ($98.90 <= $99.10),
    // but EXCEEDS Pool 0 cap under Pool 0's real etaMinBps=2_500 ($99.40 > $99.10)!
    const series = makeStructuredSeries({
      seriesId: 301n,
      receiptMint: makePubkeyStr(81),
      navPerShareMicro: 1_000_000n,
      totalSharesMinted: 0n,
      riskGroupId: 0,
      legCount: 1,
      legs: [
        {
          ...emptyLeg(),
          marketId: 1,
          baseSpreadBps: 10,
          advSelBps: 200,
          survivalWeightBps: 10_000,
        },
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
      ],
    });
    const tightPool0 = makeOpAmmPool({
      poolId: 0,
      riskGroupId: 0,
      etaMinBps: 2_500,
      maxPoolTvlCapMicro: 500_000_000n,
      activeUnderwrittenPrincipalMicro: 400_900_000n, // $99.10 headroom
    });
    const roomyPool1 = makeOpAmmPool({
      poolId: 1,
      riskGroupId: 0,
      etaMinBps: 2_500,
      maxPoolTvlCapMicro: 1_000_000_000n,
      activeUnderwrittenPrincipalMicro: 100_000_000n, // $900 headroom
    });

    const amm = new MeridianJupiterAmm({
      cluster: "mainnet-beta",
      defaultOpAmmPoolId: 0,
      insuranceVault: new PublicKey(DEVNET_INSURANCE_VAULT_STR),
    });
    amm.registerStructuredSeries(series);
    amm.registerOpAmmPool(tightPool0);
    amm.registerOpAmmPool(roomyPool1);

    // 1. Skips tightPool0 cleanly using pool0's real etaMinBps=2_500 and routes to roomyPool1
    const q = amm.quote({
      sourceMint: amm.usdcMint,
      destinationMint: new PublicKey(series.receiptMint),
      amount: 100_000_000n,
      nowTsS: NOW_TS,
    });
    expect(q.feeBps).toBe(60);
    expect(q.outAmount).toBe(99_400_000n);

    const mintIxs = amm.createSwapInstructions({
      sourceMint: amm.usdcMint,
      destinationMint: new PublicKey(series.receiptMint),
      amount: 100_000_000n,
      userTransferAuthority: user,
      nowTsS: NOW_TS,
      lazerEd25519Ix: 0,
    });
    const expectedPool1Pda = deriveOpAmmPoolPda(1, amm.structuredProgramId).address;
    expect(mintIxs[0]!.keys[8]!.pubkey.equals(expectedPool1Pda)).toBe(true);

    // 2. Actively bound series (seriesPoolBound && binding.isBound with active shares/principal)
    //    stays strictly pinned to boundPoolId=0 instead of switching to roomyPool1!
    const boundSeries = makeStructuredSeries({
      ...series,
      seriesId: 302n,
      receiptMint: makePubkeyStr(82),
      seriesPoolBound: true,
      seriesPoolCapTracked: true,
      totalSharesMinted: 50_000_000n,
    });
    const activeBinding: SeriesPoolBindingData = {
      discriminator: DISC_SERIES_POOL_BINDING,
      seriesId: boundSeries.seriesId,
      boundPoolId: 0,
      flags: RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED,
      bump: 254,
      activePrincipalMicro: 50_000_000n,
      isBound: true,
      isCapTracked: true,
    };
    amm.registerStructuredSeries(boundSeries);
    amm.registerSeriesPoolBinding(activeBinding);

    // Pinned to tightPool0 => surfaces BidCapExceeded rather than switching to roomyPool1
    expect(() =>
      amm.quote({
        sourceMint: amm.usdcMint,
        destinationMint: new PublicKey(boundSeries.receiptMint),
        amount: 100_000_000n,
        nowTsS: NOW_TS,
      })
    ).toThrow(/BidCapExceeded/);

    // Explicit attempt to switch to pool 1 while actively bound to pool 0 fails closed
    expect(() =>
      amm.quote({
        sourceMint: amm.usdcMint,
        destinationMint: new PublicKey(boundSeries.receiptMint),
        amount: 50_000_000n,
        nowTsS: NOW_TS,
        opAmmPoolId: 1,
      })
    ).toThrow(/InvalidTemplateConfig/);

    // 3. Fully drained bound series (totalSharesMinted === 0n && activePrincipalMicro === 0n)
    //    is permitted to rebind cleanly to roomyPool1
    const drainedSeries = makeStructuredSeries({
      ...boundSeries,
      seriesId: 303n,
      receiptMint: makePubkeyStr(83),
      totalSharesMinted: 0n,
    });
    const drainedBinding: SeriesPoolBindingData = {
      ...activeBinding,
      seriesId: drainedSeries.seriesId,
      activePrincipalMicro: 0n,
    };
    amm.registerStructuredSeries(drainedSeries);
    amm.registerSeriesPoolBinding(drainedBinding);

    const drainedIxs = amm.createSwapInstructions({
      sourceMint: amm.usdcMint,
      destinationMint: new PublicKey(drainedSeries.receiptMint),
      amount: 100_000_000n,
      userTransferAuthority: user,
      nowTsS: NOW_TS,
      lazerEd25519Ix: 0,
    });
    expect(drainedIxs[0]!.keys[8]!.pubkey.equals(expectedPool1Pda)).toBe(true);
  });

  test("enforces on-chain 0x82 mint guards for overdue SolAutocallable, started RangeAccrual, breached/unpriced SharkFin, and unpriced active ETN", () => {
    const pool = makeOpAmmPool({ poolId: 0, etaMinBps: 2_500 });

    // 1. SolAutocallable: reject when nowTsS >= nextObsTsS, allow before observation
    const autocallSeries = makeStructuredSeries({
      templateKind: NoteTemplateKind.SolAutocallable,
      seriesType: SERIES_TYPE_FIXED,
      navPerShareMicro: 1_000_000n,
      expiryTsS: NOW_TS + 90n * 86_400n,
      nextObsTsS: NOW_TS + 30n * 86_400n,
    });
    expect(
      quoteStructuredNoteMint(autocallSeries, 100_000_000n, {
        pool,
        nowTsS: NOW_TS,
        liveSpotMicro: 150_000_000n,
      }).sharesOut
    ).toBeGreaterThan(0n);
    expect(() =>
      quoteStructuredNoteMint(autocallSeries, 100_000_000n, {
        pool,
        nowTsS: autocallSeries.nextObsTsS,
        liveSpotMicro: 150_000_000n,
      })
    ).toThrow(/SeriesNotActive/);
    expect(() =>
      quoteStructuredNoteMint(autocallSeries, 100_000_000n, {
        pool,
        nowTsS: autocallSeries.nextObsTsS + 60n,
        liveSpotMicro: 150_000_000n,
      })
    ).toThrow(/SeriesNotActive/);

    // 2. RangeAccrual: reject when obsIndex > 0, couponsPaidCount > 0, or nowTsS >= nextObsTsS
    const freshRangeAccrual = makeStructuredSeries({
      templateKind: NoteTemplateKind.RangeAccrual,
      seriesType: SERIES_TYPE_FIXED,
      navPerShareMicro: 1_000_000n,
      expiryTsS: NOW_TS + 90n * 86_400n,
      nextObsTsS: NOW_TS + 7n * 86_400n,
      obsIndex: 0,
      couponsPaidCount: 0,
    });
    expect(
      quoteStructuredNoteMint(freshRangeAccrual, 100_000_000n, {
        pool,
        nowTsS: NOW_TS,
        liveSpotMicro: 150_000_000n,
      }).sharesOut
    ).toBeGreaterThan(0n);
    expect(() =>
      quoteStructuredNoteMint(
        { ...freshRangeAccrual, obsIndex: 1 },
        100_000_000n,
        { pool, nowTsS: NOW_TS, liveSpotMicro: 150_000_000n }
      )
    ).toThrow(/SeriesNotActive/);
    expect(() =>
      quoteStructuredNoteMint(
        { ...freshRangeAccrual, couponsPaidCount: 1 },
        100_000_000n,
        { pool, nowTsS: NOW_TS, liveSpotMicro: 150_000_000n }
      )
    ).toThrow(/SeriesNotActive/);
    expect(() =>
      quoteStructuredNoteMint(freshRangeAccrual, 100_000_000n, {
        pool,
        nowTsS: freshRangeAccrual.nextObsTsS,
        liveSpotMicro: 150_000_000n,
      })
    ).toThrow(/SeriesNotActive/);

    // 3. SharkFin: require liveSpotMicro when barrierKiMicro > 0n and reject if liveSpotMicro >= barrierKiMicro
    const sharkFin = makeStructuredSeries({
      templateKind: NoteTemplateKind.SharkFin,
      seriesType: SERIES_TYPE_FIXED,
      navPerShareMicro: 1_000_000n,
      expiryTsS: NOW_TS + 90n * 86_400n,
      strikePriceMicro: 150_000_000n,
      barrierKiMicro: 180_000_000n,
    });
    expect(
      quoteStructuredNoteMint(sharkFin, 100_000_000n, {
        pool,
        nowTsS: NOW_TS,
        liveSpotMicro: 179_999_999n,
      }).sharesOut
    ).toBeGreaterThan(0n);
    expect(() =>
      quoteStructuredNoteMint(sharkFin, 100_000_000n, {
        pool,
        nowTsS: NOW_TS,
      })
    ).toThrow(/InvalidOracleAttestation/);
    expect(() =>
      quoteStructuredNoteMint(sharkFin, 100_000_000n, {
        pool,
        nowTsS: NOW_TS,
        liveSpotMicro: 180_000_000n,
      })
    ).toThrow(/SeriesNotActive/);
    expect(() =>
      quoteStructuredNoteMint(sharkFin, 100_000_000n, {
        pool,
        nowTsS: NOW_TS,
        liveSpotMicro: 200_000_000n,
      })
    ).toThrow(/SeriesNotActive/);

    // 4. Active ETN: require positive liveSpotMicro instead of falling back to stale navPerShareMicro
    const activeEtn = makeStructuredSeries({
      templateKind: NoteTemplateKind.Etn,
      seriesType: SERIES_TYPE_OPEN_ENDED_VAULT,
      navPerShareMicro: 1_000_000n,
      legCount: 2,
      legs: [
        {
          ...emptyLeg(),
          baseSpreadBps: 15,
          advSelBps: 5,
          survivalWeightBps: 10_000,
        },
        {
          ...emptyLeg(),
          marketId: ETN_DEFAULT_EQUATION_MARKET_ID,
          strikeMicro: 100_000_000n,
        },
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
      ],
    });
    expect(() =>
      quoteStructuredNoteMint(activeEtn, 100_000_000n, {
        pool,
        nowTsS: NOW_TS,
      })
    ).toThrow(/InvalidOracleAttestation/);
    expect(() =>
      quoteStructuredNoteMint(activeEtn, 100_000_000n, {
        pool,
        nowTsS: NOW_TS,
        liveSpotMicro: 0n,
      })
    ).toThrow(/InvalidOracleAttestation/);
    const etnMintQ = quoteStructuredNoteMint(activeEtn, 225_000_000n, {
      pool,
      nowTsS: NOW_TS,
      liveSpotMicro: 150_000_000n,
    });
    expect(etnMintQ.effectiveNavPerShareMicro).toBe(2_250_000n);
    expect(etnMintQ.sharesOut).toBeGreaterThan(0n);
  });

  test("fails closed with MissingAccount on cap-tracked 0x85 STRUCTURED_NOTE_REDEEM when opAmmPool cannot be resolved", () => {
    const user = Keypair.generate().publicKey;
    const capTrackedSeries = makeStructuredSeries({
      seriesId: 401n,
      receiptMint: makePubkeyStr(91),
      navPerShareMicro: 1_000_000n,
      earlyExitFeeBps: 50,
      riskGroupId: 2,
      seriesPoolBound: true,
      seriesPoolCapTracked: true,
    });
    const amm = new MeridianJupiterAmm({
      cluster: "mainnet-beta",
      insuranceVault: new PublicKey(DEVNET_INSURANCE_VAULT_STR),
    });
    amm.registerStructuredSeries(capTrackedSeries);
    // Deliberately register NO matching riskGroupId=2 pool and pass no binding/receipt/opAmmPoolId
    amm.registerOpAmmPool(makeOpAmmPool({ poolId: 0, riskGroupId: 0 }));

    expect(() =>
      amm.createSwapInstructions({
        sourceMint: new PublicKey(capTrackedSeries.receiptMint),
        destinationMint: amm.usdcMint,
        amount: 25_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
        instantExit: true,
      })
    ).toThrow(/MissingAccount: cap-tracked structured note redemption requires bound OpAmmPoolState/);

    // Also fails closed when cap-tracking comes solely from effectiveBinding.isCapTracked without a resolvable pool
    const bindingOnlyCapTrackedSeries = makeStructuredSeries({
      seriesId: 402n,
      receiptMint: makePubkeyStr(92),
      navPerShareMicro: 1_000_000n,
      earlyExitFeeBps: 50,
      riskGroupId: 2,
      seriesPoolBound: false,
      seriesPoolCapTracked: false,
    });
    const capTrackedUnboundBinding: SeriesPoolBindingData = {
      discriminator: DISC_SERIES_POOL_BINDING,
      seriesId: bindingOnlyCapTrackedSeries.seriesId,
      boundPoolId: 0,
      flags: RECEIPT_POOL_FLAG_CAP_TRACKED,
      bump: 254,
      activePrincipalMicro: 25_000_000n,
      isBound: false,
      isCapTracked: true,
    };
    amm.registerStructuredSeries(bindingOnlyCapTrackedSeries);
    amm.registerSeriesPoolBinding(capTrackedUnboundBinding);

    expect(() =>
      amm.createSwapInstructions({
        sourceMint: new PublicKey(bindingOnlyCapTrackedSeries.receiptMint),
        destinationMint: amm.usdcMint,
        amount: 25_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
        instantExit: true,
      })
    ).toThrow(/MissingAccount: cap-tracked structured note redemption requires bound OpAmmPoolState/);
  });

  test("rejects retroactive capped-pool mint on non-empty uncapped series, enforces active binding on mint, and fails closed on ambiguous cap-tracked 0x85 redeem", () => {
    const user = Keypair.generate().publicKey;

    // 1. Non-empty uncapped series (`totalSharesMinted > 0n && !seriesPoolCapTracked`)
    const uncappedActiveSeries = makeStructuredSeries({
      seriesId: 501n,
      receiptMint: makePubkeyStr(95),
      navPerShareMicro: 1_000_000n,
      totalSharesMinted: 100_000_000n,
      seriesPoolBound: false,
      seriesPoolCapTracked: false,
      riskGroupId: 0,
    });
    const cappedPool0 = makeOpAmmPool({
      poolId: 0,
      riskGroupId: 0,
      etaMinBps: 2_500,
      maxPoolTvlCapMicro: 500_000_000n,
      activeUnderwrittenPrincipalMicro: 0n,
    });
    const uncappedPool1 = makeOpAmmPool({
      poolId: 1,
      riskGroupId: 0,
      etaMinBps: 2_500,
      maxPoolTvlCapMicro: 0n,
      activeUnderwrittenPrincipalMicro: 0n,
    });

    // Direct quoteStructuredNoteMint rejects retroactive mint onto capped pool
    expect(() =>
      quoteStructuredNoteMint(uncappedActiveSeries, 50_000_000n, {
        pool: cappedPool0,
        nowTsS: NOW_TS,
      })
    ).toThrow(/InvalidTemplateConfig: cannot retroactively mint onto capped OP-AMM pool while uncapped series shares are active/);

    // Adapter with ONLY capped Pool 0 rejects with InvalidTemplateConfig (NOT MissingOpAmmPool)
    const ammOnlyCapped = new MeridianJupiterAmm({
      cluster: "mainnet-beta",
      defaultOpAmmPoolId: 0,
      insuranceVault: new PublicKey(DEVNET_INSURANCE_VAULT_STR),
    });
    ammOnlyCapped.registerStructuredSeries(uncappedActiveSeries);
    ammOnlyCapped.registerOpAmmPool(cappedPool0);

    expect(() =>
      ammOnlyCapped.quote({
        sourceMint: ammOnlyCapped.usdcMint,
        destinationMint: new PublicKey(uncappedActiveSeries.receiptMint),
        amount: 50_000_000n,
        nowTsS: NOW_TS,
      })
    ).toThrow(/InvalidTemplateConfig: cannot retroactively mint onto capped OP-AMM pool while uncapped series shares are active/);

    // Adapter with capped Pool 0 AND uncapped Pool 1 skips capped Pool 0 and routes to uncapped Pool 1
    const ammMixed = new MeridianJupiterAmm({
      cluster: "mainnet-beta",
      defaultOpAmmPoolId: 0,
      insuranceVault: new PublicKey(DEVNET_INSURANCE_VAULT_STR),
    });
    ammMixed.registerStructuredSeries(uncappedActiveSeries);
    ammMixed.registerOpAmmPool(cappedPool0);
    ammMixed.registerOpAmmPool(uncappedPool1);

    const mixedMintIxs = ammMixed.createSwapInstructions({
      sourceMint: ammMixed.usdcMint,
      destinationMint: new PublicKey(uncappedActiveSeries.receiptMint),
      amount: 50_000_000n,
      userTransferAuthority: user,
      nowTsS: NOW_TS,
      lazerEd25519Ix: 0,
    });
    const expectedPool1Pda = deriveOpAmmPoolPda(1, ammMixed.structuredProgramId).address;
    expect(mixedMintIxs[0]!.keys[8]!.pubkey.equals(expectedPool1Pda)).toBe(true);

    // Explicit opAmmPoolId=0 pointing to capped Pool 0 still fails with InvalidTemplateConfig
    expect(() =>
      ammMixed.quote({
        sourceMint: ammMixed.usdcMint,
        destinationMint: new PublicKey(uncappedActiveSeries.receiptMint),
        amount: 50_000_000n,
        nowTsS: NOW_TS,
        opAmmPoolId: 0,
      })
    ).toThrow(/InvalidTemplateConfig: cannot retroactively mint onto capped OP-AMM pool while uncapped series shares are active/);

    // 2. Active `seriesPoolBound` series missing `SeriesPoolBinding` throws MissingAccount on mint
    const boundActiveSeries = makeStructuredSeries({
      seriesId: 502n,
      receiptMint: makePubkeyStr(96),
      navPerShareMicro: 1_000_000n,
      totalSharesMinted: 100_000_000n,
      seriesPoolBound: true,
      seriesPoolCapTracked: true,
      riskGroupId: 0,
    });
    ammMixed.registerStructuredSeries(boundActiveSeries);

    expect(() =>
      ammMixed.quote({
        sourceMint: ammMixed.usdcMint,
        destinationMint: new PublicKey(boundActiveSeries.receiptMint),
        amount: 50_000_000n,
        nowTsS: NOW_TS,
      })
    ).toThrow(/MissingAccount: active pool-bound series requires SeriesPoolBinding/);

    expect(() =>
      ammMixed.createSwapInstructions({
        sourceMint: ammMixed.usdcMint,
        destinationMint: new PublicKey(boundActiveSeries.receiptMint),
        amount: 50_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
        lazerEd25519Ix: 0,
      })
    ).toThrow(/MissingAccount: active pool-bound series requires SeriesPoolBinding/);

    // 3. Cap-tracked 0x85 redeem with 2 matching group pools and NO SeriesPoolBinding / bound NoteReceipt / opAmmPoolId
    //    throws MissingAccount instead of guessing default Pool 0!
    expect(() =>
      ammMixed.createSwapInstructions({
        sourceMint: new PublicKey(boundActiveSeries.receiptMint),
        destinationMint: ammMixed.usdcMint,
        amount: 25_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
        instantExit: true,
      })
    ).toThrow(/MissingAccount: ambiguous or missing OpAmmPoolState for cap-tracked series redemption without SeriesPoolBinding or bound NoteReceiptAccount/);

    // Unbound NoteReceiptAccount (`boundPoolFlags === 0`) also fails closed instead of guessing Pool 0
    const boundSeriesPda = deriveStructuredSeriesPda(
      boundActiveSeries.seriesId,
      ammMixed.structuredProgramId
    ).address;
    const unboundReceipt: NoteReceiptAccountData = {
      discriminator: DISC_NOTE_RECEIPT_ACCOUNT,
      series: boundSeriesPda.toBase58(),
      seriesBytes: pubkeyToBytes(boundSeriesPda),
      owner: user.toBase58(),
      ownerBytes: pubkeyToBytes(user),
      seriesId: boundActiveSeries.seriesId,
      sharesMinted: 100_000_000n,
      sharesActive: 100_000_000n,
      sharesPledgedMargin: 0n,
      entryUsdcMicro: 100_000_000n,
      entryNavMicro: 1_000_000n,
      opammDiscountSavedMicro: 0n,
      noticeShares: 0n,
      noticeUnlockTsS: 0n,
      mintedTsS: NOW_TS - 3_600n,
      couponsClaimedMicro: 0n,
      redeemedUsdcMicro: 0n,
      lastExecPriceMicro: 0n,
      execSource: 0,
      bump: 253,
      flags: 0,
      boundPoolFlags: 0,
      boundPoolId: 0,
    };
    expect(() =>
      ammMixed.createSwapInstructions({
        sourceMint: new PublicKey(boundActiveSeries.receiptMint),
        destinationMint: ammMixed.usdcMint,
        amount: 25_000_000n,
        userTransferAuthority: user,
        nowTsS: NOW_TS,
        instantExit: true,
        noteReceipt: unboundReceipt,
      })
    ).toThrow(/MissingAccount: ambiguous or missing OpAmmPoolState for cap-tracked series redemption without SeriesPoolBinding or bound NoteReceiptAccount/);

    // Providing bound NoteReceiptAccount disambiguates cleanly to Pool 1
    const disambiguatedIxs = ammMixed.createSwapInstructions({
      sourceMint: new PublicKey(boundActiveSeries.receiptMint),
      destinationMint: ammMixed.usdcMint,
      amount: 25_000_000n,
      userTransferAuthority: user,
      nowTsS: NOW_TS,
      instantExit: true,
      noteReceipt: {
        ...unboundReceipt,
        boundPoolFlags: RECEIPT_POOL_FLAG_BOUND,
        boundPoolId: 1,
      },
    });
    const dKeys = disambiguatedIxs[0]!.keys;
    expect(dKeys[dKeys.length - 2]!.pubkey.equals(expectedPool1Pda)).toBe(true);
  });
});

// ============================================================================
// 3. KAMINO & MARGINFI ADAPTER TESTS
// ============================================================================

describe("kamino_adapter.ts & marginfi_adapter.ts — Config Generation & Fail-Closed Health", () => {
  test("generates canonical Kamino ReserveConfig & Marginfi BankConfig for Senior, mBASIS-SOL, mLP, ETN (Devnet + Mainnet)", () => {
    const seniorVault = makeTrancheVault({ trancheKind: TrancheKind.MusdSenior });
    const mlpVault = makeTrancheVault({
      trancheKind: TrancheKind.MLp,
      receiptMint: makePubkeyStr(51),
    });
    const basisSeries = makeStructuredSeries({
      templateKind: NoteTemplateKind.MbasisSol,
      receiptMint: makePubkeyStr(52),
    });
    const etnSeries = makeStructuredSeries({
      templateKind: NoteTemplateKind.Etn,
      receiptMint: makePubkeyStr(53),
      legCount: 2,
      legs: [
        emptyLeg(),
        {
          ...emptyLeg(),
          marketId: ETN_DEFAULT_EQUATION_MARKET_ID,
          strikeMicro: 100_000_000n,
        },
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
        emptyLeg(),
      ],
    });

    const seniorQ = quoteTrancheVaultNav(seniorVault, { slot: 10n, tsS: NOW_TS });
    const mlpQ = quoteTrancheVaultNav(mlpVault, { slot: 10n, tsS: NOW_TS });
    const basisQ = quoteStructuredNoteNav(basisSeries, { slot: 10n, tsS: NOW_TS });
    const etnQ = quoteStructuredNoteNav(etnSeries, {
      slot: 10n,
      tsS: NOW_TS,
      liveSpotMicro: 100_000_000n,
    });

    const kSenior = buildKaminoReserveConfig({
      cluster: "mainnet-beta",
      quote: seniorQ,
      vault: seniorVault,
    });
    const kBasis = buildKaminoReserveConfig({
      cluster: "devnet",
      quote: basisQ,
      series: basisSeries,
    });
    const kMlp = buildKaminoReserveConfig({
      cluster: "mainnet-beta",
      quote: mlpQ,
      vault: mlpVault,
    });
    const kEtn = buildKaminoReserveConfig({
      cluster: "devnet",
      quote: etnQ,
      series: etnSeries,
    });

    expect(kSenior.kaminoProgramId).toBe(KAMINO_LEND_PROGRAM_ID_STR);
    expect(kSenior.loanToValuePct).toBe(85);
    expect(kBasis.loanToValuePct).toBe(80);
    expect(kMlp.loanToValuePct).toBe(60);
    expect(kEtn.loanToValuePct).toBe(55);
    expect(kSenior.borrowLimitMicro).toBe(0n);
    // JSON serialization succeeds cleanly with bigint stringification
    expect(JSON.parse(serializeKaminoReserveConfigJson(kSenior)).loanToValueBps).toBe(8_500);

    const mSenior = buildMarginfiBankConfig({
      cluster: "mainnet-beta",
      quote: seniorQ,
      vault: seniorVault,
    });
    const mBasis = buildMarginfiBankConfig({
      cluster: "devnet",
      quote: basisQ,
      series: basisSeries,
    });
    const mMlp = buildMarginfiBankConfig({
      cluster: "mainnet-beta",
      quote: mlpQ,
      vault: mlpVault,
    });
    const mEtn = buildMarginfiBankConfig({
      cluster: "devnet",
      quote: etnQ,
      series: etnSeries,
    });

    expect(mSenior.marginfiProgramId).toBe(MARGINFI_V2_PROGRAM_ID_STR);
    expect(mSenior.assetWeightInit).toBe("0.8500");
    expect(mSenior.assetWeightMaint).toBe("0.9000");
    expect(mBasis.assetWeightInit).toBe("0.8000");
    expect(mMlp.assetWeightInit).toBe("0.6000");
    expect(mEtn.assetWeightInit).toBe("0.5500");
    expect(mEtn.riskTier).toBe("Isolated");
    expect(JSON.parse(serializeMarginfiBankConfigJson(mSenior)).assetWeightInit).toBe("0.8500");
  });

  test("computes health-factor shocks and strictly fails closed to $0 on epoch mismatch, anomaly cooldown, zero equity, or settled notes", () => {
    const healthyVault = makeTrancheVault({
      trancheKind: TrancheKind.MusdSenior,
      realizedEquityMicro: 10_000_000_000_000n,
      totalShares: 10_000_000_000_000n, // $1.00/share
    });
    const healthyQ = quoteTrancheVaultNav(healthyVault, { slot: 20n, tsS: NOW_TS });

    // Deposit 100,000 shares ($100k), borrow $80k USDC (LTV = 80%, liq threshold = 90% => $90k)
    const kaminoBase = computeKaminoCollateralHealth({
      collaterals: [{ amountAtomic: 100_000_000_000n, quote: healthyQ, vault: healthyVault }],
      debts: [{ symbol: "USDC", debtValueMicro: 80_000_000_000n }],
    });
    expect(kaminoBase.isLiquidatable).toBe(false);
    expect(kaminoBase.isBorrowAllowed).toBe(true);
    expect(kaminoBase.healthFactorBps).toBe(11_250n); // 90k / 80k = 1.125x

    // -20% price shock -> $80k collateral, $72k liq value < $80k debt => liquidatable!
    const kaminoShocked = computeKaminoCollateralHealth({
      collaterals: [
        {
          amountAtomic: 100_000_000_000n,
          quote: healthyQ,
          vault: healthyVault,
          priceShockBps: -2_000,
        },
      ],
      debts: [{ symbol: "USDC", debtValueMicro: 80_000_000_000n }],
    });
    expect(kaminoShocked.isLiquidatable).toBe(true);
    expect(kaminoShocked.healthFactorBps).toBe(9_000n); // 0.90x

    // Fail-closed 1: Pending epoch rotation (`shareEpoch !== activeMintEpoch`)
    const rotatedVault = { ...healthyVault, shareEpoch: 4n, activeMintEpoch: 3n };
    const kaminoEpochFail = computeKaminoCollateralHealth({
      collaterals: [{ amountAtomic: 100_000_000_000n, quote: healthyQ, vault: rotatedVault }],
      debts: [{ symbol: "USDC", debtValueMicro: 10_000_000_000n }],
    });
    expect(kaminoEpochFail.totalGrossCollateralMicro).toBe(0n);
    expect(kaminoEpochFail.isLiquidatable).toBe(true);
    expect(kaminoEpochFail.positions[0]!.failClosedReasons).toContain("EPOCH_ROTATION_PENDING");

    // Fail-closed 2: Anomaly cooldown active
    const kaminoCooldownFail = computeKaminoCollateralHealth({
      collaterals: [
        {
          amountAtomic: 100_000_000_000n,
          quote: healthyQ,
          vault: healthyVault,
          anomalyCooldownRemS: 45,
        },
      ],
      debts: [{ symbol: "USDC", debtValueMicro: 10_000_000_000n }],
    });
    expect(kaminoCooldownFail.totalGrossCollateralMicro).toBe(0n);
    expect(kaminoCooldownFail.positions[0]!.failClosedReasons).toContain("ANOMALY_COOLDOWN_ACTIVE");

    // Marginfi healthy + shock + fail-closed (epoch mismatch, anomaly cooldown, settled note)
    const mfiBase = computeMarginfiAccountHealth({
      assets: [{ amountAtomic: 100_000_000_000n, quote: healthyQ, vault: healthyVault }],
      liabilities: [{ symbol: "USDC", liabilityValueMicro: 80_000_000_000n }],
    });
    expect(mfiBase.isHealthyInit).toBe(true);
    expect(mfiBase.isHealthyMaint).toBe(true);
    expect(mfiBase.isLiquidatable).toBe(false);
    expect(mfiBase.initHealthMicro).toBe(5_000_000_000n); // 85k - 80k = +$5k
    expect(mfiBase.maintHealthMicro).toBe(10_000_000_000n); // 90k - 80k = +$10k

    const mfiEpochFail = computeMarginfiAccountHealth({
      assets: [{ amountAtomic: 100_000_000_000n, quote: healthyQ, vault: rotatedVault }],
      liabilities: [{ symbol: "USDC", liabilityValueMicro: 1_000_000_000n }],
    });
    expect(mfiEpochFail.totalUnweightedAssetsMicro).toBe(0n);
    expect(mfiEpochFail.isLiquidatable).toBe(true);

    const mfiCooldownFail = computeMarginfiAccountHealth({
      assets: [
        {
          amountAtomic: 100_000_000_000n,
          quote: healthyQ,
          vault: healthyVault,
          anomalyCooldownActive: true,
        },
      ],
      liabilities: [{ symbol: "USDC", liabilityValueMicro: 1_000_000_000n }],
    });
    expect(mfiCooldownFail.totalUnweightedAssetsMicro).toBe(0n);

    const settledSeries = makeStructuredSeries({
      status: SERIES_STATUS_SETTLED,
      settledPayoutPerShareMicro: 1_000_000n,
    });
    const settledQ = quoteStructuredNoteNav(settledSeries, { slot: 21n, tsS: NOW_TS });
    const mfiSettledFail = computeMarginfiAccountHealth({
      assets: [{ amountAtomic: 50_000_000_000n, quote: settledQ, series: settledSeries }],
      liabilities: [{ symbol: "USDC", liabilityValueMicro: 1_000_000_000n }],
    });
    expect(mfiSettledFail.totalUnweightedAssetsMicro).toBe(0n);
    expect(mfiSettledFail.isLiquidatable).toBe(true);
  });

  test("keeps Kamino heuristic price band non-inverted (lower <= ref <= upper) for sub-cent positive prices (< $0.01)", () => {
    const baseVault = makeTrancheVault({
      trancheKind: TrancheKind.MLp,
      receiptMint: makePubkeyStr(67),
      totalShares: 1_000_000_000_000n,
      realizedEquityMicro: 1_000_000_000_000n,
    });
    const baseQuote = quoteTrancheVaultNav(baseVault, { slot: 30n, tsS: NOW_TS });

    for (const refPriceMicro of [1n, 2n, 3n, 100n, 5_000n, 9_999n, 10_000n, 1_000_000n]) {
      const subCentQuote = {
        ...baseQuote,
        navPerShareMicro: refPriceMicro,
        conservativeCollateralPriceMicro: refPriceMicro,
      };
      const cfg = buildKaminoReserveConfig({
        cluster: "mainnet-beta",
        quote: subCentQuote,
        vault: baseVault,
      });
      const { lowerMicro, upperMicro } = cfg.oracle.heuristic;
      expect(lowerMicro).toBeGreaterThanOrEqual(1n);
      expect(lowerMicro).toBeLessThanOrEqual(refPriceMicro);
      expect(upperMicro).toBeGreaterThanOrEqual(refPriceMicro);
      expect(lowerMicro).toBeLessThanOrEqual(upperMicro);
    }

    // Frozen quote still produces 0..0 heuristic band
    const frozenCfg = buildKaminoReserveConfig({
      cluster: "mainnet-beta",
      quote: {
        ...baseQuote,
        conservativeCollateralPriceMicro: 0n,
        isStaleOrFrozen: true,
      },
      vault: baseVault,
    });
    expect(frozenCfg.oracle.heuristic.lowerMicro).toBe(0n);
    expect(frozenCfg.oracle.heuristic.upperMicro).toBe(0n);
  });
});

// ============================================================================
// 4. JITO BAM / ACE EXECUTION TIERING & BUNDLE SUBMITTER TESTS
// ============================================================================

describe("jito_bam.ts — Tip Floor, 0.05 SOL Cap Rail, Transfer Encoding & RPC Fallback", () => {
  test("honors bamAceMinTipLamportsK * 1_000 floor, urgency multiplier, and hard 50_000_000 lamports safety rail", () => {
    // Decode packed GovernanceTimelock::_reserved[0] word:
    // flags = ENABLED | PRIORITY_REBATE | REQUIRE_TIP_FLOOR (0x07), boost = 5 bps, minTipK = 25 (25_000 lamports)
    const packed =
      BigInt(BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE | BAM_FLAG_REQUIRE_TIP_FLOOR) |
      (5n << 8n) |
      (25n << 16n);
    const decoded = decodeOnChainBamAceConfigWord(packed);
    expect(decoded.enabled).toBe(true);
    expect(decoded.priorityRebate).toBe(true);
    expect(decoded.requireTipFloor).toBe(true);
    expect(decoded.makerRebateBoostBps).toBe(5);
    expect(decoded.bamAceMinTipLamportsK).toBe(25);
    expect(decoded.minTipLamports).toBe(25_000n);

    // STANDARD_RPC always yields 0n
    expect(
      computeBamAceTipLamports({
        tier: "STANDARD_RPC",
        bamAceMinTipLamportsK: 25,
      })
    ).toBe(0n);

    // Honors on-chain floor 25_000 lamports even when default base is 10_000
    expect(
      computeBamAceTipLamports({
        tier: "JITO_BAM_BUNDLE",
        bamAceMinTipLamportsK: 25,
      })
    ).toBe(25_000n);

    // Applies 2.50x urgency multiplier: 25_000 * 25_000 / 10_000 = 62_500
    expect(
      computeBamAceTipLamports({
        tier: "JITO_BAM_BUNDLE",
        bamAceMinTipLamportsK: 25,
        urgencyMultiplierBps: 25_000,
      })
    ).toBe(62_500n);

    // Hard safety rail strictly <= 50_000_000 lamports (0.05 SOL) even on extreme u16 floor + multiplier
    expect(
      computeBamAceTipLamports({
        tier: "JITO_BAM_BUNDLE",
        bamAceMinTipLamportsK: 65_535, // 65.535M > 50M cap
        urgencyMultiplierBps: 50_000,
      })
    ).toBe(BAM_ACE_MAX_TIP_LAMPORTS);
    expect(BAM_ACE_MAX_TIP_LAMPORTS).toBe(50_000_000n);

    // Rejects maxTipLamports < onChainFloor with RangeError instead of silently clamping below floor
    expect(() =>
      computeBamAceTipLamports({
        tier: "JITO_BAM_BUNDLE",
        bamAceMinTipLamportsK: 25, // onChainFloor = 25_000n
        maxTipLamports: 10_000n,
      })
    ).toThrow(RangeError);

    // Allows maxTipLamports >= onChainFloor to cap urgency scaling
    expect(
      computeBamAceTipLamports({
        tier: "JITO_BAM_BUNDLE",
        bamAceMinTipLamportsK: 25,
        urgencyMultiplierBps: 25_000, // scaled = 62_500n
        maxTipLamports: 40_000n,
      })
    ).toBe(40_000n);
  });

  test("validates all official Mainnet & Devnet Jito tip accounts and encodes SystemProgram.transfer", () => {
    expect(getJitoClusterConfig("mainnet-beta").blockEngineUrl).toBe(
      JITO_MAINNET_BLOCK_ENGINE_URLS.global
    );
    expect(getJitoClusterConfig("devnet").blockEngineUrl).toBe(
      JITO_DEVNET_BLOCK_ENGINE_URLS.global
    );

    for (const key of [...JITO_MAINNET_TIP_ACCOUNTS, ...JITO_DEVNET_TIP_ACCOUNTS]) {
      expect(() => new PublicKey(key)).not.toThrow();
    }

    const payer = Keypair.generate().publicKey;
    const tipIx = buildJitoTipInstruction({
      payer,
      tipLamports: 125_000n,
      cluster: "mainnet-beta",
      tipAccountIndex: 2,
    });

    expect(tipIx.programId.equals(SystemProgram.programId)).toBe(true);
    expect(tipIx.keys[0]!.pubkey.equals(payer)).toBe(true);
    expect(tipIx.keys[1]!.pubkey.equals(selectJitoTipAccount("mainnet-beta", 2))).toBe(true);
    const view = new DataView(
      tipIx.data.buffer,
      tipIx.data.byteOffset,
      tipIx.data.byteLength
    );
    expect(view.getUint32(0, true)).toBe(2); // SystemInstruction::Transfer
    expect(view.getBigUint64(4, true)).toBe(125_000n);

    // Rejects tip above 50_000_000 lamports
    expect(() =>
      buildJitoTipInstruction({
        payer,
        tipLamports: 50_000_001n,
        cluster: "mainnet-beta",
      })
    ).toThrow(/exceeds hard safety rail/);

    // Rejects unvalidated random tip account
    expect(() =>
      buildJitoTipInstruction({
        payer,
        tipLamports: 10_000n,
        cluster: "mainnet-beta",
        tipAccount: Keypair.generate().publicKey,
      })
    ).toThrow(/UnvalidatedJitoTipAccount/);
  });

  test("submits Jito bundle on 200 OK and falls back cleanly to standard RPC on HTTP 429, HTTP 503, and timeout", async () => {
    const sampleTx = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

    // 1. Happy path Jito sendBundle
    let postedUrl = "";
    let postedMethod = "";
    const okTransport: BamAceTransport = {
      async postJsonRpc(url: string, payload: string): Promise<JitoHttpResponse> {
        postedUrl = url;
        const body = JSON.parse(payload) as { method: string; params: string[][] };
        postedMethod = body.method;
        return {
          status: 200,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: "bundle-abc-123" }),
        };
      },
      async sendRawTransaction(): Promise<string> {
        throw new Error("RPC should not be called on 200 OK bundle");
      },
    };
    const okRes = await submitWithBamAceTiering({
      tier: "JITO_BAM_BUNDLE",
      cluster: "mainnet-beta",
      region: "ny",
      signedTransactions: [sampleTx],
      transport: okTransport,
    });
    expect(postedUrl).toBe(JITO_MAINNET_BLOCK_ENGINE_URLS.ny);
    expect(postedMethod).toBe("sendBundle");
    expect(okRes.usedFallback).toBe(false);
    expect(okRes.executedTier).toBe("JITO_BAM_BUNDLE");
    expect(okRes.bundleId).toBe("bundle-abc-123");

    // 2. Fallback on HTTP 429 rate-limit
    const transport429: BamAceTransport = {
      async postJsonRpc(): Promise<JitoHttpResponse> {
        return { status: 429, body: "rate limited" };
      },
      async sendRawTransaction(): Promise<string> {
        return "sig-fallback-429";
      },
    };
    const res429 = await submitWithBamAceTiering({
      tier: "JITO_BAM_BUNDLE",
      cluster: "mainnet-beta",
      signedTransactions: [sampleTx],
      transport: transport429,
    });
    expect(res429.usedFallback).toBe(true);
    expect(res429.executedTier).toBe("STANDARD_RPC");
    expect(res429.fallbackReason).toBe("JITO_HTTP_429");
    expect(res429.signatures).toEqual(["sig-fallback-429"]);

    // 3. Fallback on HTTP 503 service unavailable
    const transport503: BamAceTransport = {
      async postJsonRpc(): Promise<JitoHttpResponse> {
        return { status: 503, body: "service unavailable" };
      },
      async sendRawTransaction(): Promise<string> {
        return "sig-fallback-503";
      },
    };
    const res503 = await submitWithBamAceTiering({
      tier: "JITO_BAM_BUNDLE",
      cluster: "devnet",
      signedTransactions: [sampleTx],
      transport: transport503,
    });
    expect(res503.usedFallback).toBe(true);
    expect(res503.fallbackReason).toBe("JITO_HTTP_503");
    expect(res503.signatures).toEqual(["sig-fallback-503"]);

    // 4. Devnet fallback on timeout / network exception (devnet has no mainnet MEV leak risk)
    const transportTimeout: BamAceTransport = {
      async postJsonRpc(): Promise<JitoHttpResponse> {
        throw new Error("AbortError: request timed out");
      },
      async sendRawTransaction(): Promise<string> {
        return "sig-fallback-timeout";
      },
    };
    const resTimeout = await submitWithBamAceTiering({
      tier: "JITO_BAM_BUNDLE",
      cluster: "devnet",
      signedTransactions: [sampleTx],
      transport: transportTimeout,
    });
    expect(resTimeout.usedFallback).toBe(true);
    expect(resTimeout.fallbackReason).toContain("JITO_TRANSPORT_ERROR");
    expect(resTimeout.signatures).toEqual(["sig-fallback-timeout"]);

    // 5. Direct ACE_PRIORITY & STANDARD_RPC execution without touching Jito endpoint
    const rpcOnlyTransport: BamAceTransport = {
      async postJsonRpc(): Promise<JitoHttpResponse> {
        throw new Error("Jito should not be called for ACE_PRIORITY");
      },
      async sendRawTransaction(): Promise<string> {
        return "sig-ace-direct";
      },
    };
    const resAce = await submitWithBamAceTiering({
      tier: "ACE_PRIORITY",
      cluster: "devnet",
      signedTransactions: [sampleTx],
      transport: rpcOnlyTransport,
    });
    expect(resAce.usedFallback).toBe(false);
    expect(resAce.executedTier).toBe("ACE_PRIORITY");
    expect(resAce.signatures).toEqual(["sig-ace-direct"]);
  });

  test("throws NonRetryableJitoError and NEVER leaks to public RPC on ambiguous HTTP 200 or non-retryable mainnet errors", async () => {
    const sampleTx = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);

    const cases: readonly { readonly name: string; readonly response: JitoHttpResponse }[] = [
      {
        name: "invalid JSON after HTTP 200",
        response: { status: 200, body: "<html>not json</html>" },
      },
      {
        name: "missing bundleId after HTTP 200",
        response: { status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: "" }) },
      },
      {
        name: "non-rate-limited mainnet JSON-RPC error",
        response: {
          status: 200,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32602, message: "invalid bundle transaction" },
          }),
        },
      },
      {
        name: "non-retryable mainnet HTTP 400",
        response: { status: 400, body: "bad request" },
      },
    ];

    for (const c of cases) {
      let rpcCalls = 0;
      const transport: BamAceTransport = {
        async postJsonRpc(): Promise<JitoHttpResponse> {
          return c.response;
        },
        async sendRawTransaction(): Promise<string> {
          rpcCalls += 1;
          return "leaked-to-public-rpc";
        },
      };

      let caught: unknown;
      try {
        await submitWithBamAceTiering({
          tier: "JITO_BAM_BUNDLE",
          cluster: "mainnet-beta",
          signedTransactions: [sampleTx],
          transport,
          allowRpcFallback: true,
        });
      } catch (err: unknown) {
        caught = err;
      }

      expect(caught, c.name).toBeInstanceOf(NonRetryableJitoError);
      expect(rpcCalls, `${c.name}: must NEVER fallback to public RPC`).toBe(0);
    }
  });

  test("hardens mainnet-beta: NEVER splits multi-tx bundles or leaks ambiguous transport/timeout/5xx errors; permits single-tx fallback ONLY on explicit 429/503/-32097/-32098/-32005", async () => {
    const swapTx = new Uint8Array([1, 2, 3, 4]);
    const tipTx = new Uint8Array([5, 6, 7, 8]);

    // 1. Multi-tx atomic bundle on mainnet MUST throw NonRetryableJitoError with 0 RPC calls even on HTTP 429/503 or JSON-RPC -32097
    const multiTxResponses: readonly JitoHttpResponse[] = [
      { status: 429, body: "rate limited" },
      { status: 503, body: "service unavailable" },
      {
        status: 200,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32097, message: "rate limited" },
        }),
      },
    ];
    for (const response of multiTxResponses) {
      let rpcCalls = 0;
      const transport: BamAceTransport = {
        async postJsonRpc(): Promise<JitoHttpResponse> {
          return response;
        },
        async sendRawTransaction(): Promise<string> {
          rpcCalls += 1;
          return "must-never-split-bundle";
        },
      };
      let caught: unknown;
      try {
        await submitWithBamAceTiering({
          tier: "JITO_BAM_BUNDLE",
          cluster: "mainnet-beta",
          signedTransactions: [swapTx, tipTx],
          transport,
          allowRpcFallback: true,
        });
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(NonRetryableJitoError);
      expect(rpcCalls).toBe(0);
    }

    // 2. Mainnet ambiguous post-dispatch failures (AbortError/timeout, network error, HTTP 408/500/502/504) throw NonRetryableJitoError with 0 RPC calls
    const ambiguousCases: readonly {
      readonly name: string;
      readonly run: () => Promise<JitoHttpResponse>;
    }[] = [
      {
        name: "mainnet AbortError timeout",
        run: async () => {
          const e = new Error("The operation was aborted");
          e.name = "AbortError";
          throw e;
        },
      },
      {
        name: "mainnet network socket error",
        run: async () => {
          throw new TypeError("fetch failed: ECONNRESET");
        },
      },
      {
        name: "mainnet HTTP 408",
        run: async () => ({ status: 408, body: "request timeout" }),
      },
      {
        name: "mainnet HTTP 500",
        run: async () => ({ status: 500, body: "internal server error" }),
      },
      {
        name: "mainnet HTTP 502",
        run: async () => ({ status: 502, body: "bad gateway" }),
      },
      {
        name: "mainnet HTTP 504",
        run: async () => ({ status: 504, body: "gateway timeout" }),
      },
    ];
    for (const ac of ambiguousCases) {
      let rpcCalls = 0;
      const transport: BamAceTransport = {
        postJsonRpc: ac.run,
        async sendRawTransaction(): Promise<string> {
          rpcCalls += 1;
          return "leaked-ambiguous-tx";
        },
      };
      let caught: unknown;
      try {
        await submitWithBamAceTiering({
          tier: "JITO_BAM_BUNDLE",
          cluster: "mainnet-beta",
          signedTransactions: [swapTx],
          transport,
          allowRpcFallback: true,
        });
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught, ac.name).toBeInstanceOf(NonRetryableJitoError);
      expect(rpcCalls, `${ac.name}: must NEVER fallback to RPC`).toBe(0);
    }

    // 3. Mainnet single-tx explicit pre-ingestion rejections (HTTP 429/503, JSON-RPC -32097/-32098/-32005) cleanly fall back when allowRpcFallback === true
    const allowedMainnetFallbacks: readonly {
      readonly name: string;
      readonly response: JitoHttpResponse;
    }[] = [
      { name: "HTTP 429", response: { status: 429, body: "rate limited" } },
      { name: "HTTP 503", response: { status: 503, body: "service unavailable" } },
      {
        name: "RPC -32097",
        response: {
          status: 200,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32097, message: "globally rate limited" },
          }),
        },
      },
      {
        name: "RPC -32098",
        response: {
          status: 200,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32098, message: "service unavailable" },
          }),
        },
      },
      {
        name: "RPC -32005",
        response: {
          status: 200,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32005, message: "rate limit exceeded" },
          }),
        },
      },
    ];
    for (const c of allowedMainnetFallbacks) {
      let rpcCalls = 0;
      const transport: BamAceTransport = {
        async postJsonRpc(): Promise<JitoHttpResponse> {
          return c.response;
        },
        async sendRawTransaction(): Promise<string> {
          rpcCalls += 1;
          return `sig-${c.name}`;
        },
      };
      const res = await submitWithBamAceTiering({
        tier: "JITO_BAM_BUNDLE",
        cluster: "mainnet-beta",
        signedTransactions: [swapTx],
        transport,
        allowRpcFallback: true,
      });
      expect(res.usedFallback, c.name).toBe(true);
      expect(res.executedTier, c.name).toBe("STANDARD_RPC");
      expect(res.signatures, c.name).toEqual([`sig-${c.name}`]);
      expect(rpcCalls, c.name).toBe(1);
    }
  });
});
