import { describe, expect, test } from "bun:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import {
  BID_STATUS_COMMITTED,
  CLOSE_TARGET_COLLATERAL_EXT,
  CLOSE_TARGET_OPTION_SERIES,
  CLOSE_TARGET_WITHDRAW_TICKET,
  COLLATERAL_EXT_SIZE,
  COLL_EXT_SUBOP_PLEDGE,
  CORRELATION_CLUSTER_SIZE,
  CollateralSourceKind,
  DISC_COLLATERAL_EXT,
  DISC_CORRELATION_CLUSTER,
  DISC_FAIR_GENESIS_AUCTION,
  DISC_GENESIS_BID_RECEIPT,
  DISC_MARGIN_ACCOUNT,
  DISC_MARKET_RISK_LEDGER,
  DISC_NOTE_RECEIPT_ACCOUNT,
  DISC_OPTION_SERIES,
  DISC_OP_AMM_POOL_STATE,
  DISC_STRUCTURED_NOTE_SERIES,
  DISC_TRANCHE_VAULT,
  DISC_WITHDRAW_TICKET,
  ED25519_PROGRAM_ID,
  EXEC_SOURCE_MAKER_RFQ,
  EXEC_SOURCE_OP_AMM,
  FAIR_GENESIS_AUCTION_SIZE,
  FinalizeEpoch,
  GENESIS_BID_RECEIPT_SIZE,
  GENESIS_NUM_BUCKETS,
  GENESIS_VRF_DOMAIN_PREFIX,
  GENESIS_VRF_PAYLOAD_SIZE,
  GenesisPhase,
  LEG_FLAG_IS_DCR_CREDIT,
  LEG_FLAG_IS_EQUATION_OR_FUND_SWAP,
  LEG_FLAG_IS_KNOCK_OUT,
  LEG_KIND_PERP,
  MARGIN_ACCOUNT_SIZE,
  MARGIN_ACTIVE_PLEDGE_BIT,
  MARKET_RISK_LEDGER_SIZE,
  MERIDIAN_ERRORS,
  MERIDIAN_STRUCTURED_PROGRAM_ID,
  MeridianClient,
  NOTE_RECEIPT_ACCOUNT_SIZE,
  NO_ED25519_IX,
  NoteTemplateKind,
  ONE_Q64,
  OPTION_MARK_SURFACE,
  OPTION_SERIES_SIZE,
  OPTION_STATUS_ACTIVE,
  OPTION_STYLE_BARRIER_DI_PUT,
  OPTION_TRADE_SUBOP_OPEN_CPI,
  OP_AMM_POOL_STATE_SIZE,
  PROGRAM_ID,
  RFQ_DOMAIN_PREFIX,
  RISK_SUBOP_INIT_CLUSTER,
  SELF_INSTRUCTION_INDEX,
  SERIES_STATUS_ACTIVE,
  SERIES_TYPE_FIXED,
  SPL_TOKEN_PROGRAM_ID,
  STRUCTURED_ERRORS,
  STRUCTURED_LEG_DESC_SIZE,
  STRUCTURED_NOTE_SERIES_SIZE,
  STRUCTURED_RFQ_QUOTE_MSG_SIZE,
  SYSVAR_INSTRUCTIONS_ID,
  Stage2Opcode,
  StructuredOpcode,
  SumTree,
  TRANCHE_SUBOP_DEPOSIT,
  TRANCHE_VAULT_SIZE,
  TrancheKind,
  WATERFALL_SUBOP_ABSORB_BAD_DEBT,
  WITHDRAW_TICKET_SIZE,
  buildCancelGenesisBidInstruction,
  buildChallengeTeeSettlementInstruction,
  buildClaimTeeBondInstruction,
  buildClaimVestedGenesisTokensInstruction,
  buildCloseAccountRentInstruction,
  buildCommitGenesisBidInstruction,
  buildCreateStructuredSeriesInstruction,
  buildDisposeUnrevealedSettledBatchInstruction,
  buildEarlySellGenesisAllocationInstruction,
  buildExecuteSafetyWaterfallInstruction,
  buildFinalizeP1VrfCloseInstruction,
  buildInitFairGenesisAuctionInstruction,
  buildInitOpAmmPoolInstruction,
  buildInitOptionSeriesInstruction,
  buildInitRiskLedgerOrClusterInstruction,
  buildInitTrancheVaultInstruction,
  buildManageCollateralExtInstruction,
  buildManageTrancheVaultInstruction,
  buildMarkOrExpireOptionSeriesInstruction,
  buildMintStructuredNoteInstruction,
  buildObserveAutocallOrBreakerInstruction,
  buildRedeemStructuredNoteInstruction,
  buildRequestNoteExitNoticeInstruction,
  buildRevealAndClearGenesisBatchInstruction,
  buildRfqEd25519VerifyIx,
  buildStructuredRfqQuoteMsg,
  buildTradeOrSettleOptionSeriesInstruction,
  buildUpdateOpAmmPoolInstruction,
  compareQuoteSpread,
  computeGenesisBidCommitHash,
  computeProfitOnlySkimMicro,
  decodeCollateralExt,
  decodeCorrelationClusterState,
  decodeFairGenesisAuction,
  decodeGenesisBidReceipt,
  decodeGenesisVrfPayload,
  decodeMarginAccount,
  decodeMarketRiskLedger,
  decodeMeridianError,
  decodeMeridianErrorMessage,
  decodeNoteReceiptAccount,
  decodeOpAmmPoolState,
  decodeOptionSeriesState,
  decodeProgramError,
  decodeStructuredLegDesc,
  decodeStructuredNoteSeries,
  decodeStructuredRfqQuoteMsg,
  decodeTrancheVaultState,
  decodeWithdrawNoticeTicket,
  deriveAuctionAuthPda,
  deriveCollateralExtPda,
  deriveCollateralVaultPda,
  deriveCorrelationClusterPda,
  deriveFairGenesisPda,
  deriveGenesisBidPda,
  deriveGenesisTokenVaultPda,
  deriveGenesisUsdcVaultPda,
  deriveMarginAccountPda,
  deriveMarketRiskLedgerPda,
  deriveNoteReceiptPda,
  deriveOpAmmPoolPda,
  deriveOptionSeriesPda,
  deriveSeriesAuthPda,
  deriveSeriesMarginPda,
  deriveSeriesReceiptMintPda,
  deriveSeriesUsdcVaultPda,
  deriveStructuredSeriesPda,
  deriveTrancheQueueEscrowPda,
  deriveTrancheReceiptMintPda,
  deriveTrancheUsdcVaultPda,
  deriveTrancheVaultPda,
  deriveWithdrawTicketPda,
  encodeCancelGenesisBidIx,
  encodeChallengeTeeSettlementIx,
  encodeClaimTeeBondIx,
  encodeClaimVestedGenesisTokensIx,
  encodeCommitGenesisBidIx,
  encodeCreateStructuredSeriesIx,
  encodeEarlySellGenesisAllocationIx,
  encodeExecuteSafetyWaterfallIx,
  encodeFinalizeP1VrfCloseIx,
  encodeGenesisVrfPayload,
  encodeInitFairGenesisAuctionIx,
  encodeInitOpAmmPoolIx,
  encodeInitOptionSeriesIx,
  encodeInitRiskLedgerOrClusterIx,
  encodeInitTrancheVaultIx,
  encodeManageCollateralExtIx,
  encodeManageTrancheVaultIx,
  encodeMarkOrExpireOptionSeriesIx,
  encodeMintStructuredNoteIx,
  encodeObserveAutocallOrBreakerIx,
  encodeRedeemStructuredNoteIx,
  encodeRequestNoteExitNoticeIx,
  encodeRevealAndClearGenesisBatchIx,
  encodeStructuredLegDesc,
  encodeTradeOrSettleOptionSeriesIx,
  encodeUpdateOpAmmPoolIx,
  evalBarrierDiPutDimlessQ64,
  evalBsSviDimlessQ64,
  findBucketIdx,
  initBucketTickGrid,
  previewStructuredPayoffCurve,
  previewTrancheWithdrawMtUVE,
  signStructuredRfqQuote,
  sviTotalVarianceQ64,
  verifySumTreeInclusion,
  writeAlignedI128,
} from "../src/index.js";

describe("Stage 2 & meridian-structured TypeScript SDK Extensions", () => {
  test("constants, program IDs, unmapped 0x87, and close targets match Rust", () => {
    expect(MERIDIAN_STRUCTURED_PROGRAM_ID).toBe("MerdStruc1111111111111111111111111111111111");
    expect(SPL_TOKEN_PROGRAM_ID.toBase58()).toBe("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    expect(MARGIN_ACTIVE_PLEDGE_BIT).toBe(1n << 63n);
    expect(NO_ED25519_IX).toBe(0xff);
    expect(SELF_INSTRUCTION_INDEX).toBe(0xffff);
    expect(RFQ_DOMAIN_PREFIX).toBe("MERIDIAN_RFQ_V1\0");
    expect(GENESIS_VRF_DOMAIN_PREFIX).toBe("MERIDIAN_FGVRF1\0");
    expect(CLOSE_TARGET_OPTION_SERIES).toBe(6);
    expect(CLOSE_TARGET_WITHDRAW_TICKET).toBe(7);
    expect(CLOSE_TARGET_COLLATERAL_EXT).toBe(8);

    const structuredValues = new Set<number>(Object.values(StructuredOpcode));
    expect(structuredValues.has(0x87)).toBe(false);
    expect(structuredValues.size).toBe(16);
  });

  test("all 10 Stage 2 and 12 meridian-structured PDA derivations match Rust seeds", () => {
    const owner = Keypair.generate().publicKey;
    const mint = Keypair.generate().publicKey;

    const opt = deriveOptionSeriesPda(42n);
    const margin = deriveMarginAccountPda(owner, 0);
    const ce = deriveCollateralExtPda(margin.address);
    const cv = deriveCollateralVaultPda(mint);
    const ledger = deriveMarketRiskLedgerPda(7);
    const cluster = deriveCorrelationClusterPda(3);
    const tv = deriveTrancheVaultPda(TrancheKind.MLp);
    const tu = deriveTrancheUsdcVaultPda(TrancheKind.MLp);
    const tm = deriveTrancheReceiptMintPda(TrancheKind.MLp);
    const tq = deriveTrancheQueueEscrowPda(TrancheKind.MLp);
    const ticket = deriveWithdrawTicketPda(tv.address, owner, 9n);

    for (const d of [opt, ce, cv, ledger, cluster, tv, tu, tm, tq, ticket]) {
      expect(PublicKey.isOnCurve(d.address.toBytes())).toBe(false);
      expect(d.bump).toBeGreaterThanOrEqual(0);
      expect(d.bump).toBeLessThanOrEqual(255);
    }

    const sSeries = deriveStructuredSeriesPda(101n);
    const sAuth = deriveSeriesAuthPda(101n);
    const sMargin = deriveSeriesMarginPda(101n);
    const expectedSeriesMargin = deriveMarginAccountPda(sAuth.address, 0, PROGRAM_ID);
    expect(sMargin.address.equals(expectedSeriesMargin.address)).toBe(true);
    expect(sMargin.bump).toBe(expectedSeriesMargin.bump);

    const receipt = deriveNoteReceiptPda(sSeries.address, owner);
    const pool = deriveOpAmmPoolPda(0);
    const auction = deriveFairGenesisPda(55n);
    const auctionAuth = deriveAuctionAuthPda(55n);
    const bid = deriveGenesisBidPda(auction.address, owner, 1);
    const sMint = deriveSeriesReceiptMintPda(101n);
    const sUsdc = deriveSeriesUsdcVaultPda(101n);
    const gUsdc = deriveGenesisUsdcVaultPda(55n);
    const gTok = deriveGenesisTokenVaultPda(55n);

    for (const d of [sSeries, sAuth, receipt, pool, auction, auctionAuth, bid, sMint, sUsdc, gUsdc, gTok]) {
      expect(PublicKey.isOnCurve(d.address.toBytes())).toBe(false);
    }
  });

  test("exact wire byte lengths for ALL Stage 2 & Structured opcodes (0x0A..0x90 & 0x09 6..8)", () => {
    const pk = () => Keypair.generate().publicKey;
    const zeros32 = new Uint8Array(32);

    // Stage 2 Clearinghouse opcodes
    const b0A = encodeInitOptionSeriesIx({
      seriesId: 1n,
      underlyingMarketId: 0n,
      clusterId: 0n,
      expiryTsS: 1_800_000_000n,
      notionalUnitMicro: 1_000_000n,
      maxSeriesOiMicro: 500_000_000_000n,
      pythFeedId: zeros32,
      authorizedCpiProgram: pk(),
      authorizedCpiAuthority: pk(),
      spotRefQ64: 150n * ONE_Q64,
      strikeQ64: 160n * ONE_Q64,
      barrierQ64: 110n * ONE_Q64,
      rQ64: 0n,
      qQ64: 0n,
      dtObsQ64: 0n,
      sviAQ64: ONE_Q64 / 20n,
      sviBQ64: ONE_Q64 / 10n,
      sviRhoQ64: -(ONE_Q64 / 4n),
      sviMQ64: 0n,
      sviSigmaQ64: ONE_Q64 / 10n,
      optionStyle: OPTION_STYLE_BARRIER_DI_PUT,
      isCall: 0,
    });
    expect(b0A.length).toBe(1 + 328);
    expect(b0A[0]).toBe(Stage2Opcode.InitOptionSeries);
    expect(
      buildInitOptionSeriesInstruction(
        { globalConfig: pk(), authority: pk(), optionSeries: pk(), marketState: pk() },
        {
          seriesId: 1n,
          underlyingMarketId: 0n,
          clusterId: 0n,
          expiryTsS: 1_800_000_000n,
          notionalUnitMicro: 1_000_000n,
          maxSeriesOiMicro: 1_000_000_000n,
          pythFeedId: zeros32,
          authorizedCpiProgram: pk(),
          authorizedCpiAuthority: pk(),
          spotRefQ64: ONE_Q64,
          strikeQ64: ONE_Q64,
          barrierQ64: ONE_Q64 / 2n,
          rQ64: 0n,
          qQ64: 0n,
          dtObsQ64: 0n,
          sviAQ64: ONE_Q64 / 20n,
          sviBQ64: ONE_Q64 / 10n,
          sviRhoQ64: 0n,
          sviMQ64: 0n,
          sviSigmaQ64: ONE_Q64 / 10n,
          optionStyle: 0,
          isCall: 1,
        }
      ).data.length
    ).toBe(329);

    const b0B = encodeInitTrancheVaultIx({
      trancheKind: TrancheKind.MLp,
      initialSeedUsdcMicro: 100_000_000n,
      authorizedCpiProgram: pk(),
      authorizedCpiAuthority: pk(),
    });
    expect(b0B.length).toBe(1 + 88);
    expect(b0B[0]).toBe(Stage2Opcode.InitTrancheVault);

    expect(
      buildInitTrancheVaultInstruction(
        { globalConfig: pk(), adminAuthority: pk(), trancheVault: pk(), usdcMint: pk(), trancheUsdcVault: pk() },
        {
          trancheKind: TrancheKind.Sitg,
          initialSeedUsdcMicro: 0n,
          authorizedCpiProgram: pk(),
          authorizedCpiAuthority: pk(),
        }
      ).data.length
    ).toBe(89);

    const b0C = encodeInitRiskLedgerOrClusterIx({
      subOp: RISK_SUBOP_INIT_CLUSTER,
      clusterId: 1n,
    });
    expect(b0C.length).toBe(1 + 120);
    expect(b0C[0]).toBe(Stage2Opcode.InitRiskLedgerOrCluster);
    expect(
      buildInitRiskLedgerOrClusterInstruction(
        { globalConfig: pk(), authority: pk(), primaryPda: pk() },
        { subOp: RISK_SUBOP_INIT_CLUSTER, clusterId: 1n }
      ).data.length
    ).toBe(121);

    const b15 = encodeMarkOrExpireOptionSeriesIx({ action: OPTION_MARK_SURFACE });
    expect(b15.length).toBe(1 + 152);
    expect(b15[0]).toBe(Stage2Opcode.MarkOrExpireOptionSeries);
    expect(
      buildMarkOrExpireOptionSeriesInstruction(
        { globalConfig: pk(), caller: pk(), optionSeries: pk() },
        { action: OPTION_MARK_SURFACE }
      ).data.length
    ).toBe(153);

    const b25 = encodeExecuteSafetyWaterfallIx({
      subOp: WATERFALL_SUBOP_ABSORB_BAD_DEBT,
      marketId: 0n,
      clusterId: 0n,
      amountMicro: 500_000n,
    });
    expect(b25.length).toBe(1 + 64);
    expect(b25[0]).toBe(Stage2Opcode.ExecuteSafetyWaterfall);
    expect(
      buildExecuteSafetyWaterfallInstruction(
        { globalConfig: pk(), authority: pk(), writableAccounts: [pk()] },
        { subOp: WATERFALL_SUBOP_ABSORB_BAD_DEBT }
      ).data.length
    ).toBe(65);

    const b35 = encodeManageTrancheVaultIx({
      subOp: TRANCHE_SUBOP_DEPOSIT,
      trancheKind: TrancheKind.MLp,
      amountOrShares: 10_000_000n,
    });
    expect(b35.length).toBe(1 + 40);
    expect(b35[0]).toBe(Stage2Opcode.ManageTrancheVault);
    expect(
      buildManageTrancheVaultInstruction(
        { globalConfig: pk(), caller: pk(), trancheVault: pk() },
        { subOp: TRANCHE_SUBOP_DEPOSIT, trancheKind: TrancheKind.MLp, amountOrShares: 10_000_000n }
      ).data.length
    ).toBe(41);

    const b4B = encodeManageCollateralExtIx({
      subOp: COLL_EXT_SUBOP_PLEDGE,
      sourceKind: CollateralSourceKind.TrancheVaultSpl,
      amount: 5_000_000n,
    });
    expect(b4B.length).toBe(1 + 32);
    expect(b4B[0]).toBe(Stage2Opcode.ManageCollateralExt);
    expect(
      buildManageCollateralExtInstruction(
        {
          globalConfig: pk(),
          signer: pk(),
          marginAccount: pk(),
          collateralExt: pk(),
          receiptMint: pk(),
          sourceState: pk(),
        },
        { subOp: COLL_EXT_SUBOP_PLEDGE, sourceKind: CollateralSourceKind.TrancheVaultSpl, amount: 5_000_000n }
      ).data.length
    ).toBe(33);

    const b4C = encodeTradeOrSettleOptionSeriesIx({
      subOp: OPTION_TRADE_SUBOP_OPEN_CPI,
      isLong: 1,
      notionalDeltaMicro: 100_000_000n,
    });
    expect(b4C.length).toBe(1 + 32);
    expect(b4C[0]).toBe(Stage2Opcode.TradeOrSettleOptionSeries);
    expect(
      buildTradeOrSettleOptionSeriesInstruction(
        {
          globalConfig: pk(),
          authority: pk(),
          optionSeries: pk(),
          marketRiskLedger: pk(),
          correlationCluster: pk(),
        },
        { subOp: OPTION_TRADE_SUBOP_OPEN_CPI, isLong: 1, notionalDeltaMicro: 100_000_000n }
      ).data.length
    ).toBe(33);

    // 0x09 close targets 6..8
    for (const targetKind of [
      CLOSE_TARGET_OPTION_SERIES,
      CLOSE_TARGET_WITHDRAW_TICKET,
      CLOSE_TARGET_COLLATERAL_EXT,
    ] as const) {
      const closeIx = buildCloseAccountRentInstruction(
        { authorityOrPayer: pk(), recipient: pk(), targetPda: pk(), companionPda: pk() },
        { targetKind }
      );
      expect(closeIx.data.length).toBe(9);
      expect(closeIx.data[0]).toBe(0x09);
      expect(closeIx.data[1]).toBe(targetKind);
    }

    // meridian-structured opcodes 0x80..0x86, 0x88..0x90
    expect(encodeInitOpAmmPoolIx({
      poolId: 0,
      riskGroupId: 0,
      minDigitalCliffTauMin: 30,
      eMlpMicro: 1_000_000_000n,
      sviAQ64: ONE_Q64 / 20n,
      sviBQ64: ONE_Q64 / 10n,
      sviRhoQ64: 0n,
      sviMQ64: 0n,
      sviSigmaQ64: ONE_Q64 / 10n,
      rfRateQ64: 0n,
      qYieldQ64: 0n,
    }).length).toBe(1 + 128);
    expect(
      buildInitOpAmmPoolInstruction(
        { admin: pk(), opAmmPool: pk(), mlpVault: pk(), globalConfig: pk() },
        {
          poolId: 0,
          riskGroupId: 0,
          minDigitalCliffTauMin: 30,
          eMlpMicro: 1_000_000_000n,
          sviAQ64: 0n,
          sviBQ64: 0n,
          sviRhoQ64: 0n,
          sviMQ64: 0n,
          sviSigmaQ64: 0n,
          rfRateQ64: 0n,
          qYieldQ64: 0n,
        }
      ).data[0]
    ).toBe(StructuredOpcode.InitOpAmmPool);

    const b81 = encodeCreateStructuredSeriesIx({
      seriesId: 1n,
      templateKind: NoteTemplateKind.SolAutocallable,
      seriesType: SERIES_TYPE_FIXED,
      riskGroupId: 0,
      obsCount: 4,
      expiryTsS: 1_800_000_000n,
      cliffVestS: 86_400n,
      strikePriceMicro: 150_000_000n,
      barrierKiMicro: 110_000_000n,
      couponBps: 1_200,
      pythLazerFeedId: 2,
      seedUsdcMicro: 50_000_000n,
      legs: [
        {
          marketId: 0,
          legKind: LEG_KIND_PERP,
          flags: 0,
          baseSpreadBps: 10,
          advSelBps: 5,
          qtyPerShareE6: 1_000_000n,
          strikeMicro: 150_000_000n,
          tauDaysE4: 300_000,
          extHedgeFloorBps: 0,
          survivalWeightBps: 10_000,
        },
        {
          marketId: 1,
          legKind: LEG_KIND_PERP,
          flags: 0,
          baseSpreadBps: 10,
          advSelBps: 5,
          qtyPerShareE6: -500_000n,
          strikeMicro: 110_000_000n,
          tauDaysE4: 300_000,
          extHedgeFloorBps: 0,
          survivalWeightBps: 10_000,
        },
      ],
    });
    expect(b81.length).toBe(1 + 64 + 2 * 32);
    expect(b81[0]).toBe(StructuredOpcode.CreateStructuredSeries);
    expect(
      buildCreateStructuredSeriesInstruction(
        {
          creator: pk(),
          seriesPda: pk(),
          seriesAuthPda: pk(),
          receiptMint: pk(),
          seriesUsdcVault: pk(),
          creatorUsdcAta: pk(),
          globalConfig: pk(),
          insuranceVault: pk(),
          seriesMarginPda: pk(),
        },
        {
          seriesId: 1n,
          templateKind: 0,
          seriesType: 0,
          riskGroupId: 0,
          obsCount: 1,
          expiryTsS: 1_800_000_000n,
          cliffVestS: 0n,
          strikePriceMicro: 150_000_000n,
          barrierKiMicro: 0n,
          couponBps: 800,
          pythLazerFeedId: 2,
          seedUsdcMicro: 1_000_000n,
          legs: [
            {
              marketId: 0,
              legKind: 0,
              flags: 0,
              baseSpreadBps: 5,
              advSelBps: 0,
              qtyPerShareE6: 1_000_000n,
              strikeMicro: 150_000_000n,
              tauDaysE4: 300_000,
              extHedgeFloorBps: 0,
              survivalWeightBps: 10_000,
            },
          ],
        }
      ).data.length
    ).toBe(1 + 64 + 32);

    expect(
      encodeMintStructuredNoteIx({ sharesToMint: 5_000_000n, maxTotalDebitMicro: 6_000_000n }).length
    ).toBe(1 + 48);
    expect(
      buildMintStructuredNoteInstruction(
        {
          user: pk(),
          userUsdcAta: pk(),
          userReceiptAta: pk(),
          noteReceiptPda: pk(),
          seriesPda: pk(),
          seriesAuthPda: pk(),
          receiptMint: pk(),
          seriesUsdcVault: pk(),
          opAmmPool: pk(),
          seriesMarginPda: pk(),
          globalConfig: pk(),
          insuranceVault: pk(),
          lazerStorage: pk(),
        },
        { sharesToMint: 1_000_000n, maxTotalDebitMicro: 2_000_000n }
      ).data.length
    ).toBe(49);

    expect(encodeObserveAutocallOrBreakerIx({ action: 0 }).length).toBe(1 + 16);
    expect(
      buildObserveAutocallOrBreakerInstruction(
        { crank: pk(), seriesPda: pk(), seriesAuthPda: pk(), globalConfig: pk() },
        { action: 1, fundingAprBps: -500n }
      ).data.length
    ).toBe(17);

    expect(encodeRequestNoteExitNoticeIx(1_000_000n).length).toBe(1 + 8);
    expect(
      buildRequestNoteExitNoticeInstruction(
        { owner: pk(), seriesPda: pk(), noteReceiptPda: pk(), userReceiptAta: pk() },
        1_000_000n
      ).data.length
    ).toBe(9);

    expect(encodeRedeemStructuredNoteIx({ shares: 1_000_000n }).length).toBe(1 + 16);
    expect(
      buildRedeemStructuredNoteInstruction(
        {
          user: pk(),
          userUsdcAta: pk(),
          userReceiptAta: pk(),
          noteReceiptPda: pk(),
          seriesPda: pk(),
          seriesAuthPda: pk(),
          receiptMint: pk(),
          seriesUsdcVault: pk(),
          seriesMarginPda: pk(),
          globalConfig: pk(),
          insuranceVault: pk(),
        },
        { shares: 1_000_000n }
      ).data.length
    ).toBe(17);

    expect(
      encodeUpdateOpAmmPoolIx({
        sviAQ64: 0n,
        sviBQ64: 0n,
        sviRhoQ64: 0n,
        sviMQ64: 0n,
        sviSigmaQ64: 0n,
        rfRateQ64: 0n,
        qYieldQ64: 0n,
        eMlpMicro: 2_000_000_000n,
        isPaused: 0,
        minDigitalCliffTauMin: 30,
      }).length
    ).toBe(1 + 128);
    expect(
      buildUpdateOpAmmPoolInstruction(
        { authority: pk(), opAmmPool: pk() },
        {
          sviAQ64: 0n,
          sviBQ64: 0n,
          sviRhoQ64: 0n,
          sviMQ64: 0n,
          sviSigmaQ64: 0n,
          rfRateQ64: 0n,
          qYieldQ64: 0n,
          eMlpMicro: 2_000_000_000n,
          isPaused: 0,
          minDigitalCliffTauMin: 30,
        }
      ).data.length
    ).toBe(129);

    expect(
      encodeInitFairGenesisAuctionIx({
        auctionId: 1n,
        targetKind: 0,
        totalSupplyLots: 1_000_000n,
        anchorFloorPriceMicro: 1_000_000n,
        organicQuorumMicro: 100_000_000n,
        maxBidUsdcMicro: 10_000_000_000n,
        minSlotDelay: 10n,
        vestSlots: 100n,
        teeBondMicro: 500_000_000n,
        targetMintOrMarket: pk(),
      }).length
    ).toBe(1 + 104);
    expect(
      buildInitFairGenesisAuctionInstruction(
        {
          creator: pk(),
          auctionPda: pk(),
          auctionAuthPda: pk(),
          usdcVault: pk(),
          tokenVault: pk(),
          creatorTokenAta: pk(),
          creatorUsdcAta: pk(),
          launchMint: pk(),
          usdcMint: pk(),
          globalConfig: pk(),
        },
        {
          auctionId: 1n,
          targetKind: 0,
          totalSupplyLots: 1_000_000n,
          anchorFloorPriceMicro: 1_000_000n,
          organicQuorumMicro: 100_000_000n,
          maxBidUsdcMicro: 10_000_000_000n,
          minSlotDelay: 10n,
          vestSlots: 100n,
          teeBondMicro: 500_000_000n,
          targetMintOrMarket: pk(),
        }
      ).data.length
    ).toBe(105);

    expect(
      encodeCommitGenesisBidIx({ bidSeq: 0, escrowUsdcMicro: 10_000_000n, bidCommit: zeros32 }).length
    ).toBe(1 + 48);
    expect(
      buildCommitGenesisBidInstruction(
        { bidder: pk(), bidderUsdcAta: pk(), auctionPda: pk(), bidReceiptPda: pk(), usdcVault: pk() },
        { bidSeq: 0, escrowUsdcMicro: 10_000_000n, bidCommit: zeros32 }
      ).data.length
    ).toBe(49);

    expect(encodeCancelGenesisBidIx(0).length).toBe(1 + 4);
    expect(
      buildCancelGenesisBidInstruction(
        {
          bidder: pk(),
          bidderUsdcAta: pk(),
          auctionPda: pk(),
          auctionAuthPda: pk(),
          bidReceiptPda: pk(),
          usdcVault: pk(),
        },
        0
      ).data.length
    ).toBe(5);

    expect(
      encodeFinalizeP1VrfCloseIx({
        sumTreeRoot: zeros32,
        rootTotalEscrowMicro: 100_000_000n,
        vrfCloseSlot: 200n,
        rootBidCount: 5,
        buckets: [
          { bucketIdx: 0, amountUsdcMicro: 40_000_000n },
          { bucketIdx: 3, amountUsdcMicro: 60_000_000n },
        ],
      }).length
    ).toBe(1 + 64 + 2 * 16);
    expect(
      buildFinalizeP1VrfCloseInstruction(
        { relayer: pk(), auctionPda: pk(), globalConfig: pk() },
        { sumTreeRoot: zeros32, rootTotalEscrowMicro: 0n, vrfCloseSlot: 1n, rootBidCount: 0, buckets: [] }
      ).data.length
    ).toBe(65);

    expect(
      encodeChallengeTeeSettlementIx({
        bidSeq: 0,
        claimedBucketIdx: 1,
        mode: 1,
        claimedEscrowMicro: 50_000_000n,
        leafIndex: 0,
        siblings: [
          { hash: zeros32, count: 1, sumUsdcMicro: 10_000_000n },
          { hash: zeros32, count: 2, sumUsdcMicro: 20_000_000n },
        ],
      }).length
    ).toBe(1 + 24 + 2 * 48);
    expect(
      buildChallengeTeeSettlementInstruction(
        {
          challenger: pk(),
          challengerUsdcAta: pk(),
          auctionPda: pk(),
          auctionAuthPda: pk(),
          bidReceiptPda: pk(),
          usdcVault: pk(),
        },
        { bidSeq: 0, claimedBucketIdx: 0, mode: 0, claimedEscrowMicro: 0n, leafIndex: 0 }
      ).data.length
    ).toBe(25);

    const b8D = encodeRevealAndClearGenesisBatchIx({
      finalizeEpoch: FinalizeEpoch.P1ToP2,
      items: [{ bidSeq: 0, maxPriceMicro: 2_000_000n, salt: zeros32 }],
    });
    expect(b8D.length).toBe(1 + 8 + 48);
    expect(b8D[0]).toBe(StructuredOpcode.RevealAndClearGenesisBatch);

    const b8DFew = buildDisposeUnrevealedSettledBatchInstruction(
      {
        caller: pk(),
        auctionPda: pk(),
        auctionAuthPda: pk(),
        usdcVault: pk(),
        bidAccountPairs: [{ bidReceiptPda: pk(), bidderUsdcAta: pk() }],
      },
      [{ bidSeq: 0, maxPriceMicro: 0n, salt: zeros32 }]
    );
    expect(b8DFew.data[0]).toBe(0x8d);
    expect(b8DFew.data[1 + 2]).toBe(FinalizeEpoch.DisposeUnrevealedSettled);
    expect(b8DFew.keys.length).toBe(7);

    expect(
      buildRevealAndClearGenesisBatchInstruction(
        { caller: pk(), auctionPda: pk(), auctionAuthPda: pk(), usdcVault: pk() },
        { finalizeEpoch: FinalizeEpoch.P2ToSettled, items: [] }
      ).data.length
    ).toBe(9);

    expect(encodeEarlySellGenesisAllocationIx({ bidSeq: 0, lotsToSell: 100n }).length).toBe(1 + 24);
    expect(
      buildEarlySellGenesisAllocationInstruction(
        {
          bidder: pk(),
          bidderUsdcAta: pk(),
          auctionPda: pk(),
          auctionAuthPda: pk(),
          bidReceiptPda: pk(),
          usdcVault: pk(),
        },
        { bidSeq: 0, lotsToSell: 50n, minUsdcOutMicro: 45_000_000n }
      ).data.length
    ).toBe(25);

    expect(encodeClaimVestedGenesisTokensIx(7).length).toBe(1 + 4);
    expect(
      buildClaimVestedGenesisTokensInstruction(
        {
          bidder: pk(),
          bidderTokenAta: pk(),
          auctionPda: pk(),
          auctionAuthPda: pk(),
          bidReceiptPda: pk(),
          tokenVault: pk(),
        },
        7
      ).data.length
    ).toBe(5);

    expect(encodeClaimTeeBondIx()).toEqual(Uint8Array.of(0x90));
    const b90Ix = buildClaimTeeBondInstruction({
      creator: pk(),
      creatorUsdcAta: pk(),
      auctionPda: pk(),
      auctionAuthPda: pk(),
      usdcVault: pk(),
    });
    expect(b90Ix.data.length).toBe(1);
    expect(b90Ix.data[0]).toBe(0x90);
    expect(b90Ix.keys.length).toBe(6);
  });

  test("DataView account decoders for all 11 accounts & exact FairGenesisAuction 0x1AC/0x1B8 offsets", () => {
    const pk = () => Keypair.generate().publicKey;
    const setDisc = (buf: Uint8Array, disc: bigint) => {
      new DataView(buf.buffer).setBigUint64(0, disc, true);
    };

    // 1. OptionSeriesState (1,024 B)
    const optBuf = new Uint8Array(OPTION_SERIES_SIZE);
    setDisc(optBuf, DISC_OPTION_SERIES);
    const optView = new DataView(optBuf.buffer);
    optView.setBigUint64(0x088, 123n, true);
    optView.setUint32(0x118, 6_500, true);
    optView.setUint8(0x121, OPTION_STATUS_ACTIVE);
    writeAlignedI128(optView, 0x128, 150n * ONE_Q64);
    writeAlignedI128(optView, 0x278, 155n * ONE_Q64);
    const optDec = decodeOptionSeriesState(optBuf);
    expect(optDec.seriesId).toBe(123n);
    expect(optDec.markIvBps).toBe(6_500);
    expect(optDec.status).toBe(OPTION_STATUS_ACTIVE);
    expect(optDec.spotRefQ64).toBe(150n * ONE_Q64);
    expect(optDec.settlementSpotQ64).toBe(155n * ONE_Q64);

    // 2. CollateralExt (128 B)
    const srcState = pk();
    const ceBuf = new Uint8Array(COLLATERAL_EXT_SIZE);
    setDisc(ceBuf, DISC_COLLATERAL_EXT);
    ceBuf.set(srcState.toBytes(), 0x48);
    const ceView = new DataView(ceBuf.buffer);
    ceView.setBigUint64(0x68, 2_500_000n, true);
    ceView.setBigUint64(0x70, 2_250_000n, true);
    ceView.setUint16(0x78, 1_000, true);
    ceView.setUint8(0x7a, CollateralSourceKind.StructuredSeriesSpl);
    const ceDec = decodeCollateralExt(ceBuf);
    expect(ceDec.sourceState).toBe(srcState.toBase58());
    expect(ceDec.pledgedAmount).toBe(2_500_000n);
    expect(ceDec.collateralValueMicro).toBe(2_250_000n);
    expect(ceDec.haircutBps).toBe(1_000);
    expect(ceDec.sourceKind).toBe(CollateralSourceKind.StructuredSeriesSpl);

    // 3. MarketRiskLedger (128 B)
    const mrlBuf = new Uint8Array(MARKET_RISK_LEDGER_SIZE);
    setDisc(mrlBuf, DISC_MARKET_RISK_LEDGER);
    const mrlView = new DataView(mrlBuf.buffer);
    mrlView.setBigUint64(0x08, 7n, true);
    mrlView.setBigUint64(0x68, 500_000_000n, true);
    mrlView.setUint8(0x79, 1);
    const mrlDec = decodeMarketRiskLedger(mrlBuf);
    expect(mrlDec.marketId).toBe(7n);
    expect(mrlDec.gradActiveBondMicro).toBe(500_000_000n);
    expect(mrlDec.inAnomalyCooldown).toBe(true);

    // 4. CorrelationClusterState (128 B)
    const ccBuf = new Uint8Array(CORRELATION_CLUSTER_SIZE);
    setDisc(ccBuf, DISC_CORRELATION_CLUSTER);
    const ccView = new DataView(ccBuf.buffer);
    ccView.setBigUint64(0x08, 2n, true);
    ccView.setUint16(0x52, 8_500, true);
    ccView.setUint16(0x54, 4, true);
    const ccDec = decodeCorrelationClusterState(ccBuf);
    expect(ccDec.clusterId).toBe(2n);
    expect(ccDec.endogenousGroupIvBps).toBe(8_500);
    expect(ccDec.activeMarketCount).toBe(4);

    // 5. TrancheVaultState (1,024 B)
    const tvBuf = new Uint8Array(TRANCHE_VAULT_SIZE);
    setDisc(tvBuf, DISC_TRANCHE_VAULT);
    const tvView = new DataView(tvBuf.buffer);
    tvView.setUint8(0x0ac, TrancheKind.MLp);
    tvView.setBigUint64(0x0b8, 10_000_000n, true); // totalShares lo
    tvView.setBigUint64(0x0c0, 1n, true); // totalShares hi
    tvView.setBigInt64(0x0e8, 50_000_000n, true); // realizedEquityMicro
    const tvDec = decodeTrancheVaultState(tvBuf);
    expect(tvDec.trancheKind).toBe(TrancheKind.MLp);
    expect(tvDec.totalShares).toBe((1n << 64n) + 10_000_000n);
    expect(tvDec.realizedEquityMicro).toBe(50_000_000n);

    // 6. WithdrawNoticeTicket (128 B)
    const wtBuf = new Uint8Array(WITHDRAW_TICKET_SIZE);
    setDisc(wtBuf, DISC_WITHDRAW_TICKET);
    const wtView = new DataView(wtBuf.buffer);
    wtView.setBigUint64(0x48, 3_000_000n, true);
    wtView.setBigUint64(0x58, 9n, true);
    wtView.setUint16(0x7c, 425, true);
    const wtDec = decodeWithdrawNoticeTicket(wtBuf);
    expect(wtDec.shares).toBe(3_000_000n);
    expect(wtDec.ticketId).toBe(9n);
    expect(wtDec.appliedHaircutBps).toBe(425);

    // 7. StructuredNoteSeries (512 B) + StructuredLegDesc (32 B)
    const snsBuf = new Uint8Array(STRUCTURED_NOTE_SERIES_SIZE);
    setDisc(snsBuf, DISC_STRUCTURED_NOTE_SERIES);
    const snsView = new DataView(snsBuf.buffer);
    snsView.setBigUint64(0x008, 77n, true);
    snsView.setBigUint64(0x090, 1_025_000n, true);
    snsView.setUint8(0x0f8, SERIES_STATUS_ACTIVE);
    snsView.setUint8(0x0fc, 1);
    const legBytes = encodeStructuredLegDesc({
      marketId: 4,
      legKind: LEG_KIND_PERP,
      flags: 1,
      baseSpreadBps: 15,
      advSelBps: 5,
      qtyPerShareE6: 2_000_000n,
      strikeMicro: 150_000_000n,
      tauDaysE4: 300_000,
      extHedgeFloorBps: 50,
      survivalWeightBps: 9_500,
    });
    expect(legBytes.length).toBe(STRUCTURED_LEG_DESC_SIZE);
    snsBuf.set(legBytes, 0x100);
    snsView.setBigUint64(0x1f8, 12_345n, true);
    const snsDec = decodeStructuredNoteSeries(snsBuf);
    expect(snsDec.seriesId).toBe(77n);
    expect(snsDec.navPerShareMicro).toBe(1_025_000n);
    expect(snsDec.status).toBe(SERIES_STATUS_ACTIVE);
    expect(decodeStructuredLegDesc(legBytes).qtyPerShareE6).toBe(2_000_000n);
    expect(snsDec.legs[0]!.marketId).toBe(4);
    expect(snsDec.accruedSpreadUsdcMicro).toBe(12_345n);

    // 8. NoteReceiptAccount (256 B)
    const nrcBuf = new Uint8Array(NOTE_RECEIPT_ACCOUNT_SIZE);
    setDisc(nrcBuf, DISC_NOTE_RECEIPT_ACCOUNT);
    const nrcView = new DataView(nrcBuf.buffer);
    nrcView.setBigUint64(0x58, 8_000_000n, true);
    nrcView.setUint8(0xb0, EXEC_SOURCE_MAKER_RFQ);
    const nrcDec = decodeNoteReceiptAccount(nrcBuf);
    expect(nrcDec.sharesActive).toBe(8_000_000n);
    expect(nrcDec.execSource).toBe(EXEC_SOURCE_MAKER_RFQ);

    // 9. OpAmmPoolState (512 B)
    const pamBuf = new Uint8Array(OP_AMM_POOL_STATE_SIZE);
    setDisc(pamBuf, DISC_OP_AMM_POOL_STATE);
    const pamView = new DataView(pamBuf.buffer);
    pamView.setUint16(0x048, 3, true);
    pamView.setBigUint64(0x0f0, 9_000_000_000n, true);
    pamView.setInt16(0x128, -2_500, true);
    const pamDec = decodeOpAmmPoolState(pamBuf);
    expect(pamDec.poolId).toBe(3);
    expect(pamDec.eMlpMicro).toBe(9_000_000_000n);
    expect(pamDec.rhoDeltaVegaBps).toBe(-2_500);

    // 10. FairGenesisAuction (8,192 B) — verify exact 0x1AC and 0x1B8 offsets
    const fgaBuf = new Uint8Array(FAIR_GENESIS_AUCTION_SIZE);
    setDisc(fgaBuf, DISC_FAIR_GENESIS_AUCTION);
    const fgaView = new DataView(fgaBuf.buffer);
    fgaView.setBigUint64(0x170, 5_000n, true); // p2_end_slot
    fgaView.setUint32(0x190, 30, true); // bid_count
    fgaView.setUint32(0x198, 22, true); // revealed_count
    fgaView.setUint8(0x1a4, GenesisPhase.P2Cca);
    fgaView.setUint32(0x1ac, 3, true); // cancelled_count @ +0x1AC
    fgaView.setBigUint64(0x1b0, 400_000n, true); // p1_cleared_lots @ +0x1B0
    fgaView.setBigUint64(0x1b8, 5_050n, true); // p2_reveal_end_slot @ +0x1B8
    fgaView.setBigUint64(0x880, 1_000_000n, true); // bucket_tick_prices_micro[0]
    const fgaDec = decodeFairGenesisAuction(fgaBuf);
    expect(fgaDec.cancelledCount).toBe(3);
    expect(fgaDec.p1ClearedLots).toBe(400_000n);
    expect(fgaDec.p2RevealEndSlot).toBe(5_050n);
    expect(fgaDec.effectiveP2RevealEndSlot).toBe(5_050n);
    expect(fgaDec.unrevealedCommittedCount).toBe(5);
    expect(fgaDec.bucketTickPricesMicro.length).toBe(GENESIS_NUM_BUCKETS);
    expect(fgaDec.bucketTickPricesMicro[0]).toBe(1_000_000n);

    // 11. GenesisBidReceipt (128 B)
    const gbrBuf = new Uint8Array(GENESIS_BID_RECEIPT_SIZE);
    setDisc(gbrBuf, DISC_GENESIS_BID_RECEIPT);
    const gbrView = new DataView(gbrBuf.buffer);
    gbrView.setBigUint64(0x50, 25_000_000n, true);
    gbrView.setUint32(0x78, 14, true);
    gbrView.setUint8(0x7d, BID_STATUS_COMMITTED);
    const gbrDec = decodeGenesisBidReceipt(gbrBuf);
    expect(gbrDec.escrowUsdcMicro).toBe(25_000_000n);
    expect(gbrDec.bidSeq).toBe(14);
    expect(gbrDec.status).toBe(BID_STATUS_COMMITTED);

    // GenesisVrfPayload (176 B)
    const vrfBuf = encodeGenesisVrfPayload({
      auctionPda: pk().toBytes(),
      vrfCloseSlot: 42_000n,
      sumTreeRoot: new Uint8Array(32).fill(7),
      histogramHash: new Uint8Array(32).fill(8),
      commitChainHash: new Uint8Array(32).fill(9),
      rootBidCount: 15n,
      rootTotalEscrowMicro: 250_000_000n,
      belowFloorEscrowMicro: 12_500_000n,
    });
    expect(vrfBuf.length).toBe(GENESIS_VRF_PAYLOAD_SIZE);
    expect(vrfBuf.length).toBe(176);
    const vrfDec = decodeGenesisVrfPayload(vrfBuf);
    expect(vrfDec.vrfCloseSlot).toBe(42_000n);
    expect(vrfDec.sumTreeRoot[0]).toBe(7);
    expect(vrfDec.histogramHash[0]).toBe(8);
    expect(vrfDec.commitChainHash[0]).toBe(9);
    expect(vrfDec.rootBidCount).toBe(15n);
    expect(vrfDec.rootTotalEscrowMicro).toBe(250_000_000n);
    expect(vrfDec.belowFloorEscrowMicro).toBe(12_500_000n);

    // MarginAccount bit 63 active collateral pledge decoder
    const mrgBuf = new Uint8Array(MARGIN_ACCOUNT_SIZE);
    setDisc(mrgBuf, DISC_MARGIN_ACCOUNT);
    const mrgView = new DataView(mrgBuf.buffer);
    mrgView.setBigUint64(0x068, MARGIN_ACTIVE_PLEDGE_BIT | 12_345_678n, true);
    const mrgDec = decodeMarginAccount(mrgBuf);
    expect(mrgDec.hasActiveCollateralExt).toBe(true);
    expect(mrgDec.collateralExtCachedValueMicro).toBe(12_345_678n);
  });

  test("StructuredRfqQuoteMsg (184 B) signing & Ed25519 0xFFFF precompile instruction", () => {
    const makerSk = new Uint8Array(32).fill(9);
    const makerPk = ed25519.getPublicKey(makerSk);
    const seriesPk = Keypair.generate().publicKey;
    const msg = buildStructuredRfqQuoteMsg({
      seriesPubkey: seriesPk,
      makerPubkey: makerPk,
      side: 0,
      shares: 10_000_000n,
      quoteSpreadMicro: 4_500n,
      expiryTsS: 1_900_000_000n,
      nonce: 42n,
    });
    expect(msg.length).toBe(STRUCTURED_RFQ_QUOTE_MSG_SIZE);
    const decodedMsg = decodeStructuredRfqQuoteMsg(msg);
    expect(new TextDecoder().decode(decodedMsg.domain)).toBe(RFQ_DOMAIN_PREFIX);
    expect(decodedMsg.quoteSpreadMicro).toBe(4_500n);
    expect(decodedMsg.nonce).toBe(42n);

    const signed = signStructuredRfqQuote(msg, makerSk);
    expect(ed25519.verify(signed.signature, msg, makerPk)).toBe(true);

    const verifyIx = buildRfqEd25519VerifyIx({
      makerPubkey: makerPk,
      signature: signed.signature,
      message: msg,
    });
    expect(verifyIx.programId.equals(ED25519_PROGRAM_ID)).toBe(true);
    expect(verifyIx.keys.length).toBe(0);
    const ixView = new DataView(verifyIx.data.buffer, verifyIx.data.byteOffset, verifyIx.data.byteLength);
    expect(verifyIx.data[0]).toBe(1);
    expect(ixView.getUint16(4, true)).toBe(SELF_INSTRUCTION_INDEX);
    expect(ixView.getUint16(8, true)).toBe(SELF_INSTRUCTION_INDEX);
    expect(ixView.getUint16(12, true)).toBe(STRUCTURED_RFQ_QUOTE_MSG_SIZE);
    expect(ixView.getUint16(14, true)).toBe(SELF_INSTRUCTION_INDEX);
    expect(verifyIx.data.length).toBe(16 + 32 + 64 + 184);
  });

  test("math.ts: Genesis commit hash, SumTree proofs, anti-flip skim, compareQuoteSpread, MtUVE & Q64.64 options", () => {
    const auctionPk = Keypair.generate().publicKey.toBytes();
    const bidderPk = Keypair.generate().publicKey.toBytes();
    const salt = new Uint8Array(32).fill(0xab);
    const c1 = computeGenesisBidCommitHash({
      auctionPubkey: auctionPk,
      bidder: bidderPk,
      bidSeq: 0,
      maxPriceMicro: 1_500_000n,
      escrowUsdcMicro: 100_000_000n,
      salt,
    });
    const c2 = computeGenesisBidCommitHash({
      auctionPubkey: auctionPk,
      bidder: bidderPk,
      bidSeq: 1,
      maxPriceMicro: 1_500_000n,
      escrowUsdcMicro: 100_000_000n,
      salt,
    });
    expect(c1.length).toBe(32);
    expect(Buffer.from(c1).equals(Buffer.from(c2))).toBe(false);

    const ticks = initBucketTickGrid(1_000_000n);
    expect(ticks.length).toBe(128);
    expect(ticks[0]).toBe(1_000_000n);
    expect(ticks[1]).toBe(1_025_000n);
    expect(findBucketIdx(ticks, 1_024_999n)).toBe(0);
    expect(findBucketIdx(ticks, 1_025_000n)).toBe(1);

    const leaves = [
      { bidSeq: 0, bucketIdx: 1, escrowUsdcMicro: 50_000_000n, bidCommit: c1 },
      { bidSeq: 1, bucketIdx: 2, escrowUsdcMicro: 75_000_000n, bidCommit: c2 },
      { bidSeq: 2, bucketIdx: 4, escrowUsdcMicro: 25_000_000n, bidCommit: salt },
    ];
    const tree = new SumTree(leaves);
    expect(tree.root.count).toBe(3);
    expect(tree.root.sumUsdcMicro).toBe(150_000_000n);

    for (let i = 0; i < leaves.length; i += 1) {
      const proof = tree.getProof(i);
      expect(
        verifySumTreeInclusion({
          rootHash: tree.root.hash,
          rootCount: tree.root.count,
          rootSumUsdcMicro: tree.root.sumUsdcMicro,
          leaf: leaves[i]!,
          leafIndex: i,
          siblings: proof,
        })
      ).toBe(true);
    }
    expect(
      verifySumTreeInclusion({
        rootHash: tree.root.hash,
        rootCount: tree.root.count,
        rootSumUsdcMicro: tree.root.sumUsdcMicro,
        leaf: { ...leaves[0]!, escrowUsdcMicro: 50_000_001n },
        leafIndex: 0,
        siblings: tree.getProof(0),
      })
    ).toBe(false);

    // Progressive profit-only anti-flip skim: 0% <= 1.0x, 20% on (1.0x..1.5x], 65% above 1.5x
    expect(computeProfitOnlySkimMicro(90_000_000n, 100_000_000n)).toBe(0n);
    expect(computeProfitOnlySkimMicro(100_000_000n, 100_000_000n)).toBe(0n);
    expect(computeProfitOnlySkimMicro(150_000_000n, 100_000_000n)).toBe(10_000_000n);
    expect(computeProfitOnlySkimMicro(250_000_000n, 100_000_000n)).toBe(75_000_000n);

    const winRfq = compareQuoteSpread(4_000n, 7_500n);
    expect(winRfq.execSource).toBe(EXEC_SOURCE_MAKER_RFQ);
    expect(winRfq.rfqSavedMicro).toBe(3_500n);
    const winAmm = compareQuoteSpread(8_000n, 7_500n);
    expect(winAmm.execSource).toBe(EXEC_SOURCE_OP_AMM);
    expect(winAmm.rfqSavedMicro).toBe(0n);

    // Q64.64 SVI + BS + Barrier DI Put + Payoff Curve
    const svi = {
      a: ONE_Q64 / 20n,
      b: ONE_Q64 / 10n,
      rho: -(ONE_Q64 / 4n),
      m: 0n,
      sigma: ONE_Q64 / 10n,
    };
    expect(sviTotalVarianceQ64(0n, svi)).toBeGreaterThan(ONE_Q64 / 20n);
    const greeks = evalBsSviDimlessQ64({
      kOverSQ64: ONE_Q64,
      tauQ64: ONE_Q64 / 12n,
      rQ64: ONE_Q64 / 20n,
      qQ64: 0n,
      svi,
    });
    expect(greeks).not.toBeNull();
    expect(greeks!.callPctS).toBeGreaterThan(0n);
    expect(greeks!.digitalCall + greeks!.digitalPut).toBeGreaterThan(0n);

    const diPut = evalBarrierDiPutDimlessQ64({
      kOverSQ64: ONE_Q64,
      hOverSQ64: (ONE_Q64 * 75n) / 100n,
      tauQ64: ONE_Q64 / 4n,
      rQ64: ONE_Q64 / 20n,
      qQ64: 0n,
      sigmaQ64: (ONE_Q64 * 60n) / 100n,
      dtObsQ64: ONE_Q64 / 365n,
    });
    expect(diPut).not.toBeNull();
    expect(diPut!.pricePctSQ64).toBeGreaterThan(0n);

    const curve = previewStructuredPayoffCurve({
      templateKind: NoteTemplateKind.SolAutocallable,
      spotGridMicro: [90_000_000n, 130_000_000n, 160_000_000n],
      strikePriceMicro: 150_000_000n,
      barrierKiMicro: 100_000_000n,
      couponBps: 500,
      obsCount: 3,
    });
    expect(curve[0]!.payoutPerShareMicro).toBe(600_000n);
    expect(curve[1]!.payoutPerShareMicro).toBe(1_050_000n);
    expect(curve[2]!.payoutPerShareMicro).toBe(1_150_000n);

    // Stage 2 MtUVE quadratic queue/util haircut & epoch halving
    const mt = previewTrancheWithdrawMtUVE({
      vault: {
        realizedEquityMicro: 1_000_000_000n,
        pendingLossReserveMicro: 0n,
        lockedExposureMicro: 850_000_000n,
        totalShares: 1_000_000_000n,
        queuedSharesTotal: 500_000_000n,
        baseExitFeeBps: 50,
        utilKinkBps: 7_000,
        maxUtilHaircutBps: 2_500,
        queueKinkBps: 1_500,
        maxQueueHaircutBps: 2_000,
        ivCatalystAddonBps: 1_000,
        stressAddonBps: 1_000,
        endogenousGroupIvBps: 8_500,
        inStressMode: true,
        maxEpochOutflowBps: 2_000,
      },
      shares: 100_000_000n,
    });
    expect(mt.effectiveEpochCapBps).toBe(1_000);
    expect(mt.utilPenaltyBps).toBe(625);
    expect(mt.queuePenaltyBps).toBeGreaterThan(300);
    expect(mt.haircutBps).toBeGreaterThan(2_000);
    expect(mt.netPayoutMicro).toBeLessThan(mt.grossAssetsMicro);
  });

  test("client.ts: resolveCollateralExtAccounts & auto-append in 0x20 / 0x42 withdrawals", async () => {
    const owner = Keypair.generate();
    const liquidator = Keypair.generate();
    const marginPk = deriveMarginAccountPda(owner.publicKey, 0).address;
    const collExtPk = deriveCollateralExtPda(marginPk).address;
    const sourceStatePk = deriveTrancheVaultPda(TrancheKind.MLp).address;

    const mrgBuf = new Uint8Array(MARGIN_ACCOUNT_SIZE);
    const mrgView = new DataView(mrgBuf.buffer);
    mrgView.setBigUint64(0x000, DISC_MARGIN_ACCOUNT, true);
    mrgBuf.set(owner.publicKey.toBytes(), 0x008);
    mrgView.setBigUint64(0x068, MARGIN_ACTIVE_PLEDGE_BIT | 5_000_000n, true);

    const ceBuf = new Uint8Array(COLLATERAL_EXT_SIZE);
    const ceView = new DataView(ceBuf.buffer);
    ceView.setBigUint64(0x00, DISC_COLLATERAL_EXT, true);
    ceBuf.set(marginPk.toBytes(), 0x08);
    ceBuf.set(sourceStatePk.toBytes(), 0x48);
    ceView.setBigUint64(0x68, 5_000_000n, true);

    const accounts = new Map<string, Uint8Array>([
      [marginPk.toBase58(), mrgBuf],
      [collExtPk.toBase58(), ceBuf],
    ]);

    const mockConn = {
      getAccountInfo: async (pk: PublicKey) => {
        const data = accounts.get(pk.toBase58());
        return data ? { data } : null;
      },
    } as any;

    const client = new MeridianClient({ mode: "rpc", connection: mockConn });
    const resolved = await client.resolveCollateralExtAccounts(marginPk);
    expect(resolved.length).toBe(2);
    expect(resolved[0]!.equals(collExtPk)).toBe(true);
    expect(resolved[1]!.equals(sourceStatePk)).toBe(true);

    // Capture constructed instructions instead of sending to network
    const capturedIxs: any[] = [];
    (client as any).sendInstruction = async (ix: any) => {
      capturedIxs.push(ix);
      return { ok: true, signature: "mock-sig" };
    };

    const userAta = Keypair.generate().publicKey;
    const vaultAta = Keypair.generate().publicKey;
    await client.depositOrWithdrawMargin({
      owner: owner.publicKey,
      isDeposit: false,
      assetId: 0,
      amount: 1_000_000n,
      userTokenAccount: userAta,
      vaultTokenAccount: vaultAta,
    });
    const withdrawIx = capturedIxs[0];
    const withdrawTail = withdrawIx.keys.slice(-2);
    expect(withdrawTail[0].pubkey.equals(collExtPk)).toBe(true);
    expect(withdrawTail[0].isWritable).toBe(true);
    expect(withdrawTail[1].pubkey.equals(sourceStatePk)).toBe(true);
    expect(withdrawTail[1].isWritable).toBe(false);

    await client.liquidatePartialSpan({
      liquidator: liquidator.publicKey,
      liquidateeMargin: marginPk,
      marketId: 0,
      targetGroup: 0,
      maxLots: 10n,
    });
    const liqIx = capturedIxs[1];
    const liqTail = liqIx.keys.slice(-2);
    expect(liqTail[0].pubkey.equals(collExtPk)).toBe(true);
    expect(liqTail[0].isWritable).toBe(true);
    expect(liqTail[1].pubkey.equals(sourceStatePk)).toBe(true);
    expect(liqTail[1].isWritable).toBe(false);
  });

  test("error tables cover all 6031..=6047 & 7000..=7035 and decodeProgramError works", () => {
    for (let c = 6031; c <= 6047; c += 1) {
      expect(MERIDIAN_ERRORS[c]).toBeDefined();
      expect(decodeMeridianError(c).code).toBe(c);
      const p = decodeProgramError(c);
      expect(p.program).toBe("meridian-clearing");
      expect(decodeMeridianErrorMessage(`custom program error: 0x${c.toString(16)}`)).toContain(
        String(c)
      );
    }
    for (let c = 7000; c <= 7035; c += 1) {
      expect(STRUCTURED_ERRORS[c]).toBeDefined();
      const p = decodeProgramError(c);
      expect(p.program).toBe("meridian-structured");
      expect(p.code).toBe(c);
      expect(decodeMeridianErrorMessage(`Custom(${c})`)).toContain(`Structured Error ${c}`);
    }
  });

  test("resolveCollateralExtAccounts uses gateway GET /api/accounts/:pubkey, handles 404 cleanly, and surfaces errors", async () => {
    const owner = Keypair.generate().publicKey;
    const marginPk = deriveMarginAccountPda(owner, 0).address;
    const collExtPk = deriveCollateralExtPda(marginPk).address;
    const sourceStatePk = Keypair.generate().publicKey;
    const marginPkMissing = deriveMarginAccountPda(Keypair.generate().publicKey, 0).address;
    const collExtMissing = deriveCollateralExtPda(marginPkMissing).address;
    const marginPkErr = deriveMarginAccountPda(Keypair.generate().publicKey, 0).address;

    const mrgBuf = new Uint8Array(MARGIN_ACCOUNT_SIZE);
    new DataView(mrgBuf.buffer).setBigUint64(0x000, DISC_MARGIN_ACCOUNT, true);
    mrgBuf.set(owner.toBytes(), 0x008);
    new DataView(mrgBuf.buffer).setBigUint64(0x068, MARGIN_ACTIVE_PLEDGE_BIT | 5_000_000n, true);
    const mrgB64 = Buffer.from(mrgBuf).toString("base64");

    const ceBuf = new Uint8Array(COLLATERAL_EXT_SIZE);
    new DataView(ceBuf.buffer).setBigUint64(0, DISC_COLLATERAL_EXT, true);
    ceBuf.set(sourceStatePk.toBytes(), 0x48);
    new DataView(ceBuf.buffer).setBigUint64(0x68, 1_500_000n, true);

    const seenUrls: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      seenUrls.push(url);
      if (url.includes("/api/margin/")) {
        return new Response(JSON.stringify({ rawMarginBase64: mrgB64 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith(`/api/accounts/${collExtPk.toBase58()}`)) {
        return new Response(
          JSON.stringify({
            pubkey: collExtPk.toBase58(),
            len: ceBuf.byteLength,
            base64: Buffer.from(ceBuf).toString("base64"),
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.endsWith(`/api/accounts/${collExtMissing.toBase58()}`)) {
        return new Response(JSON.stringify({ error: "Account not found" }), { status: 404 });
      }
      return new Response("Gateway Down", { status: 503 });
    }) as unknown as typeof fetch;

    const client = new MeridianClient({
      mode: "gateway",
      gatewayUrl: "http://127.0.0.1:4999",
      fetchFn: mockFetch,
    });

    const found = await client.resolveCollateralExtAccounts(marginPk);
    expect(found.length).toBe(2);
    expect(found[0]!.equals(collExtPk)).toBe(true);
    expect(found[1]!.equals(sourceStatePk)).toBe(true);
    expect(seenUrls.some((u) => u.includes("/api/collateral-ext/"))).toBe(false);

    const missing = await client.resolveCollateralExtAccounts(marginPkMissing);
    expect(missing).toEqual([]);

    await expect(client.resolveCollateralExtAccounts(marginPkErr)).rejects.toThrow("503");
  });

  test("[R4 SDK Parity] verifies all 11 Rust wire, codec, constant, & account-index fixes", () => {
    const pk = () => Keypair.generate().publicKey;

    // 1. Constants: GENESIS_VRF_PAYLOAD_SIZE=176, FinalizeEpoch.RevealOnly=4, LEG_FLAG bits 5..7
    expect(GENESIS_VRF_PAYLOAD_SIZE).toBe(176);
    expect(FinalizeEpoch.RevealOnly).toBe(4);
    expect(LEG_FLAG_IS_KNOCK_OUT).toBe(1 << 5);
    expect(LEG_FLAG_IS_DCR_CREDIT).toBe(1 << 6);
    expect(LEG_FLAG_IS_EQUATION_OR_FUND_SWAP).toBe(1 << 7);

    // 2. encodeGenesisVrfPayload / decodeGenesisVrfPayload (176 B exact byte layout)
    const auctionPda = new Uint8Array(pk().toBytes());
    const sumTreeRoot = new Uint8Array(32).fill(0x11);
    const histogramHash = new Uint8Array(32).fill(0x22);
    const commitChainHash = new Uint8Array(32).fill(0x33);
    const vrf = encodeGenesisVrfPayload({
      auctionPda,
      vrfCloseSlot: 987_654n,
      sumTreeRoot,
      histogramHash,
      commitChainHash,
      rootBidCount: 42n,
      rootTotalEscrowMicro: 500_000_000n,
      belowFloorEscrowMicro: 25_000_000n,
    });
    expect(vrf.length).toBe(176);
    const vrfView = new DataView(vrf.buffer, vrf.byteOffset, vrf.byteLength);
    expect(new TextDecoder().decode(vrf.slice(0, 16))).toBe(GENESIS_VRF_DOMAIN_PREFIX);
    expect(vrf.slice(16, 48)).toEqual(auctionPda);
    expect(vrfView.getBigUint64(48, true)).toBe(987_654n);
    expect(vrf.slice(56, 88)).toEqual(sumTreeRoot);
    expect(vrf.slice(88, 120)).toEqual(histogramHash);
    expect(vrf.slice(120, 152)).toEqual(commitChainHash);
    expect(vrfView.getBigUint64(152, true)).toBe(42n);
    expect(vrfView.getBigUint64(160, true)).toBe(500_000_000n);
    expect(vrfView.getBigUint64(168, true)).toBe(25_000_000n);
    const vrfDec = decodeGenesisVrfPayload(vrf);
    expect(vrfDec.auctionPda).toEqual(auctionPda);
    expect(vrfDec.vrfCloseSlot).toBe(987_654n);
    expect(vrfDec.sumTreeRoot).toEqual(sumTreeRoot);
    expect(vrfDec.histogramHash).toEqual(histogramHash);
    expect(vrfDec.commitChainHash).toEqual(commitChainHash);
    expect(vrfDec.rootBidCount).toBe(42n);
    expect(vrfDec.rootTotalEscrowMicro).toBe(500_000_000n);
    expect(vrfDec.belowFloorEscrowMicro).toBe(25_000_000n);

    // 3. decodeFairGenesisAuction: all 13 header fields at 0x1C0..=0x1FB
    const fgaBuf = new Uint8Array(FAIR_GENESIS_AUCTION_SIZE);
    const fgaView = new DataView(fgaBuf.buffer);
    fgaView.setBigUint64(0x000, DISC_FAIR_GENESIS_AUCTION, true);
    fgaView.setBigUint64(0x1c0, 200_000n, true); // pol_reserve_lots
    fgaView.setBigUint64(0x1c8, 1_200n, true); // vest_slots
    fgaView.setBigUint64(0x1d0, 88_000_000n, true); // treasury_usdc_micro
    fgaView.setBigUint64(0x1d8, 1_250_000n, true); // p2_clearing_price_micro
    fgaView.setBigUint64(0x1e0, 50_000_000n, true); // settlement_bookbuild_shares
    fgaView.setUint16(0x1e8, 10_000, true); // p1_strict_fill_bps
    fgaView.setUint16(0x1ea, 4_250, true); // p1_marginal_fill_bps
    fgaView.setUint16(0x1ec, 9_500, true); // p2_strict_fill_bps
    fgaView.setUint16(0x1ee, 3_125, true); // p2_marginal_fill_bps
    fgaView.setUint16(0x1f0, 6_400, true); // settlement_derived_bps
    fgaView.setUint8(0x1f2, 1); // p2_clearing_locked
    fgaView.setUint32(0x1f4, 77, true); // p1_end_bid_seq
    fgaView.setUint32(0x1f8, 19, true); // p2_revealed_pending_settle
    const fgaDec = decodeFairGenesisAuction(fgaBuf);
    expect(fgaDec.polReserveLots).toBe(200_000n);
    expect(fgaDec.vestSlots).toBe(1_200n);
    expect(fgaDec.treasuryUsdcMicro).toBe(88_000_000n);
    expect(fgaDec.p2ClearingPriceMicro).toBe(1_250_000n);
    expect(fgaDec.settlementBookbuildShares).toBe(50_000_000n);
    expect(fgaDec.p1StrictFillBps).toBe(10_000);
    expect(fgaDec.p1MarginalFillBps).toBe(4_250);
    expect(fgaDec.p2StrictFillBps).toBe(9_500);
    expect(fgaDec.p2MarginalFillBps).toBe(3_125);
    expect(fgaDec.settlementDerivedBps).toBe(6_400);
    expect(fgaDec.p2ClearingLocked).toBe(true);
    expect(fgaDec.p1EndBidSeq).toBe(77);
    expect(fgaDec.p2RevealedPendingSettle).toBe(19);

    // 4. 0x80 buildInitOpAmmPoolInstruction: [4] globalConfig (read-only)
    const gc80 = pk();
    const ix80 = buildInitOpAmmPoolInstruction(
      { admin: pk(), opAmmPool: pk(), mlpVault: pk(), globalConfig: gc80 },
      {
        poolId: 1,
        riskGroupId: 0,
        minDigitalCliffTauMin: 30,
        eMlpMicro: 1_000_000_000n,
        sviAQ64: 0n,
        sviBQ64: 0n,
        sviRhoQ64: 0n,
        sviMQ64: 0n,
        sviSigmaQ64: 0n,
        rfRateQ64: 0n,
        qYieldQ64: 0n,
      }
    );
    expect(ix80.keys.length).toBe(5);
    expect(ix80.keys[4]!.pubkey.equals(gc80)).toBe(true);
    expect(ix80.keys[4]!.isSigner).toBe(false);
    expect(ix80.keys[4]!.isWritable).toBe(false);

    // 5. 0x81 encodeCreateStructuredSeriesIx: legs: [] & omitted legs allowed (0 = canonical template), > 6 throws
    const base81 = {
      seriesId: 9n,
      templateKind: NoteTemplateKind.SharkFin,
      seriesType: SERIES_TYPE_FIXED,
      riskGroupId: 0,
      obsCount: 1,
      expiryTsS: 1_800_000_000n,
      cliffVestS: 0n,
      strikePriceMicro: 150_000_000n,
      barrierKiMicro: 195_000_000n,
      couponBps: 400,
      pythLazerFeedId: 6,
      seedUsdcMicro: 10_000_000n,
    };
    const ix81Empty = encodeCreateStructuredSeriesIx({ ...base81, legs: [] });
    expect(ix81Empty.length).toBe(1 + 64);
    expect(ix81Empty[1 + 0x0a]).toBe(0);
    const ix81Omitted = encodeCreateStructuredSeriesIx(base81);
    expect(ix81Omitted).toEqual(ix81Empty);
    const dummyLeg = {
      marketId: 0,
      legKind: LEG_KIND_PERP,
      flags: 0,
      baseSpreadBps: 5,
      advSelBps: 5,
      qtyPerShareE6: 1_000_000n,
      strikeMicro: 150_000_000n,
      tauDaysE4: 300_000,
      extHedgeFloorBps: 0,
      survivalWeightBps: 10_000,
    };
    expect(() =>
      encodeCreateStructuredSeriesIx({ ...base81, legs: Array(7).fill(dummyLeg) })
    ).toThrow();

    // 6. 0x83 buildObserveAutocallOrBreakerInstruction: carry-funding & vault-only paths
    const seriesUsdcVault = pk();
    const payerAta = pk();
    const ix83UnwindAndPayer = buildObserveAutocallOrBreakerInstruction(
      {
        crank: pk(),
        seriesPda: pk(),
        seriesAuthPda: pk(),
        globalConfig: pk(),
        unwindAccounts: {
          seriesMarginPda: pk(),
          seriesUsdcVault,
          insuranceVault: pk(),
        },
        payerAta,
      },
      { action: 1, fundingAprBps: 1_200n }
    );
    expect(ix83UnwindAndPayer.keys.length).toBe(10);
    expect(ix83UnwindAndPayer.keys[5]!.pubkey.equals(seriesUsdcVault)).toBe(true);
    expect(ix83UnwindAndPayer.keys[5]!.isWritable).toBe(true);
    expect(ix83UnwindAndPayer.keys[7]!.pubkey.equals(PROGRAM_ID)).toBe(true);
    expect(ix83UnwindAndPayer.keys[8]!.pubkey.equals(SPL_TOKEN_PROGRAM_ID)).toBe(true);
    expect(ix83UnwindAndPayer.keys[9]!.pubkey.equals(payerAta)).toBe(true);
    expect(ix83UnwindAndPayer.keys[9]!.isWritable).toBe(true);

    const ix83CarryDirect = buildObserveAutocallOrBreakerInstruction(
      {
        crank: pk(),
        seriesPda: pk(),
        seriesAuthPda: pk(),
        globalConfig: pk(),
        seriesUsdcVault,
        payerAta,
      },
      { action: 1, fundingAprBps: 1_200n }
    );
    expect(ix83CarryDirect.keys.length).toBe(7);
    expect(ix83CarryDirect.keys[4]!.pubkey.equals(seriesUsdcVault)).toBe(true);
    expect(ix83CarryDirect.keys[4]!.isWritable).toBe(true);
    expect(ix83CarryDirect.keys[5]!.pubkey.equals(payerAta)).toBe(true);
    expect(ix83CarryDirect.keys[5]!.isWritable).toBe(true);
    expect(ix83CarryDirect.keys[6]!.pubkey.equals(SPL_TOKEN_PROGRAM_ID)).toBe(true);
    expect(ix83CarryDirect.keys[6]!.isWritable).toBe(false);

    const ix83VaultOnly = buildObserveAutocallOrBreakerInstruction(
      {
        crank: pk(),
        seriesPda: pk(),
        seriesAuthPda: pk(),
        globalConfig: pk(),
        seriesUsdcVault,
      },
      { action: 1, fundingAprBps: 500n }
    );
    expect(ix83VaultOnly.keys.length).toBe(5);
    expect(ix83VaultOnly.keys[4]!.pubkey.equals(seriesUsdcVault)).toBe(true);
    expect(ix83VaultOnly.keys[4]!.isWritable).toBe(true);

    // 7. 0x85 buildRedeemStructuredNoteInstruction: optional [13] lazerStorage(ro), [14] sysvarInstructions(ro)
    const lazerStorage = pk();
    const ix85Lazer = buildRedeemStructuredNoteInstruction(
      {
        user: pk(),
        userUsdcAta: pk(),
        userReceiptAta: pk(),
        noteReceiptPda: pk(),
        seriesPda: pk(),
        seriesAuthPda: pk(),
        receiptMint: pk(),
        seriesUsdcVault: pk(),
        seriesMarginPda: pk(),
        globalConfig: pk(),
        insuranceVault: pk(),
        lazerStorage,
      },
      { shares: 1_000_000n, instantExit: 1, lazerEd25519Ix: 0 }
    );
    expect(ix85Lazer.keys.length).toBe(15);
    expect(ix85Lazer.keys[13]!.pubkey.equals(lazerStorage)).toBe(true);
    expect(ix85Lazer.keys[13]!.isWritable).toBe(false);
    expect(ix85Lazer.keys[14]!.pubkey.equals(SYSVAR_INSTRUCTIONS_ID)).toBe(true);
    expect(ix85Lazer.keys[14]!.isWritable).toBe(false);

    // 8. 0x88 buildInitFairGenesisAuctionInstruction: [11] globalConfig(ro)
    const gc88 = pk();
    const ix88 = buildInitFairGenesisAuctionInstruction(
      {
        creator: pk(),
        auctionPda: pk(),
        auctionAuthPda: pk(),
        usdcVault: pk(),
        tokenVault: pk(),
        creatorTokenAta: pk(),
        creatorUsdcAta: pk(),
        launchMint: pk(),
        usdcMint: pk(),
        globalConfig: gc88,
      },
      {
        auctionId: 88n,
        targetKind: 0,
        totalSupplyLots: 1_000_000n,
        anchorFloorPriceMicro: 1_000_000n,
        organicQuorumMicro: 100_000_000n,
        maxBidUsdcMicro: 10_000_000_000n,
        minSlotDelay: 10n,
        vestSlots: 100n,
        teeBondMicro: 500_000_000n,
        targetMintOrMarket: pk(),
      }
    );
    expect(ix88.keys.length).toBe(12);
    expect(ix88.keys[11]!.pubkey.equals(gc88)).toBe(true);
    expect(ix88.keys[11]!.isSigner).toBe(false);
    expect(ix88.keys[11]!.isWritable).toBe(false);

    // 9. 0x8B encodeFinalizeP1VrfCloseIx: belowFloorEscrowMicro at 1 + 0x38
    const ix8B = encodeFinalizeP1VrfCloseIx({
      sumTreeRoot,
      rootTotalEscrowMicro: 120_000_000n,
      vrfCloseSlot: 555n,
      rootBidCount: 6,
      ed25519Ix: 0,
      belowFloorEscrowMicro: 20_000_000n,
      buckets: [{ bucketIdx: 2, amountUsdcMicro: 100_000_000n }],
    });
    expect(ix8B.length).toBe(1 + 64 + 16);
    const ix8BView = new DataView(ix8B.buffer, ix8B.byteOffset, ix8B.byteLength);
    expect(ix8BView.getBigUint64(1 + 0x38, true)).toBe(20_000_000n);

    // 10. 0x8C encodeChallengeTeeSettlementIx: modes 1, 2, 3 + claimedLeafCount @ 1+0x07 + trailing bytes
    const sib0 = { hash: new Uint8Array(32).fill(0xaa), count: 1, sumUsdcMicro: 10_000_000n };
    const commit32 = new Uint8Array(32).fill(0xbb);
    const bidder32 = new Uint8Array(32).fill(0xcc);
    const salt32 = new Uint8Array(32).fill(0xdd);
    const rawLeaf32 = new Uint8Array(32).fill(0xee);

    const ix8CMode1 = encodeChallengeTeeSettlementIx({
      bidSeq: 3,
      claimedBucketIdx: 4,
      mode: 1,
      claimedLeafCount: 1,
      claimedEscrowMicro: 50_000_000n,
      leafIndex: 3,
      siblings: [sib0],
      claimedCommit32: commit32,
      claimedBidder32: bidder32,
      claimedBidSeq: 99,
    });
    expect(ix8CMode1.length).toBe(1 + 24 + 48 + 68);
    expect(ix8CMode1[1 + 0x06]).toBe(1);
    expect(ix8CMode1[1 + 0x07]).toBe(1);
    const sibsEnd1 = 1 + 24 + 48;
    expect(ix8CMode1.slice(sibsEnd1, sibsEnd1 + 32)).toEqual(commit32);
    expect(ix8CMode1.slice(sibsEnd1 + 32, sibsEnd1 + 64)).toEqual(bidder32);
    expect(new DataView(ix8CMode1.buffer).getUint32(sibsEnd1 + 64, true)).toBe(99);

    const ix8CMode2 = encodeChallengeTeeSettlementIx({
      bidSeq: 5,
      claimedBucketIdx: 2,
      mode: 2,
      claimedEscrowMicro: 30_000_000n,
      leafIndex: 5,
      siblings: [sib0],
      misbucketReveal: { maxPriceMicro: 2_500_000n, salt: salt32 },
      rawLeafHash32: rawLeaf32,
    });
    expect(ix8CMode2.length).toBe(1 + 24 + 48 + 40 + 32);
    expect(ix8CMode2[1 + 0x06]).toBe(2);
    expect(ix8CMode2[1 + 0x07]).toBe(1); // default 1 for mode 2
    expect(new DataView(ix8CMode2.buffer).getBigUint64(sibsEnd1, true)).toBe(2_500_000n);
    expect(ix8CMode2.slice(sibsEnd1 + 8, sibsEnd1 + 40)).toEqual(salt32);
    expect(ix8CMode2.slice(sibsEnd1 + 40, sibsEnd1 + 72)).toEqual(rawLeaf32);

    const ix8CMode3 = encodeChallengeTeeSettlementIx({
      bidSeq: 8,
      claimedBucketIdx: 0,
      mode: 3,
      claimedLeafCount: 1,
      claimedEscrowMicro: 15_000_000n,
      leafIndex: 8,
      siblings: [sib0],
      rawLeafHash32: rawLeaf32,
    });
    expect(ix8CMode3.length).toBe(1 + 24 + 48 + 32);
    expect(ix8CMode3[1 + 0x06]).toBe(3);
    expect(ix8CMode3[1 + 0x07]).toBe(1);
    expect(ix8CMode3.slice(sibsEnd1, sibsEnd1 + 32)).toEqual(rawLeaf32);

    // 11a. 0x8E encodeEarlySellGenesisAllocationIx: 25 B with minUsdcOutMicro at 1 + 0x10
    const ix8E = encodeEarlySellGenesisAllocationIx({
      bidSeq: 4,
      lotsToSell: 500n,
      minUsdcOutMicro: 123_456_789n,
    });
    expect(ix8E.length).toBe(25);
    const ix8EView = new DataView(ix8E.buffer, ix8E.byteOffset, ix8E.byteLength);
    expect(ix8EView.getUint32(1 + 0x00, true)).toBe(4);
    expect(ix8EView.getBigUint64(1 + 0x08, true)).toBe(500n);
    expect(ix8EView.getBigUint64(1 + 0x10, true)).toBe(123_456_789n);

    // 11b. 0x90 buildClaimTeeBondInstruction: tokenReclaimAccounts & protocolTreasuryAccounts
    const tokVault = pk();
    const creatorTokAta = pk();
    const gc90 = pk();
    const insVault90 = pk();
    const ix90Both = buildClaimTeeBondInstruction({
      creator: pk(),
      creatorUsdcAta: pk(),
      auctionPda: pk(),
      auctionAuthPda: pk(),
      usdcVault: pk(),
      tokenReclaimAccounts: { tokenVault: tokVault, creatorTokenAta: creatorTokAta },
      protocolTreasuryAccounts: { globalConfig: gc90, insuranceVault: insVault90 },
    });
    expect(ix90Both.keys.length).toBe(10);
    expect(ix90Both.keys[6]!.pubkey.equals(tokVault)).toBe(true);
    expect(ix90Both.keys[6]!.isWritable).toBe(true);
    expect(ix90Both.keys[7]!.pubkey.equals(creatorTokAta)).toBe(true);
    expect(ix90Both.keys[7]!.isWritable).toBe(true);
    expect(ix90Both.keys[8]!.pubkey.equals(gc90)).toBe(true);
    expect(ix90Both.keys[8]!.isWritable).toBe(false);
    expect(ix90Both.keys[9]!.pubkey.equals(insVault90)).toBe(true);
    expect(ix90Both.keys[9]!.isWritable).toBe(true);

    const ix90ProtoOnly = buildClaimTeeBondInstruction({
      creator: pk(),
      creatorUsdcAta: pk(),
      auctionPda: pk(),
      auctionAuthPda: pk(),
      usdcVault: pk(),
      protocolTreasuryAccounts: { globalConfig: gc90, insuranceVault: insVault90 },
    });
    expect(ix90ProtoOnly.keys.length).toBe(8);
    expect(ix90ProtoOnly.keys[6]!.pubkey.equals(gc90)).toBe(true);
    expect(ix90ProtoOnly.keys[6]!.isWritable).toBe(false);
    expect(ix90ProtoOnly.keys[7]!.pubkey.equals(insVault90)).toBe(true);
    expect(ix90ProtoOnly.keys[7]!.isWritable).toBe(true);
  });
});
