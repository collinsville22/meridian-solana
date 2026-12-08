import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Keypair } from "../src/solana_lite";
import {
  BAM_ACE_MAX_MAKER_REBATE_BOOST_BPS,
  BAM_FLAG_ENABLED,
  BAM_FLAG_PRIORITY_REBATE,
  BAM_FLAG_REQUIRE_TIP_FLOOR,
  CLUSTER_FLAG_ANOMALY_HALT,
  CLUSTER_FLAG_FROZEN,
  CORRELATION_CLUSTER_SIZE,
  DISC_CORRELATION_CLUSTER,
  DISC_FAIR_GENESIS_AUCTION,
  DISC_GLOBAL_CONFIG,
  DISC_GOVERNANCE_TIMELOCK,
  DISC_MARKET_RISK_LEDGER,
  DISC_NOTE_RECEIPT_ACCOUNT,
  DISC_OP_AMM_POOL_STATE,
  DISC_SERIES_POOL_BINDING,
  DISC_STRUCTURED_NOTE_SERIES,
  DISC_TRANCHE_VAULT,
  DISC_WITHDRAW_TICKET,
  FAIR_GENESIS_AUCTION_SIZE,
  FLOAT_SCALE_CAP_CENT_USD,
  FLOAT_SCALE_CAP_DOLLAR_USD,
  GENESIS_PHASE_NAMES,
  GENESIS_TARGET_KIND_NAMES,
  GENESIS_TARGET_PERP,
  GENESIS_TARGET_PREDICTION,
  GENESIS_TARGET_SPOT,
  GENESIS_TARGET_STRUCTURED_NOTE,
  GENESIS_VRF_DOMAIN_PREFIX,
  GENESIS_VRF_PAYLOAD_SIZE,
  GLOBAL_CONFIG_SIZE,
  GLOBAL_FLAG_BAM_ENABLED,
  GLOBAL_FLAG_BAM_PRIORITY_REBATE,
  GLOBAL_FLAG_BAM_REQUIRE_TIP_FLOOR,
  GLOBAL_FLAG_FLOAT_DOLLAR_SCALE,
  GOVERNANCE_TIMELOCK_SIZE,
  LEDGER_FLAG_SENIOR_EXEMPT_CONFIRMED,
  LEG_FLAG_EXTINGUISHED,
  LEG_FLAG_IS_ABOVE_DIG,
  LEG_FLAG_IS_BARRIER_DI,
  LEG_FLAG_IS_DCR_CREDIT,
  LEG_FLAG_IS_EQUATION_OR_FUND_SWAP,
  LEG_FLAG_IS_JITOSOL,
  LEG_FLAG_IS_KNOCK_OUT,
  LEG_FLAG_IS_PUT,
  MARKET_RISK_LEDGER_SIZE,
  NOTE_RECEIPT_ACCOUNT_SIZE,
  OBSERVE_ACTION_AUTOCALL,
  OBSERVE_ACTION_CLN_CREDIT_DEFAULT,
  OBSERVE_ACTION_MATURITY_SETTLE,
  OBSERVE_ACTION_MBASIS_FUNDING,
  OBSERVE_ACTION_SHARK_FIN_KNOCK_OUT,
  OP_AMM_POOL_STATE_SIZE,
  RECEIPT_POOL_FLAG_BOUND,
  RECEIPT_POOL_FLAG_CAP_TRACKED,
  SENIOR_LOAN_CLOB_COVENANT_BPS,
  SENIOR_MAX_MLP_CREDIT_LINE_BPS,
  SENIOR_TBILL_FLOOR_APR_BPS,
  SERIES_FEE_FLAG_CAP_TRACKED,
  SERIES_FEE_FLAG_POOL_BOUND,
  SERIES_POOL_BINDING_SIZE,
  SERIES_STATUS_ACTIVE,
  SERIES_STATUS_CREDIT_DEFAULT,
  SERIES_STATUS_EMERGENCY_VOID,
  SERIES_STATUS_KNOCKED_IN,
  SERIES_STATUS_KNOCKED_OUT,
  SERIES_STATUS_MATURED_PAR,
  SERIES_STATUS_NAMES,
  SERIES_STATUS_SETTLED,
  SITG_BASIS_RESERVE_SHARE_BPS,
  STRUCTURED_NOTE_SERIES_SIZE,
  STRUCTURED_TEMPLATE_NAMES,
  TEMPLATE_CLN,
  TEMPLATE_ETN,
  TEMPLATE_LEVERAGED_BOOSTER,
  TEMPLATE_MBASIS_SOL,
  TEMPLATE_PPN,
  TEMPLATE_REVERSE_CONVERTIBLE,
  TEMPLATE_SHARK_FIN,
  TEMPLATE_SOL_AUTOCALLABLE,
  TEMPLATE_SOL_COVERED_CALL,
  TRANCHE_FLAG_SENIOR_TBILL_MODE,
  TRANCHE_VAULT_SIZE,
  WITHDRAW_TICKET_SIZE,
  decodeCorrelationClusterState,
  decodeFairGenesisAuction,
  decodeGenesisVrfPayload,
  decodeGlobalConfig,
  decodeGovernanceTimelockBamAce,
  decodeMarketRiskLedger,
  decodeNoteReceiptAccount,
  decodeOpAmmPoolState,
  decodeSeriesPoolBinding,
  decodeStructuredNoteSeries,
  decodeTrancheVaultState,
  encodeGenesisVrfPayload,
} from "../src/decoders";
import {
  LAZER_PROP_CONFIDENCE,
  LAZER_PROP_EMA_PRICE,
  LAZER_PROP_EXPONENT,
  LAZER_PROP_PRICE,
  PYTH_LAZER_OFFICIAL_MAGIC,
  buildOfficialLazerMessage,
} from "../src/genesis";
import {
  DEVNET_CLEARING_PROGRAM_ID,
  DEVNET_STRUCTURED_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID_BYTES,
  MERIDIAN_STRUCTURED_PROGRAM_ID,
  MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
  SEED_SERIES_POOL,
  SYSVAR_CLOCK_PUBKEY,
  deriveOpAmmPoolPda,
  deriveSeriesPoolBindingPda,
  deriveStructuredSeriesPda,
  deriveTrancheQueueEscrowPda,
  deriveTrancheReceiptMintPda,
  pubkeyToBase58,
  resolveActiveProgramId,
  resolveActiveStructuredProgramId,
} from "../src/pda";
import { SvmArena } from "../src/ffi";
import {
  RFQ_QUOTE_MSG_LEN,
  ReferenceMakerRfqQuoter,
  computeSeriesRfqBaseFeeFloorMicro,
  encodeStructuredRfqQuoteMsg,
} from "../src/rfq-quoter";
import {
  autoProvisionStage2And3Accounts,
  buildDefiNavFeeds,
  buildProtocolScaleAndBamAceConfig,
  buildStructuredSeriesDetail,
  buildStructuredSeriesSnapshot,
  buildWatcherReadiness,
  classifyStage2Or3Opcode,
  computeTrancheCovenantsTelemetry,
  resolveArenaNowTsS,
} from "../src/stage3-projector";
import {
  encodeGenesisVrfPayload as sdkEncodeGenesisVrfPayload,
  encodeStructuredRfqQuoteMsg as sdkEncodeStructuredRfqQuoteMsg,
} from "../../../packages/sdk/src/codecs";
import {
  LEG_FLAG_EXTINGUISHED as SDK_LEG_FLAG_EXTINGUISHED,
  LEG_FLAG_IS_ABOVE_DIG as SDK_LEG_FLAG_IS_ABOVE_DIG,
  LEG_FLAG_IS_BARRIER_DI as SDK_LEG_FLAG_IS_BARRIER_DI,
  LEG_FLAG_IS_DCR_CREDIT as SDK_LEG_FLAG_IS_DCR_CREDIT,
  LEG_FLAG_IS_EQUATION_OR_FUND_SWAP as SDK_LEG_FLAG_IS_EQUATION_OR_FUND_SWAP,
  LEG_FLAG_IS_JITOSOL as SDK_LEG_FLAG_IS_JITOSOL,
  LEG_FLAG_IS_KNOCK_OUT as SDK_LEG_FLAG_IS_KNOCK_OUT,
  LEG_FLAG_IS_PUT as SDK_LEG_FLAG_IS_PUT,
  SERIES_STATUS_KNOCKED_IN as SDK_SERIES_STATUS_KNOCKED_IN,
  SERIES_STATUS_MATURED_PAR as SDK_SERIES_STATUS_MATURED_PAR,
} from "../../../packages/sdk/src/constants";
import {
  deriveSeriesPoolBindingPda as sdkDeriveSeriesPoolBindingPda,
  deriveTrancheQueueEscrowPda as sdkDeriveTrancheQueueEscrowPda,
  deriveTrancheReceiptMintPda as sdkDeriveTrancheReceiptMintPda,
} from "../../../packages/sdk/src/pda";

function makeStructuredSeriesBuffer(opts: {
  seriesId: bigint;
  templateKind: number;
  status: number;
  seriesType?: number;
  expiryTsS?: bigint;
  strikePriceMicro?: bigint;
  barrierKiMicro?: bigint;
  legFlags?: number;
  legKind?: number;
  legStrikeMicro?: bigint;
  qtyPerShareE6?: bigint;
  baseSpreadBps?: number;
}): Uint8Array {
  const buf = new Uint8Array(STRUCTURED_NOTE_SERIES_SIZE);
  const v = new DataView(buf.buffer);
  v.setBigUint64(0x000, DISC_STRUCTURED_NOTE_SERIES, true);
  v.setBigUint64(0x008, opts.seriesId, true);
  v.setBigUint64(0x090, 1_000_000n, true); // nav_per_share_micro
  if (opts.expiryTsS !== undefined) {
    v.setBigInt64(0x0c0, opts.expiryTsS, true);
  }
  v.setBigUint64(0x0e0, opts.strikePriceMicro ?? 160_000_000n, true);
  v.setBigUint64(0x0e8, opts.barrierKiMicro ?? 120_000_000n, true);
  v.setUint32(0x0f0, 750, true); // coupon_bps
  v.setUint16(0x0f4, 5, true); // early_exit_fee_bps
  v.setUint8(0x0f6, opts.templateKind);
  v.setUint8(
    0x0f7,
    opts.seriesType !== undefined ? opts.seriesType : opts.templateKind === 0 || opts.templateKind === 10 ? 1 : 0
  );
  v.setUint8(0x0f8, opts.status);
  v.setUint8(0x0fc, 2); // leg_count

  // Leg 0: Fixed Yield / Spot base
  const l0 = 0x100;
  v.setUint16(l0 + 0x00, 0, true);
  v.setUint8(l0 + 0x02, 4); // LEG_KIND_FIXED_YIELD
  v.setUint8(l0 + 0x03, 0);
  v.setUint16(l0 + 0x04, 2, true); // base_spread_bps
  v.setUint16(l0 + 0x06, 2, true);
  v.setBigInt64(l0 + 0x08, 1_000_000n, true);
  v.setBigUint64(l0 + 0x10, 0n, true);
  v.setUint32(l0 + 0x18, 900_000, true);
  v.setUint16(l0 + 0x1c, 1, true);
  v.setUint16(l0 + 0x1e, 10_000, true);

  // Leg 1: Template-specific derivative/credit/swap leg
  const l1 = 0x120;
  v.setUint16(l1 + 0x00, 9, true);
  v.setUint8(l1 + 0x02, opts.legKind ?? 2);
  v.setUint8(l1 + 0x03, opts.legFlags ?? 0);
  v.setUint16(l1 + 0x04, opts.baseSpreadBps ?? 3, true);
  v.setUint16(l1 + 0x06, 16, true);
  v.setBigInt64(l1 + 0x08, opts.qtyPerShareE6 ?? -6_666n, true);
  v.setBigUint64(l1 + 0x10, opts.legStrikeMicro ?? 160_000_000n, true);
  v.setUint32(l1 + 0x18, 900_000, true);
  v.setUint16(l1 + 0x1c, 4, true);
  v.setUint16(l1 + 0x1e, 10_000, true);

  v.setUint32(0x1d0, 6, true); // pyth_lazer_feed_id
  v.setUint8(0x1d4, 0); // risk_group_id
  return buf;
}

function makeTrancheBuffer(opts: {
  trancheKind: number;
  flags?: number;
  totalShares: bigint;
  queuedSharesTotal?: bigint;
  realizedEquityMicro: bigint;
  instantCancelableClobCashMicro?: bigint;
  shareEpoch?: bigint;
  activeMintEpoch?: bigint;
  sitgBasisReserveMicro?: bigint;
  seniorLoanToMlpMicro?: bigint;
  seniorBasisNotionalMicro?: bigint;
  seniorBasisEmaLastTsS?: bigint;
  seniorBasisEmaAprBps?: number;
  endogenousGroupIvBps?: number;
  queueEscrowAta?: Uint8Array;
}): Uint8Array {
  const buf = new Uint8Array(TRANCHE_VAULT_SIZE);
  const v = new DataView(buf.buffer);
  v.setBigUint64(0, DISC_TRANCHE_VAULT, true);
  v.setUint32(168, opts.endogenousGroupIvBps ?? 8_000, true);
  v.setUint8(172, opts.trancheKind);
  v.setUint8(177, 1); // allow_deposit
  v.setUint8(179, opts.flags ?? 0);
  // total_shares (u128 LE @ 184)
  v.setBigUint64(184, opts.totalShares & 0xffff_ffff_ffff_ffffn, true);
  v.setBigUint64(192, opts.totalShares >> 64n, true);
  // queued_shares_total (u128 LE @ 200)
  const q = opts.queuedSharesTotal ?? 0n;
  v.setBigUint64(200, q & 0xffff_ffff_ffff_ffffn, true);
  v.setBigUint64(208, q >> 64n, true);
  v.setBigInt64(232, opts.realizedEquityMicro, true);
  v.setBigUint64(264, opts.instantCancelableClobCashMicro ?? 0n, true);
  v.setBigUint64(272, opts.shareEpoch ?? 0n, true);
  v.setBigUint64(328, opts.sitgBasisReserveMicro ?? 0n, true);
  v.setBigUint64(336, opts.seniorLoanToMlpMicro ?? 0n, true);
  v.setBigUint64(344, opts.seniorBasisNotionalMicro ?? 0n, true);
  if (opts.queueEscrowAta) {
    buf.set(opts.queueEscrowAta, 400);
  }
  v.setBigUint64(432, opts.activeMintEpoch ?? 0n, true);
  v.setBigInt64(440, opts.seniorBasisEmaLastTsS ?? 0n, true);
  v.setInt32(448, opts.seniorBasisEmaAprBps ?? 0, true);
  return buf;
}

describe("Stage 4 Indexer Telemetry & Codec Parity (14 Templates, 176B Fair-Genesis VRF, 4-Tranche MTUVE)", () => {
  test("decodes all 14 structured templates (0..=13), all 10 statuses (0..=9), all 8 leg flags & 184B RFQ parity", () => {
    // 0. Exact byte-for-byte Rust/SDK parity on LEG_FLAG_* bitmasks & SERIES_STATUS 3/4
    expect(LEG_FLAG_IS_PUT).toBe(1 << 0);
    expect(LEG_FLAG_IS_ABOVE_DIG).toBe(1 << 1);
    expect(LEG_FLAG_EXTINGUISHED).toBe(1 << 2);
    expect(LEG_FLAG_IS_JITOSOL).toBe(1 << 3);
    expect(LEG_FLAG_IS_BARRIER_DI).toBe(1 << 4);
    expect(LEG_FLAG_IS_KNOCK_OUT).toBe(1 << 5);
    expect(LEG_FLAG_IS_DCR_CREDIT).toBe(1 << 6);
    expect(LEG_FLAG_IS_EQUATION_OR_FUND_SWAP).toBe(1 << 7);

    expect(LEG_FLAG_IS_PUT).toBe(SDK_LEG_FLAG_IS_PUT);
    expect(LEG_FLAG_IS_ABOVE_DIG).toBe(SDK_LEG_FLAG_IS_ABOVE_DIG);
    expect(LEG_FLAG_EXTINGUISHED).toBe(SDK_LEG_FLAG_EXTINGUISHED);
    expect(LEG_FLAG_IS_JITOSOL).toBe(SDK_LEG_FLAG_IS_JITOSOL);
    expect(LEG_FLAG_IS_BARRIER_DI).toBe(SDK_LEG_FLAG_IS_BARRIER_DI);
    expect(LEG_FLAG_IS_KNOCK_OUT).toBe(SDK_LEG_FLAG_IS_KNOCK_OUT);
    expect(LEG_FLAG_IS_DCR_CREDIT).toBe(SDK_LEG_FLAG_IS_DCR_CREDIT);
    expect(LEG_FLAG_IS_EQUATION_OR_FUND_SWAP).toBe(SDK_LEG_FLAG_IS_EQUATION_OR_FUND_SWAP);

    expect(SERIES_STATUS_KNOCKED_IN).toBe(3);
    expect(SERIES_STATUS_MATURED_PAR).toBe(4);
    expect(SERIES_STATUS_KNOCKED_IN).toBe(SDK_SERIES_STATUS_KNOCKED_IN);
    expect(SERIES_STATUS_MATURED_PAR).toBe(SDK_SERIES_STATUS_MATURED_PAR);
    expect(SERIES_STATUS_NAMES[3]).toBe("Knocked In");
    expect(SERIES_STATUS_NAMES[4]).toBe("Matured Par");

    // 1. All 14 templates (0..=13)
    for (let tpl = 0; tpl <= 13; tpl++) {
      expect(STRUCTURED_TEMPLATE_NAMES[tpl]).toBeDefined();
      const legFlags =
        tpl === TEMPLATE_SHARK_FIN
          ? LEG_FLAG_IS_KNOCK_OUT | LEG_FLAG_IS_ABOVE_DIG
          : tpl === TEMPLATE_CLN
            ? LEG_FLAG_IS_DCR_CREDIT
            : tpl === 10 || tpl === 12
              ? LEG_FLAG_IS_EQUATION_OR_FUND_SWAP
              : LEG_FLAG_IS_PUT | LEG_FLAG_IS_BARRIER_DI;
      const clnPacked = (420n << 16n) | 2500n; // 4.2% default prob, 25% recovery
      const raw = makeStructuredSeriesBuffer({
        seriesId: BigInt(100 + tpl),
        templateKind: tpl,
        status:
          tpl === TEMPLATE_SHARK_FIN
            ? SERIES_STATUS_KNOCKED_OUT
            : tpl === TEMPLATE_CLN
              ? SERIES_STATUS_CREDIT_DEFAULT
              : 1,
        strikePriceMicro: 175_000_000n,
        barrierKiMicro: tpl === TEMPLATE_SHARK_FIN ? 210_000_000n : 120_000_000n,
        legFlags,
        legKind: tpl === TEMPLATE_CLN ? 3 : 2,
        legStrikeMicro: tpl === TEMPLATE_CLN ? clnPacked : 175_000_000n,
        qtyPerShareE6: tpl === TEMPLATE_CLN ? -1_000_000n : -6_666n,
        baseSpreadBps: tpl === TEMPLATE_CLN ? 4 : 3,
      });

      const dec = decodeStructuredNoteSeries(raw);
      expect(dec.templateKind).toBe(tpl);
      expect(dec.templateName).toBe(STRUCTURED_TEMPLATE_NAMES[tpl]);
      expect(dec.legs.length).toBe(2);

      const l1 = dec.legs[1]!;
      if (tpl === TEMPLATE_SHARK_FIN) {
        expect(dec.knockOutTriggered).toBe(true);
        expect(dec.knockOutBarrierMicro).toBe("210000000");
        expect(l1.isKnockOut).toBe(true);
        expect(l1.isAboveDig).toBe(true);
      }
      if (tpl === TEMPLATE_SOL_AUTOCALLABLE) {
        expect(dec.autocallBarrierMicro).toBe("175000000");
        expect(l1.isPut).toBe(true);
        expect(l1.isBarrierDi).toBe(true);
      }
      if (tpl === TEMPLATE_CLN) {
        expect(dec.dcrTriggered).toBe(true);
        expect(dec.clnDefaultProbBps).toBe(420);
        expect(dec.clnRecoveryBps).toBe(2500);
        expect(l1.isDcrCredit).toBe(true);
      }
      if (tpl === 10 || tpl === 12) {
        expect(l1.isEquationOrFundSwap).toBe(true);
      }

      // Base fee floor must be strictly positive for 100 shares across all 14 templates
      const baseFee = computeSeriesRfqBaseFeeFloorMicro(dec.legs, 100_000_000n, 150_000_000n);
      expect(baseFee).toBeGreaterThan(2n);
    }

    // 2. All 10 series statuses (0..=9) + remaining leg flags (JITOSOL, EXTINGUISHED)
    for (let st = 0; st <= 9; st++) {
      expect(SERIES_STATUS_NAMES[st]).toBeDefined();
      const raw = makeStructuredSeriesBuffer({
        seriesId: BigInt(200 + st),
        templateKind: 0,
        status: st,
        legFlags: LEG_FLAG_IS_JITOSOL | LEG_FLAG_EXTINGUISHED,
      });
      const dec = decodeStructuredNoteSeries(raw);
      expect(dec.status).toBe(st);
      expect(dec.statusName).toBe(SERIES_STATUS_NAMES[st]);
      expect(dec.emergencyVoidTriggered).toBe(st === SERIES_STATUS_EMERGENCY_VOID);
      expect(dec.legs[1]!.isJitoSol).toBe(true);
      expect(dec.legs[1]!.extinguished).toBe(true);
      expect(dec.legs[1]!.isExtinguished).toBe(true);
      expect(dec.legs[1]!.isBarrierDi).toBe(false);
      expect(dec.legs[1]!.isAboveDig).toBe(false);
    }

    // 3. 184-byte RFQ message byte-for-byte parity with @meridian/sdk
    const seriesPk = Keypair.generate().publicKey.toBytes();
    const makerPk = Keypair.generate().publicKey.toBytes();
    const takerPk = Keypair.generate().publicKey.toBytes();
    const idxMsg = encodeStructuredRfqQuoteMsg({
      programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      seriesPubkey: seriesPk,
      makerPubkey: makerPk,
      takerPubkey: takerPk,
      side: 0,
      shares: 100_000_000n,
      quoteSpreadMicro: 42_500n,
      expiryTsS: 1_800_000_123n,
      nonce: 77n,
    });
    const sdkMsg = sdkEncodeStructuredRfqQuoteMsg({
      programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      seriesPubkey: seriesPk,
      makerPubkey: makerPk,
      takerPubkey: takerPk,
      side: 0,
      shares: 100_000_000n,
      quoteSpreadMicro: 42_500n,
      expiryTsS: 1_800_000_123n,
      nonce: 77n,
    });
    expect(idxMsg.byteLength).toBe(RFQ_QUOTE_MSG_LEN);
    expect(Buffer.from(idxMsg).equals(Buffer.from(sdkMsg))).toBe(true);

    // 4. Opcode classification parity for 0x83 actions 0..=4 and 0x35 sub-ops 0..=6
    expect(
      classifyStage2Or3Opcode(MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 0x83, Uint8Array.of(0x83, 0, OBSERVE_ACTION_AUTOCALL))
        ?.actionName
    ).toBe("ObserveAutocallOrBreaker");
    expect(
      classifyStage2Or3Opcode(MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 0x83, Uint8Array.of(0x83, 0xff, OBSERVE_ACTION_MBASIS_FUNDING))
        ?.actionName
    ).toBe("ObserveAutocallOrBreaker");
    expect(
      classifyStage2Or3Opcode(MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 0x83, Uint8Array.of(0x83, 0, OBSERVE_ACTION_SHARK_FIN_KNOCK_OUT))
        ?.actionName
    ).toBe("ObserveSharkFinKnockOut");
    expect(
      classifyStage2Or3Opcode(MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 0x83, Uint8Array.of(0x83, 0, OBSERVE_ACTION_CLN_CREDIT_DEFAULT))
        ?.actionName
    ).toBe("ObserveClnCreditDefault");
    expect(
      classifyStage2Or3Opcode(MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 0x83, Uint8Array.of(0x83, 0, OBSERVE_ACTION_MATURITY_SETTLE))
        ?.actionName
    ).toBe("ObserveMaturitySettle");
    expect(
      classifyStage2Or3Opcode(MERIDIAN_PROGRAM_ID_BYTES, 0x35, Uint8Array.of(0x35, 6))?.actionName
    ).toBe("RotateTrancheEpochMint");
  });

  test("encodes/decodes 176B Fair-Genesis VRF payload (SDK parity) and all 13 Stage 2 FairGenesisAuction fields + 4 targetKinds", () => {
    // 1. 176-byte VRF payload exact parity with packages/sdk
    const auctionPda = Keypair.generate().publicKey.toBytes();
    const sumTreeRoot = Uint8Array.from(createHash("sha256").update("SUM_ROOT_V4").digest());
    const histogramHash = Uint8Array.from(createHash("sha256").update("HIST_HASH_V4").digest());
    const commitChainHash = Uint8Array.from(createHash("sha256").update("COMMIT_CHAIN_V4").digest());

    const idxVrf = encodeGenesisVrfPayload({
      auctionPda,
      vrfCloseSlot: 123_456n,
      sumTreeRoot,
      histogramHash,
      commitChainHash,
      rootBidCount: 19n,
      rootTotalEscrowMicro: 9_500_000_000n,
      belowFloorEscrowMicro: 350_000_000n,
    });
    const sdkVrf = sdkEncodeGenesisVrfPayload({
      auctionPda,
      vrfCloseSlot: 123_456n,
      sumTreeRoot,
      histogramHash,
      commitChainHash,
      rootBidCount: 19n,
      rootTotalEscrowMicro: 9_500_000_000n,
      belowFloorEscrowMicro: 350_000_000n,
    });
    expect(idxVrf.byteLength).toBe(GENESIS_VRF_PAYLOAD_SIZE);
    expect(Buffer.from(idxVrf).equals(Buffer.from(sdkVrf))).toBe(true);

    const decodedVrf = decodeGenesisVrfPayload(idxVrf);
    expect(new TextDecoder().decode(decodedVrf.domain)).toBe(GENESIS_VRF_DOMAIN_PREFIX);
    expect(decodedVrf.vrfCloseSlot).toBe(123_456n);
    expect(decodedVrf.rootBidCount).toBe(19n);
    expect(decodedVrf.rootTotalEscrowMicro).toBe(9_500_000_000n);
    expect(decodedVrf.belowFloorEscrowMicro).toBe(350_000_000n);

    // 2. Full 8,192 B FairGenesisAuction decode across all 4 targetKinds (`0..=3`)
    const targets: Array<[number, string]> = [
      [GENESIS_TARGET_SPOT, "Spot"],
      [GENESIS_TARGET_PERP, "Perp"],
      [GENESIS_TARGET_PREDICTION, "Prediction"],
      [GENESIS_TARGET_STRUCTURED_NOTE, "StructuredNote"],
    ];
    for (const [kind, expectedName] of targets) {
      expect(GENESIS_TARGET_KIND_NAMES[kind]).toBe(expectedName);
      const buf = new Uint8Array(FAIR_GENESIS_AUCTION_SIZE);
      const v = new DataView(buf.buffer);
      v.setBigUint64(0x000, DISC_FAIR_GENESIS_AUCTION, true);
      v.setBigUint64(0x008, BigInt(700 + kind), true);
      v.setBigUint64(0x160, 1_100n, true); // p1_close_slot
      v.setBigUint64(0x168, 1_150n, true); // challenge_end_slot
      v.setBigUint64(0x170, 1_600n, true); // p2_end_slot
      v.setBigUint64(0x188, 5_000_000_000n, true); // root_total_escrow_micro
      v.setUint32(0x190, 12, true); // bid_count
      v.setUint32(0x194, 10, true); // root_bid_count
      v.setUint32(0x198, 7, true); // revealed_count
      v.setUint8(0x1a4, 3); // GENESIS_PHASE_P2_CCA
      v.setUint8(0x1a5, kind); // target_kind
      v.setUint32(0x1ac, 2, true); // cancelled_count
      v.setBigUint64(0x1b0, 400_000n, true); // p1_cleared_lots
      v.setBigUint64(0x1b8, 1_660n, true); // p2_reveal_end_slot
      // All 13 Stage 2 fields at 0x1C0..=0x1FB
      v.setBigUint64(0x1c0, 200_000_000n, true); // pol_reserve_lots
      v.setBigUint64(0x1c8, 150n, true); // vest_slots
      v.setBigUint64(0x1d0, 1_250_000_000n, true); // treasury_usdc_micro
      v.setBigUint64(0x1d8, 1_450_000n, true); // p2_clearing_price_micro
      v.setBigUint64(0x1e0, 800_000_000n, true); // settlement_bookbuild_shares
      v.setUint16(0x1e8, 10_000, true); // p1_strict_fill_bps
      v.setUint16(0x1ea, 7_250, true); // p1_marginal_fill_bps
      v.setUint16(0x1ec, 10_000, true); // p2_strict_fill_bps
      v.setUint16(0x1ee, 4_500, true); // p2_marginal_fill_bps
      v.setUint16(0x1f0, 6_400, true); // settlement_derived_bps
      v.setUint8(0x1f2, 1); // p2_clearing_locked
      v.setUint32(0x1f4, 10, true); // p1_end_bid_seq
      v.setUint32(0x1f8, 3, true); // p2_revealed_pending_settle
      // Histogram sum = 4_750_000_000 -> belowFloorEscrowMicro = 250_000_000
      v.setBigUint64(0x200 + 4 * 8, 4_750_000_000n, true);
      v.setBigUint64(0x7e0 + 0 * 8, 900_000_000n, true); // p2_epoch_demand_usdc[0]
      v.setBigUint64(0xc80 + 4 * 8, 300_000n, true); // bucket_fill_num_lots[4]
      v.setBigUint64(0x1080 + 4 * 8, 50_000_000n, true); // bucket_rollover_usdc[4]

      const dec = decodeFairGenesisAuction(buf);
      expect(dec.targetKind).toBe(kind);
      expect(dec.targetKindName).toBe(expectedName);
      expect(dec.phaseName).toBe(GENESIS_PHASE_NAMES[3]);
      expect(dec.polReserveLots).toBe("200000000");
      expect(dec.vestSlots).toBe("150");
      expect(dec.treasuryUsdcMicro).toBe("1250000000");
      expect(dec.p2ClearingPriceMicro).toBe("1450000");
      expect(dec.settlementBookbuildShares).toBe("800000000");
      expect(dec.p1StrictFillBps).toBe(10_000);
      expect(dec.p1MarginalFillBps).toBe(7_250);
      expect(dec.p2StrictFillBps).toBe(10_000);
      expect(dec.p2MarginalFillBps).toBe(4_500);
      expect(dec.settlementDerivedBps).toBe(6_400);
      expect(dec.p2ClearingLocked).toBe(true);
      expect(dec.p1EndBidSeq).toBe(10);
      expect(dec.p2RevealedPendingSettle).toBe(3);
      expect(dec.p1RevealEndSlot).toBe("1200");
      expect(dec.effectiveP2RevealEndSlot).toBe("1660");
      expect(dec.unrevealedCommittedCount).toBe(3); // 12 - 2 - 7
      expect(dec.belowFloorEscrowMicro).toBe("250000000");
      expect(dec.vrfPayloadSizeBytes).toBe(176);
      expect(dec.p2EpochDemandUsdc?.[0]).toBe("900000000");
      expect(dec.bucketFillNumLots?.[4]).toBe("300000");
      expect(dec.bucketRolloverUsdc?.[4]).toBe("50000000");
    }
  });

  test("decodes 4-Tranche MTUVE epoch/T-bill/EMA/covenant/JELLY telemetry and verifies epoch-aware PDA parity with SDK", () => {
    // 1. Epoch-aware 2-seed (epoch=0) and 3-seed (epoch>0) Tranche PDA parity with @meridian/sdk
    for (const kind of [1, 2, 3]) {
      for (const epoch of [0n, 1n, 7n]) {
        const [idxMint, idxMintBump] = deriveTrancheReceiptMintPda(kind, MERIDIAN_PROGRAM_ID, epoch);
        const sdkMint = sdkDeriveTrancheReceiptMintPda(kind, undefined, epoch);
        expect(idxMint.toBase58()).toBe(sdkMint.address.toBase58());
        expect(idxMintBump).toBe(sdkMint.bump);

        const [idxEsc, idxEscBump] = deriveTrancheQueueEscrowPda(kind, MERIDIAN_PROGRAM_ID, epoch);
        const sdkEsc = sdkDeriveTrancheQueueEscrowPda(kind, undefined, epoch);
        expect(idxEsc.toBase58()).toBe(sdkEsc.address.toBase58());
        expect(idxEscBump).toBe(sdkEsc.bump);
      }
      // Backward-compatible 2-arg (kind, programId) form matches epoch=0
      const [legacyMint] = deriveTrancheReceiptMintPda(kind, MERIDIAN_PROGRAM_ID);
      const [ep0Mint] = deriveTrancheReceiptMintPda(kind, 0n, MERIDIAN_PROGRAM_ID);
      expect(legacyMint.toBase58()).toBe(ep0Mint.toBase58());
    }

    // 2. Decode all 4 tranches with T-bill mode, signed negative EMA APR, epoch rotation pending, and bank-run queue
    const escrowPk = Keypair.generate().publicKey.toBytes();
    const sitg = decodeTrancheVaultState(
      makeTrancheBuffer({
        trancheKind: 0,
        totalShares: 5_000_000_000_000n,
        realizedEquityMicro: 5_000_000_000_000n, // $5M SITG
        sitgBasisReserveMicro: 1_500_000_000_000n, // $1.5M = 30.00%
      })
    );
    const mtail = decodeTrancheVaultState(
      makeTrancheBuffer({
        trancheKind: 1,
        totalShares: 1_000_000_000_000n,
        queuedSharesTotal: 300_000_000_000n, // 30% bank-run queue (> 25% halving gate)
        realizedEquityMicro: 1_000_000_000_000n,
        shareEpoch: 2n,
        activeMintEpoch: 1n, // rotation pending!
      })
    );
    const mlp = decodeTrancheVaultState(
      makeTrancheBuffer({
        trancheKind: 2,
        totalShares: 10_000_000_000_000n,
        realizedEquityMicro: 10_000_000_000_000n,
        instantCancelableClobCashMicro: 10_000_000_000_000n, // $10M instant cancelable CLOB cash
      })
    );
    const senior = decodeTrancheVaultState(
      makeTrancheBuffer({
        trancheKind: 3,
        flags: TRANCHE_FLAG_SENIOR_TBILL_MODE,
        totalShares: 50_000_000_000_000n,
        realizedEquityMicro: 50_000_000_000_000n, // $50M Senior
        seniorLoanToMlpMicro: 6_600_000_000_000n, // $6.6M = exact 13.20% cap & 66% of $10M mLP CLOB cash (< 85%)
        seniorBasisNotionalMicro: 5_000_000_000_000n, // $5M = 10.00% (< 15% cap)
        seniorBasisEmaLastTsS: 1_800_000_000n,
        seniorBasisEmaAprBps: -650, // signed negative -6.50% < 4.20% floor -> T-bill mode!
        queueEscrowAta: escrowPk,
      })
    );

    expect(sitg.sitgBasisReserveRatioBps).toBe(SITG_BASIS_RESERVE_SHARE_BPS);
    expect(mtail.epochRotationPending).toBe(true);
    expect(mtail.shareEpoch).toBe(2);
    expect(mtail.activeMintEpoch).toBe(1);
    expect(mtail.queueUtilizationBps).toBe(3_000);
    expect(mtail.queueHalvingActive).toBe(true);

    expect(senior.flags).toBe(TRANCHE_FLAG_SENIOR_TBILL_MODE);
    expect(senior.isSeniorTbillMode).toBe(true);
    expect(senior.queueEscrowAta).toBe(pubkeyToBase58(escrowPk));
    expect(senior.seniorBasisEmaLastTsS).toBe(1_800_000_000);
    expect(senior.seniorBasisEmaAprBps).toBe(-650);
    expect(senior.seniorMlpCreditLineBps).toBe(SENIOR_MAX_MLP_CREDIT_LINE_BPS); // 1320 bps
    expect(senior.seniorBasisAllocBps).toBe(1_000);
    expect(mlp.mlpClobCashToEquityBps).toBe(10_000); // $10M / $10M = 100.00%

    // 3. Cross-tranche covenants + JELLY anomaly halt cluster & risk-ledger bitmask parity
    expect(CLUSTER_FLAG_FROZEN).toBe(1 << 0);
    expect(CLUSTER_FLAG_ANOMALY_HALT).toBe(1 << 1);
    expect(LEDGER_FLAG_SENIOR_EXEMPT_CONFIRMED).toBe(1 << 0);

    // Confirm `jellyAnomalyCooldownActive === false` when `inAnomalyCooldown === false`
    // EVEN WHEN `ledger.flags === 1` (`LEDGER_FLAG_SENIOR_EXEMPT_CONFIRMED`) and `cluster.flags === CLUSTER_FLAG_FROZEN`!
    const frozenClusterBuf = new Uint8Array(CORRELATION_CLUSTER_SIZE);
    const fcv = new DataView(frozenClusterBuf.buffer);
    fcv.setBigUint64(0, DISC_CORRELATION_CLUSTER, true);
    fcv.setBigUint64(8, 1n, true);
    fcv.setUint8(87, CLUSTER_FLAG_FROZEN);
    const frozenCluster = decodeCorrelationClusterState(frozenClusterBuf);

    const confirmedLedgerBuf = new Uint8Array(MARKET_RISK_LEDGER_SIZE);
    const clv = new DataView(confirmedLedgerBuf.buffer);
    clv.setBigUint64(0, DISC_MARKET_RISK_LEDGER, true);
    clv.setBigUint64(8, 1n, true);
    clv.setUint8(121, 0); // in_anomaly_cooldown = false
    clv.setUint8(123, LEDGER_FLAG_SENIOR_EXEMPT_CONFIRMED); // flags = 1
    const confirmedLedger = decodeMarketRiskLedger(confirmedLedgerBuf);
    expect(confirmedLedger.inAnomalyCooldown).toBe(false);
    expect(confirmedLedger.flags).toBe(1);

    const healthyCov = computeTrancheCovenantsTelemetry(
      [sitg, mtail, mlp, senior],
      [frozenCluster],
      [confirmedLedger]
    );
    expect(healthyCov.jellyAnomalyCooldownActive).toBe(false);
    expect(healthyCov.mlpClobCashToEquityBps).toBe(10_000);
    expect(healthyCov.seniorLoanToClobCashBps).toBe(6_600);
    expect(healthyCov.seniorClobCovenantOk).toBe(true);

    // `[For P2-5]`: Strict Rust parity (`stage2_clearing.rs:1052`):
    // `anomalyCooldownUntilTsS === 0` MUST return `jellyAnomalyCooldownActive === false`
    // even when `inAnomalyCooldown === true`.
    const cooldownLedgerBuf = new Uint8Array(confirmedLedgerBuf);
    cooldownLedgerBuf[121] = 1;
    const cooldownLedger = decodeMarketRiskLedger(cooldownLedgerBuf);
    expect(cooldownLedger.anomalyCooldownUntilTsS).toBe(0);
    expect(
      computeTrancheCovenantsTelemetry(
        [sitg, mtail, mlp, senior],
        [frozenCluster],
        [cooldownLedger],
        1_800_000_000
      ).jellyAnomalyCooldownActive
    ).toBe(false);

    // `[Adv P2-5]`: Timed 600s cooldown is active while `nowTsS < anomalyCooldownUntilTsS`
    // and MUST NOT permanently latch once expired (`nowTsS >= anomalyCooldownUntilTsS`).
    const timedCooldownBuf = new Uint8Array(cooldownLedgerBuf);
    const tcv = new DataView(timedCooldownBuf.buffer);
    tcv.setBigInt64(112, 1_800_000_600n, true); // anomaly_cooldown_until_ts_s
    const timedCooldownLedger = decodeMarketRiskLedger(timedCooldownBuf);
    expect(timedCooldownLedger.anomalyCooldownUntilTsS).toBe(1_800_000_600);
    expect(
      computeTrancheCovenantsTelemetry(
        [sitg, mtail, mlp, senior],
        [frozenCluster],
        [timedCooldownLedger],
        1_800_000_599
      ).jellyAnomalyCooldownActive
    ).toBe(true);
    expect(
      computeTrancheCovenantsTelemetry(
        [sitg, mtail, mlp, senior],
        [frozenCluster],
        [timedCooldownLedger],
        1_800_000_600
      ).jellyAnomalyCooldownActive
    ).toBe(false);
    expect(
      computeTrancheCovenantsTelemetry(
        [sitg, mtail, mlp, senior],
        [frozenCluster],
        [timedCooldownLedger],
        1_800_001_200
      ).jellyAnomalyCooldownActive
    ).toBe(false);

    // Trigger via `cluster.flags & CLUSTER_FLAG_ANOMALY_HALT` (`1 << 1`)
    const clusterBuf = new Uint8Array(CORRELATION_CLUSTER_SIZE);
    const cv = new DataView(clusterBuf.buffer);
    cv.setBigUint64(0, DISC_CORRELATION_CLUSTER, true);
    cv.setBigUint64(8, 1n, true);
    cv.setUint8(87, CLUSTER_FLAG_ANOMALY_HALT);
    const cluster = decodeCorrelationClusterState(clusterBuf);

    const cov = computeTrancheCovenantsTelemetry([sitg, mtail, mlp, senior], [cluster], [confirmedLedger]);
    expect(cov.seniorMlpCreditLineBps).toBe(1_320);
    expect(cov.seniorMlpCreditLineCapBps).toBe(SENIOR_MAX_MLP_CREDIT_LINE_BPS);
    expect(cov.seniorMlpCreditLineOk).toBe(true);
    expect(cov.seniorLoanToClobCashBps).toBe(6_600);
    expect(cov.mlpClobCashToEquityBps).toBe(10_000);
    expect(cov.seniorClobCovenantMinBps).toBe(SENIOR_LOAN_CLOB_COVENANT_BPS);
    expect(cov.seniorClobCovenantOk).toBe(true);
    expect(cov.sitgBasisReserveRatioBps).toBe(3_000);
    expect(cov.sitgBasisReserveOk).toBe(true);
    expect(cov.seniorTbillModeActive).toBe(true);
    expect(cov.seniorBasisEmaAprBps).toBe(-650);
    expect(cov.seniorTbillFloorAprBps).toBe(SENIOR_TBILL_FLOOR_APR_BPS);
    expect(cov.maxQueueUtilizationBps).toBe(3_000);
    expect(cov.anyQueueHalvingActive).toBe(true);
    expect(cov.anyEpochRotationPending).toBe(true);
    expect(cov.jellyAnomalyCooldownActive).toBe(true);
  });

  test("encodes official 0x93C7_D375 Pyth Lazer payload with LAZER_PROP_EMA_PRICE matching ed25519.rs", () => {
    const tsUs = 1_800_000_123_000_000n;
    const single = buildOfficialLazerMessage(tsUs, [
      {
        feedId: 6,
        priceMicroUsdc: 185_000_000n,
        confBps: 8,
        emaPriceMicroUsdc: 184_500_000n,
      },
    ]);
    expect(single.byteLength).toBe(49);
    const v = new DataView(single.buffer);
    expect(v.getUint32(0, true)).toBe(PYTH_LAZER_OFFICIAL_MAGIC);
    expect(v.getBigUint64(4, true)).toBe(tsUs);
    expect(single[12]).toBe(1);
    expect(single[13]).toBe(1);
    expect(v.getUint32(14, true)).toBe(6);
    expect(single[18]).toBe(4);
    expect(single[19]).toBe(LAZER_PROP_PRICE);
    expect(v.getBigInt64(20, true)).toBe(185_000_000n);
    expect(single[28]).toBe(LAZER_PROP_EXPONENT);
    expect(v.getInt16(29, true)).toBe(-6);
    expect(single[31]).toBe(LAZER_PROP_CONFIDENCE);
    const rawConf = v.getBigInt64(32, true);
    expect(rawConf).toBeGreaterThan(0n);
    expect((rawConf * 10_000n) / 185_000_000n).toBe(8n);
    expect(single[40]).toBe(LAZER_PROP_EMA_PRICE);
    expect(v.getBigInt64(41, true)).toBe(184_500_000n);

    // Multi-feed (SOL, BTC, ETH) + confBps=0 clamps rawConf >= 1 for parser acceptance
    const multi = buildOfficialLazerMessage(tsUs, [
      { feedId: 6, priceMicroUsdc: 185_000_000n, confBps: 0 },
      { feedId: 1, priceMicroUsdc: 95_000_000_000n, confBps: 12, emaPriceMicroUsdc: 94_800_000_000n },
      { feedId: 2, priceMicroUsdc: 3_500_000_000n, confBps: 300, emaPriceMicroUsdc: 3_490_000_000n },
    ]);
    expect(multi.byteLength).toBe(14 + 3 * 35);
    const mv = new DataView(multi.buffer);
    expect(multi[13]).toBe(3);
    // Feed 0: EMA defaults to price, conf clamped >= 1
    expect(mv.getBigInt64(14 + 18, true)).toBe(1n);
    expect(mv.getBigInt64(14 + 27, true)).toBe(185_000_000n);
    // Feed 1: BTC
    expect(mv.getUint32(14 + 35, true)).toBe(1);
    expect(mv.getBigInt64(14 + 35 + 27, true)).toBe(94_800_000_000n);
    // Feed 2: ETH anomaly confBps=300
    const ethConf = mv.getBigInt64(14 + 70 + 18, true);
    expect((ethConf * 10_000n) / 3_500_000_000n).toBe(300n);
    expect(mv.getBigInt64(14 + 70 + 27, true)).toBe(3_490_000_000n);
  });

  test("ReferenceMakerRfqQuoter & buildStructuredSeriesDetail enforce riskGroupId, unpaused & positive eMlpMicro [Adv P2-2/P2-6, For P1-2]", () => {
    const makePoolBuf = (
      poolId: number,
      riskGroupId: number,
      isPaused: boolean,
      eMlpMicro = 1_000_000_000_000n
    ): Uint8Array => {
      const buf = new Uint8Array(OP_AMM_POOL_STATE_SIZE);
      const v = new DataView(buf.buffer);
      v.setBigUint64(0x000, DISC_OP_AMM_POOL_STATE, true);
      v.setUint16(0x048, poolId, true);
      v.setUint8(0x04a, riskGroupId);
      v.setUint8(0x04c, isPaused ? 1 : 0);
      v.setBigUint64(0x0f0, eMlpMicro, true);
      return buf;
    };

    const seriesId = 42n;
    const [seriesPk] = deriveStructuredSeriesPda(seriesId);
    const seriesBuf = makeStructuredSeriesBuffer({
      seriesId,
      templateKind: 0,
      status: 1,
    });
    seriesBuf[0x1d4] = 1; // risk_group_id = 1

    const [pool0Pk] = deriveOpAmmPoolPda(0);
    const [pool1Pk] = deriveOpAmmPoolPda(1);
    const [pool2Pk] = deriveOpAmmPoolPda(2);
    const [pool3Pk] = deriveOpAmmPoolPda(3);
    const takerB58 = Keypair.generate().publicKey.toBase58();
    const quoter = new ReferenceMakerRfqQuoter();

    const quotedPools: string[] = [];
    const makeMockArena = (
      pools: Array<{ pk: Uint8Array; raw: Uint8Array }>
    ): SvmArena => {
      const accounts = new Map<string, Uint8Array>([[pubkeyToBase58(seriesPk.toBytes()), seriesBuf]]);
      for (const p of pools) {
        accounts.set(pubkeyToBase58(p.pk), p.raw);
      }
      const stub: Pick<
        SvmArena,
        "readSmallIntoScratch" | "listAccountsByDisc" | "quoteStructuredOpAmm"
      > = {
        readSmallIntoScratch(pkBytes: Uint8Array, _maxBytes: number): Uint8Array | null {
          return accounts.get(pubkeyToBase58(pkBytes)) ?? null;
        },
        listAccountsByDisc(disc: bigint): Uint8Array[] {
          if (disc === DISC_OP_AMM_POOL_STATE) {
            return pools.map((p) => p.pk);
          }
          if (disc === DISC_STRUCTURED_NOTE_SERIES) {
            return [seriesPk.toBytes()];
          }
          return [];
        },
        quoteStructuredOpAmm(
          _sPk: Uint8Array,
          pPk: Uint8Array,
          _shares: bigint,
          _spot: bigint
        ): bigint | null {
          quotedPools.push(pubkeyToBase58(pPk));
          return 250_000n;
        },
      };
      return stub as unknown as SvmArena;
    };

    // 1. Only riskGroupId=0 unpaused pool exists -> MUST reject series in riskGroupId=1
    //    and buildStructuredSeriesDetail MUST return pool === null (never snap.pools[0]).
    const wrongGroupArena = makeMockArena([
      { pk: pool0Pk.toBytes(), raw: makePoolBuf(0, 0, false) },
    ]);
    expect(() =>
      quoter.quote(wrongGroupArena, {
        seriesId: Number(seriesId),
        side: 0,
        shares: "100000000",
        takerPubkey: takerB58,
      })
    ).toThrow("No OP-AMM pool found for risk group 1");
    expect(buildStructuredSeriesDetail(wrongGroupArena, String(seriesId))?.pool).toBeNull();

    // 2. Matching riskGroupId=1 pool exists but is paused -> MUST reject with paused error
    const pausedGroupArena = makeMockArena([
      { pk: pool0Pk.toBytes(), raw: makePoolBuf(0, 0, false) },
      { pk: pool1Pk.toBytes(), raw: makePoolBuf(1, 1, true) },
    ]);
    expect(() =>
      quoter.quote(pausedGroupArena, {
        seriesId: Number(seriesId),
        side: 0,
        shares: "100000000",
        takerPubkey: takerB58,
      })
    ).toThrow("OP-AMM pool for risk group 1 is paused");

    // 3. Explicit poolId pointing to wrong-group, paused, or zero-equity pool -> MUST reject
    expect(() =>
      quoter.quote(
        pausedGroupArena,
        { seriesId: Number(seriesId), side: 0, shares: "100000000", takerPubkey: takerB58 },
        { poolId: 0 }
      )
    ).toThrow("does not match series risk group 1");
    expect(() =>
      quoter.quote(
        pausedGroupArena,
        { seriesId: Number(seriesId), side: 0, shares: "100000000", takerPubkey: takerB58 },
        { poolId: 1 }
      )
    ).toThrow("is paused");

    // 4. `[For P1-2]` Zero-equity (`eMlpMicro === "0"`) unpaused pool in riskGroupId=1:
    //    MUST reject both explicit poolId and auto-discovery when no funded pool exists.
    const zeroEquityArena = makeMockArena([
      { pk: pool0Pk.toBytes(), raw: makePoolBuf(0, 0, false, 1_000_000_000_000n) },
      { pk: pool1Pk.toBytes(), raw: makePoolBuf(1, 1, false, 0n) },
    ]);
    expect(() =>
      quoter.quote(
        zeroEquityArena,
        { seriesId: Number(seriesId), side: 0, shares: "100000000", takerPubkey: takerB58 },
        { poolId: 1 }
      )
    ).toThrow("has zero mLP equity");
    expect(() =>
      quoter.quote(zeroEquityArena, {
        seriesId: Number(seriesId),
        side: 0,
        shares: "100000000",
        takerPubkey: takerB58,
      })
    ).toThrow("has zero mLP equity");

    // 5. Paused pool #1 + zero-equity pool #2 + unpaused funded pool #3 in riskGroupId=1
    //    -> MUST skip #1 and #2 and select funded pool #3 in both quoter and detail view.
    const activeFallbackArena = makeMockArena([
      { pk: pool0Pk.toBytes(), raw: makePoolBuf(0, 0, false, 1_000_000_000_000n) },
      { pk: pool1Pk.toBytes(), raw: makePoolBuf(1, 1, true, 1_000_000_000_000n) },
      { pk: pool2Pk.toBytes(), raw: makePoolBuf(2, 1, false, 0n) },
      { pk: pool3Pk.toBytes(), raw: makePoolBuf(3, 1, false, 5_000_000_000n) },
    ]);
    const q = quoter.quote(activeFallbackArena, {
      seriesId: Number(seriesId),
      side: 0,
      shares: "100000000",
      takerPubkey: takerB58,
    });
    expect(quotedPools).toEqual([pool3Pk.toBase58()]);
    expect(q.opAmmSpreadMicro).toBe("250000");
    expect(buildStructuredSeriesDetail(activeFallbackArena, String(seriesId))?.pool?.poolId).toBe(3);
  });

  test("Phase 2 decoder & projector parity: TVL caps (@456/@0x170/@0x178), float scale, BAM ACE (@136), /api/defi/nav-feeds & /api/watcher/status", () => {
    // 1. TrancheVaultState depositTvlCapMicro @ 456..464
    const seniorBuf = makeTrancheBuffer({
      trancheKind: 3,
      flags: TRANCHE_FLAG_SENIOR_TBILL_MODE,
      totalShares: 4_000_000_000_000n,
      realizedEquityMicro: 4_200_000_000_000n, // $4.2M -> NAV $1.05
      shareEpoch: 1n,
      activeMintEpoch: 1n,
    });
    new DataView(seniorBuf.buffer).setBigUint64(456, 10_000_000_000_000n, true); // $10M cap
    const seniorDec = decodeTrancheVaultState(seniorBuf);
    expect(seniorDec.depositTvlCapMicro).toBe("10000000000000");
    expect(seniorDec.tvlCapUtilizationBps).toBe(4_200); // 42.00%
    expect(seniorDec.navPerShareMicro).toBe("1050000");

    // 2. OpAmmPoolState maxPoolTvlCapMicro @ 0x170..0x178 & activeUnderwrittenPrincipalMicro @ 0x178..0x180
    const poolBuf = new Uint8Array(OP_AMM_POOL_STATE_SIZE);
    const pv = new DataView(poolBuf.buffer);
    pv.setBigUint64(0x000, DISC_OP_AMM_POOL_STATE, true);
    pv.setUint16(0x048, 7, true);
    pv.setUint8(0x04a, 0);
    pv.setBigUint64(0x0f0, 2_000_000_000_000n, true);
    pv.setBigUint64(0x170, 5_000_000_000_000n, true); // $5M cap
    pv.setBigUint64(0x178, 1_500_000_000_000n, true); // $1.5M active principal
    const poolDec = decodeOpAmmPoolState(poolBuf);
    expect(poolDec.maxPoolTvlCapMicro).toBe("5000000000000");
    expect(poolDec.activeUnderwrittenPrincipalMicro).toBe("1500000000000");
    expect(poolDec.tvlCapUtilizationBps).toBe(3_000); // 30.00%

    // 3. GlobalConfig isDollarFloatScale (bit 7) + bamAceTierFlags (bits 3..=5) & GovernanceTimelock @ 136..144
    const makeGlobalCfgBuf = (
      pauseFlags: number,
      lastOracleSyncTsS = 1_800_000_000n,
      solSpotMicro = 176_000_000n
    ): Uint8Array => {
      const buf = new Uint8Array(GLOBAL_CONFIG_SIZE);
      const gv = new DataView(buf.buffer);
      gv.setBigUint64(0x000, DISC_GLOBAL_CONFIG, true);
      // group_spot_price_q64[0] @ 0x0d8 (Q64.64: lo=0, hi=solSpotMicro)
      gv.setBigUint64(0x0d8, 0n, true);
      gv.setBigInt64(0x0e0, solSpotMicro, true);
      gv.setBigInt64(0x118, lastOracleSyncTsS, true);
      gv.setUint8(0x1f0, pauseFlags);
      return buf;
    };
    const makeTimelockBuf = (tierFlags: number, boostBps: number, minTipK: number): Uint8Array => {
      const buf = new Uint8Array(GOVERNANCE_TIMELOCK_SIZE);
      const tv = new DataView(buf.buffer);
      tv.setBigUint64(0x000, DISC_GOVERNANCE_TIMELOCK, true);
      const packed =
        BigInt(tierFlags & 0xff) |
        (BigInt(boostBps & 0xff) << 8n) |
        (BigInt(minTipK & 0xffff) << 16n);
      tv.setBigUint64(136, packed, true);
      return buf;
    };

    const gCent = decodeGlobalConfig(makeGlobalCfgBuf(0));
    expect(gCent.isDollarFloatScale).toBe(false);
    expect(gCent.bamAceTierFlags).toBe(0);

    const allBamGlobalBits =
      GLOBAL_FLAG_BAM_ENABLED | GLOBAL_FLAG_BAM_PRIORITY_REBATE | GLOBAL_FLAG_BAM_REQUIRE_TIP_FLOOR;
    const gDollarBam = decodeGlobalConfig(
      makeGlobalCfgBuf(GLOBAL_FLAG_FLOAT_DOLLAR_SCALE | allBamGlobalBits)
    );
    expect(gDollarBam.isDollarFloatScale).toBe(true);
    expect(gDollarBam.bamAceTierFlags).toBe(
      BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE | BAM_FLAG_REQUIRE_TIP_FLOOR
    );

    const tlDec = decodeGovernanceTimelockBamAce(
      makeTimelockBuf(BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE, 8, 50)
    );
    expect(tlDec.enabled).toBe(true);
    expect(tlDec.tierFlags).toBe(BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE);
    expect(tlDec.makerRebateBoostBps).toBe(8);
    expect(tlDec.minTipLamportsK).toBe(50);
    expect(tlDec.minTipLamports).toBe("50000");

    // Clamps rogue boost > BAM_ACE_MAX_MAKER_REBATE_BOOST_BPS (10)
    const tlClamped = decodeGovernanceTimelockBamAce(makeTimelockBuf(BAM_FLAG_ENABLED, 99, 10));
    expect(tlClamped.makerRebateBoostBps).toBe(BAM_ACE_MAX_MAKER_REBATE_BOOST_BPS);

    // 4. Build a rich mock arena for protocol-config, /api/defi/nav-feeds, and /api/watcher/status
    const sitgBuf = makeTrancheBuffer({
      trancheKind: 0,
      totalShares: 1_000_000_000_000n,
      realizedEquityMicro: 1_000_000_000_000n,
    });
    const mtailEpochMismatchBuf = makeTrancheBuffer({
      trancheKind: 1,
      totalShares: 1_000_000_000_000n,
      realizedEquityMicro: 900_000_000_000n,
      shareEpoch: 3n,
      activeMintEpoch: 2n, // epoch rotation pending -> fail-closed NAV = 0!
    });
    const mlpHealthyBuf = makeTrancheBuffer({
      trancheKind: 2,
      totalShares: 2_000_000_000_000n,
      realizedEquityMicro: 2_200_000_000_000n, // $1.10 NAV
      shareEpoch: 1n,
      activeMintEpoch: 1n,
    });
    const mtailPk = Keypair.generate().publicKey.toBytes();
    const sitgPk = Keypair.generate().publicKey.toBytes();
    const mlpPk = Keypair.generate().publicKey.toBytes();
    const seniorPk = Keypair.generate().publicKey.toBytes();

    // Stale withdraw ticket (status=0, shareEpochAtReq=1 < vault.shareEpoch=3) + settled ticket (ignored)
    const makeTicketBuf = (vaultPk: Uint8Array, kind: number, id: bigint, epochReq: bigint, status: number): Uint8Array => {
      const buf = new Uint8Array(WITHDRAW_TICKET_SIZE);
      const tv = new DataView(buf.buffer);
      tv.setBigUint64(0, DISC_WITHDRAW_TICKET, true);
      buf.set(vaultPk, 8);
      tv.setBigUint64(88, id, true);
      tv.setBigUint64(112, epochReq, true);
      tv.setUint8(120, kind);
      tv.setUint8(122, status);
      return buf;
    };
    const staleTicketPk = Keypair.generate().publicKey.toBytes();
    const staleTicketBuf = makeTicketBuf(mtailPk, 1, 1n, 1n, 0);
    const settledTicketPk = Keypair.generate().publicKey.toBytes();
    const settledTicketBuf = makeTicketBuf(mtailPk, 1, 2n, 1n, 1);

    // Structured note series:
    // (a) Active healthy mBASIS-SOL due for 8h funding check (lastFundingCheckTsS + 28800 <= nowTsS)
    const mbasisBuf = makeStructuredSeriesBuffer({
      seriesId: 101n,
      templateKind: TEMPLATE_MBASIS_SOL,
      status: SERIES_STATUS_ACTIVE,
    });
    new DataView(mbasisBuf.buffer).setBigUint64(0x090, 1_045_000n, true);
    new DataView(mbasisBuf.buffer).setBigInt64(0x0d8, 1_800_000_000n - 30_000n, true); // due!
    // (b) Active healthy ETN (not due yet)
    const etnBuf = makeStructuredSeriesBuffer({
      seriesId: 102n,
      templateKind: TEMPLATE_ETN,
      status: SERIES_STATUS_ACTIVE,
    });
    new DataView(etnBuf.buffer).setBigUint64(0x090, 1_120_000n, true);
    new DataView(etnBuf.buffer).setBigInt64(0x0c0, 1_800_500_000n, true);
    new DataView(etnBuf.buffer).setBigInt64(0x0c8, 1_800_100_000n, true);
    // (c) Active autocallable with circuit breaker tripped AND nextObsTsS due
    const trippedBuf = makeStructuredSeriesBuffer({
      seriesId: 103n,
      templateKind: TEMPLATE_SOL_AUTOCALLABLE,
      status: SERIES_STATUS_ACTIVE,
    });
    new DataView(trippedBuf.buffer).setBigUint64(0x090, 980_000n, true);
    new DataView(trippedBuf.buffer).setBigInt64(0x0c8, 1_799_999_000n, true); // due!
    trippedBuf[0x1d7] = 1; // circuit_breaker_tripped
    // (d) Settled series (should be excluded from /api/defi/nav-feeds active list)
    const settledSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: 104n,
      templateKind: TEMPLATE_MBASIS_SOL,
      status: SERIES_STATUS_SETTLED,
    });

    // Fair-Genesis auctions for watcher readiness:
    const makeAuctionBuf = (opts: {
      id: bigint;
      phase: number;
      wMaxSlot?: bigint;
      challengeEndSlot?: bigint;
      teeSlashed?: boolean;
      allocatedLots?: bigint;
      escrowedUsdc?: bigint;
      polUsdc?: bigint;
    }): Uint8Array => {
      const buf = new Uint8Array(FAIR_GENESIS_AUCTION_SIZE);
      const av = new DataView(buf.buffer);
      av.setBigUint64(0x000, DISC_FAIR_GENESIS_AUCTION, true);
      av.setBigUint64(0x008, opts.id, true);
      av.setBigUint64(0x0e8, opts.allocatedLots ?? 0n, true);
      av.setBigUint64(0x110, opts.escrowedUsdc ?? 0n, true);
      av.setBigUint64(0x120, opts.polUsdc ?? 0n, true);
      av.setBigUint64(0x158, opts.wMaxSlot ?? 0n, true);
      av.setBigUint64(0x168, opts.challengeEndSlot ?? 0n, true);
      av.setUint8(0x1a4, opts.phase);
      av.setUint8(0x1a7, opts.teeSlashed ? 1 : 0);
      return buf;
    };
    // Current slot = 2_000
    const auctChallengeBuf = makeAuctionBuf({ id: 501n, phase: 2, challengeEndSlot: 2_040n });
    const auctOfflineTeeBuf = makeAuctionBuf({ id: 502n, phase: 1, wMaxSlot: 1_900n }); // 2000 > 1950
    const auctAbortedPolBuf = makeAuctionBuf({
      id: 503n,
      phase: 5,
      teeSlashed: true,
      allocatedLots: 0n,
      escrowedUsdc: 0n,
      polUsdc: 750_000_000n,
    });

    const entries: Array<{ disc: bigint; pk: Uint8Array; raw: Uint8Array }> = [
      {
        disc: DISC_GLOBAL_CONFIG,
        pk: Keypair.generate().publicKey.toBytes(),
        raw: makeGlobalCfgBuf(GLOBAL_FLAG_FLOAT_DOLLAR_SCALE | GLOBAL_FLAG_BAM_ENABLED | GLOBAL_FLAG_BAM_PRIORITY_REBATE, 1_800_000_000n),
      },
      {
        disc: DISC_GOVERNANCE_TIMELOCK,
        pk: Keypair.generate().publicKey.toBytes(),
        raw: makeTimelockBuf(BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE, 7, 25),
      },
      { disc: DISC_TRANCHE_VAULT, pk: sitgPk, raw: sitgBuf },
      { disc: DISC_TRANCHE_VAULT, pk: mtailPk, raw: mtailEpochMismatchBuf },
      { disc: DISC_TRANCHE_VAULT, pk: mlpPk, raw: mlpHealthyBuf },
      { disc: DISC_TRANCHE_VAULT, pk: seniorPk, raw: seniorBuf },
      { disc: DISC_WITHDRAW_TICKET, pk: staleTicketPk, raw: staleTicketBuf },
      { disc: DISC_WITHDRAW_TICKET, pk: settledTicketPk, raw: settledTicketBuf },
      { disc: DISC_OP_AMM_POOL_STATE, pk: deriveOpAmmPoolPda(7)[0].toBytes(), raw: poolBuf },
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(101n)[0].toBytes(), raw: mbasisBuf },
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(102n)[0].toBytes(), raw: etnBuf },
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(103n)[0].toBytes(), raw: trippedBuf },
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(104n)[0].toBytes(), raw: settledSeriesBuf },
      { disc: DISC_FAIR_GENESIS_AUCTION, pk: Keypair.generate().publicKey.toBytes(), raw: auctChallengeBuf },
      { disc: DISC_FAIR_GENESIS_AUCTION, pk: Keypair.generate().publicKey.toBytes(), raw: auctOfflineTeeBuf },
      { disc: DISC_FAIR_GENESIS_AUCTION, pk: Keypair.generate().publicKey.toBytes(), raw: auctAbortedPolBuf },
    ];

    const byPk = new Map<string, Uint8Array>();
    for (const e of entries) byPk.set(pubkeyToBase58(e.pk), e.raw);

    const mockArena = {
      slot: () => 2_000,
      readAccount(pkBytes: Uint8Array): Uint8Array | null {
        return byPk.get(pubkeyToBase58(pkBytes)) ?? null;
      },
      readSmallIntoScratch(pkBytes: Uint8Array, _maxBytes: number): Uint8Array | null {
        return byPk.get(pubkeyToBase58(pkBytes)) ?? null;
      },
      listAccountsByDisc(disc: bigint): Uint8Array[] {
        return entries.filter((e) => e.disc === disc).map((e) => e.pk);
      },
    } as unknown as SvmArena;

    // 4a. Protocol config scale & BAM ACE projection
    const protoCfg = buildProtocolScaleAndBamAceConfig(mockArena);
    expect(protoCfg.isDollarFloatScale).toBe(true);
    expect(protoCfg.floatScaleCapUsd).toBe(FLOAT_SCALE_CAP_DOLLAR_USD);
    expect(protoCfg.bamAceConfig).toEqual({
      enabled: true,
      tierFlags: BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE,
      makerRebateBoostBps: 7,
      minTipLamportsK: 25,
    });

    // Cent-scale default when GlobalConfig has flag unset
    const emptyArena = {
      slot: () => 100,
      readAccount: () => null,
      readSmallIntoScratch: () => null,
      listAccountsByDisc: () => [],
    } as unknown as SvmArena;
    const defaultCfg = buildProtocolScaleAndBamAceConfig(emptyArena);
    expect(defaultCfg.isDollarFloatScale).toBe(false);
    expect(defaultCfg.floatScaleCapUsd).toBe(FLOAT_SCALE_CAP_CENT_USD);
    expect(defaultCfg.bamAceConfig.enabled).toBe(false);

    // 4b. GET /api/defi/nav-feeds projection
    const navFeeds = buildDefiNavFeeds(mockArena, MERIDIAN_STRUCTURED_PROGRAM_ID, 1_800_000_000);
    expect(navFeeds.activeStructuredProgramId).toBe(MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58());
    expect(navFeeds.slot).toBe(2_000);
    expect(navFeeds.tranches.length).toBe(4);

    const feedSitg = navFeeds.tranches.find((t) => t.trancheKind === 0)!;
    const feedMtail = navFeeds.tranches.find((t) => t.trancheKind === 1)!;
    const feedMlp = navFeeds.tranches.find((t) => t.trancheKind === 2)!;
    const feedSenior = navFeeds.tranches.find((t) => t.trancheKind === 3)!;

    expect(feedSitg.conservativeCollateralPriceMicro).toBe("0");
    expect(feedSitg.recommendedLtvBps).toBe(0);
    expect(feedSitg.kaminoLtvBps).toBe(0);
    expect(feedSitg.marginfiAssetWeightInitBps).toBe(0);
    // mTAIL epoch mismatch -> fail-closed conservative price = 0 & LTV = 0!
    expect(feedMtail.epochRotationPending).toBe(true);
    expect(feedMtail.conservativeCollateralPriceMicro).toBe("0");
    expect(feedMtail.recommendedLtvBps).toBe(0);
    expect(feedMtail.kaminoLtvBps).toBe(0);
    expect(feedMtail.marginfiAssetWeightInitBps).toBe(0);
    // mLP healthy -> ERC-4626 virtual offset ((2.2T + 1M)*1M / (2T + 1M) = 1_099_999) & 6500/6000 LTV
    expect(feedMlp.conservativeCollateralPriceMicro).toBe("1099999");
    expect(feedMlp.recommendedLtvBps).toBe(6_500);
    expect(feedMlp.kaminoLtvBps).toBe(6_000);
    expect(feedMlp.marginfiAssetWeightInitBps).toBe(6_000);
    // mUSD-Senior healthy -> ERC-4626 virtual offset ((4.2T + 1M)*1M / (4T + 1M) = 1_049_999) & 9000/8500 LTV
    expect(feedSenior.conservativeCollateralPriceMicro).toBe("1049999");
    expect(feedSenior.recommendedLtvBps).toBe(9_000);
    expect(feedSenior.kaminoLtvBps).toBe(8_500);
    expect(feedSenior.marginfiAssetWeightInitBps).toBe(8_500);
    expect(feedSenior.depositTvlCapMicro).toBe("10000000000000");
    expect(feedSenior.tvlCapUtilizationBps).toBe(4_200);
    expect(feedSenior.isSeniorTbillMode).toBe(true);

    // Structured notes: only active series (101, 102, 103); settled 104 excluded
    expect(navFeeds.structuredNotes.map((n) => n.seriesId)).toEqual(["101", "102", "103"]);
    const feedMbasis = navFeeds.structuredNotes.find((n) => n.seriesId === "101")!;
    const feedEtn = navFeeds.structuredNotes.find((n) => n.seriesId === "102")!;
    const feedTripped = navFeeds.structuredNotes.find((n) => n.seriesId === "103")!;
    expect(feedMbasis.conservativeCollateralPriceMicro).toBe("1045000");
    expect(feedMbasis.recommendedLtvBps).toBe(9_000);
    expect(feedMbasis.kaminoLtvBps).toBe(8_000);
    expect(feedMbasis.marginfiAssetWeightInitBps).toBe(8_000);
    // Squared ETN (marketId=9, S0=$160, live spot=$176 -> (176/160)^2 = 1.21 -> 1_210_000)
    expect(feedEtn.conservativeCollateralPriceMicro).toBe("1210000");
    expect(feedEtn.recommendedLtvBps).toBe(9_000);
    expect(feedEtn.kaminoLtvBps).toBe(5_500);
    expect(feedEtn.marginfiAssetWeightInitBps).toBe(5_500);
    expect(feedTripped.conservativeCollateralPriceMicro).toBe("0");
    expect(feedTripped.recommendedLtvBps).toBe(0);
    expect(feedTripped.kaminoLtvBps).toBe(0);

    expect(navFeeds.opAmmPools.length).toBe(1);
    expect(navFeeds.opAmmPools[0]!.maxPoolTvlCapMicro).toBe("5000000000000");
    expect(navFeeds.opAmmPools[0]!.activeUnderwrittenPrincipalMicro).toBe("1500000000000");
    expect(navFeeds.opAmmPools[0]!.tvlCapUtilizationBps).toBe(3_000);

    // 4c. GET /api/watcher/status projection
    const watcher = buildWatcherReadiness(mockArena, { nowTsS: 1_800_000_000 });
    expect(watcher.slot).toBe(2_000);
    expect(watcher.nowTsS).toBe(1_800_000_000);
    expect(watcher.healthy).toBe(false);
    expect(watcher.genesis.totalAuctions).toBe(3);
    expect(watcher.genesis.challengeWindowActiveCount).toBe(1);
    expect(watcher.genesis.challengeWindowActiveIds).toEqual(["501"]);
    expect(watcher.genesis.teeSlashedCount).toBe(1);
    expect(watcher.genesis.offlineTeeTimeoutCandidateCount).toBe(1);
    expect(watcher.genesis.offlineTeeTimeoutCandidateIds).toEqual(["502"]);
    expect(watcher.genesis.abortedPolSweepCandidateCount).toBe(1);
    expect(watcher.genesis.abortedPolSweepCandidateIds).toEqual(["503"]);
    expect(watcher.tranches.totalVaults).toBe(4);
    expect(watcher.tranches.pendingEpochRotationCount).toBe(1);
    expect(watcher.tranches.pendingEpochRotationKinds).toEqual([1]);
    expect(watcher.tranches.staleWithdrawTicketCount).toBe(1);
    expect(watcher.tranches.staleWithdrawTicketPubkeys).toEqual([pubkeyToBase58(staleTicketPk)]);
    expect(watcher.structured.activeSeriesCount).toBe(3);
    expect(watcher.structured.observationDueCount).toBe(2);
    expect(watcher.structured.observationDueSeriesIds).toEqual(["101", "103"]);
    expect(watcher.actionRequiredCount).toBe(6); // 1 offline TEE + 1 POL sweep + 1 epoch rot + 1 stale ticket + 2 obs due

    const cleanWatcher = buildWatcherReadiness(emptyArena);
    expect(cleanWatcher.healthy).toBe(true);
    expect(cleanWatcher.actionRequiredCount).toBe(0);
  });

  test("[Phase 2 Round-1 · CR P1-2] buildDefiNavFeeds conservative withdrawable NAV, SITG $0, anomaly cooldown & expired/stale-basis fail-closed gates", () => {
    const nowTsS = 1_800_100_000;
    const globalCfgBuf = new Uint8Array(GLOBAL_CONFIG_SIZE);
    const gv = new DataView(globalCfgBuf.buffer);
    gv.setBigUint64(0x000, DISC_GLOBAL_CONFIG, true);
    gv.setBigUint64(0x0d8, 0n, true);
    gv.setBigInt64(0x0e0, 160_000_000n, true); // live SOL spot for `[For P1-1]` all-template gate
    gv.setBigInt64(0x118, BigInt(nowTsS), true);

    // 1. mLP with negative unrealized PnL (-$200k) and pending loss reserve ($100k)
    //    realized=$2.2M, totalShares=2M -> raw NAV=$1.10, withdrawable=$1.9M -> conservative=$0.95 (950_000)
    const mlpLossBuf = makeTrancheBuffer({
      trancheKind: 2,
      totalShares: 2_000_000_000_000n,
      realizedEquityMicro: 2_200_000_000_000n,
      shareEpoch: 1n,
      activeMintEpoch: 1n,
    });
    const mlpLossView = new DataView(mlpLossBuf.buffer);
    mlpLossView.setBigInt64(240, -200_000_000_000n, true); // unrealizedPnlInvMicro
    mlpLossView.setBigUint64(248, 100_000_000_000n, true); // pendingLossReserveMicro

    // 2. mUSD-Senior with positive unrealized PnL (+$500k) and $0 pending loss
    //    Positive uPnL MUST NOT inflate conservative collateral price (stays $1.00 = 1_000_000)
    const seniorPosUpnlBuf = makeTrancheBuffer({
      trancheKind: 3,
      totalShares: 4_000_000_000_000n,
      realizedEquityMicro: 4_000_000_000_000n,
      shareEpoch: 1n,
      activeMintEpoch: 1n,
    });
    new DataView(seniorPosUpnlBuf.buffer).setBigInt64(240, 500_000_000_000n, true);

    // 3. mTAIL where negUpnl + pendingLoss >= realizedEquity -> withdrawableEq = 0 -> fail closed
    const mtailWipedByReserveBuf = makeTrancheBuffer({
      trancheKind: 1,
      totalShares: 1_000_000_000_000n,
      realizedEquityMicro: 500_000_000_000n,
      shareEpoch: 1n,
      activeMintEpoch: 1n,
    });
    const mtailView = new DataView(mtailWipedByReserveBuf.buffer);
    mtailView.setBigInt64(240, -300_000_000_000n, true);
    mtailView.setBigUint64(248, 250_000_000_000n, true);

    // 4. SITG with healthy equity -> non-pledgeable -> MUST fail closed to "0" & 0 LTV
    const sitgBuf = makeTrancheBuffer({
      trancheKind: 0,
      totalShares: 5_000_000_000_000n,
      realizedEquityMicro: 5_000_000_000_000n,
      shareEpoch: 1n,
      activeMintEpoch: 1n,
    });

    // 5. Structured notes:
    // (a) Expired active ETN (expiryTsS === nowTsS) -> fail closed
    const expiredNoteBuf = makeStructuredSeriesBuffer({
      seriesId: 201n,
      templateKind: TEMPLATE_ETN,
      status: SERIES_STATUS_ACTIVE,
    });
    new DataView(expiredNoteBuf.buffer).setBigUint64(0x090, 1_150_000n, true);
    new DataView(expiredNoteBuf.buffer).setBigInt64(0x0c0, BigInt(nowTsS), true);

    // (b) Stale-basis mBASIS-SOL (nowTsS - lastFundingCheckTsS === 86_401 > 86_400) -> fail closed
    const staleBasisBuf = makeStructuredSeriesBuffer({
      seriesId: 202n,
      templateKind: TEMPLATE_MBASIS_SOL,
      status: SERIES_STATUS_ACTIVE,
    });
    new DataView(staleBasisBuf.buffer).setBigUint64(0x090, 1_030_000n, true);
    new DataView(staleBasisBuf.buffer).setBigInt64(0x0d8, BigInt(nowTsS - 86_401), true);

    // (c) Soft-stale boundary mBASIS-SOL (nowTsS - lastFundingCheckTsS === 86_400 -> 90% markdown = 927_000)
    const freshBasisBuf = makeStructuredSeriesBuffer({
      seriesId: 203n,
      templateKind: TEMPLATE_MBASIS_SOL,
      status: SERIES_STATUS_ACTIVE,
    });
    new DataView(freshBasisBuf.buffer).setBigUint64(0x090, 1_030_000n, true);
    new DataView(freshBasisBuf.buffer).setBigInt64(0x0d8, BigInt(nowTsS - 86_400), true);

    const makeArena = (extra: Array<{ disc: bigint; pk: Uint8Array; raw: Uint8Array }> = []): SvmArena => {
      const rows = [
        { disc: DISC_GLOBAL_CONFIG, pk: Keypair.generate().publicKey.toBytes(), raw: globalCfgBuf },
        { disc: DISC_TRANCHE_VAULT, pk: Keypair.generate().publicKey.toBytes(), raw: sitgBuf },
        { disc: DISC_TRANCHE_VAULT, pk: Keypair.generate().publicKey.toBytes(), raw: mtailWipedByReserveBuf },
        { disc: DISC_TRANCHE_VAULT, pk: Keypair.generate().publicKey.toBytes(), raw: mlpLossBuf },
        { disc: DISC_TRANCHE_VAULT, pk: Keypair.generate().publicKey.toBytes(), raw: seniorPosUpnlBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(201n)[0].toBytes(), raw: expiredNoteBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(202n)[0].toBytes(), raw: staleBasisBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(203n)[0].toBytes(), raw: freshBasisBuf },
        ...extra,
      ];
      const byPk = new Map<string, Uint8Array>();
      for (const r of rows) byPk.set(pubkeyToBase58(r.pk), r.raw);
      return {
        slot: () => 5_000,
        readAccount: (pk: Uint8Array) => byPk.get(pubkeyToBase58(pk)) ?? null,
        readSmallIntoScratch: (pk: Uint8Array) => byPk.get(pubkeyToBase58(pk)) ?? null,
        listAccountsByDisc: (disc: bigint) => rows.filter((r) => r.disc === disc).map((r) => r.pk),
      } as unknown as SvmArena;
    };

    const feeds = buildDefiNavFeeds(makeArena(), MERIDIAN_STRUCTURED_PROGRAM_ID, nowTsS);
    const sitg = feeds.tranches.find((t) => t.trancheKind === 0)!;
    const mtail = feeds.tranches.find((t) => t.trancheKind === 1)!;
    const mlp = feeds.tranches.find((t) => t.trancheKind === 2)!;
    const senior = feeds.tranches.find((t) => t.trancheKind === 3)!;

    // SITG strictly fail-closed
    expect(sitg.conservativeCollateralPriceMicro).toBe("0");
    expect(sitg.recommendedLtvBps).toBe(0);
    expect(sitg.kaminoLtvBps).toBe(0);
    expect(sitg.marginfiAssetWeightInitBps).toBe(0);

    // mLP deducts negative uPnL + pendingLossReserve -> 950_000 (below raw navPerShareMicro 1_100_000)
    expect(mlp.navPerShareMicro).toBe("1100000");
    expect(mlp.conservativeCollateralPriceMicro).toBe("950000");
    expect(mlp.recommendedLtvBps).toBe(6_500);
    expect(mlp.kaminoLtvBps).toBe(6_000);
    expect(mlp.marginfiAssetWeightInitBps).toBe(6_000);

    // mUSD-Senior ignores positive uPnL -> stays 1_000_000
    expect(senior.conservativeCollateralPriceMicro).toBe("1000000");
    expect(senior.recommendedLtvBps).toBe(9_000);
    expect(senior.kaminoLtvBps).toBe(8_500);

    // mTAIL withdrawableEq === 0 -> fail-closed
    expect(mtail.conservativeCollateralPriceMicro).toBe("0");
    expect(mtail.recommendedLtvBps).toBe(0);
    expect(mtail.kaminoLtvBps).toBe(0);
    expect(mtail.marginfiAssetWeightInitBps).toBe(0);

    // Expired & stale-basis structured notes fail closed; fresh basis stays healthy
    const expiredFeed = feeds.structuredNotes.find((n) => n.seriesId === "201")!;
    const staleBasisFeed = feeds.structuredNotes.find((n) => n.seriesId === "202")!;
    const freshBasisFeed = feeds.structuredNotes.find((n) => n.seriesId === "203")!;
    expect(expiredFeed.conservativeCollateralPriceMicro).toBe("0");
    expect(expiredFeed.recommendedLtvBps).toBe(0);
    expect(expiredFeed.kaminoLtvBps).toBe(0);
    expect(expiredFeed.marginfiAssetWeightInitBps).toBe(0);
    expect(staleBasisFeed.conservativeCollateralPriceMicro).toBe("0");
    expect(staleBasisFeed.recommendedLtvBps).toBe(0);
    expect(staleBasisFeed.kaminoLtvBps).toBe(0);
    expect(staleBasisFeed.marginfiAssetWeightInitBps).toBe(0);
    // Soft-stale boundary (age === 86_400s in 10h..=24h window) -> 90% markdown = 927_000
    expect(freshBasisFeed.conservativeCollateralPriceMicro).toBe("927000");
    expect(freshBasisFeed.recommendedLtvBps).toBe(9_000);
    expect(freshBasisFeed.kaminoLtvBps).toBe(8_000);

    // Anomaly cooldown active -> ALL tranches AND structured notes fail closed to "0" & 0 LTV!
    const clusterHaltBuf = new Uint8Array(CORRELATION_CLUSTER_SIZE);
    const cv = new DataView(clusterHaltBuf.buffer);
    cv.setBigUint64(0, DISC_CORRELATION_CLUSTER, true);
    cv.setUint8(87, CLUSTER_FLAG_ANOMALY_HALT);
    const haltedFeeds = buildDefiNavFeeds(
      makeArena([
        { disc: DISC_CORRELATION_CLUSTER, pk: Keypair.generate().publicKey.toBytes(), raw: clusterHaltBuf },
      ]),
      MERIDIAN_STRUCTURED_PROGRAM_ID,
      nowTsS
    );
    for (const t of haltedFeeds.tranches) {
      expect(t.conservativeCollateralPriceMicro).toBe("0");
      expect(t.recommendedLtvBps).toBe(0);
      expect(t.kaminoLtvBps).toBe(0);
      expect(t.marginfiAssetWeightInitBps).toBe(0);
    }
    for (const n of haltedFeeds.structuredNotes) {
      expect(n.conservativeCollateralPriceMicro).toBe("0");
      expect(n.recommendedLtvBps).toBe(0);
      expect(n.kaminoLtvBps).toBe(0);
      expect(n.marginfiAssetWeightInitBps).toBe(0);
    }

    // MarketRiskLedger anomaly cooldown active -> also fails closed all tranches & structured notes!
    const ledgerCooldownBuf = new Uint8Array(MARKET_RISK_LEDGER_SIZE);
    const lv = new DataView(ledgerCooldownBuf.buffer);
    lv.setBigUint64(0, DISC_MARKET_RISK_LEDGER, true);
    lv.setBigInt64(112, BigInt(nowTsS + 600), true); // anomalyCooldownUntilTsS > nowTsS
    lv.setUint8(121, 1); // inAnomalyCooldown = true
    const cooldownFeeds = buildDefiNavFeeds(
      makeArena([
        { disc: DISC_MARKET_RISK_LEDGER, pk: Keypair.generate().publicKey.toBytes(), raw: ledgerCooldownBuf },
      ]),
      MERIDIAN_STRUCTURED_PROGRAM_ID,
      nowTsS
    );
    for (const t of cooldownFeeds.tranches) {
      expect(t.conservativeCollateralPriceMicro).toBe("0");
      expect(t.recommendedLtvBps).toBe(0);
      expect(t.kaminoLtvBps).toBe(0);
      expect(t.marginfiAssetWeightInitBps).toBe(0);
    }
    for (const n of cooldownFeeds.structuredNotes) {
      expect(n.conservativeCollateralPriceMicro).toBe("0");
      expect(n.recommendedLtvBps).toBe(0);
      expect(n.kaminoLtvBps).toBe(0);
      expect(n.marginfiAssetWeightInitBps).toBe(0);
    }
  });

  test("[Phase 2 Round-2 · For P1-1 / CR P2-1 / Adv P1-7/P1-8] SeriesPoolBinding/NoteReceipt pool decoders, ERC-4626 offset, full MTM & stress LTV parity", () => {
    // 1. StructuredNoteSeries earlyExitFeeBps 14-bit mask + seriesPoolBound (bit 15) + seriesPoolCapTracked (bit 14)
    const boundSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: 301n,
      templateKind: TEMPLATE_SOL_AUTOCALLABLE,
      status: SERIES_STATUS_ACTIVE,
    });
    new DataView(boundSeriesBuf.buffer).setUint16(
      0x0f4,
      15 | SERIES_FEE_FLAG_POOL_BOUND | SERIES_FEE_FLAG_CAP_TRACKED,
      true
    );
    const boundSeriesDec = decodeStructuredNoteSeries(boundSeriesBuf);
    expect(boundSeriesDec.earlyExitFeeBps).toBe(15);
    expect(boundSeriesDec.seriesPoolBound).toBe(true);
    expect(boundSeriesDec.seriesPoolCapTracked).toBe(true);

    // 2. NoteReceiptAccount boundPoolFlags (@0xb3) & boundPoolId (@0xb4)
    const receiptBuf = new Uint8Array(NOTE_RECEIPT_ACCOUNT_SIZE);
    const rv = new DataView(receiptBuf.buffer);
    rv.setBigUint64(0x00, DISC_NOTE_RECEIPT_ACCOUNT, true);
    rv.setBigUint64(0x48, 301n, true);
    rv.setUint8(0xb3, RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED);
    rv.setUint16(0xb4, 7, true);
    const receiptDec = decodeNoteReceiptAccount(receiptBuf);
    expect(receiptDec.seriesId).toBe("301");
    expect(receiptDec.boundPoolFlags).toBe(RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED);
    expect(receiptDec.boundPoolId).toBe(7);

    // 3. SeriesPoolBinding (32 B) decoder
    const spbBuf = new Uint8Array(SERIES_POOL_BINDING_SIZE);
    const spbv = new DataView(spbBuf.buffer);
    spbv.setBigUint64(0x00, DISC_SERIES_POOL_BINDING, true);
    spbv.setBigUint64(0x08, 301n, true);
    spbv.setUint16(0x10, 7, true);
    spbv.setUint8(0x12, RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED);
    spbv.setUint8(0x13, 253);
    spbv.setBigUint64(0x18, 2_500_000_000n, true);
    const spbDec = decodeSeriesPoolBinding(spbBuf);
    expect(spbDec.seriesId).toBe("301");
    expect(spbDec.boundPoolId).toBe(7);
    expect(spbDec.flags).toBe(RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED);
    expect(spbDec.bump).toBe(253);
    expect(spbDec.activePrincipalMicro).toBe("2500000000");

    // 4. Full buildDefiNavFeeds MTM, ERC-4626 donation resistance, mBASIS regimes, ETN & Autocallable
    const nowTsS = 1_800_200_000;
    const makeCfg = (solSpotMicro: bigint): Uint8Array => {
      const buf = new Uint8Array(GLOBAL_CONFIG_SIZE);
      const gv = new DataView(buf.buffer);
      gv.setBigUint64(0x000, DISC_GLOBAL_CONFIG, true);
      gv.setBigUint64(0x0d8, 0n, true);
      gv.setBigInt64(0x0e0, solSpotMicro, true);
      gv.setBigInt64(0x118, BigInt(nowTsS), true);
      return buf;
    };

    // 1-share donation vault -> ERC-4626 virtual offset caps price dramatically below naive $1B/share
    const donationVaultBuf = makeTrancheBuffer({
      trancheKind: 3,
      totalShares: 1n,
      realizedEquityMicro: 1_000_000_000n, // $1,000 donated to 1 micro-share
      shareEpoch: 1n,
      activeMintEpoch: 1n,
    });
    const expectedDonationPrice =
      ((1_000_000_000n + 1_000_000n) * 1_000_000n) / (1n + 1_000_000n);

    // mBASIS-SOL: (a) missing ts (0), (b) future ts (now + 31), (c) soft-stale (age 50_000s -> 90%)
    const mbasisMissingBuf = makeStructuredSeriesBuffer({
      seriesId: 401n,
      templateKind: TEMPLATE_MBASIS_SOL,
      status: SERIES_STATUS_ACTIVE,
    });
    new DataView(mbasisMissingBuf.buffer).setBigUint64(0x090, 1_050_000n, true);
    new DataView(mbasisMissingBuf.buffer).setBigInt64(0x0d8, 0n, true);

    const mbasisFutureBuf = makeStructuredSeriesBuffer({
      seriesId: 402n,
      templateKind: TEMPLATE_MBASIS_SOL,
      status: SERIES_STATUS_ACTIVE,
    });
    new DataView(mbasisFutureBuf.buffer).setBigUint64(0x090, 1_050_000n, true);
    new DataView(mbasisFutureBuf.buffer).setBigInt64(0x0d8, BigInt(nowTsS + 31), true);

    const mbasisSoftStaleBuf = makeStructuredSeriesBuffer({
      seriesId: 403n,
      templateKind: TEMPLATE_MBASIS_SOL,
      status: SERIES_STATUS_ACTIVE,
    });
    new DataView(mbasisSoftStaleBuf.buffer).setBigUint64(0x090, 1_050_000n, true);
    new DataView(mbasisSoftStaleBuf.buffer).setBigInt64(0x0d8, BigInt(nowTsS - 50_000), true);

    // Linear ETN (legs[1].marketId = 1, S0 = $160) & Squared ETN (legs[1].marketId = 9, S0 = $160)
    const linearEtnBuf = makeStructuredSeriesBuffer({
      seriesId: 404n,
      templateKind: TEMPLATE_ETN,
      status: SERIES_STATUS_ACTIVE,
      legStrikeMicro: 160_000_000n,
    });
    new DataView(linearEtnBuf.buffer).setUint16(0x120, 1, true); // linear marketId != 9

    const sqEtnBuf = makeStructuredSeriesBuffer({
      seriesId: 405n,
      templateKind: TEMPLATE_ETN,
      status: SERIES_STATUS_ACTIVE,
      legStrikeMicro: 160_000_000n,
    });

    const futureExpiryTsS = BigInt(nowTsS + 86_400 * 30);

    // Knocked-in Autocallable (S0 = $160, strike = $160, spot = $100 -> MTM = $0.625 = 625_000 < par & nav $1.08)
    const autocallKiBuf = makeStructuredSeriesBuffer({
      seriesId: 406n,
      templateKind: TEMPLATE_SOL_AUTOCALLABLE,
      status: SERIES_STATUS_ACTIVE,
      expiryTsS: futureExpiryTsS,
      strikePriceMicro: 160_000_000n,
      barrierKiMicro: 120_000_000n,
    });
    new DataView(autocallKiBuf.buffer).setBigUint64(0x090, 1_080_000n, true);
    autocallKiBuf[0x1d5] = 1; // knock_in_triggered

    // Active PPN with inflated nav $1.15 -> capped at $1.00 par (1_000_000)
    const ppnBuf = makeStructuredSeriesBuffer({
      seriesId: 407n,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
      expiryTsS: futureExpiryTsS,
    });
    new DataView(ppnBuf.buffer).setBigUint64(0x090, 1_150_000n, true);

    // Reverse Convertible (strike = $160, spot = $100 -> 625_000)
    const rcBuf = makeStructuredSeriesBuffer({
      seriesId: 408n,
      templateKind: TEMPLATE_REVERSE_CONVERTIBLE,
      status: SERIES_STATUS_ACTIVE,
      expiryTsS: futureExpiryTsS,
      strikePriceMicro: 160_000_000n,
    });
    new DataView(rcBuf.buffer).setBigUint64(0x090, 1_020_000n, true);

    // Covered Call (S0=$160 via leg0 strike, strike=$180, spot=$100 -> 625_000)
    const ccBuf = makeStructuredSeriesBuffer({
      seriesId: 409n,
      templateKind: TEMPLATE_SOL_COVERED_CALL,
      status: SERIES_STATUS_ACTIVE,
      expiryTsS: futureExpiryTsS,
      strikePriceMicro: 180_000_000n,
    });
    new DataView(ccBuf.buffer).setBigUint64(0x100 + 0x10, 160_000_000n, true); // leg0 strike = S0

    // Leveraged Booster (S0=$160, barrierKi=$120, strike=$200, spot=$100 -> collared=$120 -> 1 + 2*(120-160)/160 = 0.50 -> 500_000)
    const boosterBuf = makeStructuredSeriesBuffer({
      seriesId: 410n,
      templateKind: TEMPLATE_LEVERAGED_BOOSTER,
      status: SERIES_STATUS_ACTIVE,
      expiryTsS: futureExpiryTsS,
      strikePriceMicro: 200_000_000n,
      barrierKiMicro: 120_000_000n,
    });
    new DataView(boosterBuf.buffer).setBigUint64(0x100 + 0x10, 160_000_000n, true);

    const buildMock = (spotMicro: bigint, stress = false): SvmArena => {
      const vBuf = new Uint8Array(donationVaultBuf);
      if (stress) vBuf[176] = 1; // in_stress_mode
      const rows = [
        { disc: DISC_GLOBAL_CONFIG, pk: Keypair.generate().publicKey.toBytes(), raw: makeCfg(spotMicro) },
        { disc: DISC_TRANCHE_VAULT, pk: Keypair.generate().publicKey.toBytes(), raw: vBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(401n)[0].toBytes(), raw: mbasisMissingBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(402n)[0].toBytes(), raw: mbasisFutureBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(403n)[0].toBytes(), raw: mbasisSoftStaleBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(404n)[0].toBytes(), raw: linearEtnBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(405n)[0].toBytes(), raw: sqEtnBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(406n)[0].toBytes(), raw: autocallKiBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(407n)[0].toBytes(), raw: ppnBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(408n)[0].toBytes(), raw: rcBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(409n)[0].toBytes(), raw: ccBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(410n)[0].toBytes(), raw: boosterBuf },
      ];
      const byPk = new Map<string, Uint8Array>();
      for (const r of rows) byPk.set(pubkeyToBase58(r.pk), r.raw);
      return {
        slot: () => 6_000,
        readAccount: (pk: Uint8Array) => byPk.get(pubkeyToBase58(pk)) ?? null,
        readSmallIntoScratch: (pk: Uint8Array) => byPk.get(pubkeyToBase58(pk)) ?? null,
        listAccountsByDisc: (disc: bigint) => rows.filter((r) => r.disc === disc).map((r) => r.pk),
      } as unknown as SvmArena;
    };

    const at100 = buildDefiNavFeeds(buildMock(100_000_000n, false), MERIDIAN_STRUCTURED_PROGRAM_ID, nowTsS);
    expect(at100.tranches[0]!.conservativeCollateralPriceMicro).toBe(expectedDonationPrice.toString());
    const byId = (id: string) => at100.structuredNotes.find((n) => n.seriesId === id)!;
    // mBASIS missing & future -> fail closed ($0, 0 LTV); soft-stale -> 90% = 945_000
    expect(byId("401").conservativeCollateralPriceMicro).toBe("0");
    expect(byId("401").recommendedLtvBps).toBe(0);
    expect(byId("402").conservativeCollateralPriceMicro).toBe("0");
    expect(byId("402").recommendedLtvBps).toBe(0);
    expect(byId("403").conservativeCollateralPriceMicro).toBe("945000");
    expect(byId("403").recommendedLtvBps).toBe(9_000);
    // Linear ETN: 100/160 = 625_000; Squared ETN: (100/160)^2 = 390_625
    expect(byId("404").conservativeCollateralPriceMicro).toBe("625000");
    expect(byId("405").conservativeCollateralPriceMicro).toBe("390625");
    // Knocked-in Autocallable, RC, CC drop to 625_000; Booster drops to 500_000; PPN capped at $1.00 par
    expect(byId("406").conservativeCollateralPriceMicro).toBe("625000");
    expect(byId("407").conservativeCollateralPriceMicro).toBe("1000000");
    expect(byId("408").conservativeCollateralPriceMicro).toBe("625000");
    expect(byId("409").conservativeCollateralPriceMicro).toBe("625000");
    expect(byId("410").conservativeCollateralPriceMicro).toBe("500000");

    // Missing live groupSpotMicro (0) -> ALL active structured notes fail closed ($0, 0 LTV)
    const noSpot = buildDefiNavFeeds(buildMock(0n, false), MERIDIAN_STRUCTURED_PROGRAM_ID, nowTsS);
    for (const id of ["403", "404", "405", "406", "407", "408", "409", "410"]) {
      const f = noSpot.structuredNotes.find((n) => n.seriesId === id)!;
      expect(f.conservativeCollateralPriceMicro).toBe("0");
      expect(f.recommendedLtvBps).toBe(0);
      expect(f.kaminoLtvBps).toBe(0);
    }

    // Stress mode -> 50% conservative stress LTV haircut across tranches & structured notes
    const stressed = buildDefiNavFeeds(buildMock(100_000_000n, true), MERIDIAN_STRUCTURED_PROGRAM_ID, nowTsS);
    expect(stressed.tranches[0]!.recommendedLtvBps).toBe(4_500);
    expect(stressed.tranches[0]!.kaminoLtvBps).toBe(4_250);
    const stressedPpn = stressed.structuredNotes.find((n) => n.seriesId === "407")!;
    expect(stressedPpn.recommendedLtvBps).toBe(4_500);
    expect(stressedPpn.kaminoLtvBps).toBe(4_000);
  });

  test("[Phase 2 Round-3 · P2-IT3] SeriesPoolBinding PDA/projection, nav-feeds fail-closed gates & autoProvisionStage2And3Accounts", () => {
    // 1. deriveSeriesPoolBindingPda parity with SDK (PublicKey & Uint8Array inputs)
    expect(SEED_SERIES_POOL.toString("utf8")).toBe("meridian_series_pool");
    const [series501Pk] = deriveStructuredSeriesPda(501n);
    const [idxBindingPk, idxBindingBump] = deriveSeriesPoolBindingPda(series501Pk);
    const [idxBindingFromBytesPk, idxBindingFromBytesBump] = deriveSeriesPoolBindingPda(
      series501Pk.toBytes(),
      MERIDIAN_STRUCTURED_PROGRAM_ID
    );
    const sdkBinding = sdkDeriveSeriesPoolBindingPda(series501Pk.toBase58());
    expect(idxBindingPk.toBase58()).toBe(sdkBinding.address.toBase58());
    expect(idxBindingBump).toBe(sdkBinding.bump);
    expect(idxBindingFromBytesPk.toBase58()).toBe(sdkBinding.address.toBase58());
    expect(idxBindingFromBytesBump).toBe(sdkBinding.bump);

    // 2. SeriesPoolBinding projection onto buildStructuredSeriesSnapshot & bound-pool preference in buildStructuredSeriesDetail
    const makePoolBuf = (poolId: number, riskGroupId: number, isPaused: boolean): Uint8Array => {
      const buf = new Uint8Array(OP_AMM_POOL_STATE_SIZE);
      const v = new DataView(buf.buffer);
      v.setBigUint64(0x000, DISC_OP_AMM_POOL_STATE, true);
      v.setUint16(0x048, poolId, true);
      v.setUint8(0x04a, riskGroupId);
      v.setUint8(0x04c, isPaused ? 1 : 0);
      v.setBigUint64(0x0f0, 5_000_000_000_000n, true);
      return buf;
    };
    const [pool0Pk] = deriveOpAmmPoolPda(0);
    const [pool2Pk] = deriveOpAmmPoolPda(2);
    const boundSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: 501n,
      templateKind: TEMPLATE_SOL_AUTOCALLABLE,
      status: SERIES_STATUS_ACTIVE,
      expiryTsS: 1_900_000_000n,
    });
    const bsv = new DataView(boundSeriesBuf.buffer);
    bsv.setUint16(0x0f4, 10 | SERIES_FEE_FLAG_POOL_BOUND | SERIES_FEE_FLAG_CAP_TRACKED, true);
    bsv.setBigUint64(0x098, 250_000_000n, true); // totalSharesMinted > 0

    const unboundSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: 502n,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
      expiryTsS: 1_900_000_000n,
    });
    const [series502Pk] = deriveStructuredSeriesPda(502n);

    const spb501Buf = new Uint8Array(SERIES_POOL_BINDING_SIZE);
    const spb501v = new DataView(spb501Buf.buffer);
    spb501v.setBigUint64(0x00, DISC_SERIES_POOL_BINDING, true);
    spb501v.setBigUint64(0x08, 501n, true);
    spb501v.setUint16(0x10, 2, true); // boundPoolId = 2 (paused!)
    spb501v.setUint8(0x12, RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED);
    spb501v.setUint8(0x13, idxBindingBump);
    spb501v.setBigUint64(0x18, 250_000_000n, true);

    // Unbound SeriesPoolBinding (flags = 0, RECEIPT_POOL_FLAG_BOUND unset) must NOT attach boundPoolId
    const spb502Buf = new Uint8Array(SERIES_POOL_BINDING_SIZE);
    const spb502v = new DataView(spb502Buf.buffer);
    spb502v.setBigUint64(0x00, DISC_SERIES_POOL_BINDING, true);
    spb502v.setBigUint64(0x08, 502n, true);
    spb502v.setUint16(0x10, 2, true);
    spb502v.setUint8(0x12, 0);
    spb502v.setBigUint64(0x18, 0n, true);

    const bindingRows: Array<{ disc: bigint; pk: Uint8Array; raw: Uint8Array }> = [
      { disc: DISC_OP_AMM_POOL_STATE, pk: pool0Pk.toBytes(), raw: makePoolBuf(0, 0, false) },
      { disc: DISC_OP_AMM_POOL_STATE, pk: pool2Pk.toBytes(), raw: makePoolBuf(2, 0, true) },
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: series501Pk.toBytes(), raw: boundSeriesBuf },
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: series502Pk.toBytes(), raw: unboundSeriesBuf },
      { disc: DISC_SERIES_POOL_BINDING, pk: idxBindingPk.toBytes(), raw: spb501Buf },
      { disc: DISC_SERIES_POOL_BINDING, pk: deriveSeriesPoolBindingPda(series502Pk)[0].toBytes(), raw: spb502Buf },
    ];
    const bindingByPk = new Map<string, Uint8Array>();
    for (const r of bindingRows) bindingByPk.set(pubkeyToBase58(r.pk), r.raw);
    const bindingArena = {
      slot: () => 9_000,
      readAccount: (pk: Uint8Array) => bindingByPk.get(pubkeyToBase58(pk)) ?? null,
      readSmallIntoScratch: (pk: Uint8Array) => bindingByPk.get(pubkeyToBase58(pk)) ?? null,
      listAccountsByDisc: (disc: bigint) => bindingRows.filter((r) => r.disc === disc).map((r) => r.pk),
    } as unknown as SvmArena;

    const snap = buildStructuredSeriesSnapshot(bindingArena);
    const s501 = snap.series.find((s) => s.seriesId === "501")!;
    const s502 = snap.series.find((s) => s.seriesId === "502")!;
    expect(s501.boundPoolId).toBe(2);
    expect(s501.boundPoolFlags).toBe(RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED);
    expect(s501.bindingActivePrincipalMicro).toBe("250000000");
    expect(s501.bindingCapTracked).toBe(true);
    expect(s502.boundPoolId).toBeUndefined();
    expect(s502.bindingActivePrincipalMicro).toBeUndefined();

    // Detail prefers bound pool #2 even though pool #0 is unpaused and pool #2 is paused
    expect(buildStructuredSeriesDetail(bindingArena, "501")?.pool?.poolId).toBe(2);
    // Unbound series #502 prefers unpaused pool #0
    expect(buildStructuredSeriesDetail(bindingArena, "502")?.pool?.poolId).toBe(0);

    // 3. buildDefiNavFeeds fail-closed parity: fixed expiryTsS <= 0, seriesType mismatch, stale GlobalConfig oracle
    const nowTsS = 1_800_500_000;
    const makeCfgWithSync = (syncTsS: bigint, solSpotMicro = 160_000_000n): Uint8Array => {
      const buf = new Uint8Array(GLOBAL_CONFIG_SIZE);
      const gv = new DataView(buf.buffer);
      gv.setBigUint64(0x000, DISC_GLOBAL_CONFIG, true);
      gv.setBigUint64(0x0d8, 0n, true);
      gv.setBigInt64(0x0e0, solSpotMicro, true);
      gv.setBigInt64(0x118, syncTsS, true);
      return buf;
    };

    const fixedZeroExpiryBuf = makeStructuredSeriesBuffer({
      seriesId: 601n,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
      expiryTsS: 0n, // fixed series with missing expiry -> fail closed!
    });
    const fixedAsOpenMismatchBuf = makeStructuredSeriesBuffer({
      seriesId: 602n,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
      seriesType: 1, // PPN expects Fixed (0) -> mismatch fail closed!
      expiryTsS: BigInt(nowTsS + 86_400),
    });
    const etnAsFixedMismatchBuf = makeStructuredSeriesBuffer({
      seriesId: 603n,
      templateKind: TEMPLATE_ETN,
      status: SERIES_STATUS_ACTIVE,
      seriesType: 0, // ETN expects OpenEnded (1) -> mismatch fail closed!
      expiryTsS: BigInt(nowTsS + 86_400),
    });
    const healthyEtnBuf = makeStructuredSeriesBuffer({
      seriesId: 604n,
      templateKind: TEMPLATE_ETN,
      status: SERIES_STATUS_ACTIVE,
      legStrikeMicro: 160_000_000n,
    });
    new DataView(healthyEtnBuf.buffer).setUint16(0x120, 1, true); // linear ETN

    const makeNavArena = (syncTsS: bigint): SvmArena => {
      const rows = [
        { disc: DISC_GLOBAL_CONFIG, pk: Keypair.generate().publicKey.toBytes(), raw: makeCfgWithSync(syncTsS) },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(601n)[0].toBytes(), raw: fixedZeroExpiryBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(602n)[0].toBytes(), raw: fixedAsOpenMismatchBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(603n)[0].toBytes(), raw: etnAsFixedMismatchBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(604n)[0].toBytes(), raw: healthyEtnBuf },
      ];
      const map = new Map<string, Uint8Array>();
      for (const r of rows) map.set(pubkeyToBase58(r.pk), r.raw);
      return {
        slot: () => 9_100,
        readAccount: (pk: Uint8Array) => map.get(pubkeyToBase58(pk)) ?? null,
        readSmallIntoScratch: (pk: Uint8Array) => map.get(pubkeyToBase58(pk)) ?? null,
        listAccountsByDisc: (disc: bigint) => rows.filter((r) => r.disc === disc).map((r) => r.pk),
      } as unknown as SvmArena;
    };

    const freshNav = buildDefiNavFeeds(makeNavArena(BigInt(nowTsS)), MERIDIAN_STRUCTURED_PROGRAM_ID, nowTsS);
    expect(freshNav.structuredNotes.find((n) => n.seriesId === "601")!.conservativeCollateralPriceMicro).toBe("0");
    expect(freshNav.structuredNotes.find((n) => n.seriesId === "601")!.recommendedLtvBps).toBe(0);
    expect(freshNav.structuredNotes.find((n) => n.seriesId === "602")!.conservativeCollateralPriceMicro).toBe("0");
    expect(freshNav.structuredNotes.find((n) => n.seriesId === "602")!.recommendedLtvBps).toBe(0);
    expect(freshNav.structuredNotes.find((n) => n.seriesId === "603")!.conservativeCollateralPriceMicro).toBe("0");
    expect(freshNav.structuredNotes.find((n) => n.seriesId === "603")!.recommendedLtvBps).toBe(0);
    expect(freshNav.structuredNotes.find((n) => n.seriesId === "604")!.conservativeCollateralPriceMicro).toBe("1000000");

    // Stale GlobalConfig oracle (> 3600s old) or missing (<= 0) or future (> +30s) fails closed spot-dependent ETN
    const staleNav = buildDefiNavFeeds(
      makeNavArena(BigInt(nowTsS - 3_601)),
      MERIDIAN_STRUCTURED_PROGRAM_ID,
      nowTsS
    );
    expect(staleNav.structuredNotes.find((n) => n.seriesId === "604")!.conservativeCollateralPriceMicro).toBe("0");
    expect(staleNav.structuredNotes.find((n) => n.seriesId === "604")!.recommendedLtvBps).toBe(0);

    const zeroSyncNav = buildDefiNavFeeds(makeNavArena(0n), MERIDIAN_STRUCTURED_PROGRAM_ID);
    expect(zeroSyncNav.structuredNotes.find((n) => n.seriesId === "604")!.conservativeCollateralPriceMicro).toBe("0");

    // 4. autoProvisionStage2And3Accounts: 0x82 SeriesPoolBinding PDA & 0x8d finalizeEpoch=5 callerUsdcAta
    const provisioned = new Map<string, { owner: Uint8Array; lamports: bigint; data: Uint8Array }>();
    const usdcMintBytes = Keypair.generate().publicKey.toBytes();
    const splVaultPk = Keypair.generate().publicKey.toBytes();
    const splVaultData = new Uint8Array(165);
    splVaultData.set(usdcMintBytes, 0);
    const existingAccounts = new Map<string, Uint8Array>([[pubkeyToBase58(splVaultPk), splVaultData]]);
    const provArena = {
      hasAccount: (pk: Uint8Array) =>
        existingAccounts.has(pubkeyToBase58(pk)) || provisioned.has(pubkeyToBase58(pk)),
      readAccount: (pk: Uint8Array) =>
        existingAccounts.get(pubkeyToBase58(pk)) ?? provisioned.get(pubkeyToBase58(pk))?.data ?? null,
      upsertAccount: (
        pk: Uint8Array,
        owner: Uint8Array,
        lamports: bigint,
        _isExec: boolean,
        _isWritable: boolean,
        data: Uint8Array
      ) => {
        provisioned.set(pubkeyToBase58(pk), { owner, lamports, data });
      },
    } as unknown as SvmArena;

    const accts0x82 = Array.from({ length: 18 }, () => ({
      pubkey: Keypair.generate().publicKey.toBytes(),
      isSigner: false,
      isWritable: true,
    }));
    accts0x82[4] = { pubkey: series501Pk.toBytes(), isSigner: false, isWritable: true };
    accts0x82[17] = { pubkey: idxBindingPk.toBytes(), isSigner: false, isWritable: true };
    autoProvisionStage2And3Accounts(provArena, {
      programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      accounts: accts0x82,
      data: Uint8Array.of(0x82),
    });
    const spbProv = provisioned.get(idxBindingPk.toBase58());
    expect(spbProv).toBeDefined();
    expect(spbProv!.data.byteLength).toBe(SERIES_POOL_BINDING_SIZE);
    expect(spbProv!.lamports).toBe(2_000_000n);
    expect(Buffer.from(spbProv!.owner).equals(Buffer.from(MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES))).toBe(true);

    const callerPk = Keypair.generate().publicKey.toBytes();
    const callerUsdcAtaPk = Keypair.generate().publicKey.toBytes();
    const accts0x8dSlash = [
      { pubkey: callerPk, isSigner: true, isWritable: false },
      { pubkey: Keypair.generate().publicKey.toBytes(), isSigner: false, isWritable: true },
      { pubkey: Keypair.generate().publicKey.toBytes(), isSigner: false, isWritable: false },
      { pubkey: splVaultPk, isSigner: false, isWritable: true },
      { pubkey: Keypair.generate().publicKey.toBytes(), isSigner: false, isWritable: false },
      { pubkey: callerUsdcAtaPk, isSigner: false, isWritable: true },
    ];
    autoProvisionStage2And3Accounts(provArena, {
      programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      accounts: accts0x8dSlash,
      data: Uint8Array.of(0x8d, 0, 0, 5),
    });
    const ataProv = provisioned.get(pubkeyToBase58(callerUsdcAtaPk));
    expect(ataProv).toBeDefined();
    expect(ataProv!.data.byteLength).toBe(165);
    expect(Buffer.from(ataProv!.data.subarray(0, 32)).equals(Buffer.from(usdcMintBytes))).toBe(true);
    expect(Buffer.from(ataProv!.data.subarray(32, 64)).equals(Buffer.from(callerPk))).toBe(true);
  });

  test("[Phase 2 Round-4 · P2-IT4] resolveArenaNowTsS, globalOracleStale fail-closed (tranches + all 14 templates), bound-pool detail fail-closed & Devnet program ID fallback", () => {
    // 1. `[CR P1-2 / Adv P1-4 / For P1-1]` Omitting nowTsSOverride with old lastOracleSyncTsS (no SysvarClock)
    //    MUST evaluate against wall clock (NEVER globalSyncTsS), failing closed tranches AND all structured notes
    //    (including mBASIS-SOL, PPN, SharkFin, CLN)!
    const oldSyncTsS = 1_750_000_000n;
    const makeCfg = (syncTsS: bigint, solSpotMicro = 165_000_000n): Uint8Array => {
      const buf = new Uint8Array(GLOBAL_CONFIG_SIZE);
      const gv = new DataView(buf.buffer);
      gv.setBigUint64(0x000, DISC_GLOBAL_CONFIG, true);
      gv.setBigUint64(0x0d8, 0n, true);
      gv.setBigInt64(0x0e0, solSpotMicro, true);
      gv.setBigInt64(0x118, syncTsS, true);
      return buf;
    };
    const makeClockBuf = (unixTsS: bigint): Uint8Array => {
      const buf = new Uint8Array(40);
      new DataView(buf.buffer).setBigInt64(32, unixTsS, true);
      return buf;
    };

    const seniorBuf = makeTrancheBuffer({
      trancheKind: 3,
      totalShares: 4_000_000_000_000n,
      realizedEquityMicro: 4_200_000_000_000n,
      shareEpoch: 1n,
      activeMintEpoch: 1n,
    });
    const mlpBuf = makeTrancheBuffer({
      trancheKind: 2,
      totalShares: 2_000_000_000_000n,
      realizedEquityMicro: 2_200_000_000_000n,
      shareEpoch: 1n,
      activeMintEpoch: 1n,
    });
    const mbasisBuf = makeStructuredSeriesBuffer({
      seriesId: 701n,
      templateKind: TEMPLATE_MBASIS_SOL,
      status: SERIES_STATUS_ACTIVE,
    });
    new DataView(mbasisBuf.buffer).setBigUint64(0x090, 1_040_000n, true);
    new DataView(mbasisBuf.buffer).setBigInt64(0x0d8, oldSyncTsS, true);

    const ppnBuf = makeStructuredSeriesBuffer({
      seriesId: 702n,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
      expiryTsS: BigInt(Math.floor(Date.now() / 1000) + 86_400 * 30),
    });
    new DataView(ppnBuf.buffer).setBigUint64(0x090, 1_000_000n, true);

    const sharkBuf = makeStructuredSeriesBuffer({
      seriesId: 703n,
      templateKind: TEMPLATE_SHARK_FIN,
      status: SERIES_STATUS_ACTIVE,
      expiryTsS: BigInt(Math.floor(Date.now() / 1000) + 86_400 * 30),
    });
    new DataView(sharkBuf.buffer).setBigUint64(0x0e0, 150_000_000n, true);
    new DataView(sharkBuf.buffer).setBigUint64(0x0e8, 195_000_000n, true);
    const clnBuf = makeStructuredSeriesBuffer({
      seriesId: 704n,
      templateKind: TEMPLATE_CLN,
      status: SERIES_STATUS_ACTIVE,
      expiryTsS: BigInt(Math.floor(Date.now() / 1000) + 86_400 * 30),
    });

    const makeRound4Arena = (opts: {
      syncTsS: bigint;
      solSpotMicro?: bigint;
      clockTsS?: bigint;
    }): SvmArena => {
      const rows: Array<{ disc: bigint; pk: Uint8Array; raw: Uint8Array }> = [
        {
          disc: DISC_GLOBAL_CONFIG,
          pk: Keypair.generate().publicKey.toBytes(),
          raw: makeCfg(opts.syncTsS, opts.solSpotMicro ?? 165_000_000n),
        },
        { disc: DISC_TRANCHE_VAULT, pk: Keypair.generate().publicKey.toBytes(), raw: mlpBuf },
        { disc: DISC_TRANCHE_VAULT, pk: Keypair.generate().publicKey.toBytes(), raw: seniorBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(701n)[0].toBytes(), raw: mbasisBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(702n)[0].toBytes(), raw: ppnBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(703n)[0].toBytes(), raw: sharkBuf },
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: deriveStructuredSeriesPda(704n)[0].toBytes(), raw: clnBuf },
      ];
      const byPk = new Map<string, Uint8Array>();
      for (const r of rows) byPk.set(pubkeyToBase58(r.pk), r.raw);
      if (opts.clockTsS !== undefined) {
        byPk.set(SYSVAR_CLOCK_PUBKEY.toBase58(), makeClockBuf(opts.clockTsS));
      }
      return {
        slot: () => 9_500,
        readAccount: (pk: Uint8Array) => byPk.get(pubkeyToBase58(pk)) ?? null,
        readSmallIntoScratch: (pk: Uint8Array) => byPk.get(pubkeyToBase58(pk)) ?? null,
        listAccountsByDisc: (disc: bigint) => rows.filter((r) => r.disc === disc).map((r) => r.pk),
      } as unknown as SvmArena;
    };

    // Omitting nowTsSOverride & no SysvarClock -> wall clock >> oldSyncTsS -> globalOracleStale === true!
    const staleNoClockArena = makeRound4Arena({ syncTsS: oldSyncTsS });
    expect(resolveArenaNowTsS(staleNoClockArena)).toBeGreaterThan(Number(oldSyncTsS) + 3_600);
    const staleFeeds = buildDefiNavFeeds(staleNoClockArena, MERIDIAN_STRUCTURED_PROGRAM_ID);
    expect(staleFeeds.tranches.length).toBe(2);
    for (const t of staleFeeds.tranches) {
      expect(t.conservativeCollateralPriceMicro).toBe("0");
      expect(t.recommendedLtvBps).toBe(0);
      expect(t.kaminoLtvBps).toBe(0);
      expect(t.marginfiAssetWeightInitBps).toBe(0);
    }
    expect(staleFeeds.structuredNotes.length).toBe(4);
    for (const n of staleFeeds.structuredNotes) {
      expect(n.conservativeCollateralPriceMicro).toBe("0");
      expect(n.recommendedLtvBps).toBe(0);
      expect(n.kaminoLtvBps).toBe(0);
      expect(n.marginfiAssetWeightInitBps).toBe(0);
    }
    // Watcher without override/SysvarClock also uses wall clock (never oldSyncTsS)
    const watcherNoClock = buildWatcherReadiness(staleNoClockArena);
    expect(watcherNoClock.nowTsS).toBeGreaterThan(Number(oldSyncTsS) + 3_600);

    // Populating SysvarClock near oldSyncTsS -> healthy tranches & notes; zero spot still fails closed all notes!
    const freshClockArena = makeRound4Arena({ syncTsS: oldSyncTsS, clockTsS: oldSyncTsS + 60n });
    expect(resolveArenaNowTsS(freshClockArena)).toBe(Number(oldSyncTsS + 60n));
    const freshFeeds = buildDefiNavFeeds(freshClockArena, MERIDIAN_STRUCTURED_PROGRAM_ID);
    expect(freshFeeds.tranches.every((t) => BigInt(t.conservativeCollateralPriceMicro) > 0n)).toBe(true);
    expect(freshFeeds.structuredNotes.every((n) => BigInt(n.conservativeCollateralPriceMicro) > 0n)).toBe(true);
    expect(buildWatcherReadiness(freshClockArena).nowTsS).toBe(Number(oldSyncTsS + 60n));

    const zeroSpotFreshClockArena = makeRound4Arena({
      syncTsS: oldSyncTsS,
      solSpotMicro: 0n,
      clockTsS: oldSyncTsS + 60n,
    });
    const zeroSpotFeeds = buildDefiNavFeeds(zeroSpotFreshClockArena, MERIDIAN_STRUCTURED_PROGRAM_ID);
    for (const n of zeroSpotFeeds.structuredNotes) {
      expect(n.conservativeCollateralPriceMicro).toBe("0");
      expect(n.recommendedLtvBps).toBe(0);
    }

    // 2. `[For P2-2]` buildStructuredSeriesDetail returns pool: null when actively bound & boundPoolId is missing
    //    (MUST NEVER fall open to Pool 0!)
    const pool0Buf = new Uint8Array(OP_AMM_POOL_STATE_SIZE);
    const p0v = new DataView(pool0Buf.buffer);
    p0v.setBigUint64(0x000, DISC_OP_AMM_POOL_STATE, true);
    p0v.setUint16(0x048, 0, true);
    p0v.setUint8(0x04a, 0);
    p0v.setUint8(0x04c, 0);
    p0v.setBigUint64(0x0f0, 5_000_000_000_000n, true);

    const boundMissingPoolSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: 711n,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
    });
    const bmv = new DataView(boundMissingPoolSeriesBuf.buffer);
    bmv.setUint16(0x0f4, 10 | SERIES_FEE_FLAG_POOL_BOUND | SERIES_FEE_FLAG_CAP_TRACKED, true);
    bmv.setBigUint64(0x098, 500_000_000n, true); // totalSharesMinted > 0
    const [series711Pk] = deriveStructuredSeriesPda(711n);
    const [spb711Pk, spb711Bump] = deriveSeriesPoolBindingPda(series711Pk);
    const spb711Buf = new Uint8Array(SERIES_POOL_BINDING_SIZE);
    const spb711v = new DataView(spb711Buf.buffer);
    spb711v.setBigUint64(0x00, DISC_SERIES_POOL_BINDING, true);
    spb711v.setBigUint64(0x08, 711n, true);
    spb711v.setUint16(0x10, 99, true); // Pool 99 is NOT in arena!
    spb711v.setUint8(0x12, RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED);
    spb711v.setUint8(0x13, spb711Bump);
    spb711v.setBigUint64(0x18, 500_000_000n, true);

    const [pool0Pk] = deriveOpAmmPoolPda(0);
    const missingBoundRows = [
      { disc: DISC_OP_AMM_POOL_STATE, pk: pool0Pk.toBytes(), raw: pool0Buf },
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: series711Pk.toBytes(), raw: boundMissingPoolSeriesBuf },
      { disc: DISC_SERIES_POOL_BINDING, pk: spb711Pk.toBytes(), raw: spb711Buf },
    ];
    const missingBoundMap = new Map<string, Uint8Array>();
    for (const r of missingBoundRows) missingBoundMap.set(pubkeyToBase58(r.pk), r.raw);
    const missingBoundArena = {
      slot: () => 9_600,
      readAccount: (pk: Uint8Array) => missingBoundMap.get(pubkeyToBase58(pk)) ?? null,
      readSmallIntoScratch: (pk: Uint8Array) => missingBoundMap.get(pubkeyToBase58(pk)) ?? null,
      listAccountsByDisc: (disc: bigint) =>
        missingBoundRows.filter((r) => r.disc === disc).map((r) => r.pk),
    } as unknown as SvmArena;

    const detailMissingBound = buildStructuredSeriesDetail(missingBoundArena, "711");
    expect(detailMissingBound).not.toBeNull();
    expect(detailMissingBound!.series.boundPoolId).toBe(99);
    expect(detailMissingBound!.pool).toBeNull();

    // 3. `[For P2-3]` Devnet program ID fallback & env override
    expect(DEVNET_CLEARING_PROGRAM_ID.toBase58()).toBe("6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG");
    expect(DEVNET_STRUCTURED_PROGRAM_ID.toBase58()).toBe("6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq");

    const prevClearEnv = process.env.MERIDIAN_PROGRAM_ID;
    const prevStructEnv = process.env.MERIDIAN_STRUCTURED_PROGRAM_ID;
    const prevRpcEnv = process.env.SOLANA_RPC_URL;
    const prevDevnetEnv = process.env.MERIDIAN_DEVNET;
    try {
      delete process.env.MERIDIAN_PROGRAM_ID;
      delete process.env.MERIDIAN_STRUCTURED_PROGRAM_ID;
      delete process.env.SOLANA_RPC_URL;
      delete process.env.MERIDIAN_DEVNET;

      expect(
        resolveActiveProgramId({ forceDevnet: true, manifest: null }).toBase58()
      ).toBe("6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG");
      expect(resolveActiveStructuredProgramId({ forceDevnet: true }).toBase58()).toBe(
        "6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq"
      );
      expect(
        resolveActiveStructuredProgramId({ forceDevnet: true, manifest: null }).toBase58()
      ).toBe("6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq");
      expect(resolveActiveStructuredProgramId({ forceDevnet: false }).toBase58()).toBe(
        MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58()
      );

      const envOverridePk = Keypair.generate().publicKey.toBase58();
      process.env.MERIDIAN_STRUCTURED_PROGRAM_ID = envOverridePk;
      expect(resolveActiveStructuredProgramId({ forceDevnet: true }).toBase58()).toBe(envOverridePk);
      expect(resolveActiveStructuredProgramId({ forceDevnet: false }).toBase58()).toBe(envOverridePk);

      const explicitPk = Keypair.generate().publicKey.toBase58();
      expect(
        resolveActiveStructuredProgramId({ structuredProgramId: explicitPk, forceDevnet: true }).toBase58()
      ).toBe(explicitPk);
    } finally {
      if (prevClearEnv === undefined) delete process.env.MERIDIAN_PROGRAM_ID;
      else process.env.MERIDIAN_PROGRAM_ID = prevClearEnv;
      if (prevStructEnv === undefined) delete process.env.MERIDIAN_STRUCTURED_PROGRAM_ID;
      else process.env.MERIDIAN_STRUCTURED_PROGRAM_ID = prevStructEnv;
      if (prevRpcEnv === undefined) delete process.env.SOLANA_RPC_URL;
      else process.env.SOLANA_RPC_URL = prevRpcEnv;
      if (prevDevnetEnv === undefined) delete process.env.MERIDIAN_DEVNET;
      else process.env.MERIDIAN_DEVNET = prevDevnetEnv;
    }
  });

  test("[Phase 2 Round-5 · P2-IT5] buildStructuredSeriesDetail fail-closed pool filter & SvmArena.setClock SysvarClock sync", () => {
    const makePoolBuf = (opts: {
      poolId: number;
      riskGroupId: number;
      isPaused?: boolean;
      eMlpMicro?: bigint;
      maxPoolTvlCapMicro?: bigint;
      activeUnderwrittenPrincipalMicro?: bigint;
    }): Uint8Array => {
      const buf = new Uint8Array(OP_AMM_POOL_STATE_SIZE);
      const v = new DataView(buf.buffer);
      v.setBigUint64(0x000, DISC_OP_AMM_POOL_STATE, true);
      v.setUint16(0x048, opts.poolId, true);
      v.setUint8(0x04a, opts.riskGroupId);
      v.setUint8(0x04c, opts.isPaused ? 1 : 0);
      v.setBigUint64(0x0f0, opts.eMlpMicro ?? 5_000_000_000_000n, true);
      v.setBigUint64(0x170, opts.maxPoolTvlCapMicro ?? 0n, true);
      v.setBigUint64(0x178, opts.activeUnderwrittenPrincipalMicro ?? 0n, true);
      return buf;
    };

    const makeDetailArena = (
      seriesId: bigint,
      seriesBuf: Uint8Array,
      pools: Array<{ poolId: number; raw: Uint8Array }>
    ): SvmArena => {
      const [sPk] = deriveStructuredSeriesPda(seriesId);
      const rows: Array<{ disc: bigint; pk: Uint8Array; raw: Uint8Array }> = [
        { disc: DISC_STRUCTURED_NOTE_SERIES, pk: sPk.toBytes(), raw: seriesBuf },
        ...pools.map((p) => ({
          disc: DISC_OP_AMM_POOL_STATE,
          pk: deriveOpAmmPoolPda(p.poolId)[0].toBytes(),
          raw: p.raw,
        })),
      ];
      const byPk = new Map<string, Uint8Array>();
      for (const r of rows) byPk.set(pubkeyToBase58(r.pk), r.raw);
      return {
        slot: () => 9_700,
        readAccount: (pk: Uint8Array) => byPk.get(pubkeyToBase58(pk)) ?? null,
        readSmallIntoScratch: (pk: Uint8Array) => byPk.get(pubkeyToBase58(pk)) ?? null,
        listAccountsByDisc: (disc: bigint) =>
          rows.filter((r) => r.disc === disc).map((r) => r.pk),
      } as unknown as SvmArena;
    };

    // 1. `[For P2-1 / Adv P2-2]` Paused or unfunded pools ONLY -> buildStructuredSeriesDetail returns pool: null (never fail-open!)
    const emptyUnboundSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: 801n,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
    });
    const pausedOrUnfundedArena = makeDetailArena(801n, emptyUnboundSeriesBuf, [
      { poolId: 0, raw: makePoolBuf({ poolId: 0, riskGroupId: 0, isPaused: true }) },
      { poolId: 1, raw: makePoolBuf({ poolId: 1, riskGroupId: 0, isPaused: false, eMlpMicro: 0n }) },
    ]);
    expect(buildStructuredSeriesDetail(pausedOrUnfundedArena, "801")?.pool).toBeNull();

    // 2. Non-empty uncapped series (totalSharesMinted > 0 && !seriesPoolCapTracked):
    //    MUST exclude capped Pool 0 and select uncapped Pool 1; returns null when only capped/paused pools exist!
    const activeUncappedSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: 802n,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
    });
    new DataView(activeUncappedSeriesBuf.buffer).setBigUint64(0x098, 1_000_000_000n, true); // totalSharesMinted > 0

    const cappedPool0 = makePoolBuf({
      poolId: 0,
      riskGroupId: 0,
      maxPoolTvlCapMicro: 5_000_000_000n,
      activeUnderwrittenPrincipalMicro: 1_000_000_000n,
    });
    const uncappedPool1 = makePoolBuf({
      poolId: 1,
      riskGroupId: 0,
      maxPoolTvlCapMicro: 0n,
      activeUnderwrittenPrincipalMicro: 0n,
    });

    const mixedCapArena = makeDetailArena(802n, activeUncappedSeriesBuf, [
      { poolId: 0, raw: cappedPool0 },
      { poolId: 1, raw: uncappedPool1 },
    ]);
    expect(buildStructuredSeriesDetail(mixedCapArena, "802")?.pool?.poolId).toBe(1);

    const onlyCappedOrPausedArena = makeDetailArena(802n, activeUncappedSeriesBuf, [
      { poolId: 0, raw: cappedPool0 },
      { poolId: 1, raw: makePoolBuf({ poolId: 1, riskGroupId: 0, isPaused: true, maxPoolTvlCapMicro: 0n }) },
    ]);
    expect(buildStructuredSeriesDetail(onlyCappedOrPausedArena, "802")?.pool).toBeNull();

    // 3. `[Adv P1-3]` Real SvmArena.setClock(slot, ts) populates canonical 40-byte SysvarClock
    //    so resolveArenaNowTsS(arena) === Number(ts)!
    const arena = new SvmArena();
    try {
      const slot1 = 4_242n;
      const ts1 = 1_750_000_123n;
      arena.setClock(slot1, ts1);
      const rawClock1 = arena.readAccount(SYSVAR_CLOCK_PUBKEY.toBytes());
      expect(rawClock1).not.toBeNull();
      expect(rawClock1!.byteLength).toBe(40);
      const cv1 = new DataView(rawClock1!.buffer, rawClock1!.byteOffset, 40);
      expect(cv1.getBigUint64(0, true)).toBe(slot1);
      expect(cv1.getBigInt64(32, true)).toBe(ts1);
      expect(resolveArenaNowTsS(arena)).toBe(Number(ts1));

      const slot2 = 4_243n;
      const ts2 = 1_750_000_999n;
      arena.setClock(slot2, ts2);
      expect(resolveArenaNowTsS(arena)).toBe(Number(ts2));
    } finally {
      arena.destroy();
    }
  });

  test("[Phase 2 Round-6 · P2-IT6] ReferenceMakerRfqQuoter multi-pool binding/cap/per-pool nonces & SvmArena.setClock(slot, 0) cleanup", () => {
    const makePoolBuf = (opts: {
      poolId: number;
      riskGroupId: number;
      isPaused?: boolean;
      eMlpMicro?: bigint;
      rfqReplayNonceEpoch?: bigint;
      maxPoolTvlCapMicro?: bigint;
      activeUnderwrittenPrincipalMicro?: bigint;
    }): Uint8Array => {
      const buf = new Uint8Array(OP_AMM_POOL_STATE_SIZE);
      const v = new DataView(buf.buffer);
      v.setBigUint64(0x000, DISC_OP_AMM_POOL_STATE, true);
      v.setUint16(0x048, opts.poolId, true);
      v.setUint8(0x04a, opts.riskGroupId);
      v.setUint8(0x04c, opts.isPaused ? 1 : 0);
      v.setBigUint64(0x0f0, opts.eMlpMicro ?? 5_000_000_000_000n, true);
      v.setBigUint64(0x168, opts.rfqReplayNonceEpoch ?? 0n, true);
      v.setBigUint64(0x170, opts.maxPoolTvlCapMicro ?? 0n, true);
      v.setBigUint64(0x178, opts.activeUnderwrittenPrincipalMicro ?? 0n, true);
      return buf;
    };

    const makeBindingBuf = (opts: {
      seriesId: bigint;
      boundPoolId: number;
      flags: number;
      bump: number;
      activePrincipalMicro: bigint;
    }): Uint8Array => {
      const buf = new Uint8Array(SERIES_POOL_BINDING_SIZE);
      const v = new DataView(buf.buffer);
      v.setBigUint64(0x00, DISC_SERIES_POOL_BINDING, true);
      v.setBigUint64(0x08, opts.seriesId, true);
      v.setUint16(0x10, opts.boundPoolId, true);
      v.setUint8(0x12, opts.flags);
      v.setUint8(0x13, opts.bump);
      v.setBigUint64(0x18, opts.activePrincipalMicro, true);
      return buf;
    };

    const takerB58 = Keypair.generate().publicKey.toBase58();
    const quotedPoolPks: string[] = [];
    const makeRfqArena = (entries: Array<{ disc: bigint; pk: Uint8Array; raw: Uint8Array }>): SvmArena => {
      const byPk = new Map<string, Uint8Array>();
      for (const e of entries) {
        byPk.set(pubkeyToBase58(e.pk), e.raw);
      }
      return {
        readSmallIntoScratch: (pk: Uint8Array) => byPk.get(pubkeyToBase58(pk)) ?? null,
        listAccountsByDisc: (disc: bigint) =>
          entries.filter((e) => e.disc === disc).map((e) => e.pk),
        quoteStructuredOpAmm: (_sPk: Uint8Array, pPk: Uint8Array) => {
          quotedPoolPks.push(pubkeyToBase58(pPk));
          return 250_000n;
        },
      } as unknown as SvmArena;
    };

    const [pool0Pk] = deriveOpAmmPoolPda(0);
    const [pool1Pk] = deriveOpAmmPoolPda(1);
    const [pool2Pk] = deriveOpAmmPoolPda(2);
    const quoter = new ReferenceMakerRfqQuoter();

    // 1. Actively bound series pins RFQ strictly to bound Pool #2 (ignoring lower-poolId Pool #0),
    //    rejects mismatched poolId, rejects missing binding, rejects retroactively capped & cap-exceeded bound pool!
    const boundSeriesId = 901n;
    const [boundSeriesPk] = deriveStructuredSeriesPda(boundSeriesId);
    const [boundSpbPk, boundSpbBump] = deriveSeriesPoolBindingPda(boundSeriesPk);
    const boundSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: boundSeriesId,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
    });
    const bsv = new DataView(boundSeriesBuf.buffer);
    bsv.setBigUint64(0x098, 1_000_000_000n, true); // active shares > 0
    bsv.setUint16(0x0f4, 10 | SERIES_FEE_FLAG_POOL_BOUND | SERIES_FEE_FLAG_CAP_TRACKED, true);

    const boundArena = makeRfqArena([
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: boundSeriesPk.toBytes(), raw: boundSeriesBuf },
      {
        disc: DISC_SERIES_POOL_BINDING,
        pk: boundSpbPk.toBytes(),
        raw: makeBindingBuf({
          seriesId: boundSeriesId,
          boundPoolId: 2,
          flags: RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED,
          bump: boundSpbBump,
          activePrincipalMicro: 1_000_000_000n,
        }),
      },
      {
        disc: DISC_OP_AMM_POOL_STATE,
        pk: pool0Pk.toBytes(),
        raw: makePoolBuf({ poolId: 0, riskGroupId: 0, rfqReplayNonceEpoch: 0n }),
      },
      {
        disc: DISC_OP_AMM_POOL_STATE,
        pk: pool2Pk.toBytes(),
        raw: makePoolBuf({
          poolId: 2,
          riskGroupId: 0,
          rfqReplayNonceEpoch: 5_000_000n,
          maxPoolTvlCapMicro: 5_000_000_000n,
          activeUnderwrittenPrincipalMicro: 1_000_000_000n,
        }),
      },
    ]);

    // Omitting poolId pins to bound Pool #2 -> epoch 5_000_000 -> nonce 5_000_001
    quotedPoolPks.length = 0;
    const qBound1 = quoter.quote(boundArena, {
      seriesId: Number(boundSeriesId),
      side: 0,
      shares: "100000000",
      takerPubkey: takerB58,
    });
    expect(quotedPoolPks).toEqual([pool2Pk.toBase58()]);
    expect(qBound1.nonce).toBe("5000001");

    // Passing mismatched poolId=0 MUST fail closed
    expect(() =>
      quoter.quote(boundArena, {
        seriesId: Number(boundSeriesId),
        poolId: 0,
        side: 0,
        shares: "100000000",
        takerPubkey: takerB58,
      })
    ).toThrow("Series is actively bound to a different OP-AMM pool");

    // Exceeding bound Pool #2 cap headroom (1B active + 4.5B est > 5B cap) MUST fail closed
    expect(() =>
      quoter.quote(boundArena, {
        seriesId: Number(boundSeriesId),
        poolId: 2,
        side: 0,
        shares: "4500000000",
        takerPubkey: takerB58,
      })
    ).toThrow("TVL cap exceeded");

    // Missing SeriesPoolBinding on actively bound series MUST fail closed
    const missingBindingArena = makeRfqArena([
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: boundSeriesPk.toBytes(), raw: boundSeriesBuf },
      { disc: DISC_OP_AMM_POOL_STATE, pk: pool0Pk.toBytes(), raw: makePoolBuf({ poolId: 0, riskGroupId: 0 }) },
    ]);
    expect(() =>
      quoter.quote(missingBindingArena, {
        seriesId: Number(boundSeriesId),
        side: 0,
        shares: "100000000",
        takerPubkey: takerB58,
      })
    ).toThrow("Bound OP-AMM pool telemetry unavailable");

    // Retroactively capped bound pool (seriesPoolBound=true, seriesPoolCapTracked=false, activeShares>0, maxCap>0) MUST fail closed
    const retroSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: 902n,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
    });
    const rsv = new DataView(retroSeriesBuf.buffer);
    rsv.setBigUint64(0x098, 500_000_000n, true);
    rsv.setUint16(0x0f4, 10 | SERIES_FEE_FLAG_POOL_BOUND, true); // NOT cap-tracked!
    const [retroSeriesPk] = deriveStructuredSeriesPda(902n);
    const [retroSpbPk, retroSpbBump] = deriveSeriesPoolBindingPda(retroSeriesPk);
    const retroArena = makeRfqArena([
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: retroSeriesPk.toBytes(), raw: retroSeriesBuf },
      {
        disc: DISC_SERIES_POOL_BINDING,
        pk: retroSpbPk.toBytes(),
        raw: makeBindingBuf({
          seriesId: 902n,
          boundPoolId: 2,
          flags: RECEIPT_POOL_FLAG_BOUND,
          bump: retroSpbBump,
          activePrincipalMicro: 500_000_000n,
        }),
      },
      {
        disc: DISC_OP_AMM_POOL_STATE,
        pk: pool2Pk.toBytes(),
        raw: makePoolBuf({
          poolId: 2,
          riskGroupId: 0,
          maxPoolTvlCapMicro: 5_000_000_000n,
          activeUnderwrittenPrincipalMicro: 500_000_000n,
        }),
      },
    ]);
    expect(() =>
      quoter.quote(retroArena, {
        seriesId: 902,
        side: 0,
        shares: "100000000",
        takerPubkey: takerB58,
      })
    ).toThrow("retroactively capped");

    // 2. Unbound series skips capped-full Pool #0 in favor of headroom Pool #1, AND per-pool nonce map prevents cross-pool collision!
    const unboundSeriesId = 903n;
    const [unboundSeriesPk] = deriveStructuredSeriesPda(unboundSeriesId);
    const unboundSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: unboundSeriesId,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
    });
    const multiPoolArena = makeRfqArena([
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: unboundSeriesPk.toBytes(), raw: unboundSeriesBuf },
      {
        disc: DISC_OP_AMM_POOL_STATE,
        pk: pool0Pk.toBytes(),
        raw: makePoolBuf({
          poolId: 0,
          riskGroupId: 0,
          rfqReplayNonceEpoch: 0n,
          maxPoolTvlCapMicro: 1_000_000_000n,
          activeUnderwrittenPrincipalMicro: 950_000_000n, // only 50M headroom < 100M estPrincipal
        }),
      },
      {
        disc: DISC_OP_AMM_POOL_STATE,
        pk: pool1Pk.toBytes(),
        raw: makePoolBuf({
          poolId: 1,
          riskGroupId: 0,
          rfqReplayNonceEpoch: 0n,
          maxPoolTvlCapMicro: 5_000_000_000n,
          activeUnderwrittenPrincipalMicro: 500_000_000n, // ample headroom
        }),
      },
    ]);

    // Auto-select skips full Pool #0 -> quotes Pool #1 (`epoch=0` -> nonce `1`)
    quotedPoolPks.length = 0;
    const qPoolB = quoter.quote(multiPoolArena, {
      seriesId: Number(unboundSeriesId),
      side: 0,
      shares: "100000000",
      takerPubkey: takerB58,
    });
    expect(quotedPoolPks).toEqual([pool1Pk.toBase58()]);
    expect(qPoolB.nonce).toBe("1");

    // Quoting Pool #2 again (after Pool #1 with epoch=0!) MUST yield `5000002`, NEVER duplicate `5000001`!
    quotedPoolPks.length = 0;
    const qBound2 = quoter.quote(boundArena, {
      seriesId: Number(boundSeriesId),
      poolId: 2,
      side: 0,
      shares: "100000000",
      takerPubkey: takerB58,
    });
    expect(quotedPoolPks).toEqual([pool2Pk.toBase58()]);
    expect(qBound2.nonce).toBe("5000002");

    // Explicit poolId=0 on full Pool #0 MUST fail closed
    expect(() =>
      quoter.quote(multiPoolArena, {
        seriesId: Number(unboundSeriesId),
        poolId: 0,
        side: 0,
        shares: "100000000",
        takerPubkey: takerB58,
      })
    ).toThrow("TVL cap exceeded");

    // All pools capped & full -> auto-select MUST fail closed
    const allFullArena = makeRfqArena([
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: unboundSeriesPk.toBytes(), raw: unboundSeriesBuf },
      {
        disc: DISC_OP_AMM_POOL_STATE,
        pk: pool0Pk.toBytes(),
        raw: makePoolBuf({
          poolId: 0,
          riskGroupId: 0,
          maxPoolTvlCapMicro: 1_000_000_000n,
          activeUnderwrittenPrincipalMicro: 950_000_000n,
        }),
      },
    ]);
    expect(() =>
      quoter.quote(allFullArena, {
        seriesId: Number(unboundSeriesId),
        side: 0,
        shares: "100000000",
        takerPubkey: takerB58,
      })
    ).toThrow("exceeded TVL cap");

    // 3. `[Adv P2-1]` SvmArena.setClock(200n, 0n) clears stale SYSVAR_CLOCK_PUBKEY cleanly
    const arena = new SvmArena();
    try {
      arena.setClock(4_242n, 1_750_000_123n);
      expect(arena.readAccount(SYSVAR_CLOCK_PUBKEY.toBytes())).not.toBeNull();
      arena.setClock(200n, 0n);
      expect(arena.slot()).toBe(200);
      expect(arena.readAccount(SYSVAR_CLOCK_PUBKEY.toBytes())).toBeNull();
    } finally {
      arena.destroy();
    }
  });

  test("[Phase 2 Round-7 · P2-IT7] ReferenceMakerRfqQuoter poolId, ceiling estPrincipal, u64/u16/nonce bounds, side===1 redeem bypass & inactive series guard", () => {
    const makePoolBuf = (opts: {
      poolId: number;
      riskGroupId: number;
      isPaused?: boolean;
      eMlpMicro?: bigint;
      rfqReplayNonceEpoch?: bigint;
      maxPoolTvlCapMicro?: bigint;
      activeUnderwrittenPrincipalMicro?: bigint;
    }): Uint8Array => {
      const buf = new Uint8Array(OP_AMM_POOL_STATE_SIZE);
      const v = new DataView(buf.buffer);
      v.setBigUint64(0x000, DISC_OP_AMM_POOL_STATE, true);
      v.setUint16(0x048, opts.poolId, true);
      v.setUint8(0x04a, opts.riskGroupId);
      v.setUint8(0x04c, opts.isPaused ? 1 : 0);
      v.setBigUint64(0x0f0, opts.eMlpMicro ?? 5_000_000_000_000n, true);
      v.setBigUint64(0x168, opts.rfqReplayNonceEpoch ?? 0n, true);
      v.setBigUint64(0x170, opts.maxPoolTvlCapMicro ?? 0n, true);
      v.setBigUint64(0x178, opts.activeUnderwrittenPrincipalMicro ?? 0n, true);
      return buf;
    };

    const makeRfqArena = (entries: Array<{ disc: bigint; pk: Uint8Array; raw: Uint8Array }>): SvmArena => {
      const byPk = new Map<string, Uint8Array>();
      for (const e of entries) {
        byPk.set(pubkeyToBase58(e.pk), e.raw);
      }
      return {
        readSmallIntoScratch: (pk: Uint8Array) => byPk.get(pubkeyToBase58(pk)) ?? null,
        listAccountsByDisc: (disc: bigint) =>
          entries.filter((e) => e.disc === disc).map((e) => e.pk),
        quoteStructuredOpAmm: () => 250_000n,
      } as unknown as SvmArena;
    };

    const U64_MAX = 0xffff_ffff_ffff_ffffn;
    const takerB58 = Keypair.generate().publicKey.toBase58();
    const quoter = new ReferenceMakerRfqQuoter();

    const [pool0Pk] = deriveOpAmmPoolPda(0);
    const [pool3Pk] = deriveOpAmmPoolPda(3);
    const [seriesPk] = deriveStructuredSeriesPda(950n);
    const discountedSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: 950n,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
    });
    // Set discounted nav_per_share_micro = 900_000 ($0.90) so floor(1 * 900_000 / 1_000_000) == 0 but ceil == 1!
    new DataView(discountedSeriesBuf.buffer).setBigUint64(0x090, 900_000n, true);

    const fullCappedArena = makeRfqArena([
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: seriesPk.toBytes(), raw: discountedSeriesBuf },
      {
        disc: DISC_OP_AMM_POOL_STATE,
        pk: pool0Pk.toBytes(),
        raw: makePoolBuf({
          poolId: 0,
          riskGroupId: 0,
          maxPoolTvlCapMicro: 1_000_000_000n,
          activeUnderwrittenPrincipalMicro: 1_000_000_000n, // 100% full
        }),
      },
    ]);

    // 1. Ceiling estPrincipal rejects 1-share discounted-note mint on 100%-full pool
    expect(() =>
      quoter.quote(fullCappedArena, {
        seriesId: 950,
        poolId: 0,
        side: 0,
        shares: "1",
        takerPubkey: takerB58,
      })
    ).toThrow("TVL cap exceeded");

    expect(() =>
      quoter.quote(fullCappedArena, {
        seriesId: 950,
        side: 0,
        shares: "1",
        takerPubkey: takerB58,
      })
    ).toThrow("exceeded TVL cap");

    // 2. side: 1 (redeem) MUST succeed on 100%-full capped pool and return `poolId`
    const redeemQuote = quoter.quote(fullCappedArena, {
      seriesId: 950,
      side: 1,
      shares: "500000000",
      takerPubkey: takerB58,
    });
    expect(redeemQuote.poolId).toBe(0);
    expect(redeemQuote.side).toBe(1);

    // 3. Bounds validation: shares > u64::MAX, shares <= 0, poolId > 0xffff, poolId < 0
    expect(() =>
      quoter.quote(fullCappedArena, {
        seriesId: 950,
        side: 1,
        shares: (U64_MAX + 1n).toString(),
        takerPubkey: takerB58,
      })
    ).toThrow("Invalid shares: must be in 1..=u64::MAX");
    expect(() =>
      quoter.quote(fullCappedArena, {
        seriesId: 950,
        side: 1,
        shares: "0",
        takerPubkey: takerB58,
      })
    ).toThrow("Invalid shares: must be in 1..=u64::MAX");
    expect(() =>
      quoter.quote(fullCappedArena, {
        seriesId: 950,
        poolId: 0x10000,
        side: 1,
        shares: "100",
        takerPubkey: takerB58,
      })
    ).toThrow("Invalid poolId");
    expect(() =>
      quoter.quote(fullCappedArena, {
        seriesId: 950,
        poolId: -1,
        side: 1,
        shares: "100",
        takerPubkey: takerB58,
      })
    ).toThrow("Invalid poolId");

    // 4. Nonce epoch exhaustion guard: poolEpoch >= u64::MAX - 1 rejects; u64::MAX - 2 caps at u64::MAX - 1 without wrapping
    const exhaustedArena = makeRfqArena([
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: seriesPk.toBytes(), raw: discountedSeriesBuf },
      {
        disc: DISC_OP_AMM_POOL_STATE,
        pk: pool3Pk.toBytes(),
        raw: makePoolBuf({
          poolId: 3,
          riskGroupId: 0,
          rfqReplayNonceEpoch: U64_MAX - 1n,
        }),
      },
    ]);
    expect(() =>
      quoter.quote(exhaustedArena, {
        seriesId: 950,
        poolId: 3,
        side: 0,
        shares: "1000000",
        takerPubkey: takerB58,
      })
    ).toThrow("RFQ nonce epoch exhausted");

    const nearExhaustedArena = makeRfqArena([
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: seriesPk.toBytes(), raw: discountedSeriesBuf },
      {
        disc: DISC_OP_AMM_POOL_STATE,
        pk: pool3Pk.toBytes(),
        raw: makePoolBuf({
          poolId: 3,
          riskGroupId: 0,
          rfqReplayNonceEpoch: U64_MAX - 2n,
        }),
      },
    ]);
    const nearQuote1 = quoter.quote(nearExhaustedArena, {
      seriesId: 950,
      poolId: 3,
      side: 0,
      shares: "1000000",
      takerPubkey: takerB58,
    });
    expect(nearQuote1.poolId).toBe(3);
    expect(nearQuote1.nonce).toBe((U64_MAX - 1n).toString());
    // Second quote at exact maxAllowedNonce wraps cleanly back to poolEpoch + 1 (never U64_MAX or 0)
    const nearQuote2 = quoter.quote(nearExhaustedArena, {
      seriesId: 950,
      poolId: 3,
      side: 0,
      shares: "1000000",
      takerPubkey: takerB58,
    });
    expect(nearQuote2.nonce).toBe((U64_MAX - 1n).toString());

    // 5. side: 0 (mint) rejected on inactive (status !== 1) series, while side: 1 (redeem) succeeds
    const [inactiveSeriesPk] = deriveStructuredSeriesPda(951n);
    const inactiveSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: 951n,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_SETTLED,
    });
    const inactiveArena = makeRfqArena([
      { disc: DISC_STRUCTURED_NOTE_SERIES, pk: inactiveSeriesPk.toBytes(), raw: inactiveSeriesBuf },
      {
        disc: DISC_OP_AMM_POOL_STATE,
        pk: pool0Pk.toBytes(),
        raw: makePoolBuf({ poolId: 0, riskGroupId: 0 }),
      },
    ]);
    expect(() =>
      quoter.quote(inactiveArena, {
        seriesId: 951,
        side: 0,
        shares: "1000000",
        takerPubkey: takerB58,
      })
    ).toThrow("is not active (status=6)");

    const inactiveRedeemQuote = quoter.quote(inactiveArena, {
      seriesId: 951,
      side: 1,
      shares: "1000000",
      takerPubkey: takerB58,
    });
    expect(inactiveRedeemQuote.poolId).toBe(0);
    expect(inactiveRedeemQuote.side).toBe(1);

    // 6. [Round-8 · Adv P1-1] encodeStructuredRfqQuoteMsg & quote() range guards (no silent u64/i64 wraparound)
    const I64_MIN = -(1n << 63n);
    const I64_MAX = (1n << 63n) - 1n;
    const baseMsgParams = {
      programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      seriesPubkey: seriesPk.toBytes(),
      makerPubkey: quoter.makerPubkeyBytes,
      takerPubkey: Keypair.generate().publicKey.toBytes(),
      side: 0 as 0 | 1,
      shares: 1_000_000n,
      quoteSpreadMicro: 5_000n,
      expiryTsS: 1_800_000_000n,
      nonce: 1n,
    };
    expect(() => encodeStructuredRfqQuoteMsg({ ...baseMsgParams, side: 2 as unknown as 0 | 1 })).toThrow("Invalid RFQ side");
    expect(() => encodeStructuredRfqQuoteMsg({ ...baseMsgParams, shares: -1n })).toThrow("Invalid RFQ shares");
    expect(() => encodeStructuredRfqQuoteMsg({ ...baseMsgParams, shares: U64_MAX + 1n })).toThrow("Invalid RFQ shares");
    expect(() => encodeStructuredRfqQuoteMsg({ ...baseMsgParams, quoteSpreadMicro: -1n })).toThrow("Invalid RFQ quoteSpreadMicro");
    expect(() => encodeStructuredRfqQuoteMsg({ ...baseMsgParams, quoteSpreadMicro: U64_MAX + 1n })).toThrow("Invalid RFQ quoteSpreadMicro");
    expect(() => encodeStructuredRfqQuoteMsg({ ...baseMsgParams, expiryTsS: I64_MIN - 1n })).toThrow("Invalid RFQ expiryTsS");
    expect(() => encodeStructuredRfqQuoteMsg({ ...baseMsgParams, expiryTsS: I64_MAX + 1n })).toThrow("Invalid RFQ expiryTsS");
    expect(() => encodeStructuredRfqQuoteMsg({ ...baseMsgParams, nonce: -1n })).toThrow("Invalid RFQ nonce");
    expect(() => encodeStructuredRfqQuoteMsg({ ...baseMsgParams, nonce: U64_MAX + 1n })).toThrow("Invalid RFQ nonce");

    expect(() =>
      quoter.quote(
        fullCappedArena,
        { seriesId: 950, side: 1, shares: "1000000", takerPubkey: takerB58 },
        { forcedSpreadMicro: 0n }
      )
    ).toThrow("Invalid forcedSpreadMicro");
    expect(() =>
      quoter.quote(
        fullCappedArena,
        { seriesId: 950, side: 1, shares: "1000000", takerPubkey: takerB58 },
        { forcedSpreadMicro: U64_MAX + 1n }
      )
    ).toThrow("Invalid forcedSpreadMicro");
    const highNavSeriesBuf = makeStructuredSeriesBuffer({
      seriesId: 952n,
      templateKind: TEMPLATE_PPN,
      status: SERIES_STATUS_ACTIVE,
      expiryTsS: BigInt(Math.floor(Date.now() / 1000) + 86_400 * 30),
    });
    new DataView(highNavSeriesBuf.buffer).setBigUint64(0x090, 10_000_000_000n, true);
    const highNavArena = makeRfqArena([
      {
        disc: DISC_STRUCTURED_NOTE_SERIES,
        pk: deriveStructuredSeriesPda(952n)[0].toBytes(),
        raw: highNavSeriesBuf,
      },
      {
        disc: DISC_OP_AMM_POOL_STATE,
        pk: pool0Pk.toBytes(),
        raw: makePoolBuf({ poolId: 0, riskGroupId: 0 }),
      },
    ]);
    expect(() =>
      quoter.quote(highNavArena, {
        seriesId: 952,
        side: 1,
        shares: U64_MAX.toString(),
        takerPubkey: takerB58,
      })
    ).toThrow("Computed RFQ spread exceeds u64::MAX");
    expect(() =>
      quoter.quote(highNavArena, {
        seriesId: 952,
        side: 2 as unknown as 0,
        shares: "1000000",
        takerPubkey: takerB58,
      })
    ).toThrow("Invalid RFQ side");
  });
});
