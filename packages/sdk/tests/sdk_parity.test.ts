import { describe, expect, test } from "bun:test";
import {
  AddressLookupTableAccount,
  Keypair,
  PublicKey,
} from "@solana/web3.js";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ASSET_USDC,
  DCR_ATTESTATION_MSG_LEN,
  DISC_GLOBAL_CONFIG,
  DISC_LIQUIDITY_VAULT,
  DISC_LP_POSITION,
  DISC_MARGIN_ACCOUNT,
  DISC_MARKET_STATE,
  DISC_ORDERBOOK_SLAB,
  GLOBAL_CONFIG_SIZE,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  LIQUIDITY_VAULT_SIZE,
  LP_POSITION_SIZE,
  MARGIN_ACCOUNT_SIZE,
  MARKET_STATE_SIZE,
  MARKET_STATUS_ACTIVE,
  MAX_Z_Q64,
  MERIDIAN_ERRORS,
  MeridianClient,
  MeridianOpcode,
  ONE_Q64,
  ORDER_FLAG_ACTIVE,
  ORDER_FLAG_EVICTED_ORPHAN,
  ORDER_FLAG_IS_BID,
  ORDER_FLAG_ORACLE_PEGGED,
  ORDER_FLAG_POST_ONLY,
  ORDER_FLAG_RPI,
  ORDER_FLAG_SYNTHETIC_NO,
  OR_FLAG_ASYM_FEE_ENABLED,
  OR_FLAG_ENABLED,
  OR_FLAG_RV_EWMA_ENABLED,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_PRODUCT,
  EQ_OP_RATIO,
  EQ_OP_SPREAD,
  RPI_VRF_MSG_LEN,
  SIMPLEX_FLAG_ENABLED,
  SIMPLEX_WINNER_NONE,
  ORDERBOOK_SLAB_SIZE,
  PROGRAM_ID,
  RESOLUTION_PARAMETRIC_PYTH,
  SELF_INSTRUCTION_INDEX,
  SENTINEL_SLOT,
  SLAB_OFFSET_ASK_BITMAP,
  SLAB_OFFSET_BID_BITMAP,
  SLAB_OFFSET_ORDERS,
  SLAB_OFFSET_TICKS,
  TIF_IMMEDIATE_OR_CANCEL,
  aggregateSlabL2Depth,
  absLnRatioQ64,
  ammEffectiveAskPriceQ64,
  ammEffectiveBidPriceQ64,
  ammTargetScoreForClobAskQ64,
  ammTargetScoreForClobBidQ64,
  bpsToQ64,
  buildBatchUpdateMarketInstruction,
  buildConvertNegRiskSimplexIx,
  buildDepositOrWithdrawMarginInstruction,
  buildEd25519SigVerifyIxData,
  buildFinalizeDcrResolutionInstruction,
  buildLiquidateCollarStopInstruction,
  buildSettleContingentPerpInstruction,
  buildSettleParametricMarketInstruction,
  bytesToHex,
  computeAnomalyCooldownRemainingS,
  computeAsymmetricFeeBps,
  computeBinaryClobFees,
  computeCashbackRollBps,
  computeDynamicFeeBps,
  computeGatewayTxDigest,
  computeGroupEffectiveRadiusBps,
  computeJumpCvarRadiusBps,
  computeLiveCollarDrift,
  computeOrOracleScoreZQ64,
  computePerpClobTakerFeeBps,
  computePmAmmImpliedVolBps,
  computeProbabilityCone,
  computeRangeStripQuote,
  decodeAnomalyPxFp32,
  decodeDcrAttestationMessage,
  decodeGlobalConfig,
  decodeLiquidityVault,
  decodeLpPosition,
  decodeMarginAccount,
  decodeMarketState,
  decodeMeridianError,
  decodeRpiVrfAttestationMessage,
  decodeSlabHeader,
  decomposeTranchedCollarMicro,
  deriveGlobalConfigPda,
  deriveJitoSolVaultPda,
  deriveLiquidityVaultPda,
  deriveLpPositionPda,
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveMarketUsdcVaultPda,
  deriveOrderbookSlabPda,
  deriveSolVaultPda,
  divQ64Ceil,
  divQ64Floor,
  effectiveStressRadiusBps,
  encodeAnomalyPxFp32,
  encodeBatchUpdateMarketIx,
  encodeCancelOrderIx,
  encodeCancelUpToTickIx,
  encodeChallengeDcrProposalIx,
  encodeConvertNegRiskSimplexIx,
  encodeDcrAttestationMessage,
  encodeDepositOrWithdrawMarginIx,
  encodeExecuteHybridTradeIx,
  encodeFinalizeDcrResolutionIx,
  encodeInitGlobalConfigIx,
  encodeInitMarketAndSlabIx,
  encodeInitOrFundLiquidityVaultIx,
  encodeLiquidateCollarStopIx,
  encodeLiquidatePartialSpanIx,
  encodeOpenTranchedCollarIx,
  encodePlaceMakerOrderIx,
  encodeProvidePmAmmLiquidityIx,
  encodePythLazerMessage,
  encodeRedeemResolvedOutcomeIx,
  encodeReduceOrderQtyIx,
  encodeRpiVrfAttestationMessage,
  encodeSettleContingentPerpIx,
  encodeSettleParametricMarketIx,
  encodeSubmitDcrFastTrackIx,
  encodeSyncPythLazerAndJitoIx,
  evalMarketEquationMicroUsdc,
  evalRationalMarketEquationQ64,
  evaluateAccountSpan,
  evaluateGroupSpanLossMicro,
  evaluateMarginAccountSpanHealth,
  frechetSimplexCohortLossMicro,
  getAcePriorityTier,
  hashSha256,
  hexToBytes,
  invariantFQ64,
  isPerpSlotAnomalyProfit,
  lnQ64,
  mulQ64Ceil,
  mulQ64Floor,
  netVaultUsdcMicro,
  normalCdfQ64,
  normalPdfCdfQ64,
  normalPpfQ64,
  optimalReservesQ64,
  previewPmAmmQuote,
  previewSpanLiquidationPrice,
  projectNoInvolutionLevels,
  pubkeyPrefixU64,
  q64ToBpsFloor,
  readAlignedI128,
  resolvePerpMarkMicro,
  shiftedInvariantFQ64,
  shiftedScoreZQ64,
  shouldTriggerDcrCircuitBreaker,
  signEd25519,
  simulateHybridSweep,
  simulateHybridTrade,
  slabGlobalTickToPhysTick,
  slabPhysTickToGlobalTick,
  solveSimplexRebalanceQ64,
  swapNoForYesQ64,
  swapYesForNoQ64,
  totalVaultUsdcMicro,
  updateAsymmetricEmaDepth,
  updateOrSpotRvEwmaBps,
  verifyEd25519,
  writeAlignedI128,
} from "../src/index.js";

// Golden Rust-compiled binary blobs generated directly from `crates/meridian-core`
const RUST_HEX_GLOBAL =
  "4d455244434647010101010101010101010101010101010101010101010101010101010101010101" +
  "0303030303030303030303030303030303030303030303030303030303030303" +
  "0404040404040404040404040404040404040404040404040404040404040404" +
  "0505050505050505050505050505050505050505050505050505050505050505" +
  "0606060606060606060606060606060606060606060606060606060606060606" +
  "0707070707070707070707070707070707070707070707070707070707070707" +
  "7a14ae47e17a142e0100000000000000000000000000000000c2eb0b00000000" +
  "0000000000000000f6701e16000000000000000000000000c39dd000000000f4" +
  "019001c201e803200384030600000000f1536500000000a1a1a1a1a1a1a1a1a1" +
  "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a2a2a2a2a2a2a2a2" +
  "a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a3a3a3a3a3a3a3a3" +
  "a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a4a4a4a4a4a4a4a4" +
  "a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a5a5a5a5a5a5a5a5" +
  "a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a50808080808080808" +
  "0808080808080808080808080808080808080808080808080100000000000000" +
  "222434212823401f0003fe00000000000000000000000000";

const RUST_HEX_MARKET =
  "4d4552444d4b5401030001000101fdfc34343434343434343434343434343434" +
  "3434343434343434343434343434343435353535353535353535353535353535" +
  "3535353535353535353535353535353536363636363636363636363636363636" +
  "36363636363636363636363636363636060000000500ffff40420f0000000000" +
  "00401e18240a06008042556500000000102eb65353a12c930000000000000000" +
  "cccccccccccccc8c0000000000000000cccccccccccccc8c0000000000000000" +
  "0000000000000000400d380c000000000667ee717b0d3dd87401000000000000" +
  "595d10cd20295c5a44020000000000000000000000000000e803000000000000" +
  "097b1d04269fe2b94a040000000000002fc93322e34c59300000000000000000" +
  "7c7ac739d8ed5264000000000000000000000000000000000000000000000000" +
  "00".repeat(32) +
  "4c04000000000000c8f153650000000000000000000000000000000000000000" +
  "0000000000000000960200000000000040803a050000000000743ba40b000000" +
  "00743ba40b00000000f15365000000009602000000000000d101000000000000" +
  "00".repeat(49) +
  "f1536500000000f8e003000000000029000000000000003818000000000a0099" +
  "9999999999999999999999999999999999999999999999999999999999999900" +
  "00".repeat(135) +
  "0667ee717b0d3dd87401000000000000595d10cd20295c5a4402000000000000" +
  "097b1d04269fe2b94a04000000000000b8500100000000000000000000000000" +
  "00".repeat(64) +
  "54120b0000000000401d2a000000000080234300000000000000000000000000" +
  "2800000000000000000000000000000000000000000000000000000000000000" +
  "00".repeat(136);

const RUST_HEX_TRADER =
  "4d4552444d524701" +
  "11".repeat(32) +
  "00".repeat(32) +
  "544503cc0500000000f2052a01000000005ed0b2000000000000000000000000" +
  "000000000000000000000300000000444433332222111100" +
  "00".repeat(384) +
  "6e0000000000000000000000000000000000000000000000400d380c00000000" +
  "0000000000000000000000000000000000000000000000000000000000000000" +
  "8042556500000000000000000000000003000000000038180000000000000001" +
  "280000000000000000000000000000000000000000000000400d380c00000000" +
  "000000000000000000000000000000008023430000000000008e0c0100000000" +
  "8042556500000000000000000000000003003011c8007c150000000000010001" +
  "00".repeat(576);

const RUST_HEX_VAULT =
  "4d455244564c5401" +
  "00".repeat(32) +
  "0088526a74000000008e0c01000000000000000000000000" +
  "00000000000000000000000000000000" +
  "00".repeat(24) +
  "008e0c0100000000" +
  "00".repeat(224) +
  "008e0c0100000000" +
  "00".repeat(24) +
  "2c018403401f00000100000000000000" +
  "00".repeat(128);

const RUST_HEX_LPPOS =
  "4d4552444c505001" +
  "22".repeat(32) +
  "33".repeat(32) +
  "6400000000000000" +
  "00".repeat(48);

function buildSyntheticSlabBuffer(opts: {
  instrumentKind: number;
  baseGlobalTick?: bigint;
  ringWordOffset?: number;
  orders: Array<{
    slotIdx: number;
    globalTick: bigint;
    qtyLots: bigint;
    clientOrderId: bigint;
    ownerMarginPrefix: bigint;
    isBid: boolean;
    flags: number;
    pegOrTtlSlots?: number;
    forceStaleEpoch?: boolean;
  }>;
}): Uint8Array {
  const buf = new Uint8Array(ORDERBOOK_SLAB_SIZE);
  const view = new DataView(buf.buffer);

  view.setBigUint64(0x00, DISC_ORDERBOOK_SLAB, true);
  view.setBigInt64(0x30, opts.baseGlobalTick ?? 0n, true);
  view.setUint16(0x48, 0, true);
  view.setUint16(0x4a, opts.ringWordOffset ?? 0, true);
  view.setUint8(0x59, opts.instrumentKind);

  for (let i = 0; i < 10_000; i += 1) {
    const off = SLAB_OFFSET_TICKS + i * 8;
    view.setUint16(off + 0, SENTINEL_SLOT, true);
    view.setUint16(off + 2, SENTINEL_SLOT, true);
  }

  const header = decodeSlabHeader(buf);

  for (const o of opts.orders) {
    const mapped = slabGlobalTickToPhysTick(header, o.globalTick);
    if (!mapped) throw new Error(`Tick out of window: ${o.globalTick}`);
    const { physTick, wordEpoch } = mapped;
    const tOff = SLAB_OFFSET_TICKS + physTick * 8;
    const prevHead = view.getUint16(tOff + 0, true);
    const prevTail = view.getUint16(tOff + 2, true);
    const count = view.getUint16(tOff + 4, true);

    view.setUint16(tOff + 6, o.forceStaleEpoch ? (wordEpoch ^ 0x1234) : wordEpoch, true);
    if (prevHead === SENTINEL_SLOT) {
      view.setUint16(tOff + 0, o.slotIdx, true);
      view.setUint16(tOff + 2, o.slotIdx, true);
    } else {
      view.setUint16(SLAB_OFFSET_ORDERS + prevTail * 32 + 0x1c, o.slotIdx, true);
      view.setUint16(tOff + 2, o.slotIdx, true);
    }
    view.setUint16(tOff + 4, count + 1, true);

    const sOff = SLAB_OFFSET_ORDERS + o.slotIdx * 32;
    view.setBigUint64(sOff + 0x00, o.qtyLots, true);
    view.setBigUint64(sOff + 0x08, o.clientOrderId, true);
    view.setBigUint64(sOff + 0x10, o.ownerMarginPrefix, true);
    view.setUint16(sOff + 0x18, physTick, true);
    view.setUint16(sOff + 0x1a, prevTail, true);
    view.setUint16(sOff + 0x1c, SENTINEL_SLOT, true);
    view.setUint8(sOff + 0x1e, o.flags | ORDER_FLAG_ACTIVE | (o.isBid ? ORDER_FLAG_IS_BID : 0));
    view.setInt8(sOff + 0x1f, o.pegOrTtlSlots ?? 0);

    const bmBase = o.isBid ? SLAB_OFFSET_BID_BITMAP : SLAB_OFFSET_ASK_BITMAP;
    const w2 = physTick >> 6;
    const bit2 = BigInt(physTick & 63);
    const prevW2 = view.getBigUint64(bmBase + 32 + w2 * 8, true);
    view.setBigUint64(bmBase + 32 + w2 * 8, prevW2 | (1n << bit2), true);

    const w1 = w2 >> 6;
    const bit1 = BigInt(w2 & 63);
    const prevW1 = view.getBigUint64(bmBase + w1 * 8, true);
    view.setBigUint64(bmBase + w1 * 8, prevW1 | (1n << bit1), true);
  }

  return buf;
}

describe("Project MERIDIAN TypeScript SDK Parity Suite", () => {
  test("zero 'any' types in packages/sdk/src", () => {
    const srcDir = join(import.meta.dir, "..", "src");
    const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(7);
    const anyRegex = /(:\s*any\b|\bas\s+any\b|<any>)/g;
    for (const file of files) {
      const content = readFileSync(join(srcDir, file), "utf8");
      const matches = content.match(anyRegex);
      expect(matches).toBeNull();
    }
  });

  test("AlignedI128 & Q64.64 directed rounding parity", () => {
    const buf = new Uint8Array(16);
    const view = new DataView(buf.buffer);
    const samples = [0n, 1n, -1n, ONE_Q64, -ONE_Q64, -MAX_Z_Q64 + 123_456_789n];
    for (const s of samples) {
      writeAlignedI128(view, 0, s);
      expect(readAlignedI128(view, 0)).toBe(s);
    }

    const negOneAndHalf = -(ONE_Q64 + (ONE_Q64 >> 1n));
    expect(mulQ64Floor(negOneAndHalf, ONE_Q64)).toBe(negOneAndHalf);
    expect(mulQ64Floor(-3n, 1n)).toBe(-1n);
    expect(mulQ64Ceil(-3n, 1n)).toBe(0n);
    expect(mulQ64Floor(3n, 1n)).toBe(0n);
    expect(mulQ64Ceil(3n, 1n)).toBe(1n);
    expect(divQ64Floor(1n, 3n)).toBe(6_148_914_691_236_517_205n);
    expect(divQ64Ceil(1n, 3n)).toBe(6_148_914_691_236_517_206n);
  });

  test("Gaussian Clenshaw-Chebyshev & pm-AMM exact Rust bit-for-bit parity", () => {
    const zTest = (ONE_Q64 * 75n) / 100n;
    const { phiQ64, cdfPosQ64, cdfNegQ64 } = normalPdfCdfQ64(zTest);
    expect(phiQ64).toBe(5_555_005_141_973_754_535n);
    expect(cdfPosQ64).toBe(14_266_207_304_297_784_558n);
    expect(cdfNegQ64).toBe(4_180_536_769_411_767_058n);
    expect(cdfPosQ64 + cdfNegQ64).toBe(ONE_Q64);

    const ppf = normalPpfQ64(cdfPosQ64);
    expect(ppf).toBe(13_835_058_055_282_163_713n);

    const { xQ64: x0, yQ64: y0 } = optimalReservesQ64(zTest, 1_000n * ONE_Q64);
    expect(x0).toBe(2_419_602_564_914_929_243_004n);
    expect(y0).toBe(16_254_660_620_197_092_955_004n);
    expect(invariantFQ64(x0, y0, 1_000n * ONE_Q64) <= 0n).toBe(true);

    // Exact Rust parity on skewed z = +0.75 reserves + bidirectional non-zero swaps at z = 0
    const s1 = swapYesForNoQ64(x0, y0, 200n * ONE_Q64, 1_000n * ONE_Q64);
    expect(s1.outQ64).toBeGreaterThan(0n);
    expect(invariantFQ64(s1.x1Q64, s1.y1Q64, 1_000n * ONE_Q64)).toBeLessThanOrEqual(
      invariantFQ64(x0, y0, 1_000n * ONE_Q64)
    );

    const rustDynYn = swapYesForNoQ64(x0, y0, 50n * ONE_Q64, 1_000n * ONE_Q64);
    expect(rustDynYn.x1Q64).toBe(3_341_939_768_600_406_823_804n);
    expect(rustDynYn.y1Q64).toBe(13_591_842_837_949_457_070_411n);
    expect(rustDynYn.outQ64).toBe(2_662_817_782_247_635_884_593n);

    const rustDynNy = swapNoForYesQ64(x0, y0, 50n * ONE_Q64, 1_000n * ONE_Q64);
    expect(rustDynNy.x1Q64).toBe(2_163_737_920_484_628_546_296n);
    expect(rustDynNy.y1Q64).toBe(17_176_997_823_882_570_535_804n);
    expect(rustDynNy.outQ64).toBe(255_864_644_430_300_696_708n);

    const sym = optimalReservesQ64(0n, 1_000n * ONE_Q64);
    const s2 = swapNoForYesQ64(sym.xQ64, sym.yQ64, 500n * ONE_Q64, 1_000n * ONE_Q64);
    expect(s2.outQ64).toBeGreaterThan(0n);
    expect(invariantFQ64(s2.x1Q64, s2.y1Q64, 1_000n * ONE_Q64)).toBeLessThanOrEqual(
      invariantFQ64(sym.xQ64, sym.yQ64, 1_000n * ONE_Q64)
    );

    const fDynBps = computeDynamicFeeBps(10, 43_200n, ONE_Q64 / 4n);
    expect(fDynBps).toBe(30);
    const fDyn = bpsToQ64(fDynBps);
    expect(ammEffectiveAskPriceQ64(zTest, fDyn)).toBe(14_275_913_241_559_905_193n);
    expect(ammEffectiveBidPriceQ64(zTest, fDyn)).toBe(14_256_485_409_986_826_582n);
    expect(ammTargetScoreForClobAskQ64(bpsToQ64(7_800), fDyn, bpsToQ64(5))).toBe(
      14_236_642_466_367_099_783n
    );
    expect(ammTargetScoreForClobBidQ64(bpsToQ64(7_500), fDyn, bpsToQ64(5))).toBe(
      12_453_083_454_964_392_689n
    );

    // 0-ULP Partition of unity across 1,001 points
    for (let i = 0; i <= 1_000; i += 1) {
      const z = -MAX_Z_Q64 + ((12n << 64n) * BigInt(i)) / 1_000n;
      const g = normalPdfCdfQ64(z);
      expect(g.cdfPosQ64 + g.cdfNegQ64).toBe(ONE_Q64);
    }

    // Exact Rust SPAN group loss parity
    const spanLoss = evaluateGroupSpanLossMicro({
      spotMicro: 200_000_000n,
      stressRadiusBps: 1_000,
      nowTsS: 1_700_000_000n,
      perps: [{ baseLots: 10n, markPriceMicro: 200_000_000n, oiMultBps: 10_500 }],
      outcomes: [
        {
          yesLots: -200n,
          noLots: 0n,
          strikePriceMicro: 205_000_000n,
          markProbBps: 4_500,
          phiZBps: 3_950,
          expiryTsS: 1_700_086_400n,
          comparisonOp: 0,
          isTranchedCollar: false,
          collarFloorBps: 0,
          remainingTraderCollMicro: 0n,
        },
      ],
    });
    expect(spanLoss).toBe(118_268_850n);
  });

  test("Rust binary pod decoders & SPAN/Vault exact byte-level parity", () => {
    const globalBytes = hexToBytes(RUST_HEX_GLOBAL);
    const marketBytes = hexToBytes(RUST_HEX_MARKET);
    const traderBytes = hexToBytes(RUST_HEX_TRADER);
    const vaultBytes = hexToBytes(RUST_HEX_VAULT);
    const lpPosBytes = hexToBytes(RUST_HEX_LPPOS);

    expect(globalBytes.length).toBe(GLOBAL_CONFIG_SIZE);
    expect(marketBytes.length).toBe(MARKET_STATE_SIZE);
    expect(traderBytes.length).toBe(MARGIN_ACCOUNT_SIZE);
    expect(vaultBytes.length).toBe(LIQUIDITY_VAULT_SIZE);
    expect(lpPosBytes.length).toBe(LP_POSITION_SIZE);

    const global = decodeGlobalConfig(globalBytes);
    expect(global.discriminator).toBe(DISC_GLOBAL_CONFIG);
    expect(global.solMaintWeightBps).toBe(9_250);
    expect(global.solInitWeightBps).toBe(8_500);
    expect(global.jitosolMaintWeightBps).toBe(9_000);
    expect(global.jitosolInitWeightBps).toBe(8_000);
    expect(global.teeQuorumThreshold).toBe(3);
    expect(global.bump).toBe(254);

    const market = decodeMarketState(marketBytes);
    expect(market.discriminator).toBe(DISC_MARKET_STATE);
    expect(market.marketId).toBe(3);
    expect(market.instrumentKind).toBe(INSTRUMENT_BINARY_OUTCOME);
    expect(market.protocolFeeMicroUsdc).toBe(725_588n);
    expect(market.ammLpFeeMicroUsdc).toBe(2_760_000n);
    expect(market.collarEscrowMicroUsdc).toBe(4_400_000n);
    expect(totalVaultUsdcMicro(market)).toBe(748_805_588n);

    const trader = decodeMarginAccount(traderBytes);
    expect(trader.discriminator).toBe(DISC_MARGIN_ACCOUNT);
    expect(trader.solLamports).toBe(5_000_000_000n);
    expect(trader.jitosolLamports).toBe(3_000_000_000n);

    // Exact match to Gate 2.5 Rust `evaluate_margin_account_span_health_with_markets`:
    // Includes 1x + collar outcome mark equity (`72_600_000` micro-USDC) AND `{0, 10_000}` 2-corner loss (`72_600_000`)
    // so pure outcomes export `$0` fake excess margin (`equityMicro - totalMarginReqMicro === weightedCollateralMicro`)!
    const spanInit = evaluateMarginAccountSpanHealth(global, trader, 1_700_000_300n, false);
    expect(spanInit.healthBps).toBe(3_633_342n);
    expect(spanInit.equityMicro).toBe(26_378_069_057n);
    expect(spanInit.totalMarginReqMicro).toBe(72_600_000n);
    expect(spanInit.groupDetails[0].requiredMarginMicro).toBe(72_600_000n);
    expect(spanInit.equityMicro - spanInit.totalMarginReqMicro).toBe(
      spanInit.weightedCollateralMicro
    );

    const spanMaint = evaluateMarginAccountSpanHealth(global, trader, 1_700_000_300n, true);
    expect(spanMaint.healthBps).toBe(3_653_295n);
    expect(spanMaint.equityMicro).toBe(26_522_927_327n);
    expect(spanMaint.totalMarginReqMicro).toBe(72_600_000n);

    const vault = decodeLiquidityVault(vaultBytes);
    expect(vault.discriminator).toBe(DISC_LIQUIDITY_VAULT);
    expect(vault.totalEquityMicroUsdc).toBe(500_000_000_000n);
    expect(vault.maxSingleMarketCapBps).toBe(300);
    expect(vault.maxGroupCapBps).toBe(900);
    expect(vault.maxUtilizationBps).toBe(8_000);

    const lpPos = decodeLpPosition(lpPosBytes);
    expect(lpPos.discriminator).toBe(DISC_LP_POSITION);
    expect(lpPos.lpShares).toBe(100n);
  });

  test("OrderbookSlab O(1) bitmap aggregator, NO involution, rotated perp ring & orphan filter", () => {
    const makerA = 0x1111_2222_3333_4444n;
    const makerB = 0x5555_6666_7777_8888n;
    const slabBuf = buildSyntheticSlabBuffer({
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      orders: [
        {
          slotIdx: 0,
          globalTick: 4_500n,
          qtyLots: 100n,
          clientOrderId: 1n,
          ownerMarginPrefix: makerA,
          isBid: true,
          flags: ORDER_FLAG_POST_ONLY,
        },
        {
          slotIdx: 1,
          globalTick: 4_500n,
          qtyLots: 50n,
          clientOrderId: 2n,
          ownerMarginPrefix: makerB,
          isBid: true,
          flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_SYNTHETIC_NO,
        },
        {
          slotIdx: 2,
          globalTick: 6_200n,
          qtyLots: 80n,
          clientOrderId: 3n,
          ownerMarginPrefix: makerB,
          isBid: false,
          flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_SYNTHETIC_NO,
        },
        {
          slotIdx: 3,
          globalTick: 5_000n,
          qtyLots: 40n,
          clientOrderId: 4n,
          ownerMarginPrefix: makerA,
          isBid: true,
          flags: ORDER_FLAG_ORACLE_PEGGED,
          pegOrTtlSlots: -50,
        },
        {
          slotIdx: 4,
          globalTick: 4_800n,
          qtyLots: 999n,
          clientOrderId: 5n,
          ownerMarginPrefix: makerA,
          isBid: true,
          flags: ORDER_FLAG_EVICTED_ORPHAN,
        },
      ],
    });

    const snap = aggregateSlabL2Depth(slabBuf, { markTickBps: 5_500 });
    expect(snap.bids.length).toBe(2);
    expect(snap.bids[0]!.priceBps).toBe(5_450); // 5500 - 50 oracle peg
    expect(snap.bids[0]!.oraclePeggedLots).toBe(40n);
    expect(snap.bids[1]!.priceBps).toBe(4_500);
    expect(snap.bids[1]!.directLots).toBe(100n);
    expect(snap.bids[1]!.syntheticNoLots).toBe(50n);
    expect(snap.asks[0]!.priceBps).toBe(6_200);
    expect(snap.asks[0]!.syntheticNoLots).toBe(80n);

    // NO involution maps canonical YES ask @ 6200 -> Buy NO bid @ 3800
    const noProj = projectNoInvolutionLevels(snap);
    expect(noProj.noBids[0]!.noPriceBps).toBe(3_800);
    expect(noProj.noAsks[0]!.noPriceBps).toBe(4_550);

    // Rotated Perp Slab Ring (`ringWordOffset = 42`, `baseGlobalTick = 195_000`)
    const perpSlab = buildSyntheticSlabBuffer({
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      baseGlobalTick: 195_000n,
      ringWordOffset: 42,
      orders: [
        {
          slotIdx: 0,
          globalTick: 199_900n,
          qtyLots: 25n,
          clientOrderId: 10n,
          ownerMarginPrefix: makerA,
          isBid: true,
          flags: ORDER_FLAG_POST_ONLY,
        },
        {
          slotIdx: 1,
          globalTick: 200_100n,
          qtyLots: 30n,
          clientOrderId: 11n,
          ownerMarginPrefix: makerB,
          isBid: false,
          flags: ORDER_FLAG_POST_ONLY,
        },
        {
          slotIdx: 2,
          globalTick: 198_000n,
          qtyLots: 500n,
          clientOrderId: 12n,
          ownerMarginPrefix: makerA,
          isBid: true,
          flags: ORDER_FLAG_POST_ONLY,
          forceStaleEpoch: true,
        },
        {
          slotIdx: 3,
          globalTick: 200_000n,
          qtyLots: 45n,
          clientOrderId: 13n,
          ownerMarginPrefix: makerA,
          isBid: true,
          flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED,
          pegOrTtlSlots: -45,
        },
      ],
    });
    const perpSnap = aggregateSlabL2Depth(perpSlab, { markTickBps: 200_000 });
    expect(perpSnap.bids.length).toBe(2);
    expect(perpSnap.bids[0]!.globalTick).toBe(199_955n);
    expect(perpSnap.bids[0]!.priceBps).toBe(4_955); // effGlobalTick (199_955) - baseGlobalTick (195_000)
    expect(perpSnap.bids[1]!.globalTick).toBe(199_900n);
    expect(perpSnap.asks[0]!.globalTick).toBe(200_100n);
    expect(
      slabPhysTickToGlobalTick(perpSnap.header, perpSnap.bestBidTick!)
    ).toBe(200_000n);
    expect(
      slabPhysTickToGlobalTick(perpSnap.header, perpSnap.bestAskTick!)
    ).toBe(200_100n);
  });

  test("All 18 instruction wire lengths, 122B DCR + Ed25519 0xFFFF precompile & PDAs", () => {
    const k = Keypair.generate().publicKey;
    const h32 = new Uint8Array(32).fill(0xab);

    expect(
      encodeInitGlobalConfigIx({
        usdcMint: k,
        jitosolMint: k,
        jitoStakePool: k,
        insuranceVault: k,
        pythLazerStorage: k,
        dcrCouncilMerkleRoot: h32,
        groupSpotMicroUsdc: [1n, 2n, 3n],
        groupMaintRadiusBps: [500, 400, 450],
        groupInitRadiusBps: [1000, 800, 900],
        solLazerFeedId: 6,
        solMaintWeightBps: 9250,
        solInitWeightBps: 8500,
        jitosolMaintWeightBps: 9000,
        jitosolInitWeightBps: 8000,
        teeQuorumThreshold: 3,
        bump: 255,
      }).length
    ).toBe(249);

    expect(
      encodeInitGlobalConfigIx({
        usdcMint: k,
        jitosolMint: k,
        jitoStakePool: k,
        insuranceVault: k,
        pythLazerStorage: k,
        dcrCouncilMerkleRoot: h32,
        groupSpotMicroUsdc: [1n, 2n, 3n],
        groupMaintRadiusBps: [500, 400, 450],
        groupInitRadiusBps: [1000, 800, 900],
        solLazerFeedId: 6,
        solMaintWeightBps: 9250,
        solInitWeightBps: 8500,
        jitosolMaintWeightBps: 9000,
        jitosolInitWeightBps: 8000,
        teeQuorumThreshold: 3,
        bump: 255,
        teeEnclaveSigners: [k, k, k, k, k],
      }).length
    ).toBe(409);

    expect(
      encodeInitMarketAndSlabIx({
        marketId: 0,
        instrumentKind: 1,
        riskGroupId: 0,
        resolutionKind: 1,
        comparisonOp: 0,
        bump: 255,
        vaultBump: 254,
        slabBump: 253,
        pythLazerFeedId: 6,
        baseTakerFeeBps: 5,
        baseMakerRebateBps: -1,
        ammFBaseBps: 10,
        initMarkProbOrPriceBps: 5000,
        lotSizeMicroUsdc: 1_000_000n,
        expiryTsS: 1_700_000_000n,
        parametricStrikeMicroUsdc: 200_000_000n,
        ammInitialLLots: 1_000n,
        initDEffMicroUsdc: 50_000_000_000n,
        resolutionSpecHash: h32,
      }).length
    ).toBe(97);

    expect(encodeSyncPythLazerAndJitoIx({ feedCount: 3, ed25519IxIdx: 0 }).length).toBe(3);
    expect(encodeSettleParametricMarketIx({ ed25519IxIdx: 0 }).length).toBe(2);
    expect(
      encodeInitOrFundLiquidityVaultIx({
        vaultKind: 1,
        bump: 254,
        marketId: 0,
        maxSingleMarketCapBps: 300,
        maxGroupCapBps: 900,
        maxUtilizationBps: 8_000,
        depositAmountMicroUsdc: 250_000_000_000n,
      }).length
    ).toBe(21);
    expect(encodeCancelOrderIx({ orderSlotIdx: 1, orderId: 2n }).length).toBe(11);
    expect(encodeCancelUpToTickIx({ isBid: 1, limitTickBps: 5000, maxCancels: 8 }).length).toBe(5);
    expect(encodeReduceOrderQtyIx({ orderSlotIdx: 1, newQtyLots: 5n }).length).toBe(11);
    expect(encodeLiquidatePartialSpanIx({ targetGroup: 0, maxLots: 10n }).length).toBe(10);
    expect(
      encodeSubmitDcrFastTrackIx({ outcomeBps: 10000, ed25519IxIdx: 0, evidenceHash: h32 }).length
    ).toBe(36);
    expect(encodeChallengeDcrProposalIx({ counterOutcomeBps: 0 }).length).toBe(3);
    expect(encodeFinalizeDcrResolutionIx({ mode: 0, ed25519IxIdx: 0 }).length).toBe(3);
    expect(
      encodeFinalizeDcrResolutionIx({
        mode: 2,
        ed25519IxIdx: 0xff,
        councilMerkleProof: [h32, h32],
      }).length
    ).toBe(4 + 64);
    expect(
      encodePlaceMakerOrderIx({
        side: 1,
        isNo: 0,
        priceBps: 5000,
        qtyLots: 10n,
        clientId: 1n,
        flags: ORDER_FLAG_POST_ONLY,
        pegOrTtl: 0,
      }).length
    ).toBe(23);
    expect(encodeProvidePmAmmLiquidityIx({ isDeposit: 1, shareAmount: 100n }).length).toBe(10);
    expect(
      encodeOpenTranchedCollarIx({ lots: 50n, floorBps: 4500, limitPriceBps: 5500 }).length
    ).toBe(13);
    expect(
      encodeExecuteHybridTradeIx({
        side: 1,
        isNo: 0,
        limitPriceBps: 6000,
        maxLots: 50n,
        tif: TIF_IMMEDIATE_OR_CANCEL,
      }).length
    ).toBe(14);
    expect(
      encodeBatchUpdateMarketIx({
        cancels: [{ orderSlotIdx: 0, orderId: 1n }],
        posts: [
          {
            side: 1,
            isNo: 0,
            priceBps: 5000,
            qtyLots: 10n,
            clientId: 2n,
            flags: ORDER_FLAG_POST_ONLY,
            pegOrTtl: 0,
          },
        ],
        takes: [
          { side: 0, isNo: 0, limitPriceBps: 4900, maxLots: 5n, tif: TIF_IMMEDIATE_OR_CANCEL },
        ],
      }).length
    ).toBe(4 + 10 + 22 + 13);
    expect(encodeDepositOrWithdrawMarginIx({ isDeposit: 1, assetId: ASSET_USDC, amount: 1n }).length).toBe(11);
    expect(encodeRedeemResolvedOutcomeIx({ marketId: 2 }).length).toBe(3);

    expect(getAcePriorityTier(MeridianOpcode.SyncPythLazerAndJito)).toBe(0);
    expect(getAcePriorityTier(MeridianOpcode.CancelOrder)).toBe(1);
    expect(getAcePriorityTier(MeridianOpcode.LiquidatePartialSpan)).toBe(2);
    expect(getAcePriorityTier(MeridianOpcode.PlaceMakerOrder)).toBe(3);
    expect(getAcePriorityTier(MeridianOpcode.ExecuteHybridTrade)).toBe(4);

    // 122-byte DCR Attestation + Ed25519 0xFFFF precompile
    const dcrMsg = encodeDcrAttestationMessage({
      marketPubkey: k.toBytes(),
      resolutionSpecHash: h32,
      evidenceHash: hashSha256(new Uint8Array([1, 2, 3])),
      attestationTsS: 1_700_000_000n,
      outcomeBps: 10_000,
    });
    expect(dcrMsg.length).toBe(DCR_ATTESTATION_MSG_LEN);
    const decodedDcr = decodeDcrAttestationMessage(dcrMsg);
    expect(decodedDcr.outcomeBps).toBe(10_000);
    expect(decodedDcr.attestationTsS).toBe(1_700_000_000n);

    const sk = new Uint8Array(32).fill(7);
    const signed = signEd25519(dcrMsg, sk);
    expect(verifyEd25519(signed.signature, dcrMsg, signed.publicKey)).toBe(true);

    const edIxData = buildEd25519SigVerifyIxData([
      { publicKey: signed.publicKey, signature: signed.signature, message: dcrMsg },
    ]);
    const edView = new DataView(edIxData.buffer);
    expect(edView.getUint8(0)).toBe(1);
    expect(edView.getUint16(2 + 2, true)).toBe(SELF_INSTRUCTION_INDEX);
    expect(edView.getUint16(2 + 6, true)).toBe(SELF_INSTRUCTION_INDEX);
    expect(edView.getUint16(2 + 12, true)).toBe(SELF_INSTRUCTION_INDEX);

    // Pyth Lazer payload
    const lazer = encodePythLazerMessage({
      timestampUs: 1_700_000_000_000_000n,
      feeds: [{ feedId: 6, priceMicroUsdc: 205_000_000n, confBps: 12 }],
    });
    expect(lazer.length).toBe(28);

    // PDA determinism
    const gPda = deriveGlobalConfigPda();
    const mPda = deriveMarketStatePda(0);
    const vPda = deriveMarketUsdcVaultPda(0);
    const sPda = deriveOrderbookSlabPda(0);
    const uPda = deriveMarginAccountPda(k, 0);
    const lvPda = deriveLiquidityVaultPda(1, 0);
    const lpPda = deriveLpPositionPda(mPda.address, k);
    const solVPda = deriveSolVaultPda();
    const jitoVPda = deriveJitoSolVaultPda();
    expect(solVPda.address.equals(jitoVPda.address)).toBe(false);

    // Gateway digest binds `aceOrdered` & `nonce` (`[P1-6]`)
    const sampleDto = [
      {
        programId: PROGRAM_ID.toBase58(),
        accounts: [{ pubkey: k.toBase58(), isSigner: true, isWritable: false }],
        dataHex: "430100",
      },
    ];
    expect(
      bytesToHex(computeGatewayTxDigest(sampleDto, { aceOrdered: true, nonce: "n1" }))
    ).not.toBe(
      bytesToHex(computeGatewayTxDigest(sampleDto, { aceOrdered: false, nonce: "n1" }))
    );
    expect(
      bytesToHex(computeGatewayTxDigest(sampleDto, { aceOrdered: true, nonce: "n1" }))
    ).not.toBe(
      bytesToHex(computeGatewayTxDigest(sampleDto, { aceOrdered: true, nonce: "n2" }))
    );
    expect(gPda.address).toBeInstanceOf(PublicKey);
    expect(mPda.address.equals(vPda.address)).toBe(false);
    expect(sPda.address.equals(mPda.address)).toBe(false);
    expect(pubkeyPrefixU64(uPda.address)).toBeGreaterThan(0n);
    expect(lvPda.bump).toBeLessThanOrEqual(255);
    expect(lpPda.bump).toBeLessThanOrEqual(255);
    expect(PROGRAM_ID.toBase58()).toBe("Merd1anPerpPred1ct1onCLoB111111111111111111");

    // Errors registry
    expect(Object.keys(MERIDIAN_ERRORS).length).toBe(48);
    expect(decodeMeridianError(6008).name).toBe("MissingMakerMarginAccount");
    expect(decodeMeridianError(6030).name).toBe("MissingMarketState");
  });

  test("Tranched Collar, EMA Depth, Probability Cone, Sweep Sim & Dual-Transport Client + v0 ALT MTU", async () => {
    const tc = decomposeTranchedCollarMicro(100n, 5_500, 4_500, 200);
    expect(tc).not.toBeNull();
    expect(tc!.cTraderMicro + tc!.cTailMicro + tc!.cShortMicro).toBe(100n * 1_000_000n);
    expect(tc!.badDebtOnZeroJumpMicro).toBe(0n);
    expect(tc!.liqTriggerBps).toBe(4_700);

    // Asymmetric EMA depth: instant drop, slow rise
    expect(updateAsymmetricEmaDepth(100_000n, 40_000n, 1n)).toBe(40_000n);
    const recovered = updateAsymmetricEmaDepth(40_000n, 100_000n, 900n);
    expect(recovered).toBe(70_000n);

    // Probability cone
    const cone = computeProbabilityCone({
      zTQ64: 0n,
      nowTsS: 1_700_000_000n,
      expiryTsS: 1_700_086_400n,
      steps: 12,
    });
    expect(cone.length).toBe(12);
    expect(cone[0]!.upper2SigmaBps).toBeGreaterThan(cone[0]!.upper1SigmaBps);
    expect(cone[0]!.lower2SigmaBps).toBeLessThan(cone[0]!.lower1SigmaBps);

    // Hybrid sweep simulation & pm-AMM preview + SPAN liquidation preview
    const market = decodeMarketState(hexToBytes(RUST_HEX_MARKET));
    const global = decodeGlobalConfig(hexToBytes(RUST_HEX_GLOBAL));
    const trader = decodeMarginAccount(hexToBytes(RUST_HEX_TRADER));
    const slabBuf = buildSyntheticSlabBuffer({
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      orders: [
        {
          slotIdx: 0,
          globalTick: 5_900n,
          qtyLots: 20n,
          clientOrderId: 1n,
          ownerMarginPrefix: 99n,
          isBid: false,
          flags: ORDER_FLAG_POST_ONLY,
        },
      ],
    });
    const sweep = simulateHybridSweep({
      market,
      slabBytes: slabBuf,
      side: "buy",
      isNo: false,
      limitPriceBps: 6_500,
      maxLots: 80n,
      nowTsS: 1_700_000_300n,
    });
    expect(sweep.totalFilledLots).toBeGreaterThan(0n);
    expect(sweep.clobDirectLots).toBe(20n);
    expect(sweep.pmAmmLots).toBeGreaterThan(0n);

    // LinearPerp hybrid sweep scaling regression: markPriceQ64 = price_micro_usdc << 64
    const perpMarket = {
      ...market,
      instrumentKind: 0,
      markPriceQ64: 185_000_000n << 64n,
      ammLEffQ64: 0n,
    };
    const perpSlab = buildSyntheticSlabBuffer({
      instrumentKind: 0,
      orders: [
        {
          slotIdx: 0,
          globalTick: 186n,
          qtyLots: 10n,
          clientOrderId: 2n,
          ownerMarginPrefix: 99n,
          isBid: false,
          flags: ORDER_FLAG_POST_ONLY,
        },
      ],
    });
    const perpSweep = simulateHybridSweep({
      market: perpMarket,
      slabBytes: perpSlab,
      side: "buy",
      isNo: false,
      limitPriceBps: 190,
      maxLots: 5n,
      nowTsS: 1_700_000_300n,
    });
    expect(perpSweep.totalFilledLots).toBe(5n);
    expect(perpSweep.estimatedUsdcMicro).toBe(5n * 186n * 1_000_000n);

    const ammQ = previewPmAmmQuote({
      xQ64: market.ammYesReserveQ64,
      yQ64: market.ammNoReserveQ64,
      lEffQ64: market.ammLEffQ64,
      fBaseBps: 10,
      tauRemSec: 86_000n,
      side: "buy",
      isNo: false,
      lots: 50n,
    });
    expect(ammQ.invariantPostQ64).toBeLessThanOrEqual(ammQ.invariantPreQ64);

    const liqPreview = previewSpanLiquidationPrice({
      global,
      margin: trader,
      riskGroupId: 0,
      nowTsS: 1_700_000_300n,
    });
    expect(liqPreview.healthMaintBps).toBe(3_653_295n);

    expect(
      shouldTriggerDcrCircuitBreaker({
        proposedOutcomeBps: 10_000,
        vwap300sBps: 2_000,
        currentOiLots: 5_000n,
        windowStartOiLots: 2_000n,
        teeQuorumCount: 3,
      })
    ).toBe(true);

    // Gateway mock transport & auto maker resolution
    const payer = Keypair.generate();
    const maker1 = Keypair.generate().publicKey;
    const maker2 = Keypair.generate().publicKey;
    const capturedUrls: string[] = [];
    let postedMakerKeysCount = 0;
    let lastTxAccounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }> = [];

    const gatewayClient = new MeridianClient({
      mode: "gateway",
      gatewayUrl: "http://localhost:4000",
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        capturedUrls.push(url);
        if (url.includes("/api/makers/resolve")) {
          return new Response(
            JSON.stringify({
              marketId: 2,
              side: "buy",
              makerMarginPubkeys: [maker1.toBase58(), maker2.toBase58()],
            }),
            { status: 200 }
          );
        }
        if (url.endsWith("/api/tx")) {
          const parsed = JSON.parse(String(init?.body)) as {
            instructions: Array<{
              accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
            }>;
          };
          lastTxAccounts = parsed.instructions[0]!.accounts;
          postedMakerKeysCount = lastTxAccounts.length;
          return new Response(
            JSON.stringify({ ok: true, slot: 101, signature: "gw-sig-1" }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    const txRes = await gatewayClient.executeHybridTrade({
      taker: payer.publicKey,
      marketId: 2,
      trade: {
        side: 1,
        isNo: 0,
        limitPriceBps: 6_000,
        maxLots: 25n,
        tif: TIF_IMMEDIATE_OR_CANCEL,
      },
    });
    expect(txRes.ok).toBe(true);
    expect(postedMakerKeysCount).toBe(7); // 5 fixed + 2 resolved makers

    // Buy NO (side=1, isNo=1) canonicalizes to Sell YES -> resolves makers with side=sell
    await gatewayClient.executeHybridTrade({
      taker: payer.publicKey,
      marketId: 2,
      trade: {
        side: 1,
        isNo: 1,
        limitPriceBps: 4_200,
        maxLots: 10n,
        tif: TIF_IMMEDIATE_OR_CANCEL,
      },
    });
    expect(capturedUrls.some((u) => u.includes("/api/makers/resolve?marketId=2&side=sell"))).toBe(
      true
    );

    // redeemResolvedOutcome defaults juniorTailVault to deriveLiquidityVaultPda(1, 0)
    // and appends writable globalConfig (`[G3.5-P1-3]`) for borrow-tracker reconciliation
    await gatewayClient.redeemResolvedOutcome({
      owner: payer.publicKey,
      marketId: 2,
    });
    expect(lastTxAccounts.length).toBe(5);
    expect(lastTxAccounts[3]!.pubkey).toBe(deriveLiquidityVaultPda(1, 0).address.toBase58());
    expect(lastTxAccounts[4]!.pubkey).toBe(gatewayClient.globalConfigPda().toBase58());
    expect(lastTxAccounts[4]!.isWritable).toBe(true);

    // Solana v0 VersionedTransaction + AddressLookupTable MTU proof (<= 1,232 bytes)
    const rpcClient = new MeridianClient({ mode: "rpc", rpcUrl: "http://127.0.0.1:8899" });
    const altAddresses: PublicKey[] = [
      rpcClient.globalConfigPda(),
      rpcClient.marketPda(2),
      rpcClient.slabPda(2),
      ...Array.from({ length: 8 }, () => Keypair.generate().publicKey),
    ];
    const lut = new AddressLookupTableAccount({
      key: Keypair.generate().publicKey,
      state: {
        deactivationSlot: BigInt("18446744073709551615"),
        lastExtendedSlot: 100,
        lastExtendedSlotStartIndex: 0,
        authority: payer.publicKey,
        addresses: altAddresses,
      },
    });
    const hybridIx = await (async () => {
      const { buildExecuteHybridTradeInstruction } = await import("../src/instructions.js");
      return buildExecuteHybridTradeInstruction(
        {
          takerOrDelegate: payer.publicKey,
          globalConfig: altAddresses[0]!,
          marketState: altAddresses[1]!,
          orderbookSlab: altAddresses[2]!,
          takerMargin: rpcClient.marginPda(payer.publicKey, 0),
          makerMargins: altAddresses.slice(3),
        },
        {
          side: 1,
          isNo: 0,
          limitPriceBps: 6_000,
          maxLots: 100n,
          tif: TIF_IMMEDIATE_OR_CANCEL,
        }
      );
    })();
    const v0Tx = rpcClient.buildV0Transaction({
      payerKey: payer.publicKey,
      instructions: [hybridIx],
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      lookupTables: [lut],
      computeUnitLimit: 120_000,
      priorityFeeMicroLamports: 1_000,
      signers: [payer],
    });
    const rawV0Size = v0Tx.serialize().length;
    expect(rawV0Size).toBeLessThanOrEqual(1_232);
  });

  test("Gate 2.6 regressions: [P0-5] collar senior upside cap, [P2-1] drift path independence, [P2-2] Merkle depth <= 8, [P1-1] walletSigner", async () => {
    const { accrueTailFundingDriftBps, evaluateGroupSpanDetail } = await import("../src/math.js");

    // 1. `[P0-5]`: Tranched Collar senior upside at YES=10,000 bps is capped at `(10_000 - max(mark, floor))`,
    // NEVER crediting `JuniorTailVault`'s `collarFloorBps` slice against Short Perp losses!
    const collarSpan = evaluateGroupSpanDetail({
      riskGroupId: 0,
      spotMicro: 195_000_000n,
      stressRadiusBps: 1_000, // [175.50, 214.50] crosses $196 strike
      nowTsS: 1_700_000_000n,
      perps: [{ baseLots: -10n, markPriceMicro: 195_000_000n, oiMultBps: 10_000 }],
      outcomes: [
        {
          yesLots: 100n,
          noLots: 0n,
          strikePriceMicro: 196_000_000n,
          markProbBps: 5_000,
          phiZBps: 3_989,
          expiryTsS: 1_700_186_400n, // tau_rem > 86,400s -> kappa == 10,000 bps
          comparisonOp: 0,
          isTranchedCollar: true,
          collarFloorBps: 4_500,
          remainingTraderCollMicro: 5_000_000n, // $5.00 senior tranche
        },
      ],
    });
    // At +10% ($214.50 > $196): Short 10 SOL-PERP loses -$195.00, Collar YES gains ONLY +$50.00 (`100 * (10000 - 5000) * 100`),
    // plus basis floor `100 * 2500 * 5 = $1.25` -> net loss = `$146.25` (`146_250_000n`)!
    expect(collarSpan.requiredMarginMicro).toBe(146_250_000n);

    // Even if `markProbBps` dropped below `collarFloorBps` (e.g. mark=4000 < floor=4500), senior upside at YES=10000
    // is still capped at `100 * (10_000 - 4_500) * 100 = $55.00` (never `$60.00`!).
    const collarBelowFloor = evaluateGroupSpanDetail({
      riskGroupId: 0,
      spotMicro: 195_000_000n,
      stressRadiusBps: 1_000,
      nowTsS: 1_700_000_000n,
      perps: [{ baseLots: -10n, markPriceMicro: 195_000_000n, oiMultBps: 10_000 }],
      outcomes: [
        {
          yesLots: 100n,
          noLots: 0n,
          strikePriceMicro: 196_000_000n,
          markProbBps: 4_000,
          phiZBps: 3_989,
          expiryTsS: 1_700_186_400n,
          comparisonOp: 0,
          isTranchedCollar: true,
          collarFloorBps: 4_500,
          remainingTraderCollMicro: 0n,
        },
      ],
    });
    expect(collarBelowFloor.requiredMarginMicro).toBe(141_200_000n); // $195 - $55 + $1.20 basis

    // 2. `[P2-1]`: Collar tail-funding drift is 100% crank-frequency path independent (1 crank vs 73 lazy cranks)
    const totalCumQ64 = ONE_Q64 / 20n;
    const directAccrue = accrueTailFundingDriftBps(
      1_000n,
      4_950,
      55_000_000n,
      495_000_000n,
      totalCumQ64,
      0n,
      50,
    );
    expect(directAccrue.newFloorBps).toBeGreaterThan(4_950);

    const oneCrank = computeLiveCollarDrift({
      yesLots: 1_000n,
      collarFloorBps: 4_950,
      collarLiqBufferBps: 50,
      trancheTraderCollateralMicro: 55_000_000n,
      trancheTailDebtMicro: 495_000_000n,
      lastCumTailFundingQ64: 0n,
      marketCumTailFundingQ64: totalCumQ64,
    });
    let floorIter = 4_950;
    let remIter = 55_000_000n;
    for (let step = 1n; step <= 73n; step += 1n) {
      const cumStep = (totalCumQ64 * step) / 73n;
      const cur = computeLiveCollarDrift({
        yesLots: 1_000n,
        collarFloorBps: floorIter,
        collarLiqBufferBps: 50,
        trancheTraderCollateralMicro: remIter,
        trancheTailDebtMicro: 495_000_000n,
        lastCumTailFundingQ64: 0n,
        marketCumTailFundingQ64: cumStep,
      });
      floorIter = cur.driftedFloorBps;
      remIter = cur.remainingTraderCollMicro;
    }
    expect(floorIter).toBe(oneCrank.driftedFloorBps);
    expect(remIter).toBe(oneCrank.remainingTraderCollMicro);
    expect(remIter + 1_000n * BigInt(floorIter) * 100n).toBe(550_000_000n);

    // 3. `[P2-2]`: Council Merkle proof depth > 8 is rejected by SDK instruction encoder
    const h32 = new Uint8Array(32).fill(0xcd);
    expect(() =>
      encodeFinalizeDcrResolutionIx({
        mode: 2,
        ed25519IxIdx: 0xff,
        councilMerkleProof: Array.from({ length: 9 }, () => h32),
      })
    ).toThrow(/exceeds max 8/);

    // 4. `[P1-1]`: `walletSigner` signs `computeGatewayTxDigest` and attaches `{ pubkey, signature }` to `signers`
    const walletKp = Keypair.generate();
    let capturedBody: {
      signers?: Array<string | { pubkey: string; signature: string }>;
      signatures?: Array<{ pubkey: string; signatureHex: string }>;
    } | null = null;
    const wsClient = new MeridianClient({
      mode: "gateway",
      gatewayUrl: "http://localhost:4000",
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/tx")) {
          capturedBody = JSON.parse(String(init?.body));
          return new Response(JSON.stringify({ ok: true, slot: 77, signature: "ws-sig" }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    const wsRes = await wsClient.redeemResolvedOutcome(
      { owner: walletKp.publicKey, marketId: 3 },
      {
        walletSigner: {
          publicKey: walletKp.publicKey,
          signMessage: async (msg: Uint8Array) => ({
            signature: signEd25519(msg, walletKp.secretKey.subarray(0, 32)).signature,
          }),
        },
      }
    );
    expect(wsRes.ok).toBe(true);
    expect(capturedBody).not.toBeNull();
    expect(typeof capturedBody!.signers?.[0]).toBe("object");
    expect((capturedBody!.signers![0] as { pubkey: string }).pubkey).toBe(
      walletKp.publicKey.toBase58()
    );
    expect(capturedBody!.signatures?.length).toBe(1);

    // 5. `[R3-P2-2]` + `[R3-P1-3]` + `[R3-P2-3]`:
    //    - Gateway `depositOrWithdrawMargin({ isDeposit: false, assetId: 0 })` auto-provisions zero-grant ATAs via `/api/faucet`!
    //    - SOL (`assetId: 1`) auto-derives `owner` + `solVaultPda()` in both gateway & RPC modes without faucet on withdraw!
    //    - RPC mode SPL withdrawal without explicit custody accounts throws a clear error!
    //    - Raw `buildDepositOrWithdrawMarginInstruction` still supports 3-account payloads for negative kernel tests!
    //    - `executeHybridTrade` resolves active `extraMarkets` across `[takerMargin, ...makerMargins]`!
    //    - `computeLiveCollarDrift` clamps `driftedFloorBps >= params.collarFloorBps`!
    const mockUserAta = Keypair.generate().publicKey;
    const mockInsVault = Keypair.generate().publicKey;
    const mockJitoAta = Keypair.generate().publicKey;
    const mockJitoVault = Keypair.generate().publicKey;
    const mockSolVault = Keypair.generate().publicKey;
    let faucetCalls = 0;
    const faucetBodies: Array<Record<string, unknown>> = [];
    let capturedWdAccounts: string[] = [];
    const wdClient = new MeridianClient({
      mode: "gateway",
      gatewayUrl: "http://localhost:4000",
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/faucet")) {
          faucetCalls += 1;
          faucetBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              ok: true,
              userUsdcAccount: mockUserAta.toBase58(),
              insuranceVault: mockInsVault.toBase58(),
              solVault: mockSolVault.toBase58(),
              userJitosolAccount: mockJitoAta.toBase58(),
              jitosolVault: mockJitoVault.toBase58(),
            }),
            { status: 200 },
          );
        }
        if (url.includes("/api/margin/")) {
          return new Response(
            JSON.stringify({
              marginPubkey: Keypair.generate().publicKey.toBase58(),
              owner: walletKp.publicKey.toBase58(),
              perpPositions: [{ marketId: 1, baseLots: "10", lockedBidLots: "0", lockedAskLots: "0" }],
              outcomePositions: [{ marketId: 3, yesLots: "5", noLots: "0", lockedOrderLots: "0" }],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/tx")) {
          const txBody = JSON.parse(String(init?.body)) as {
            instructions: Array<{ accounts: Array<{ pubkey: string }> }>;
          };
          capturedWdAccounts = txBody.instructions[0]!.accounts.map((a) => a.pubkey);
          return new Response(JSON.stringify({ ok: true, slot: 88, signature: "wd-sig" }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    // 5a. Gateway USDC withdrawal without explicit custody accounts auto-provisions zero-grant ATAs via faucet!
    const autoWdRes = await wdClient.depositOrWithdrawMargin(
      {
        owner: walletKp.publicKey,
        isDeposit: false,
        assetId: 0,
        amount: 100_000_000n,
      },
      { signers: [walletKp] },
    );
    expect(autoWdRes.ok).toBe(true);
    expect(faucetCalls).toBe(1);
    const lastFaucetBody = faucetBodies[faucetBodies.length - 1];
    expect(lastFaucetBody?.usdcAmountMicro).toBe("0");
    expect(lastFaucetBody?.solLamports).toBe("0");
    expect(lastFaucetBody?.jitosolAmountLamports).toBe("0");
    expect(capturedWdAccounts.length).toBe(8); // 6 SPL custody accounts + active MarketState(1) + MarketState(3)!
    expect(capturedWdAccounts[3]).toBe(mockUserAta.toBase58());
    expect(capturedWdAccounts[4]).toBe(mockInsVault.toBase58());

    // 5b. Gateway SOL withdrawal auto-derives owner + solVaultPda() WITHOUT calling faucet!
    const solWdRes = await wdClient.depositOrWithdrawMargin(
      {
        owner: walletKp.publicKey,
        isDeposit: false,
        assetId: 1,
        amount: 50_000_000n,
      },
      { signers: [walletKp] },
    );
    expect(solWdRes.ok).toBe(true);
    expect(faucetCalls).toBe(1);
    expect(capturedWdAccounts[3]).toBe(walletKp.publicKey.toBase58());
    expect(capturedWdAccounts[4]).toBe(wdClient.solVaultPda().toBase58());

    // 5c. Explicit SPL custody accounts skip faucet completely!
    const wdRes = await wdClient.depositOrWithdrawMargin(
      {
        owner: walletKp.publicKey,
        isDeposit: false,
        assetId: 0,
        amount: 100_000_000n,
        userTokenAccount: mockUserAta,
        vaultTokenAccount: mockInsVault,
      },
      { signers: [walletKp] },
    );
    expect(wdRes.ok).toBe(true);
    expect(faucetCalls).toBe(1);
    expect(capturedWdAccounts[3]).toBe(mockUserAta.toBase58());
    expect(capturedWdAccounts[4]).toBe(mockInsVault.toBase58());

    // 5d. Raw `buildDepositOrWithdrawMarginInstruction` still supports 3-account payloads for negative tests!
    const raw3Ix = buildDepositOrWithdrawMarginInstruction(
      {
        owner: walletKp.publicKey,
        globalConfig: wdClient.globalConfigPda(),
        marginAccount: wdClient.marginPda(walletKp.publicKey, 0),
      },
      { isDeposit: 0, assetId: 0, amount: 1_000_000n },
    );
    expect(raw3Ix.keys.length).toBe(3);

    // 5e. RPC mode SPL withdrawal without explicit custody accounts throws a clear client error!
    const rpcClient = new MeridianClient({
      mode: "rpc",
      rpcUrl: "http://localhost:8899",
    });
    let rpcErr: Error | null = null;
    try {
      await rpcClient.depositOrWithdrawMargin({
        owner: walletKp.publicKey,
        isDeposit: false,
        assetId: 0,
        amount: 1_000_000n,
      });
    } catch (e) {
      rpcErr = e as Error;
    }
    expect(rpcErr).not.toBeNull();
    expect(rpcErr!.message).toContain("RPC mode SPL withdrawal");

    // 5f. `[R3-P1-3]`: `executeHybridTrade` resolves active `extraMarkets` across both taker AND makerMargins!
    const mockMakerMargin = Keypair.generate().publicKey;
    const fetchedMarginUrls: string[] = [];
    const r3TradeClient = new MeridianClient({
      mode: "gateway",
      gatewayUrl: "http://localhost:4000",
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/margin/")) {
          fetchedMarginUrls.push(url);
          if (url.includes(mockMakerMargin.toBase58())) {
            return new Response(
              JSON.stringify({
                marginPubkey: mockMakerMargin.toBase58(),
                owner: Keypair.generate().publicKey.toBase58(),
                perpPositions: [{ marketId: 2, baseLots: "5", lockedBidLots: "0", lockedAskLots: "0" }],
                outcomePositions: [],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              marginPubkey: wdClient.marginPda(walletKp.publicKey, 0).toBase58(),
              owner: walletKp.publicKey.toBase58(),
              perpPositions: [],
              outcomePositions: [],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/tx")) {
          const txBody = JSON.parse(String(init?.body)) as {
            instructions: Array<{ accounts: Array<{ pubkey: string }> }>;
          };
          capturedWdAccounts = txBody.instructions[0]!.accounts.map((a) => a.pubkey);
          return new Response(JSON.stringify({ ok: true, slot: 89, signature: "tr-sig" }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    const trRes = await r3TradeClient.executeHybridTrade(
      {
        taker: walletKp.publicKey,
        marketId: 1,
        trade: {
          side: 1,
          isNo: 0,
          limitPriceBps: 5_000,
          maxLots: 1n,
          tif: TIF_IMMEDIATE_OR_CANCEL,
        },
        makerMargins: [mockMakerMargin],
      },
      { signers: [walletKp] },
    );
    expect(trRes.ok).toBe(true);
    expect(fetchedMarginUrls.some((u) => u.includes(mockMakerMargin.toBase58()))).toBe(true);
    expect(capturedWdAccounts).toContain(r3TradeClient.marketPda(2).toBase58());

    // 5g. `[R3-P2-3]`: `computeLiveCollarDrift` clamps `driftedFloorBps >= params.collarFloorBps`!
    const monoDrift = computeLiveCollarDrift({
      yesLots: 100n,
      collarFloorBps: 3_500,
      collarLiqBufferBps: 300,
      trancheTraderCollateralMicro: 25_000_000n,
      trancheTailDebtMicro: 25_000_000n, // lower initial debt ratio (2500 bps) than already-drifted collarFloorBps (3500 bps)
      marketCumTailFundingQ64: ONE_Q64 / 100n,
      lastCumTailFundingQ64: 0n,
    });
    expect(monoDrift.driftedFloorBps).toBeGreaterThanOrEqual(3_500);
    expect(monoDrift.driftedLiqBps).toBeGreaterThanOrEqual(3_800);
  });

  test("Gate 3 Kill-Shots #1-#4: lnQ64, endogenous implied-vol, Fréchet-Simplex range strips, 0x24/0x44/0x41 DFBA codecs", () => {
    // Kill-Shot #2: lnQ64 & absLnRatioQ64 accuracy vs Math.log
    expect(lnQ64(ONE_Q64)).toBe(0n);
    const ln2 = lnQ64(2n * ONE_Q64);
    const ln2Float = Number(ln2) / Number(ONE_Q64);
    expect(Math.abs(ln2Float - Math.LN2)).toBeLessThan(1e-9);

    const lnHalf = lnQ64(ONE_Q64 / 2n);
    expect(Math.abs(Number(lnHalf) / Number(ONE_Q64) + Math.LN2)).toBeLessThan(1e-9);

    const absRatio = absLnRatioQ64(200_000_000n, 250_000_000n);
    expect(Math.abs(Number(absRatio) / Number(ONE_Q64) - Math.abs(Math.log(200 / 250)))).toBeLessThan(1e-7);

    // Endogenous pm-AMM -> SPAN Implied Volatility Bridge (with Black-Scholes sign consistency)
    const zNeg = -(ONE_Q64 * 60n) / 100n; // z = -0.60, consistent with S=200 < K=250 (OTM call)
    const sigmaBps = computePmAmmImpliedVolBps(200_000_000n, 250_000_000n, zNeg, 86_400n * 30n);
    expect(sigmaBps).toBeGreaterThan(5_000); // ~130% annualized vol
    expect(sigmaBps).toBeLessThanOrEqual(50_000);

    // Wrong sign (S=200 < K=250 but z=+0.60 > 0) returns 0 (never explodes to 500%)
    expect(computePmAmmImpliedVolBps(200_000_000n, 250_000_000n, -zNeg, 86_400n * 30n)).toBe(0);
    // Near-ATM |z| < 0.25 returns 0
    expect(computePmAmmImpliedVolBps(200_000_000n, 250_000_000n, -(ONE_Q64 / 10n), 86_400n * 30n)).toBe(0);
    // [G3-P0-3] Expired / sub-hour (tau < 3600s) MUST return 0 (never clamp to 300s!)
    expect(computePmAmmImpliedVolBps(200_000_000n, 250_000_000n, zNeg, 0n)).toBe(0);
    expect(computePmAmmImpliedVolBps(200_000_000n, 250_000_000n, zNeg, 3_599n)).toBe(0);

    // Effective SPAN stress radius NEVER weakens below base_radius_bps & maint cap <= min(base + base/4, 4000)
    expect(effectiveStressRadiusBps(800, 0, true)).toBe(800);
    expect(effectiveStressRadiusBps(800, 1_000, true)).toBe(800);
    expect(effectiveStressRadiusBps(800, 50_000, true)).toBe(900); // gentle 25 bps/100% excess vol
    expect(effectiveStressRadiusBps(800, 200_000, true)).toBe(1_000); // capped at base + base/4
    expect(effectiveStressRadiusBps(1_200, 20_000, false)).toBeGreaterThan(1_200);

    // Kill-Shot #4: Multi-Strike Range & Volatility Strips (`YES_{K1} + NO_{K2} - $1`) Fréchet-Simplex netting
    const expiry = 1_800_000_000n;
    const stripLoss = frechetSimplexCohortLossMicro([
      {
        yesLots: 100n,
        noLots: 0n,
        strikePriceMicro: 185_000_000n,
        markProbBps: 7_000,
        collarFloorBps: 0,
        phiZBps: 3_000,
        expiryTsS: expiry,
        comparisonOp: 0,
        isTranchedCollar: false,
        remainingTraderCollMicro: 0n,
        pythLazerFeedId: 6,
      },
      {
        yesLots: 0n,
        noLots: 100n,
        strikePriceMicro: 220_000_000n,
        markProbBps: 3_000,
        collarFloorBps: 0,
        phiZBps: 3_000,
        expiryTsS: expiry,
        comparisonOp: 0,
        isTranchedCollar: false,
        remainingTraderCollMicro: 0n,
        pythLazerFeedId: 6,
      },
    ]);
    // Standalone mark = 100*0.70 + 100*0.70 = $140.00; worst payoff across S<185, 185<=S<220, S>=220 is $100.00!
    // Max possible loss = $140 - $100 = $40.00 (40_000_000 micro), strictly less than naive $140.00!
    expect(stripLoss).toBe(40_000_000n);

    // [G3-P0-5] Cross-feed legs (SOL feed 6 vs BTC feed 1) MUST NOT net!
    const crossFeedLoss = frechetSimplexCohortLossMicro([
      {
        yesLots: 100n,
        noLots: 0n,
        strikePriceMicro: 185_000_000n,
        markProbBps: 7_000,
        collarFloorBps: 0,
        phiZBps: 3_000,
        expiryTsS: expiry,
        comparisonOp: 0,
        isTranchedCollar: false,
        remainingTraderCollMicro: 0n,
        pythLazerFeedId: 6,
      },
      {
        yesLots: 0n,
        noLots: 100n,
        strikePriceMicro: 220_000_000n,
        markProbBps: 3_000,
        collarFloorBps: 0,
        phiZBps: 3_000,
        expiryTsS: expiry,
        comparisonOp: 0,
        isTranchedCollar: false,
        remainingTraderCollMicro: 0n,
        pythLazerFeedId: 1,
      },
    ]);
    expect(crossFeedLoss).toBe(140_000_000n);

    // Cross-expiry legs MUST NOT net (each leg priced independently -> worst payoff $0, loss $140)
    const crossExpiryLoss = frechetSimplexCohortLossMicro([
      {
        yesLots: 100n,
        noLots: 0n,
        strikePriceMicro: 185_000_000n,
        markProbBps: 7_000,
        collarFloorBps: 0,
        phiZBps: 3_000,
        expiryTsS: expiry,
        comparisonOp: 0,
        isTranchedCollar: false,
        remainingTraderCollMicro: 0n,
        pythLazerFeedId: 6,
      },
      {
        yesLots: 0n,
        noLots: 100n,
        strikePriceMicro: 220_000_000n,
        markProbBps: 3_000,
        collarFloorBps: 0,
        phiZBps: 3_000,
        expiryTsS: expiry + 3600n,
        comparisonOp: 0,
        isTranchedCollar: false,
        remainingTraderCollMicro: 0n,
        pythLazerFeedId: 6,
      },
    ]);
    expect(crossExpiryLoss).toBe(140_000_000n);

    const quote = computeRangeStripQuote({
      lots: 100n,
      lowStrikeMicro: 185_000_000n,
      highStrikeMicro: 220_000_000n,
      yesLowProbBps: 7_000,
      yesHighProbBps: 3_000,
      expiryTsS: expiry,
    });
    expect(quote.grossCostMicro).toBe(140_000_000n);
    expect(quote.netRangeCostMicro).toBe(40_000_000n);
    expect(quote.impliedRangeProbBps).toBe(4_000);
    expect(quote.maxPayoutMicro).toBe(100_000_000n);
    expect(quote.frechetMarginSavingBps).toBeGreaterThan(0);

    // Kill-Shot #1 & #4 Instruction wire lengths: 0x01 contingent (102B), 0x24 (2B), 0x44 (2B)
    const k = Keypair.generate().publicKey;
    const h32 = new Uint8Array(32).fill(0x55);
    const contingentInit = encodeInitMarketAndSlabIx({
      marketId: 8,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      resolutionKind: 0,
      comparisonOp: 0,
      bump: 255,
      vaultBump: 254,
      slabBump: 253,
      pythLazerFeedId: 6,
      baseTakerFeeBps: 5,
      baseMakerRebateBps: -1,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: 185,
      lotSizeMicroUsdc: 1_000_000n,
      expiryTsS: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      initDEffMicroUsdc: 50_000_000_000n,
      resolutionSpecHash: h32,
      contingent: {
        eventMarketId: 4,
        triggerOutcome: 1,
        targetPerpMarketId: 1,
      },
    });
    expect(contingentInit.length).toBe(102);

    const liqCollarIxData = encodeLiquidateCollarStopIx({ outcomeSlotIdx: 2, maxLots: 100n });
    expect(liqCollarIxData.length).toBe(11);
    expect(liqCollarIxData[0]).toBe(MeridianOpcode.LiquidateCollarStop);
    expect(liqCollarIxData[1]).toBe(2);

    const settleContIxData = encodeSettleContingentPerpIx({ contingentMarketId: 8 });
    expect(settleContIxData.length).toBe(3);
    expect(settleContIxData[0]).toBe(MeridianOpcode.SettleContingentPerp);

    const ix24 = buildLiquidateCollarStopInstruction(
      {
        keeper: k,
        globalConfig: deriveGlobalConfigPda().address,
        marketState: deriveMarketStatePda(3).address,
        liquidateeMargin: deriveMarginAccountPda(k, 0).address,
        keeperMargin: deriveMarginAccountPda(k, 1).address,
        juniorTailVault: deriveLiquidityVaultPda(1, 0).address,
      },
      { outcomeSlotIdx: 0, maxLots: 50n },
    );
    expect(ix24.keys.length).toBe(6);

    const ix44 = buildSettleContingentPerpInstruction(
      {
        caller: k,
        contingentMarketState: deriveMarketStatePda(8).address,
        eventMarketState: deriveMarketStatePda(4).address,
        traderMargin: deriveMarginAccountPda(k, 0).address,
        targetPerpMarketState: deriveMarketStatePda(1).address,
      },
      { contingentMarketId: 8 },
    );
    expect(ix44.keys.length).toBe(5);

    // Kill-Shot #3: 0x41 DFBA multi-taker `batchTakerSlot` & `coSigners`
    const takerB = Keypair.generate().publicKey;
    const dfbaIx = buildBatchUpdateMarketInstruction(
      {
        submitter: k,
        globalConfig: deriveGlobalConfigPda().address,
        marketState: deriveMarketStatePda(1).address,
        orderbookSlab: deriveOrderbookSlabPda(1).address,
        primaryMargin: deriveMarginAccountPda(k, 0).address,
        makerMargins: [deriveMarginAccountPda(takerB, 0).address],
        coSigners: [takerB],
      },
      {
        cancels: [],
        posts: [],
        takes: [
          { side: 1, isNo: 0, limitPriceBps: 5000, maxLots: 10n, tif: TIF_IMMEDIATE_OR_CANCEL, batchTakerSlot: 0 },
          { side: 0, isNo: 0, limitPriceBps: 4990, maxLots: 10n, tif: TIF_IMMEDIATE_OR_CANCEL, batchTakerSlot: 1 },
        ],
      },
    );
    expect(dfbaIx.data[0]).toBe(MeridianOpcode.BatchUpdateMarket);
    expect(dfbaIx.keys.some((acc) => acc.pubkey.equals(takerB) && acc.isSigner)).toBe(true);

    // [G3-P1-7 / G3-P0-3]: Verify `evaluateMarginAccountSpanHealth` picks up live
    // `RESOLUTION_PARAMETRIC_PYTH` (1) Binary market `impliedVolBps` on Initial Margin
    // (NOT `resolutionKind === 0`!) while keeping Maintenance Margin shielded via `global.groupImpliedVolBps`!
    const zeroGlobalBuf = new Uint8Array(GLOBAL_CONFIG_SIZE);
    const gView = new DataView(zeroGlobalBuf.buffer);
    gView.setBigUint64(0, DISC_GLOBAL_CONFIG, true);
    gView.setBigUint64(0xc8, 0n, true);
    gView.setBigInt64(0xd0, 1n, true); // jito rate
    // groupSpotPriceQ64[0] = $200 << 64 at 0xd8 (lo=0, hi=200_000_000)
    gView.setBigInt64(0xe0, 200_000_000n, true);
    // groupMaintRadiusBps[0] = 500 @ 0x108, groupInitRadiusBps[0] = 1000 @ 0x10e
    gView.setUint16(0x108, 500, true);
    gView.setUint16(0x10e, 1_000, true);
    gView.setUint32(0x114, 6, true); // solLazerFeedId = 6
    const decodedG = decodeGlobalConfig(zeroGlobalBuf);

    const zeroMarginBuf = new Uint8Array(MARGIN_ACCOUNT_SIZE);
    const mView = new DataView(zeroMarginBuf.buffer);
    mView.setBigUint64(0, DISC_MARGIN_ACCOUNT, true);
    mView.setBigInt64(0x48, 5_000_000_000n, true); // $5,000 USDC
    // Perp slot 0 at 0x80: baseLots = 100, quoteEntry = -20_000_000_000, marketId=1, riskGroupId=0, isActive=1
    mView.setBigInt64(0x80, 100n, true);
    mView.setBigInt64(0x88, -20_000_000_000n, true);
    mView.setUint16(0xd8, 1, true); // marketId = 1
    mView.setUint8(0xda, 0); // riskGroupId = 0
    mView.setUint8(0xdb, 1); // isActive = 1
    mView.setUint16(0xdc, 10_000, true);
    mView.setUint16(0xde, 10_000, true);
    const decodedM = decodeMarginAccount(zeroMarginBuf);

    const paramBinBuf = new Uint8Array(MARKET_STATE_SIZE);
    const bView = new DataView(paramBinBuf.buffer);
    bView.setBigUint64(0, DISC_MARKET_STATE, true);
    bView.setUint16(0x08, 2, true); // marketId = 2
    bView.setUint8(0x0a, INSTRUMENT_BINARY_OUTCOME);
    bView.setUint8(0x0b, 0); // riskGroupId = 0
    bView.setUint8(0x0c, MARKET_STATUS_ACTIVE);
    bView.setUint8(0x0d, RESOLUTION_PARAMETRIC_PYTH); // 1!
    bView.setUint32(0x70, 6, true); // pythLazerFeedId = 6
    bView.setBigInt64(0x88, 1_700_086_400n, true); // expiryTsS
    // ammLEffQ64 at 0x100: 10_000 << 64 (lo=0, hi=10_000)
    bView.setBigInt64(0x108, 10_000n, true);
    // impliedVolBps in _reserved[27] at 0x2b8 + 27*8 = 0x390
    bView.setBigUint64(0x2b8 + 27 * 8, 30_000n, true); // 300% live IV
    const decodedBin = decodeMarketState(paramBinBuf);

    const initWithoutBin = evaluateMarginAccountSpanHealth(decodedG, decodedM, 1_700_000_000n, false, []);
    const initWithParamBin = evaluateMarginAccountSpanHealth(decodedG, decodedM, 1_700_000_000n, false, [decodedBin]);
    const maintWithParamBin = evaluateMarginAccountSpanHealth(decodedG, decodedM, 1_700_000_000n, true, [decodedBin]);
    // Base IM = 10% of $20k = $2,000; with 300% IV (+500 bps -> 15%), IM = $3,000!
    expect(initWithoutBin.totalMarginReqMicro).toBe(2_000_000_000n);
    expect(initWithParamBin.totalMarginReqMicro).toBe(3_000_000_000n);
    // Maint margin MUST stay shielded at base 5% ($1,000) since global.groupImpliedVolBps[0] == 0!
    expect(maintWithParamBin.totalMarginReqMicro).toBe(1_000_000_000n);
  });

  test("[G3.5-P2-1] Binary OraclePegged Synthetic-NO cap/floor parity in aggregateSlabL2Depth", () => {
    // Build a raw 128KB Binary OrderbookSlab with 4 intrusive OraclePegged orders linked via
    // `oraclePegHeadBid` (slot 0 -> slot 1) and `oraclePegHeadAsk` (slot 2 -> slot 3):
    // - Slot 0: Buy YES (`isBid && !isSynNo`), storedPrice cap = 5_500, peg = +100
    // - Slot 1: Sell NO (`isBid && isSynNo`, share-backed), storedPrice = 5_500, peg = +100
    // - Slot 2: Buy NO (`!isBid && isSynNo`), storedPrice YES floor = 4_500, peg = -100
    // - Slot 3: Sell YES (`!isBid && !isSynNo`, share-backed), storedPrice = 4_500, peg = -100
    const buf = new Uint8Array(ORDERBOOK_SLAB_SIZE);
    const view = new DataView(buf.buffer);
    view.setBigUint64(0x00, DISC_ORDERBOOK_SLAB, true);
    view.setUint16(0x48, 3, true); // marketId = 3
    view.setUint16(0x4c, SENTINEL_SLOT, true);
    view.setUint16(0x4e, 4, true); // activeOrderCount
    view.setUint16(0x50, SENTINEL_SLOT, true);
    view.setUint16(0x52, SENTINEL_SLOT, true);
    view.setUint16(0x54, 0, true); // oraclePegHeadBid = slot 0
    view.setUint16(0x56, 2, true); // oraclePegHeadAsk = slot 2
    view.setUint8(0x59, INSTRUMENT_BINARY_OUTCOME);
    view.setBigInt64(0x60, 6_000n, true); // lastOracleMarkTick
    view.setBigUint64(0x68, 4n, true); // oraclePegCount

    for (let i = 0; i < 10_000; i += 1) {
      const off = SLAB_OFFSET_TICKS + i * 8;
      view.setUint16(off + 0, SENTINEL_SLOT, true);
      view.setUint16(off + 2, SENTINEL_SLOT, true);
    }

    const writePegSlot = (
      slotIdx: number,
      qtyLots: bigint,
      cid: bigint,
      storedPrice: number,
      prevSlot: number,
      nextSlot: number,
      flags: number,
      pegOffset: number
    ) => {
      const off = SLAB_OFFSET_ORDERS + slotIdx * 32;
      view.setBigUint64(off + 0x00, qtyLots, true);
      view.setBigUint64(off + 0x08, cid, true);
      view.setBigUint64(off + 0x10, 0xAAAA_0000n + BigInt(slotIdx), true);
      view.setUint16(off + 0x18, storedPrice, true);
      view.setUint16(off + 0x1a, prevSlot, true);
      view.setUint16(off + 0x1c, nextSlot, true);
      view.setUint8(off + 0x1e, flags);
      view.setInt8(off + 0x1f, pegOffset);
    };

    // Bids: Slot 0 (Buy YES, cap 5500, peg +100) -> Slot 1 (Sell NO, share-backed, stored 5500, peg +100)
    writePegSlot(0, 100n, 10n, 5_500, SENTINEL_SLOT, 1, ORDER_FLAG_ACTIVE | ORDER_FLAG_IS_BID | ORDER_FLAG_ORACLE_PEGGED, 100);
    writePegSlot(1, 70n, 11n, 5_500, 0, SENTINEL_SLOT, ORDER_FLAG_ACTIVE | ORDER_FLAG_IS_BID | ORDER_FLAG_SYNTHETIC_NO | ORDER_FLAG_ORACLE_PEGGED, 100);
    // Asks: Slot 2 (Buy NO, YES floor 4500, peg -100) -> Slot 3 (Sell YES, share-backed, stored 4500, peg -100)
    writePegSlot(2, 80n, 12n, 4_500, SENTINEL_SLOT, 3, ORDER_FLAG_ACTIVE | ORDER_FLAG_SYNTHETIC_NO | ORDER_FLAG_ORACLE_PEGGED, -100);
    writePegSlot(3, 60n, 13n, 4_500, 2, SENTINEL_SLOT, ORDER_FLAG_ACTIVE | ORDER_FLAG_ORACLE_PEGGED, -100);

    // Case 1: High mark = 6000 -> raw bid = 6100 (> 5500 cap!).
    // - Buy YES (Slot 0) MUST cap at min(6100, 5500) = 5500!
    // - Sell NO (Slot 1, share-backed) MUST reprice freely to 6100!
    const snapHigh = aggregateSlabL2Depth(buf, { markTickBps: 6_000 });
    const bid6100 = snapHigh.bids.find((l) => l.priceBps === 6_100);
    const bid5500 = snapHigh.bids.find((l) => l.priceBps === 5_500);
    expect(bid6100?.syntheticNoLots).toBe(70n);
    expect(bid6100?.directLots).toBe(0n);
    expect(bid5500?.directLots).toBe(100n);
    expect(bid5500?.syntheticNoLots).toBe(0n);

    // Case 2: Low mark = 4000 -> raw ask = 3900 (< 4500 YES floor!).
    // - Buy NO (Slot 2) MUST floor at max(3900, 4500) = 4500 (so NO bid price <= 5500 escrow cap)!
    // - Sell YES (Slot 3, share-backed) MUST reprice freely to 3900!
    const snapLow = aggregateSlabL2Depth(buf, { markTickBps: 4_000 });
    const ask3900 = snapLow.asks.find((l) => l.priceBps === 3_900);
    const ask4500 = snapLow.asks.find((l) => l.priceBps === 4_500);
    expect(ask3900?.directLots).toBe(60n);
    expect(ask3900?.syntheticNoLots).toBe(0n);
    expect(ask4500?.syntheticNoLots).toBe(80n);
    expect(ask4500?.directLots).toBe(0n);
  });

  test("[G3.8 #1] Form-B OR-pm-AMM shifted invariant, sign-symmetric score, RV EWMA & asymmetric LVR fee", () => {
    const l = 1_000n * ONE_Q64;
    const { xQ64: x0, yQ64: y0 } = optimalReservesQ64(0n, l);
    const delta = ONE_Q64; // +1.0 sigma oracle shift
    expect(shiftedScoreZQ64(x0, y0, l, 0n)).toBe(0n);
    expect(shiftedScoreZQ64(x0, y0, l, delta)).toBe(ONE_Q64);
    expect(shiftedInvariantFQ64(x0, y0, l, 0n)).toBe(invariantFQ64(x0, y0, l));

    // Sign-symmetric z_oracle(S, K) == -z_oracle(K, S) to 0 ULP
    const zAbove = computeOrOracleScoreZQ64(220_000_000n, 200_000_000n, 0, 8_000, 86_400n);
    const zBelow = computeOrOracleScoreZQ64(200_000_000n, 220_000_000n, 0, 8_000, 86_400n);
    expect(zAbove).toBeGreaterThan(0n);
    expect(zAbove).toBe(-zBelow);
    expect(computeOrOracleScoreZQ64(220_000_000n, 200_000_000n, 1, 8_000, 86_400n)).toBe(-zAbove);

    // Exogenous 60s RV EWMA strictly decoupled from inventory
    expect(updateOrSpotRvEwmaBps(8_000, 200_000_000n, 210_000_000n, 30n)).toBe(8_000); // <60s no-op
    const rvHigh = updateOrSpotRvEwmaBps(8_000, 200_000_000n, 210_000_000n, 60n);
    expect(rvHigh).toBeGreaterThan(8_000);
    const rvCalm = updateOrSpotRvEwmaBps(8_000, 200_000_000n, 200_000_000n, 60n);
    expect(rvCalm).toBeLessThan(8_000);

    // Asymmetric LVR fee: skew-reducing pays 2 bps, skew-increasing pays base + time + skew + jump
    const fRed = computeAsymmetricFeeBps(10, 2, 40, 86_400n, -ONE_Q64, -(ONE_Q64 >> 1n), true);
    expect(fRed).toBe(2);
    const fInc = computeAsymmetricFeeBps(10, 2, 40, 86_400n, ONE_Q64, (3n * ONE_Q64) >> 1n, true);
    expect(fInc).toBeGreaterThan(50);
    // Cross-zero blend sits strictly between fRed and fInc
    const fCross = computeAsymmetricFeeBps(10, 2, 40, 86_400n, -(ONE_Q64 >> 1n), ONE_Q64 >> 1n, true);
    expect(fCross).toBeGreaterThan(fRed);
    expect(fCross).toBeLessThan(fInc);

    // previewPmAmmQuote with Form-B OR-pm-AMM offset reflects shifted probability & solvency
    const qShifted = previewPmAmmQuote({
      xQ64: x0,
      yQ64: y0,
      lEffQ64: l,
      fBaseBps: 10,
      tauRemSec: 86_400n,
      side: "buy",
      isNo: false,
      lots: 50n,
      orZOffsetQ64: delta,
      orAsymFeeEnabled: true,
      orRebalFeeBps: 2,
      orSkewSlopeBps: 40,
    });
    expect(qShifted.spotImpliedProbBps).toBe(q64ToBpsFloor(normalCdfQ64(ONE_Q64)));
    expect(qShifted.invariantPostQ64 <= qShifted.invariantPreQ64).toBe(true);
  });

  test("[G3.8 #2] 0x45 ConvertNegRiskSimplex encoder, 0x01 103B Simplex ext & dual-direction solver", () => {
    expect(MeridianOpcode.ConvertNegRiskSimplex).toBe(0x45);
    expect(getAcePriorityTier(MeridianOpcode.ConvertNegRiskSimplex)).toBe(4);

    const ixBytes = encodeConvertNegRiskSimplexIx({
      simplexGroupId: 7,
      nOutcomes: 3,
      maxQLots: 500n,
      minSurplusMicroUsdc: 1_000_000n,
    });
    expect(ixBytes.length).toBe(20);
    expect(ixBytes[0]).toBe(0x45);
    const view = new DataView(ixBytes.buffer);
    expect(view.getUint16(1, true)).toBe(7);
    expect(ixBytes[3]).toBe(3);
    expect(view.getBigUint64(4, true)).toBe(500n);
    expect(view.getBigUint64(12, true)).toBe(1_000_000n);

    const keeper = Keypair.generate().publicKey;
    const gPda = deriveGlobalConfigPda().address;
    const kMargin = deriveMarginAccountPda(keeper).address;
    const mkts = [10, 11, 12].map((id) => deriveMarketStatePda(id).address);
    const txIx = buildConvertNegRiskSimplexIx(
      { keeper, globalConfig: gPda, keeperMargin: kMargin, marketStates: mkts },
      { simplexGroupId: 7, nOutcomes: 3, maxQLots: 500n, minSurplusMicroUsdc: 1_000_000n }
    );
    expect(txIx.keys.length).toBe(6);
    expect(txIx.keys[0]?.isSigner).toBe(true);
    expect(txIx.keys[3]?.isWritable).toBe(true);

    // Direction A: 3 pools at 50% each (sum P_i = 1.50 > 1.00) -> Mint-and-Sell yields positive surplus
    const l = 500n * ONE_Q64;
    const sym = optimalReservesQ64(0n, l);
    const solA = solveSimplexRebalanceQ64({
      x0: [sym.xQ64, sym.xQ64, sym.xQ64],
      y0: [sym.yQ64, sym.yQ64, sym.yQ64],
      l0: [l, l, l],
      vMinted: [1_000n, 1_000n, 1_000n],
      qNetCur: 0n,
      maxQLots: 0n,
    });
    expect(solA).not.toBeNull();
    expect(solA!.isMintAndSell).toBe(true);
    expect(solA!.qLots).toBeGreaterThan(100n);
    expect(solA!.surplusLots).toBeGreaterThan(0n);

    // Direction B: 3 pools at ~20% each (sum P_i = 0.60 < 1.00) -> Buy-and-Burn yields positive surplus
    const lowZ = normalPpfQ64(bpsToQ64(2_000));
    const lowRes = optimalReservesQ64(lowZ, l);
    const solB = solveSimplexRebalanceQ64({
      x0: [lowRes.xQ64, lowRes.xQ64, lowRes.xQ64],
      y0: [lowRes.yQ64, lowRes.yQ64, lowRes.yQ64],
      l0: [l, l, l],
      vMinted: [1_000n, 1_000n, 1_000n],
      qNetCur: 0n,
      maxQLots: 0n,
    });
    expect(solB).not.toBeNull();
    expect(solB!.isMintAndSell).toBe(false);
    expect(solB!.qLots).toBeGreaterThan(100n);
    expect(solB!.surplusLots).toBeGreaterThan(0n);

    // Balanced 2-outcome simplex (50% + 50% = 100%) -> null (no arb)
    const solBal = solveSimplexRebalanceQ64({
      x0: [sym.xQ64, sym.xQ64],
      y0: [sym.yQ64, sym.yQ64],
      l0: [l, l],
      vMinted: [1_000n, 1_000n],
      qNetCur: 0n,
    });
    expect(solBal).toBeNull();
  });

  test("[G3.8 #3] ORDER_FLAG_RPI, MERIDIAN_RPI_V1\\0 64B VRF, 0x41 trailing byte & #3B zero-sum OI fees", () => {
    expect(ORDER_FLAG_RPI).toBe(0x80);

    const mktPk = deriveMarketStatePda(3).address;
    const msg = encodeRpiVrfAttestationMessage({
      marketPubkey: mktPk,
      slot: 123_456n,
      vrfBatchSeq: 42n,
    });
    expect(msg.length).toBe(RPI_VRF_MSG_LEN);
    const dec = decodeRpiVrfAttestationMessage(msg);
    expect(dec.slot).toBe(123_456n);
    expect(dec.vrfBatchSeq).toBe(42n);
    expect(new PublicKey(dec.marketPubkey).toBase58()).toBe(mktPk.toBase58());

    // 0x41 optional trailing vrfIxIdx byte
    const batchPlain = encodeBatchUpdateMarketIx({ cancels: [], posts: [], takes: [] });
    const batchVrf = encodeBatchUpdateMarketIx({ cancels: [], posts: [], takes: [], vrfIxIdx: 0 });
    expect(batchPlain.length).toBe(4);
    expect(batchVrf.length).toBe(5);
    expect(batchVrf[4]).toBe(0);

    // Public 0x40 skips ORDER_FLAG_RPI ask @ 5000 bps and hits normal ask @ 5200 bps; TEE-VRF 0x41 hits 5000 bps!
    const mktBytes = hexToBytes(RUST_HEX_MARKET);
    const market = decodeMarketState(mktBytes);
    const noAmmMarket = { ...market, ammLEffQ64: 0n };
    const slabBuf = buildSyntheticSlabBuffer({
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      orders: [
        {
          slotIdx: 0,
          globalTick: 5_000n,
          qtyLots: 50n,
          clientOrderId: 101n,
          ownerMarginPrefix: 0x1111n,
          isBid: false,
          flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI,
        },
        {
          slotIdx: 1,
          globalTick: 5_200n,
          qtyLots: 50n,
          clientOrderId: 102n,
          ownerMarginPrefix: 0x2222n,
          isBid: false,
          flags: ORDER_FLAG_POST_ONLY,
        },
      ],
    });
    const pubSim = simulateHybridTrade({
      market: noAmmMarket,
      slabBytes: slabBuf,
      side: "buy",
      isNo: false,
      limitPriceBps: 5_500,
      maxLots: 50n,
      nowTsS: 1_700_000_100n,
      allowRpi: false,
    });
    expect(pubSim.avgFillPriceBps).toBe(5_200);
    expect(pubSim.requiredMakerMarginPrefixes).toEqual([0x2222n]);

    const vrfSim = simulateHybridTrade({
      market: noAmmMarket,
      slabBytes: slabBuf,
      side: "buy",
      isNo: false,
      limitPriceBps: 5_500,
      maxLots: 50n,
      nowTsS: 1_700_000_100n,
      allowRpi: true,
    });
    expect(vrfSim.avgFillPriceBps).toBe(5_000);
    expect(vrfSim.requiredMakerMarginPrefixes).toEqual([0x1111n]);

    // Invention #3B zero-sum OI/skew CLOB fee schedule
    const mergeFee = computeBinaryClobFees({
      markPriceQ64: bpsToQ64(5_000),
      baseTakerFeeBps: 6,
      baseMakerRebateBps: -1,
      fillLots: 100n,
      pYesBps: 5_000,
      isAtomicMint: false,
      isAtomicMerge: true,
    });
    expect(mergeFee.effectiveBaseBps).toBe(0);
    expect(mergeFee.totalFeeMicro).toBe(0n);

    const mintFee = computeBinaryClobFees({
      markPriceQ64: bpsToQ64(5_000),
      baseTakerFeeBps: 6,
      baseMakerRebateBps: -1,
      fillLots: 100n,
      pYesBps: 5_000,
      isAtomicMint: true,
      isAtomicMerge: false,
    });
    expect(mintFee.effectiveBaseBps).toBe(9); // 6 + min(3, 5)
    expect(mintFee.totalFeeMicro).toBe(45_000n);
    expect(mintFee.makerRebateMicro + mintFee.protocolFeeMicro).toBe(mintFee.totalFeeMicro);

    expect(computePerpClobTakerFeeBps(6, 100n, 80n)).toBe(0);
    expect(computePerpClobTakerFeeBps(6, 100n, 100n)).toBe(6);
    expect(computePerpClobTakerFeeBps(6, 100n, 120n)).toBe(9);

    const roll = computeCashbackRollBps(new Uint8Array(64).fill(0x5a), 0x1234_5678n, 0);
    expect(roll).toBeGreaterThanOrEqual(0);
    expect(roll).toBeLessThan(10_000);
  });

  test("[G3.8 #4] Jump-CVaR IM vs gentle MM + Anomaly Cooldown IM-only profit deduction", () => {
    const spot = 200_000_000n;
    const strikes = [
      { strikeMicro: 150_000_000n, markProbBps: 9_000, comparisonOp: 0, dEffMicro: 50_000_000_000n },
    ];
    // Downside crash strike at $150 (-25%), P(S < 150) = 10% >= 5% tail alpha -> full 2500 bps Jump-CVaR IM!
    const rIm = computeJumpCvarRadiusBps({
      spotMicro: spot,
      baseRadiusBps: 1_000,
      tauRemSec: 86_400n,
      strikes,
      isMaintenance: false,
    });
    const rMm = computeJumpCvarRadiusBps({
      spotMicro: spot,
      baseRadiusBps: 500,
      tauRemSec: 86_400n,
      strikes,
      isMaintenance: true,
    });
    expect(rIm).toBe(2_500);
    expect(rMm).toBeLessThanOrEqual(625); // gentle MM cap: 1.25 * 500 = 625

    // Thin strike ($5k d_eff = 10% weight) is proportionally dampened
    const rThin = computeJumpCvarRadiusBps({
      spotMicro: spot,
      baseRadiusBps: 1_000,
      tauRemSec: 86_400n,
      strikes: [{ ...strikes[0]!, dEffMicro: 5_000_000_000n }],
      isMaintenance: false,
    });
    expect(rThin).toBe(1_150);

    // Anomaly FP32 codec + cooldown countdown + IM-only deduction
    const fp32 = encodeAnomalyPxFp32(200_000_000n);
    const decodedPx = decodeAnomalyPxFp32(fp32);
    expect(decodedPx).toBeGreaterThanOrEqual(199_999_990n);
    expect(decodedPx).toBeLessThanOrEqual(200_000_000n);

    const global = decodeGlobalConfig(hexToBytes(RUST_HEX_GLOBAL));
    const trader = decodeMarginAccount(hexToBytes(RUST_HEX_TRADER));
    const nowTsS = 1_700_000_300n;
    const perpMkt = {
      ...decodeMarketState(hexToBytes(RUST_HEX_MARKET)),
      marketId: 1,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      markPriceQ64: 220_000_000n << 64n,
      lastLazerTsUs: nowTsS * 1_000_000n,
      anomalyCooldownRemS: 300, // 50% unwarmed (300/600)
      isContingentPerp: false,
      isEquationMarket: false,
    };
    expect(computeAnomalyCooldownRemainingS(perpMkt, nowTsS + 100n)).toBe(200);

    const traderWithAnomaly = {
      ...trader,
      accountFlags: 1 << 4, // slot 0 anomaly profit armed
      perpSlotAnomalyProfitMask: 1,
      perpPositions: trader.perpPositions.map((p, idx) =>
        idx === 0
          ? {
              ...p,
              marketId: 1,
              riskGroupId: 0,
              isActive: true,
              isAnomalyProfitSlot: true,
              baseLots: 10n,
              quoteEntryMicroUsdc: -2_000_000_000n, // +$200 uPnL at $220 mark
              realizedPnlMicro: 100_000_000n, // +$100 armed rPnL
            }
          : p
      ),
    };
    expect(isPerpSlotAnomalyProfit(traderWithAnomaly, 0)).toBe(true);
    const imEval = evaluateAccountSpan(global, traderWithAnomaly, nowTsS, false, [perpMkt]);
    const mmEval = evaluateAccountSpan(global, traderWithAnomaly, nowTsS, true, [perpMkt]);
    // 50% of ($200 uPnL + $100 rPnL) = $150 deducted on IM ONLY, $0 deducted on MM!
    expect(imEval.unwarmedAnomalyProfitMicro).toBe(150_000_000n);
    expect(mmEval.unwarmedAnomalyProfitMicro).toBe(0n);
  });

  test("[G3.8 #5] 0x01 103B/105B/110B encoders, Rational Market Equations & _reserved[31..=40] / vrfBatchSeq codecs", () => {
    const baseInit = {
      marketId: 10,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      resolutionKind: 0,
      comparisonOp: 0,
      bump: 254,
      vaultBump: 253,
      slabBump: 252,
      pythLazerFeedId: 6,
      baseTakerFeeBps: 5,
      baseMakerRebateBps: -1,
      ammFBaseBps: 10,
      initMarkProbOrPriceBps: 5_000,
      lotSizeMicroUsdc: 1_000_000n,
      expiryTsS: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      initDEffMicroUsdc: 10_000_000_000n,
      resolutionSpecHash: new Uint8Array(32).fill(0xab),
    };
    const ix103 = encodeInitMarketAndSlabIx({
      ...baseInit,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      simplex: { simplexGroupId: 4, simplexNOutcomes: 3, simplexOutcomeIdx: 1, simplexAnchorMarketId: 9 },
    });
    expect(ix103.length).toBe(103);
    expect(new DataView(ix103.buffer).getUint16(97, true)).toBe(4);
    expect(ix103[99]).toBe(3);
    expect(ix103[100]).toBe(1);
    expect(new DataView(ix103.buffer).getUint16(101, true)).toBe(9);

    const ix105 = encodeInitMarketAndSlabIx({
      ...baseInit,
      equation: { feedBId: 2, eqOp: EQ_OP_RATIO, linkedEventMktId: 0, scaleExp: 2 },
    });
    expect(ix105.length).toBe(105);
    expect(new DataView(ix105.buffer).getUint32(97, true)).toBe(2);
    expect(ix105[101]).toBe(EQ_OP_RATIO);
    expect(new DataView(ix105.buffer).getInt8(104)).toBe(2);

    const ix110 = encodeInitMarketAndSlabIx({
      ...baseInit,
      contingent: { eventMarketId: 4, triggerOutcome: 1, targetPerpMarketId: 1 },
      equation: { feedBId: 0, eqOp: EQ_OP_PROB_WEIGHTED, linkedEventMktId: 4, scaleExp: 0 },
    });
    expect(ix110.length).toBe(110);
    expect(new DataView(ix110.buffer).getUint16(97, true)).toBe(4);
    expect(ix110[106]).toBe(EQ_OP_PROB_WEIGHTED);
    expect(new DataView(ix110.buffer).getUint16(107, true)).toBe(4);

    // Exact Rational Market Equation evaluations
    // RATIO: (SOL $200 / ETH $4000) * 10^2 = $5.00
    expect(
      evalMarketEquationMicroUsdc({
        eqOp: EQ_OP_RATIO,
        priceAMicro: 200_000_000n,
        priceBMicro: 4_000_000_000n,
        eventProbQ64: 0n,
        spreadBiasUsd: 0,
        scaleExp: 2,
      })
    ).toBe(5_000_000n);
    // SPREAD with negative diff + bias: (150 - 200) * 10^-1 + $100 = -5 + 100 = $95
    expect(
      evalMarketEquationMicroUsdc({
        eqOp: EQ_OP_SPREAD,
        priceAMicro: 150_000_000n,
        priceBMicro: 200_000_000n,
        eventProbQ64: 0n,
        spreadBiasUsd: 100,
        scaleExp: -1,
      })
    ).toBe(95_000_000n);
    // PRODUCT: ($200 * $3) = $600
    expect(
      evalMarketEquationMicroUsdc({
        eqOp: EQ_OP_PRODUCT,
        priceAMicro: 200_000_000n,
        priceBMicro: 3_000_000n,
        eventProbQ64: 0n,
        spreadBiasUsd: 0,
        scaleExp: 0,
      })
    ).toBe(600_000_000n);
    // PROB_WEIGHTED: $200 * 0.65 = $130.00 in Q64.64
    expect(
      evalRationalMarketEquationQ64({
        eqOp: EQ_OP_PROB_WEIGHTED,
        priceAMicro: 200_000_000n,
        priceBMicro: 0n,
        eventProbQ64: bpsToQ64(6_500),
        spreadBiasUsd: 0,
        scaleExp: 0,
      })
    ).toBe(130_000_000n << 64n);

    // MarketState._reserved[31..=40] + netVaultUsdcMicro + SlabHeader._reserved[4] vrfBatchSeq decoding
    // V6.2 [P0-A]: non-Simplex markets decode OR-pm-AMM fields in _reserved[31..=35], while
    // Simplex markets repurpose _reserved[31..=35] for Simplex metadata and force or_* = 0/false.
    const rawOrMkt = hexToBytes(RUST_HEX_MARKET);
    const mvOr = new DataView(rawOrMkt.buffer, rawOrMkt.byteOffset, rawOrMkt.byteLength);
    const R = 0x2b8;
    writeAlignedI128(mvOr, R + 31 * 8, ONE_Q64 >> 1n); // orZOffsetQ64 = +0.5
    mvOr.setBigUint64(R + 33 * 8, 205_000_000n, true); // orRvLastSpotMicro
    mvOr.setUint32(R + 34 * 8, 1_700_000_500, true); // orRvLastTsS
    mvOr.setInt32(R + 34 * 8 + 4, 1 << 27, true); // orAnchorPoolZQ28 = +0.5
    const w35 =
      BigInt(OR_FLAG_ENABLED | OR_FLAG_ASYM_FEE_ENABLED | OR_FLAG_RV_EWMA_ENABLED) |
      (9_500n << 8n) |
      (3n << 24n) |
      (55n << 40n);
    mvOr.setBigUint64(R + 35 * 8, w35, true);
    mvOr.setBigUint64(R + 36 * 8, 12_500_000n, true); // cashbackPoolMicroUsdc = $12.50
    mvOr.setUint32(R + 37 * 8, encodeAnomalyPxFp32(200_000_000n), true);
    mvOr.setUint16(R + 37 * 8 + 4, 45, true);
    mvOr.setUint16(R + 37 * 8 + 6, 420, true);

    const baseNet = netVaultUsdcMicro(decodeMarketState(hexToBytes(RUST_HEX_MARKET)));
    const decOrMkt = decodeMarketState(rawOrMkt);
    expect(decOrMkt.orZOffsetQ64).toBe(ONE_Q64 >> 1n);
    expect(decOrMkt.orEnabled).toBe(true);
    expect(decOrMkt.orAsymFeeEnabled).toBe(true);
    expect(decOrMkt.orSigmaBps).toBe(9_500);
    expect(decOrMkt.orRebalFeeBps).toBe(3);
    expect(decOrMkt.orSkewSlopeBps).toBe(55);
    expect(decOrMkt.cashbackPoolMicroUsdc).toBe(12_500_000n);
    expect(decOrMkt.anomalyAnchorAgeS).toBe(45);
    expect(decOrMkt.anomalyCooldownRemS).toBe(420);
    expect(decOrMkt.isSimplexMarket).toBe(false);

    const rawSimplexMkt = hexToBytes(RUST_HEX_MARKET);
    const mv = new DataView(rawSimplexMkt.buffer, rawSimplexMkt.byteOffset, rawSimplexMkt.byteLength);
    mv.setBigUint64(R + 36 * 8, 12_500_000n, true); // cashbackPoolMicroUsdc = $12.50
    mv.setUint16(R + 39 * 8, 9, true); // simplexGroupId
    mv.setUint8(R + 39 * 8 + 2, (2 << 4) | 4); // outcomeIdx=2, nOutcomes=4
    mv.setUint16(R + 39 * 8 + 3, 20, true); // anchorMktId
    mv.setUint8(R + 39 * 8 + 5, SIMPLEX_FLAG_ENABLED);
    mv.setUint8(R + 39 * 8 + 6, 0b0001);
    mv.setUint8(R + 39 * 8 + 7, SIMPLEX_WINNER_NONE);
    mv.setBigInt64(R + 40 * 8, 15n, true); // simplexNetCompleteSetsLots = +15

    const decMkt = decodeMarketState(rawSimplexMkt);
    expect(decMkt.isSimplexMarket).toBe(true);
    expect(decMkt.orEnabled).toBe(false);
    expect(decMkt.simplexGroupId).toBe(9);
    expect(decMkt.simplexNOutcomes).toBe(4);
    expect(decMkt.simplexOutcomeIdx).toBe(2);
    expect(decMkt.simplexAnchorMktId).toBe(20);
    expect(decMkt.simplexNetCompleteSetsLots).toBe(15n);
    expect(netVaultUsdcMicro(decMkt)).toBe(baseNet + 12_500_000n + 15_000_000n);

    const slabRaw = new Uint8Array(ORDERBOOK_SLAB_SIZE);
    const sv = new DataView(slabRaw.buffer);
    sv.setBigUint64(0x00, DISC_ORDERBOOK_SLAB, true);
    sv.setBigUint64(0x80, 99n, true);
    expect(decodeSlabHeader(slabRaw).vrfBatchSeq).toBe(99n);
  });

  test("[G3.8c] P1-1 writable simplexAnchorMarket on 0x03/0x23, P1-2 all-4-side OR-pm-AMM parity & P1-3a/P0-1/P0-3 SPAN parity", () => {
    // 1. [P1-1]: buildSettleParametricMarketInstruction (0x03) & buildFinalizeDcrResolutionInstruction (0x23)
    //    MUST append writable simplexAnchorMarket when provided for non-anchor Simplex legs!
    const keeper = Keypair.generate().publicKey;
    const globalPk = deriveGlobalConfigPda().address;
    const anchorPk = deriveMarketStatePda(20).address;
    const leg1Pk = deriveMarketStatePda(21).address;
    const leg1VaultPk = deriveMarketUsdcVaultPda(21).address;
    const winnerMarginPk = deriveMarginAccountPda(keeper).address;

    const ix03 = buildSettleParametricMarketInstruction(
      {
        keeper,
        globalConfig: globalPk,
        marketState: leg1Pk,
        simplexAnchorMarket: anchorPk,
      },
      { ed25519IxIdx: 0 }
    );
    expect(ix03.keys.length).toBe(6);
    expect(ix03.keys[5]!.pubkey.equals(anchorPk)).toBe(true);
    expect(ix03.keys[5]!.isWritable).toBe(true);

    const ix23 = buildFinalizeDcrResolutionInstruction(
      {
        caller: keeper,
        globalConfig: globalPk,
        marketState: leg1Pk,
        marketUsdcVault: leg1VaultPk,
        winnerMarginOrUsdc: winnerMarginPk,
        simplexAnchorMarket: anchorPk,
      },
      { mode: 0, ed25519IxIdx: 0xff }
    );
    expect(ix23.keys.length).toBe(6);
    expect(ix23.keys[5]!.pubkey.equals(anchorPk)).toBe(true);
    expect(ix23.keys[5]!.isWritable).toBe(true);

    // 2. [P1-2] + [P0-5]: previewPmAmmQuote ALL 4 sides (Buy YES, Buy NO, Sell YES, Sell NO)
    //    AND OR-pm-AMM with delta === 0n and fPre > 0n (no freeze, no cliff-overcharge, exact newXQ64/newYQ64!)
    const lEff = 2_000n << 64n;
    const opt = optimalReservesQ64(0n, lEff);
    const deltaShift = ONE_Q64 >> 1n; // +0.5
    // First execute a Sell YES (100 lots) while delta != 0 to create reserves where F(x, y, L, 0) > 0
    const qShiftSell = previewPmAmmQuote({
      xQ64: opt.xQ64,
      yQ64: opt.yQ64,
      lEffQ64: lEff,
      fBaseBps: 15,
      tauRemSec: 86_400n,
      side: "sell",
      isNo: false,
      lots: 100n,
      orEnabled: true,
      orZOffsetQ64: deltaShift,
      orAsymFeeEnabled: true,
    });
    expect(qShiftSell.lotsQuoted).toBe(100n);
    expect(qShiftSell.newXQ64).toBeGreaterThan(opt.xQ64);
    expect(qShiftSell.newYQ64).toBeLessThan(opt.yQ64);
    // Now spot returns to strike (delta === 0n): invariantPreQ64 > 0n!
    const fAtZero = invariantFQ64(qShiftSell.newXQ64, qShiftSell.newYQ64, lEff);
    expect(fAtZero).toBeGreaterThan(0n);

    // Test ALL 4 sides at (newXQ64, newYQ64, delta=0n, orEnabled=true):
    for (const [side, isNo] of [
      ["buy", false],
      ["buy", true],
      ["sell", false],
      ["sell", true],
    ] as const) {
      const q = previewPmAmmQuote({
        xQ64: qShiftSell.newXQ64,
        yQ64: qShiftSell.newYQ64,
        lEffQ64: lEff,
        fBaseBps: 15,
        tauRemSec: 86_400n,
        side,
        isNo,
        lots: 10n,
        orEnabled: true,
        orZOffsetQ64: 0n,
        orAsymFeeEnabled: true,
      });
      expect(q.lotsQuoted).toBe(10n);
      expect(q.usdcNotionalMicro).toBeGreaterThan(3_000_000n);
      expect(q.usdcNotionalMicro).toBeLessThan(7_000_000n);
      expect(q.invariantPostQ64 <= q.invariantPreQ64).toBe(true);
      // Verify Buy NO mints (x increases, y decreases) whereas Buy YES mints (x decreases, y increases)
      if (side === "buy" && isNo) {
        expect(q.newXQ64).toBeGreaterThan(qShiftSell.newXQ64);
        expect(q.newYQ64).toBeLessThan(qShiftSell.newYQ64);
      } else if (side === "buy" && !isNo) {
        expect(q.newXQ64).toBeLessThan(qShiftSell.newXQ64);
        expect(q.newYQ64).toBeGreaterThan(qShiftSell.newYQ64);
      } else if (side === "sell" && !isNo) {
        expect(q.newXQ64).toBeGreaterThan(qShiftSell.newXQ64);
        expect(q.newYQ64).toBeLessThan(qShiftSell.newYQ64);
      } else {
        expect(q.newXQ64).toBeLessThan(qShiftSell.newXQ64);
        expect(q.newYQ64).toBeGreaterThan(qShiftSell.newYQ64);
      }
    }

    // 2b. [P1-2] + [P0-5] simulateHybridSweep on OR-pm-AMM with orEnabled=true, delta=0, fPre > 0
    //     MUST use segmentScoreStepLotsQ64 (NOT legacy segmentBuyYesCapacityQ64 assuming F==0)!
    const baseMarketForSweep = decodeMarketState(hexToBytes(RUST_HEX_MARKET));
    const orMarketZeroDelta = {
      ...baseMarketForSweep,
      marketId: 87,
      instrumentKind: 1,
      riskGroupId: 0,
      marketStatus: 1,
      ammLEffQ64: lEff,
      ammYesReserveQ64: qShiftSell.newXQ64,
      ammNoReserveQ64: qShiftSell.newYQ64,
      ammScoreZQ64: 0n,
      ammFBaseBps: 15,
      baseTakerFeeBps: 5,
      expiryTsS: 1_700_086_400n,
      orEnabled: true,
      orZOffsetQ64: 0n,
      orAsymFeeEnabled: true,
    };
    const emptySlab = new Uint8Array(ORDERBOOK_SLAB_SIZE);
    const emptySlabDv = new DataView(emptySlab.buffer);
    emptySlabDv.setBigUint64(0x00, DISC_ORDERBOOK_SLAB, true);
    emptySlabDv.setUint16(0x08, 87, true);
    emptySlabDv.setUint8(0x0a, 1); // INSTRUMENT_BINARY_OUTCOME
    emptySlabDv.setUint16(0x1c, SENTINEL_SLOT, true);
    emptySlabDv.setUint16(0x1e, SENTINEL_SLOT, true);
    emptySlabDv.setUint16(0x40, SENTINEL_SLOT, true);
    emptySlabDv.setUint16(0x42, SENTINEL_SLOT, true);
    const simOrBuy = simulateHybridSweep({
      market: orMarketZeroDelta,
      slabBytes: emptySlab,
      nowTsS: 1_700_000_000n,
      side: "buy",
      isNo: false,
      limitPriceBps: 6_500,
      maxLots: 10n,
    });
    expect(simOrBuy.pmAmmLots).toBe(10n);
    expect(simOrBuy.estimatedUsdcMicro).toBeGreaterThan(3_000_000n);
    expect(simOrBuy.estimatedUsdcMicro).toBeLessThan(7_000_000n);

    // 2c. [P1-2] previewPmAmmQuote Buy branch MUST return empty (lotsQuoted=0n) when mInv > lots
    //     instead of silently clamping m down to lots and violating F(x1,y1) >= fTarget!
    const deepDeficitBuy = previewPmAmmQuote({
      xQ64: 50n << 64n,
      yQ64: 50n << 64n,
      lEffQ64: 1_000n << 64n,
      fBaseBps: 15,
      tauRemSec: 86_400n,
      side: "buy",
      isNo: false,
      lots: 1n,
      orEnabled: false,
      orZOffsetQ64: 0n,
    });
    expect(deepDeficitBuy.lotsQuoted).toBe(0n);

    // 3. [P1-3a] + [P0-1] + [P0-3]: PROB_WEIGHTED scaleExp=2 live mark (0 double-scaling) & Jump-CVaR strictly !isMaintenance!
    const globalBase = decodeGlobalConfig(hexToBytes(RUST_HEX_GLOBAL));
    const global = {
      ...globalBase,
      groupInitRadiusBps: [1_000, 1_000, 1_000] as [number, number, number],
      groupMaintRadiusBps: [300, 300, 300] as [number, number, number],
      groupSpotPriceQ64: [200_000_000n << 64n, 95_000_000_000n << 64n, 3_200_000_000n << 64n] as [
        bigint,
        bigint,
        bigint,
      ],
      groupImpliedVolBps: [0, 0, 0] as [number, number, number],
      solLazerFeedId: 6,
    };
    const baseMarket = decodeMarketState(hexToBytes(RUST_HEX_MARKET));
    const evMkt = {
      ...baseMarket,
      marketId: 10,
      instrumentKind: 1,
      riskGroupId: 0,
      resolutionKind: 1,
      comparisonOp: 0,
      marketStatus: 1,
      pythLazerFeedId: 6,
      markPriceQ64: bpsToQ64(8_500),
      indexPriceQ64: 200_000_000n << 64n,
      parametricStrikeQ64: 120_000_000n << 64n,
      expiryTsS: 1_700_043_200n,
      ammLEffQ64: 2_000n << 64n,
      dEffMicroUsdc: 100_000_000_000n,
    };
    const rIm = computeGroupEffectiveRadiusBps(global, 0, [evMkt], 1_700_000_000n, false);
    const rMm = computeGroupEffectiveRadiusBps(global, 0, [evMkt], 1_700_000_000n, true);
    expect(rIm).toBe(4_000);
    expect(rMm).toBe(300);

    const pwMkt = {
      ...baseMarket,
      marketId: 11,
      instrumentKind: 0,
      riskGroupId: 0,
      marketStatus: 1,
      tickSizeMicroUsdc: 1_000_000,
      indexPriceQ64: 200_000_000n << 64n, // $2.00 * 10^2 already scaled!
      markPriceQ64: 100_000_000n << 64n, // stale pre-0x02 mark
      isEquationMarket: true,
      eqOp: EQ_OP_PROB_WEIGHTED,
      eqLinkedEventMktId: 10,
      eqScaleExp: 2,
    };
    // Live derived mark MUST be $200 * 85% = $170 (NOT $17,000!)
    expect(resolvePerpMarkMicro(pwMkt, pwMkt.markPriceQ64, 200_000_000n, [pwMkt, evMkt])).toBe(
      170_000_000n
    );
  });

  test("[G3.8d-P2-3] resolveActiveExtraMarkets in rpc mode auto-includes linked Binary event PDAs for PROB_WEIGHTED & Contingent Perps", async () => {
    const owner = Keypair.generate().publicKey;
    const marginPk = deriveMarginAccountPda(owner, 0).address;
    const pwPerpId = 11;
    const pwEventId = 10;
    const contPerpId = 12;
    const contEventId = 15;

    // Build binary MarginAccount holding active Perps on market 11 (PROB_WEIGHTED) & 12 (Contingent)
    const marginBuf = new Uint8Array(MARGIN_ACCOUNT_SIZE);
    const mv = new DataView(marginBuf.buffer);
    mv.setBigUint64(0x000, DISC_MARGIN_ACCOUNT, true);
    // Slot 0: market 11, +10 lots, active
    mv.setBigInt64(0x080 + 0x00, 10n, true);
    mv.setUint16(0x080 + 0x58, pwPerpId, true);
    mv.setUint8(0x080 + 0x5b, 1);
    // Slot 1: market 12, +5 lots, active
    mv.setBigInt64(0x080 + 96 + 0x00, 5n, true);
    mv.setUint16(0x080 + 96 + 0x58, contPerpId, true);
    mv.setUint8(0x080 + 96 + 0x5b, 1);

    // Build binary MarketState for PROB_WEIGHTED Perp (id=11 -> linkedEventMktId=10)
    const pwMktBuf = new Uint8Array(MARKET_STATE_SIZE);
    const pwv = new DataView(pwMktBuf.buffer);
    pwv.setBigUint64(0x000, DISC_MARKET_STATE, true);
    pwv.setUint16(0x008, pwPerpId, true);
    pwv.setUint8(0x00a, INSTRUMENT_LINEAR_PERP);
    // `_reserved[38]` at `0x2b8 + 38 * 8`: eqOp (bits 32..40) = 4, linkedEventMktId (bits 40..56) = 10
    const eqWord = (BigInt(EQ_OP_PROB_WEIGHTED) << 32n) | (BigInt(pwEventId) << 40n);
    pwv.setBigUint64(0x2b8 + 38 * 8, eqWord, true);

    // Build binary MarketState for Contingent Perp (id=12 -> contingentEventMarketId=15)
    const contMktBuf = new Uint8Array(MARKET_STATE_SIZE);
    const cv = new DataView(contMktBuf.buffer);
    cv.setBigUint64(0x000, DISC_MARKET_STATE, true);
    cv.setUint16(0x008, contPerpId, true);
    cv.setUint8(0x00a, INSTRUMENT_LINEAR_PERP);
    // `_reserved[24]` at `0x2b8 + 24 * 8`: contingentEventMarketId (bits 0..16) = 15, trigger (bits 16..24) = 1
    cv.setBigUint64(0x2b8 + 24 * 8, BigInt(contEventId) | (1n << 16n), true);

    const pwPerpPda = deriveMarketStatePda(pwPerpId).address;
    const pwEventPda = deriveMarketStatePda(pwEventId).address;
    const contPerpPda = deriveMarketStatePda(contPerpId).address;
    const contEventPda = deriveMarketStatePda(contEventId).address;

    const acctMap = new Map<string, Uint8Array>([
      [marginPk.toBase58(), marginBuf],
      [pwPerpPda.toBase58(), pwMktBuf],
      [contPerpPda.toBase58(), contMktBuf],
    ]);

    let multiCalls = 0;
    const mockConnection = {
      getAccountInfo: async (pk: PublicKey) => {
        const data = acctMap.get(pk.toBase58());
        return data ? { data } : null;
      },
      getMultipleAccountsInfo: async (pks: PublicKey[]) => {
        multiCalls += 1;
        return pks.map((pk) => {
          const data = acctMap.get(pk.toBase58());
          return data ? { data } : null;
        });
      },
    } as unknown as import("@solana/web3.js").Connection;

    const rpcClient = new MeridianClient({
      mode: "rpc",
      connection: mockConnection,
    });

    // Exclude primary market 11 (PROB_WEIGHTED Perp): MUST still auto-include linked event #10,
    // plus active Contingent Perp #12 AND its linked event #15!
    const extras = await rpcClient.resolveActiveExtraMarkets([marginPk], pwPerpId);
    expect(multiCalls).toBe(1);
    const extraKeys = extras.map((pk) => pk.toBase58());
    expect(extraKeys).toContain(pwEventPda.toBase58());
    expect(extraKeys).toContain(contPerpPda.toBase58());
    expect(extraKeys).toContain(contEventPda.toBase58());
    expect(extraKeys).not.toContain(pwPerpPda.toBase58());

    // Even for a fresh margin account with 0 active positions trading PROB_WEIGHTED Perp #11,
    // `excludeMarketId = 11` alone MUST auto-include linked Binary event #10!
    const emptyMarginPk = deriveMarginAccountPda(owner, 1).address;
    const extrasFresh = await rpcClient.resolveActiveExtraMarkets([emptyMarginPk], pwPerpId);
    expect(extrasFresh.map((pk) => pk.toBase58())).toEqual([pwEventPda.toBase58()]);

    // Passing `{ connection }` alone (without explicit `mode: "rpc"` or `rpcUrl`) MUST auto-select `"rpc"` mode!
    const autoRpcClient = new MeridianClient({ connection: mockConnection });
    expect(autoRpcClient.mode).toBe("rpc");
    const extrasAuto = await autoRpcClient.resolveActiveExtraMarkets([emptyMarginPk], pwPerpId);
    expect(extrasAuto.map((pk) => pk.toBase58())).toEqual([pwEventPda.toBase58()]);

    // Resilient per-account decoding: a corrupted/wrong-discriminator account in `getMultipleAccountsInfo`
    // (e.g. market #5 before #11/#12 in sorted order) MUST NOT abort decoding of valid markets #11 and #12!
    const badMktId = 5;
    const badMktPda = deriveMarketStatePda(badMktId).address;
    const badMktBuf = new Uint8Array(MARKET_STATE_SIZE); // all zeros -> invalid MarketState discriminator!
    const marginWithBadBuf = new Uint8Array(marginBuf);
    const mbv = new DataView(marginWithBadBuf.buffer);
    // Slot 2: active market #5 (corrupted/uninitialized on RPC)
    mbv.setBigInt64(0x080 + 2 * 96 + 0x00, 1n, true);
    mbv.setUint16(0x080 + 2 * 96 + 0x58, badMktId, true);
    mbv.setUint8(0x080 + 2 * 96 + 0x5b, 1);
    const marginBadPk = deriveMarginAccountPda(owner, 2).address;
    acctMap.set(marginBadPk.toBase58(), marginWithBadBuf);
    acctMap.set(badMktPda.toBase58(), badMktBuf);

    const extrasResilient = await rpcClient.resolveActiveExtraMarkets([marginBadPk], pwPerpId);
    const resilientKeys = extrasResilient.map((pk) => pk.toBase58());
    expect(resilientKeys).toContain(pwEventPda.toBase58());
    expect(resilientKeys).toContain(contEventPda.toBase58());

    // Fallback when `Connection` only implements `getAccountInfo` (no `getMultipleAccountsInfo`)
    const singleOnlyConn = {
      getAccountInfo: async (pk: PublicKey) => {
        const data = acctMap.get(pk.toBase58());
        return data ? { data } : null;
      },
    } as unknown as import("@solana/web3.js").Connection;
    const singleClient = new MeridianClient({ connection: singleOnlyConn });
    expect(singleClient.mode).toBe("rpc");
    const extrasSingle = await singleClient.resolveActiveExtraMarkets([emptyMarginPk], pwPerpId);
    expect(extrasSingle.map((pk) => pk.toBase58())).toEqual([pwEventPda.toBase58()]);
  });

  test("Gate 3.8e: simulateHybridSweep live PROB_WEIGHTED OraclePegged repricing & linkedEventMktId === 0", async () => {
    // 1. Build a stale-mark PROB_WEIGHTED Perp (#91: index=$200, stale mark=$100, tickSize=$1)
    //    linked to Binary event market #0 (proving marketId === 0 works!) at live 80% ($160)!
    const evMktBuf = new Uint8Array(MARKET_STATE_SIZE);
    const evV = new DataView(evMktBuf.buffer);
    evV.setBigUint64(0x000, DISC_MARKET_STATE, true);
    evV.setUint16(0x008, 0, true); // marketId = 0!
    evV.setUint8(0x00a, INSTRUMENT_BINARY_OUTCOME);
    evV.setUint8(0x00c, MARKET_STATUS_ACTIVE);
    // mark_price_q64 at 0x090 (16B i128 LE): 0.80 * 2^64
    const p80Q64 = (ONE_Q64 * 8_000n) / 10_000n;
    evV.setBigUint64(0x090, p80Q64 & ((1n << 64n) - 1n), true);
    evV.setBigInt64(0x098, p80Q64 >> 64n, true);
    const evMkt = decodeMarketState(evMktBuf);

    const pwMktBuf = new Uint8Array(MARKET_STATE_SIZE);
    const pwV = new DataView(pwMktBuf.buffer);
    pwV.setBigUint64(0x000, DISC_MARKET_STATE, true);
    pwV.setUint16(0x008, 91, true);
    pwV.setUint8(0x00a, INSTRUMENT_LINEAR_PERP);
    pwV.setUint8(0x00c, MARKET_STATUS_ACTIVE);
    // stale mark_price_q64 at 0x090: $100 << 64 (hi=100_000_000)
    pwV.setBigUint64(0x090, 0n, true);
    pwV.setBigInt64(0x098, 100_000_000n, true);
    // index_price_q64 at 0x0a0: $200 << 64 (hi=200_000_000)
    pwV.setBigUint64(0x0a0, 0n, true);
    pwV.setBigInt64(0x0a8, 200_000_000n, true);
    // tick_size_micro_usdc at 0x2b4 = 1_000_000 ($1)
    pwV.setUint32(0x2b4, 1_000_000, true);
    // `_reserved[38]` at `0x2b8 + 38 * 8`: eqOp=4 (PROB_WEIGHTED), linkedEventMktId=0!
    pwV.setBigUint64(0x2b8 + 38 * 8, BigInt(EQ_OP_PROB_WEIGHTED) << 32n, true);
    const pwMkt = decodeMarketState(pwMktBuf);

    // Build OrderbookSlab with base_global_tick = 0, stale last_oracle_mark_tick = 100,
    // and resting OraclePegged Ask (offset = 0, qty = 5) at slot 0!
    const slabBuf = new Uint8Array(ORDERBOOK_SLAB_SIZE);
    const sv = new DataView(slabBuf.buffer);
    sv.setBigUint64(0x000, DISC_ORDERBOOK_SLAB, true);
    sv.setBigInt64(0x030, 0n, true); // base_global_tick = 0
    sv.setUint16(0x048, 91, true); // market_id = 91
    sv.setUint16(0x04c, SENTINEL_SLOT, true); // free_list_head
    sv.setUint16(0x04e, 1, true); // active_order_count = 1
    sv.setUint16(0x050, SENTINEL_SLOT, true); // best_bid_hint_tick
    sv.setUint16(0x052, SENTINEL_SLOT, true); // best_ask_hint_tick
    sv.setUint16(0x054, SENTINEL_SLOT, true); // oracle_peg_head_bid
    sv.setUint16(0x056, 0, true); // oracle_peg_head_ask = slot 0!
    sv.setUint8(0x059, INSTRUMENT_LINEAR_PERP);
    sv.setUint16(0x05a, 1, true); // bump_alloc_watermark = 1
    sv.setUint32(0x05c, 1_000_000, true); // tick_size_micro_usdc = $1
    sv.setBigInt64(0x060, 100n, true); // stale last_oracle_mark_tick = 100
    // OrderSlot 0 at SLAB_OFFSET_ORDERS: qty=5, clientId=1, ownerPrefix=0x1111, priceBps=0, prev=SENTINEL, next=SENTINEL, flags=ACTIVE|ORACLE_PEGGED, peg=0
    sv.setBigUint64(SLAB_OFFSET_ORDERS + 0x00, 5n, true);
    sv.setBigUint64(SLAB_OFFSET_ORDERS + 0x08, 1n, true);
    sv.setBigUint64(SLAB_OFFSET_ORDERS + 0x10, 0x1111n, true);
    sv.setUint16(SLAB_OFFSET_ORDERS + 0x18, 0, true);
    sv.setUint16(SLAB_OFFSET_ORDERS + 0x1a, SENTINEL_SLOT, true);
    sv.setUint16(SLAB_OFFSET_ORDERS + 0x1c, SENTINEL_SLOT, true);
    sv.setUint8(SLAB_OFFSET_ORDERS + 0x1e, ORDER_FLAG_ACTIVE | ORDER_FLAG_ORACLE_PEGGED);
    sv.setInt8(SLAB_OFFSET_ORDERS + 0x1f, 0);

    const { simulateHybridSweep } = await import("../src/codecs");
    // Buy @ $150 WITH extraMarkets=[evMkt] MUST get 0 fills (repriced to live $160, cannot snipe stale $100!)
    const simNoSnipe = simulateHybridSweep({
      market: pwMkt,
      slabBytes: slabBuf,
      side: "buy",
      isNo: false,
      limitPriceBps: 150,
      maxLots: 5n,
      nowTsS: 1_750_000_000n,
      extraMarkets: [evMkt],
    });
    expect(simNoSnipe.totalFilledLots).toBe(0n);

    // Buy @ $160 WITH extraMarkets=[evMkt] fills all 5 lots cleanly!
    const simLiveFill = simulateHybridSweep({
      market: pwMkt,
      slabBytes: slabBuf,
      side: "buy",
      isNo: false,
      limitPriceBps: 160,
      maxLots: 5n,
      nowTsS: 1_750_000_000n,
      extraMarkets: [evMkt],
    });
    expect(simLiveFill.totalFilledLots).toBe(5n);

    // 2. MeridianClient.resolveActiveExtraMarkets MUST include linked Binary event marketId === 0
    //    in BOTH "rpc" mode AND "gateway" mode!
    const pwPerpPda = deriveMarketStatePda(91).address;
    const ev0Pda = deriveMarketStatePda(0).address;
    const emptyMarginPk = deriveMarginAccountPda(Keypair.generate().publicKey, 0).address;
    const rpcConn = {
      getAccountInfo: async (pk: PublicKey) =>
        pk.equals(pwPerpPda) ? { data: pwMktBuf } : null,
      getMultipleAccountsInfo: async (pks: PublicKey[]) =>
        pks.map((pk) => (pk.equals(pwPerpPda) ? { data: pwMktBuf } : null)),
    } as unknown as import("@solana/web3.js").Connection;
    const rpcClient0 = new MeridianClient({ connection: rpcConn });
    const extrasRpc0 = await rpcClient0.resolveActiveExtraMarkets([emptyMarginPk], 91);
    expect(extrasRpc0.map((pk) => pk.toBase58())).toEqual([ev0Pda.toBase58()]);

    const gwClient0 = new MeridianClient({
      mode: "gateway",
      gatewayUrl: "http://127.0.0.1:0",
      fetchFn: (async (url: string) => {
        if (url.endsWith("/api/markets")) {
          return new Response(
            JSON.stringify([
              {
                marketId: 91,
                equation: { eqOp: 4, linkedEventMktId: 0, feedBId: 0, scaleExp: 0 },
              },
            ]),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("{}", { status: 404 });
      }) as unknown as typeof fetch,
    });
    const extrasGw0 = await gwClient0.resolveActiveExtraMarkets([emptyMarginPk], 91);
    expect(extrasGw0.map((pk) => pk.toBase58())).toEqual([ev0Pda.toBase58()]);

    // 3. [G3.8e-AUDIT-P1-1]: 0x10 / 0x11 / 0x12 instruction builders MUST append extraMarkets
    //    even when globalConfig is undefined (normal non-keeper owner calls on PROB_WEIGHTED Perps)!
    const {
      buildCancelOrderInstruction,
      buildCancelUpToTickInstruction,
      buildReduceOrderQtyInstruction,
    } = await import("../src/instructions");
    const traderPk = Keypair.generate().publicKey;
    const slab91Pda = deriveOrderbookSlabPda(91).address;
    const globalPda = deriveGlobalConfigPda().address;

    const ix10NoGlobal = buildCancelOrderInstruction(
      {
        traderOrDelegate: traderPk,
        marketState: pwPerpPda,
        orderbookSlab: slab91Pda,
        marginAccount: emptyMarginPk,
        extraMarkets: [pwPerpPda, ev0Pda, ev0Pda],
      },
      { orderSlotIdx: 0, orderId: 1n }
    );
    expect(ix10NoGlobal.keys.length).toBe(5);
    expect(ix10NoGlobal.keys[4]!.pubkey.toBase58()).toBe(ev0Pda.toBase58());
    expect(ix10NoGlobal.keys[4]!.isWritable).toBe(false);

    const ix11NoGlobal = buildCancelUpToTickInstruction(
      {
        traderOrDelegate: traderPk,
        marketState: pwPerpPda,
        orderbookSlab: slab91Pda,
        marginAccount: emptyMarginPk,
        extraMarkets: [ev0Pda],
      },
      { isBid: 0, limitTickBps: 150, maxCancels: 8 }
    );
    expect(ix11NoGlobal.keys.length).toBe(5);
    expect(ix11NoGlobal.keys[4]!.pubkey.toBase58()).toBe(ev0Pda.toBase58());

    const ix12NoGlobal = buildReduceOrderQtyInstruction(
      {
        traderOrDelegate: traderPk,
        marketState: pwPerpPda,
        orderbookSlab: slab91Pda,
        marginAccount: emptyMarginPk,
        extraMarkets: [ev0Pda],
      },
      { orderSlotIdx: 0, newQtyLots: 1n }
    );
    expect(ix12NoGlobal.keys.length).toBe(5);
    expect(ix12NoGlobal.keys[4]!.pubkey.toBase58()).toBe(ev0Pda.toBase58());

    // With globalConfig also provided: globalConfig at index 4, deduplicated extraMarkets at index 5!
    const ix12WithGlobal = buildReduceOrderQtyInstruction(
      {
        traderOrDelegate: traderPk,
        marketState: pwPerpPda,
        orderbookSlab: slab91Pda,
        marginAccount: emptyMarginPk,
        globalConfig: globalPda,
        extraMarkets: [globalPda, pwPerpPda, ev0Pda],
      },
      { orderSlotIdx: 0, newQtyLots: 1n }
    );
    expect(ix12WithGlobal.keys.length).toBe(6);
    expect(ix12WithGlobal.keys[4]!.pubkey.toBase58()).toBe(globalPda.toBase58());
    expect(ix12WithGlobal.keys[5]!.pubkey.toBase58()).toBe(ev0Pda.toBase58());
  });
});

describe("Gate 5 SDK Parity: 24 Opcodes, 0x46 AtomicPairFlow, 0x47 ManageMicroSlab, #6B Funding Perp & #7 Micro-Slab", () => {
  test("all 24 MeridianOpcode discriminators, 0x01 113B/105B-op5, 0x46 (43B), 0x47 (17B), and micro 0x20 layout", async () => {
    const {
      MeridianOpcode,
      getAcePriorityTier,
      PAIR_MODE_EXACT_FOK,
      PAIR_MODE_PROPORTIONAL_FLOW,
      PAIR_MODE_BILATERAL_FLOW_CROSS,
      PAIR_FLAG_ENFORCE_NET_LIMIT,
      PAIR_FLAG_STOP_ON_MISSING_MAKER,
      MICRO_ACTION_GRADUATE,
      MICRO_ACTION_CLAIM_CREATOR_FEES,
      MICRO_ACTION_RECLAIM_BOND,
      MICRO_ACTION_CHECKPOINT,
      MICRO_ACTION_SETTLE_ISOLATED_PNL,
      MICRO_ACTION_ISO_DELEVERAGE,
      MICRO_ACTION_TOPUP_BOND,
      encodeInitMarketAndSlabIx,
      buildInitMarketAndSlabInstruction,
      encodeAtomicPairFlowIx,
      buildAtomicPairFlowInstruction,
      encodeManageMicroSlabIx,
      buildManageMicroSlabInstruction,
      buildLiquidatePartialSpanInstruction,
    } = await import("../src/instructions");
    const { EQ_OP_FUNDING_RATE_EMA, MICRO_MIN_BOND_MICRO_USDC } = await import("../src/codecs");

    // 1. Exact 24 opcodes in MeridianOpcode
    const opcodeValues = Object.values(MeridianOpcode);
    expect(opcodeValues.length).toBe(24);
    expect(new Set(opcodeValues).size).toBe(24);
    expect(MeridianOpcode.AtomicPairFlow).toBe(0x46);
    expect(MeridianOpcode.ManageMicroSlab).toBe(0x47);
    expect(getAcePriorityTier(MeridianOpcode.AtomicPairFlow)).toBe(4);
    expect(getAcePriorityTier(MeridianOpcode.ManageMicroSlab)).toBe(4);

    const admin = Keypair.generate().publicKey;
    const globalPk = deriveGlobalConfigPda().address;

    // 2. 0x01 113 B MicroSlabInitExt wire encoding + account layout ([5] creatorMargin [W])
    const microMkt = deriveMarketStatePda(0x8001).address;
    const microSlab = deriveOrderbookSlabPda(0x8001).address;
    const microVault = deriveMarketUsdcVaultPda(0x8001).address;
    const creatorMargin = deriveMarginAccountPda(admin, 2).address;
    const extraMkt = deriveMarketStatePda(1).address;

    const microIx = buildInitMarketAndSlabInstruction(
      {
        admin,
        globalConfig: globalPk,
        marketState: microMkt,
        orderbookSlab: microSlab,
        usdcVault: microVault,
        creatorMargin,
        extraMarkets: [extraMkt],
      },
      {
        marketId: 0x8001,
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        riskGroupId: 2,
        resolutionKind: 0,
        comparisonOp: 0,
        bump: 254,
        vaultBump: 253,
        slabBump: 252,
        tickSizeMicroUsdc: 10_000,
        pythLazerFeedId: 777,
        baseTakerFeeBps: 10,
        baseMakerRebateBps: -2,
        ammFBaseBps: 10,
        initMarkProbOrPriceBps: 50,
        lotSizeMicroUsdc: 1_000_000n,
        expiryTsS: 0n,
        parametricStrikeMicroUsdc: 0n,
        ammInitialLLots: 0n,
        initDEffMicroUsdc: 0n,
        resolutionSpecHash: new Uint8Array(32),
        microSlab: {
          bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC,
          creatorSubaccountId: 2,
        },
      }
    );
    expect(microIx.data.byteLength).toBe(113);
    expect(microIx.data[0]).toBe(0x01);
    const mv = new DataView(microIx.data.buffer, microIx.data.byteOffset, microIx.data.byteLength);
    expect(mv.getBigUint64(97, true)).toBe(500_000_000n);
    expect(mv.getUint16(105, true)).toBe(2);
    expect(microIx.keys.length).toBe(7);
    expect(microIx.keys[5]!.pubkey.equals(creatorMargin)).toBe(true);
    expect(microIx.keys[5]!.isWritable).toBe(true);
    expect(microIx.keys[6]!.pubkey.equals(extraMkt)).toBe(true);
    expect(microIx.keys[6]!.isWritable).toBe(false);

    // V6.2: MicroSlab + Equation (121 B) is valid (Types 4 & 5); Contingent + MicroSlab remains banned!
    const eqMicroWire = encodeInitMarketAndSlabIx({
      marketId: 0x8002,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 2,
      resolutionKind: 0,
      comparisonOp: 0,
      bump: 255,
      vaultBump: 254,
      slabBump: 253,
      pythLazerFeedId: 0,
      baseTakerFeeBps: 10,
      baseMakerRebateBps: -2,
      ammFBaseBps: 10,
      initMarkProbOrPriceBps: 50,
      lotSizeMicroUsdc: 1_000_000n,
      expiryTsS: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      initDEffMicroUsdc: 0n,
      resolutionSpecHash: new Uint8Array(32),
      microSlab: { bondMicroUsdc: 500_000_000n },
      equation: { feedBId: 100, eqOp: EQ_OP_FUNDING_RATE_EMA, linkedEventMktId: 1, scaleExp: 0 },
    });
    expect(eqMicroWire.byteLength).toBe(121);
    expect(() =>
      encodeInitMarketAndSlabIx({
        marketId: 0x8003,
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        riskGroupId: 2,
        resolutionKind: 0,
        comparisonOp: 0,
        bump: 255,
        vaultBump: 254,
        slabBump: 253,
        pythLazerFeedId: 6,
        baseTakerFeeBps: 10,
        baseMakerRebateBps: -2,
        ammFBaseBps: 10,
        initMarkProbOrPriceBps: 50,
        lotSizeMicroUsdc: 1_000_000n,
        expiryTsS: 0n,
        parametricStrikeMicroUsdc: 0n,
        ammInitialLLots: 0n,
        initDEffMicroUsdc: 0n,
        resolutionSpecHash: new Uint8Array(32),
        microSlab: { bondMicroUsdc: 500_000_000n },
        contingent: { eventMarketId: 4, triggerOutcome: 1, targetPerpMarketId: 1 },
      })
    ).toThrow(/cannot be combined/);

    // 3. 0x01 105 B eqOp === 5 Funding-Rate Perp ([5] sourceMarket [R], [6] sourceSlab [W])
    const fundMkt = deriveMarketStatePda(42).address;
    const fundSlab = deriveOrderbookSlabPda(42).address;
    const fundVault = deriveMarketUsdcVaultPda(42).address;
    const srcMkt = deriveMarketStatePda(1).address;
    const srcSlab = deriveOrderbookSlabPda(1).address;
    const fundIx = buildInitMarketAndSlabInstruction(
      {
        admin,
        globalConfig: globalPk,
        marketState: fundMkt,
        orderbookSlab: fundSlab,
        usdcVault: fundVault,
        sourceMarket: srcMkt,
        sourceSlab: srcSlab,
      },
      {
        marketId: 42,
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        riskGroupId: 0,
        resolutionKind: 0,
        comparisonOp: 0,
        bump: 250,
        vaultBump: 249,
        slabBump: 248,
        tickSizeMicroUsdc: 10_000,
        pythLazerFeedId: 6,
        baseTakerFeeBps: 5,
        baseMakerRebateBps: -1,
        ammFBaseBps: 10,
        initMarkProbOrPriceBps: 100,
        lotSizeMicroUsdc: 1_000_000n,
        expiryTsS: 0n,
        parametricStrikeMicroUsdc: 0n,
        ammInitialLLots: 0n,
        initDEffMicroUsdc: 25_000_000_000n,
        resolutionSpecHash: new Uint8Array(32),
        equation: {
          feedBId: 100,
          eqOp: EQ_OP_FUNDING_RATE_EMA,
          linkedEventMktId: 1,
          scaleExp: 0,
        },
      }
    );
    expect(fundIx.data.byteLength).toBe(105);
    expect(fundIx.data[101]).toBe(EQ_OP_FUNDING_RATE_EMA);
    expect(fundIx.keys.length).toBe(7);
    expect(fundIx.keys[5]!.pubkey.equals(srcMkt)).toBe(true);
    expect(fundIx.keys[5]!.isWritable).toBe(false);
    expect(fundIx.keys[6]!.pubkey.equals(srcSlab)).toBe(true);
    expect(fundIx.keys[6]!.isWritable).toBe(true);

    // 4. 0x46 AtomicPairFlow (43 B exact wire)
    const raw46 = encodeAtomicPairFlowIx({
      mode: PAIR_MODE_PROPORTIONAL_FLOW,
      flags: PAIR_FLAG_ENFORCE_NET_LIMIT | PAIR_FLAG_STOP_ON_MISSING_MAKER,
      sideA: 1,
      isNoA: 0,
      limitPriceABps: 5_200,
      sideB: 0,
      isNoB: 1,
      limitPriceBBps: 4_800,
      ratioA: 2,
      ratioB: 5,
      minBundles: 1n,
      maxBundles: 10n,
      maxNetDebitPerBundleMicro: -250_000n,
    });
    expect(raw46.byteLength).toBe(43);
    expect(raw46[0]).toBe(0x46);
    const v46 = new DataView(raw46.buffer);
    expect(v46.getUint8(1)).toBe(PAIR_MODE_PROPORTIONAL_FLOW);
    expect(v46.getUint8(2)).toBe(0x03);
    expect(v46.getUint16(5, true)).toBe(5_200);
    expect(v46.getUint16(9, true)).toBe(4_800);
    expect(v46.getUint32(11, true)).toBe(2);
    expect(v46.getUint32(15, true)).toBe(5);
    expect(v46.getBigUint64(19, true)).toBe(1n);
    expect(v46.getBigUint64(27, true)).toBe(10n);
    expect(v46.getBigInt64(35, true)).toBe(-250_000n);

    const cptySigner = Keypair.generate().publicKey;
    const cptyMargin = deriveMarginAccountPda(cptySigner, 0).address;
    const ix46Bilateral = buildAtomicPairFlowInstruction(
      {
        takerOrDelegate: admin,
        globalConfig: globalPk,
        marketA: deriveMarketStatePda(1).address,
        slabA: deriveOrderbookSlabPda(1).address,
        marketB: deriveMarketStatePda(3).address,
        slabB: deriveOrderbookSlabPda(3).address,
        takerMargin: creatorMargin,
        makerMargins: [cptyMargin],
        extraMarkets: [deriveMarketStatePda(2).address],
        counterpartySigner: cptySigner,
      },
      {
        mode: PAIR_MODE_BILATERAL_FLOW_CROSS,
        sideA: 1,
        isNoA: 0,
        limitPriceABps: 5_000,
        sideB: 1,
        isNoB: 0,
        limitPriceBBps: 4_500,
        ratioA: 1,
        ratioB: 10,
        minBundles: 5n,
        maxBundles: 5n,
      }
    );
    expect(ix46Bilateral.data.byteLength).toBe(43);
    expect(ix46Bilateral.keys.length).toBe(10);
    expect(ix46Bilateral.keys[9]!.pubkey.equals(cptySigner)).toBe(true);
    expect(ix46Bilateral.keys[9]!.isSigner).toBe(true);
    expect(PAIR_MODE_EXACT_FOK).toBe(0);

    // 5. 0x47 ManageMicroSlab (17 B exact wire across all 7 actions 0..=6)
    const actions: Array<0 | 1 | 2 | 3 | 4 | 5 | 6> = [
      MICRO_ACTION_GRADUATE,
      MICRO_ACTION_CLAIM_CREATOR_FEES,
      MICRO_ACTION_RECLAIM_BOND,
      MICRO_ACTION_CHECKPOINT,
      MICRO_ACTION_SETTLE_ISOLATED_PNL,
      MICRO_ACTION_ISO_DELEVERAGE,
      MICRO_ACTION_TOPUP_BOND,
    ];
    for (const act of actions) {
      const raw47 = encodeManageMicroSlabIx({ action: act, amountMicroUsdc: 123_456_789n });
      expect(raw47.byteLength).toBe(17);
      expect(raw47[0]).toBe(0x47);
      expect(raw47[1]).toBe(act);
      expect(new DataView(raw47.buffer).getBigUint64(9, true)).toBe(123_456_789n);
    }
    const ix47Delev = buildManageMicroSlabInstruction(
      {
        signer: admin,
        globalConfig: globalPk,
        marketState: microMkt,
        orderbookSlab: microSlab,
        primaryMargin: creatorMargin,
        victimMargin: cptyMargin,
        extraMarkets: [extraMkt],
      },
      { action: MICRO_ACTION_ISO_DELEVERAGE, amountMicroUsdc: 25n }
    );
    expect(ix47Delev.data.byteLength).toBe(17);
    expect(ix47Delev.keys.length).toBe(7);
    expect(ix47Delev.keys[4]!.pubkey.equals(creatorMargin)).toBe(true);
    expect(ix47Delev.keys[5]!.pubkey.equals(cptyMargin)).toBe(true);
    expect(ix47Delev.keys[6]!.pubkey.equals(extraMkt)).toBe(true);

    // 6. Micro-slab 0x20 layout omits backstopMlpVault so trailing extraMarkets start at index 6!
    const ix20Micro = buildLiquidatePartialSpanInstruction(
      {
        liquidator: admin,
        globalConfig: globalPk,
        marketState: microMkt,
        orderbookSlab: microSlab,
        liquidateeMargin: cptyMargin,
        liquidatorMargin: creatorMargin,
        extraMarkets: [extraMkt],
      },
      { targetGroup: 2, maxLots: 10n }
    );
    expect(ix20Micro.keys.length).toBe(7);
    expect(ix20Micro.keys[6]!.pubkey.equals(extraMkt)).toBe(true);
    expect(ix20Micro.keys[6]!.isWritable).toBe(false);

    // 7. Reject invalid Contingent + eqOp === 5 combination (mirrors Rust oracle.rs:453)
    expect(() =>
      encodeInitMarketAndSlabIx({
        marketId: 43,
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        riskGroupId: 0,
        resolutionKind: 0,
        comparisonOp: 0,
        bump: 250,
        vaultBump: 249,
        slabBump: 248,
        pythLazerFeedId: 6,
        baseTakerFeeBps: 5,
        baseMakerRebateBps: -1,
        ammFBaseBps: 10,
        initMarkProbOrPriceBps: 100,
        lotSizeMicroUsdc: 1_000_000n,
        expiryTsS: 0n,
        parametricStrikeMicroUsdc: 0n,
        ammInitialLLots: 0n,
        initDEffMicroUsdc: 25_000_000_000n,
        resolutionSpecHash: new Uint8Array(32),
        contingent: { eventMarketId: 3, triggerOutcome: 1, targetPerpMarketId: 1 },
        equation: { feedBId: 100, eqOp: EQ_OP_FUNDING_RATE_EMA, linkedEventMktId: 1, scaleExp: 0 },
      })
    ).toThrow(/EQ_OP_FUNDING_RATE_EMA/);

    // 8. buildAtomicPairFlowInstruction deduplicates aliases BEFORE capping at 6 makers / 4 extraMarkets
    const sixDistinctMakers = Array.from({ length: 6 }, () => Keypair.generate().publicKey);
    const ix46Dedup = buildAtomicPairFlowInstruction(
      {
        takerOrDelegate: admin,
        globalConfig: globalPk,
        marketA: deriveMarketStatePda(1).address,
        slabA: deriveOrderbookSlabPda(1).address,
        marketB: deriveMarketStatePda(3).address,
        slabB: deriveOrderbookSlabPda(3).address,
        takerMargin: creatorMargin,
        makerMargins: [creatorMargin, sixDistinctMakers[0]!, sixDistinctMakers[0]!, ...sixDistinctMakers.slice(1)],
        extraMarkets: [deriveMarketStatePda(1).address, deriveMarketStatePda(2).address, deriveMarketStatePda(4).address],
      },
      {
        mode: PAIR_MODE_PROPORTIONAL_FLOW,
        sideA: 1,
        isNoA: 0,
        limitPriceABps: 5_000,
        sideB: 1,
        isNoB: 0,
        limitPriceBBps: 4_500,
        ratioA: 1,
        ratioB: 1,
        minBundles: 1n,
        maxBundles: 2n,
      }
    );
    // 7 fixed + 6 distinct makers + 2 distinct extraMarkets = 15 keys
    expect(ix46Dedup.keys.length).toBe(15);
  });

  test("POD codecs for MarketState._pad_dcr / eqOp=5 & SlabHeader._reserved[5..=14] + evalFundingRateMarkMicro + DV01 margin parity", async () => {
    const {
      EQ_OP_FUNDING_RATE_EMA,
      MICRO_FLAG_ISOLATED,
      MICRO_FLAG_GRADUATED,
      MICRO_FLAG_WIND_DOWN,
      decodeMarketState,
      decodeSlabHeader,
      netVaultUsdcMicroWithSlab,
      computeEquationPerpStandaloneReqMicro,
    } = await import("../src/codecs");
    const {
      evalFundingRateMarkMicro,
      stepFundingRateEmaQ64,
      computeFundingOiCapMicro,
      fundingParMicro,
      fundingUnit100PctMicro,
    } = await import("../src/math");

    // 1. Decode MarketState._pad_dcr (micro-slab flags) & eqOp === 5 funding perp fields
    const mktBuf = new Uint8Array(MARKET_STATE_SIZE);
    const mv = new DataView(mktBuf.buffer);
    mv.setBigUint64(0x000, DISC_MARKET_STATE, true);
    mv.setUint16(0x008, 0x8010, true);
    mv.setUint8(0x00a, INSTRUMENT_LINEAR_PERP);
    mv.setUint8(0x00b, 2);
    mv.setUint8(0x00c, 1);
    mv.setUint16(0x2b2, MICRO_FLAG_ISOLATED | MICRO_FLAG_WIND_DOWN, true); // _pad_dcr
    // Set _reserved[38] for eqOp === 5, feedBId = 250 ($250 par), sourceMarketId = 1, scaleExp = 0
    const R = 0x2b8;
    mv.setUint32(R + 38 * 8, 250, true);
    mv.setUint8(R + 38 * 8 + 4, EQ_OP_FUNDING_RATE_EMA);
    mv.setUint16(R + 38 * 8 + 5, 1, true);
    mv.setInt8(R + 38 * 8 + 7, 0);
    // index_price_q64 = d_gate = $120,000 << 64
    mv.setBigUint64(0x0a0, 0n, true);
    mv.setBigInt64(0x0a8, 120_000_000_000n, true);
    // mark_price_q64 = $260 << 64
    mv.setBigUint64(0x090, 0n, true);
    mv.setBigInt64(0x098, 260_000_000n, true);

    const dm = decodeMarketState(mktBuf);
    expect(dm.microSlabModeFlags).toBe(MICRO_FLAG_ISOLATED | MICRO_FLAG_WIND_DOWN);
    expect(dm.isMicroSlab).toBe(true);
    expect(dm.isMicroSlabIsolated).toBe(true);
    expect(dm.isMicroSlabGraduated).toBe(false);
    expect(dm.isMicroSlabWindDown).toBe(true);
    expect(dm.isFundingRateEmaEquation).toBe(true);
    expect(dm.fundingParUsd).toBe(250);
    expect(dm.fundingParMicroUsdc).toBe(250_000_000n);
    expect(dm.fundingUnit100PctMicroUsdc).toBe(100_000_000n);
    expect(dm.fundingSourceMarketId).toBe(1);
    expect(dm.fundingDGateMicroUsdc).toBe(120_000_000_000n);

    // Graduated clears isMicroSlabIsolated while setting isMicroSlabGraduated
    mv.setUint16(0x2b2, MICRO_FLAG_ISOLATED | MICRO_FLAG_GRADUATED, true);
    const dmGrad = decodeMarketState(mktBuf);
    expect(dmGrad.isMicroSlab).toBe(true);
    expect(dmGrad.isMicroSlabIsolated).toBe(false);
    expect(dmGrad.isMicroSlabGraduated).toBe(true);

    // 2. Decode SlabHeader._reserved[5..=14] (microSlab + fundingEma)
    const slabBuf = new Uint8Array(240);
    const sv = new DataView(slabBuf.buffer);
    sv.setBigUint64(0x00, DISC_ORDERBOOK_SLAB, true);
    sv.setUint16(0x48, 0x8010, true);
    sv.setBigUint64(0x88, 0x1122_3344_5566_7788n, true); // [5] creatorMarginKeyPrefix
    sv.setBigUint64(0x90, 500_000_000n, true); // [6] bondMicroUsdc ($500)
    sv.setBigUint64(0x98, 12_500_000n, true); // [7] creatorFeeAccruedMicro ($12.50)
    sv.setBigUint64(0xa0, 3_000_000_000n, true); // [8] cumRealFeesMicro ($3,000)
    sv.setBigUint64(0xa8, 75_000_000n, true); // [9] isoPoolMicro ($75)
    sv.setUint32(0xb0, 1_750_003_600, true); // [10] lo32 gradLastCkptTsS
    sv.setUint16(0xb4, 64, true); // [10] bits 32..48 minDepthKusd ($64k)
    const w11 =
      (2_500_000n & 0x0000_ffff_ffff_ffffn) |
      (73n << 48n) |
      (BigInt(MICRO_FLAG_ISOLATED) << 56n);
    sv.setBigUint64(0xb8, w11, true); // [11] U + gradCkptCount + flags
    // [12..=13]: emaQ64 = +25% APR = ONE_Q64 / 4
    const ema25 = ONE_Q64 / 4n;
    sv.setBigUint64(0xc0, ema25 & 0xffff_ffff_ffff_ffffn, true);
    sv.setBigInt64(0xc8, ema25 >> 64n, true);
    // [14]: lastTsS=1_750_000_123, initialized=true, sampleCount=42
    const w14 = 1_750_000_123n | (1n << 48n) | (42n << 49n);
    sv.setBigUint64(0xd0, w14, true);

    const hdr = decodeSlabHeader(slabBuf);
    expect(hdr.microSlab.creatorMarginKeyPrefix).toBe(0x1122_3344_5566_7788n);
    expect(hdr.microSlab.bondMicroUsdc).toBe(500_000_000n);
    expect(hdr.microSlab.creatorFeeAccruedMicro).toBe(12_500_000n);
    expect(hdr.microSlab.cumRealFeesMicro).toBe(3_000_000_000n);
    expect(hdr.microSlab.isoPoolMicro).toBe(75_000_000n);
    expect(hdr.microSlab.gradLastCkptTsS).toBe(1_750_003_600);
    expect(hdr.microSlab.minDepthKusd).toBe(64);
    expect(hdr.microSlab.uncoveredLossMicro).toBe(2_500_000n);
    expect(hdr.microSlab.gradCkptCount).toBe(73);
    expect(hdr.microSlab.flags).toBe(MICRO_FLAG_ISOLATED);
    expect(hdr.fundingEma.emaQ64).toBe(ema25);
    expect(hdr.fundingEma.lastTsS).toBe(1_750_000_123n);
    expect(hdr.fundingEma.initialized).toBe(true);
    expect(hdr.fundingEma.sampleCount).toBe(42);
    // Gate 5 SPL conservation helper: bond ($500) + creator_fees ($12.50) - U ($2.50) = $510
    expect(netVaultUsdcMicroWithSlab(dm, hdr)).toBe(510_000_000n);

    // Source slab child claim decoding (`_reserved[12]` = child_id | (1 << 16))
    sv.setBigUint64(0xc0, 42n | (1n << 16n), true);
    const srcHdr = decodeSlabHeader(slabBuf);
    expect(srcHdr.fundingEma.childFundingMarketId).toBe(42);
    expect(srcHdr.fundingEma.childClaimed).toBe(true);

    // 3. evalFundingRateMarkMicro, stepFundingRateEmaQ64 & computeFundingOiCapMicro
    expect(fundingParMicro(0)).toBe(100_000_000n);
    expect(fundingParMicro(250)).toBe(250_000_000n);
    expect(fundingParMicro(5)).toBeNull();
    expect(fundingParMicro(0x1_0064)).toBeNull();
    expect(fundingUnit100PctMicro(0)).toBe(100_000_000n);
    expect(fundingUnit100PctMicro(-1)).toBe(10_000_000n);
    expect(fundingUnit100PctMicro(3)).toBeNull();

    // Par $100 + 25% APR * $100 = $125.00
    expect(evalFundingRateMarkMicro(ONE_Q64 / 4n, 100_000_000n, 0)).toBe(125_000_000n);
    // Par $100 + (-95% clamped) * $100 = $5.00
    expect(evalFundingRateMarkMicro(-2n * ONE_Q64, 100_000_000n, 0)).toBe(5_000_000n);
    // Hard $1.00 floor when par $10 + (-95%) * $100 -> clamped to $1.00
    expect(evalFundingRateMarkMicro(-ONE_Q64, 10_000_000n, 0)).toBe(1_000_000n);

    // Slew-cap proof: +300% APR shock over 100s on initialized EMA from 0 is capped at dt_eff=10 * 0.02%/s = +0.20% APR!
    const stepped = stepFundingRateEmaQ64(0n, 3n * ONE_Q64, 100n, true);
    expect(stepped).toBe((ONE_Q64 / 5_000n) * 10n);
    expect(computeFundingOiCapMicro(50_000_000_000n, 100_000_000_000n)).toBe(2_500_000_000n);

    // 4. Standalone DV01 par-floor margin (eqOp === 5) & fail-closed unknown op!
    // dm has par=$250, unit=$100, mark=$260 -> ref=$260. r_g=500 bps -> IM rFund = max(2500, 1250) = 2500 bps (25%), MM rFund = max(1500, 1500) = 1500 bps (15%)
    const imShort = computeEquationPerpStandaloneReqMicro(dm, -10n, 260_000_000n, 500, 10_000, [dm], false);
    const mmShort = computeEquationPerpStandaloneReqMicro(dm, -10n, 260_000_000n, 500, 10_000, [dm], true);
    expect(imShort).toBe(650_000_000n); // 10 * $260 * 25% = $650
    expect(mmShort).toBe(390_000_000n); // 10 * $260 * 15% = $390
    // When mark drops to $10 (below $250 par): short still uses $250 par floor ($625 IM), long caps at 10 * ($10 - $1) = $90!
    const imShortLow = computeEquationPerpStandaloneReqMicro(dm, -10n, 10_000_000n, 500, 10_000, [dm], false);
    const imLongLow = computeEquationPerpStandaloneReqMicro(dm, 10n, 10_000_000n, 500, 10_000, [dm], false);
    expect(imShortLow).toBe(625_000_000n);
    expect(imLongLow).toBe(90_000_000n);
    // Unknown eqOp fails closed to i64::MAX
    const badEqMkt = { ...dm, eqOp: 99 };
    expect(
      computeEquationPerpStandaloneReqMicro(badEqMkt, 1n, 100_000_000n, 500, 10_000, [badEqMkt], false)
    ).toBe((1n << 63n) - 1n);

    // 5. MeridianClient Gate 5 methods dispatch clean wire payloads
    const sentOpcodes: number[] = [];
    const sentLens: number[] = [];
    const kp = Keypair.generate();
    const mockClient = new MeridianClient({
      mode: "gateway",
      gatewayUrl: "http://127.0.0.1:0",
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/tx")) {
          const body = JSON.parse(String(init?.body)) as { instructions: Array<{ dataHex: string }> };
          const hex = body.instructions[0]!.dataHex;
          sentOpcodes.push(Number.parseInt(hex.slice(0, 2), 16));
          sentLens.push(hex.length / 2);
          return new Response(JSON.stringify({ ok: true, slot: 99, signature: "g5-sig" }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
    });

    await mockClient.createMicroSlabMarket(
      {
        creator: kp.publicKey,
        marketId: 0x8005,
        pythLazerFeedId: 901,
        initMarkPriceUsd: 42,
        extraMarkets: [],
      },
      { signers: [kp] }
    );
    await mockClient.createFundingRatePerp(
      {
        admin: kp.publicKey,
        marketId: 45,
        sourceMarketId: 1,
        pythLazerFeedId: 6,
      },
      { signers: [kp] }
    );
    await mockClient.atomicPairFlow(
      {
        takerOrDelegate: kp.publicKey,
        marketIdA: 1,
        marketIdB: 3,
        extraMarkets: [],
        args: {
          mode: 1,
          sideA: 1,
          isNoA: 0,
          limitPriceABps: 190,
          sideB: 0,
          isNoB: 0,
          limitPriceBBps: 4_000,
          ratioA: 1,
          ratioB: 10,
          minBundles: 1n,
          maxBundles: 2n,
        },
      },
      { signers: [kp] }
    );
    await mockClient.manageMicroSlab(
      {
        signer: kp.publicKey,
        marketId: 0x8005,
        action: 3,
      },
      { signers: [kp] }
    );

    expect(sentOpcodes).toEqual([0x01, 0x01, 0x46, 0x47]);
    expect(sentLens).toEqual([113, 105, 43, 17]);
  });

  test("Gate 5c Surgical Seal: P1-3 SOL/JitoSOL deposit extraMarkets, P1-4 micro-slab anomaly cooldown, P1-5 0x45 extraMarkets, P1-7 non-inverting #6B DV01", async () => {
    const {
      EQ_OP_FUNDING_RATE_EMA,
      MICRO_FLAG_GRADUATED,
      MICRO_FLAG_ISOLATED,
      computeEquationPerpStandaloneReqMicro,
      computeUnwarmedAnomalyProfitMicro,
      evaluateMarginAccountSpanHealth,
    } = await import("../src/codecs");

    // 1. `[G5-P1-3]`: Graduated micro-slab holder depositing SOL (`assetId=1`) & JitoSOL (`assetId=2`)
    //    MUST auto-resolve and attach `extraMarkets` (including graduated micro market 0x8001)!
    const kp = Keypair.generate();
    const gradMicroId = 0x8001;
    const solVaultPk = Keypair.generate().publicKey;
    const userJitoAta = Keypair.generate().publicKey;
    const jitoVaultPk = Keypair.generate().publicKey;
    const capturedAccountsByCall: string[][] = [];

    const client = new MeridianClient({
      mode: "gateway",
      gatewayUrl: "http://127.0.0.1:0",
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/faucet")) {
          return new Response(
            JSON.stringify({
              solVault: solVaultPk.toBase58(),
              userJitosolAccount: userJitoAta.toBase58(),
              jitosolVault: jitoVaultPk.toBase58(),
              userUsdcAccount: Keypair.generate().publicKey.toBase58(),
              insuranceVault: Keypair.generate().publicKey.toBase58(),
            }),
            { status: 200 }
          );
        }
        if (url.includes("/api/margin/")) {
          return new Response(
            JSON.stringify({
              marginPubkey: client.marginPda(kp.publicKey, 0).toBase58(),
              owner: kp.publicKey.toBase58(),
              perpPositions: [
                { marketId: gradMicroId, baseLots: "10", lockedBidLots: "0", lockedAskLots: "0" },
              ],
              outcomePositions: [],
            }),
            { status: 200 }
          );
        }
        if (url.endsWith("/api/tx")) {
          const body = JSON.parse(String(init?.body)) as {
            instructions: Array<{ accounts: Array<{ pubkey: string; isWritable: boolean }> }>;
          };
          capturedAccountsByCall.push(body.instructions[0]!.accounts.map((a) => a.pubkey));
          return new Response(JSON.stringify({ ok: true, slot: 101, signature: "g5c-sig" }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
    });

    const expectedGradMicroPda = client.marketPda(gradMicroId).toBase58();
    // SOL deposit (assetId = 1)
    await client.depositOrWithdrawMargin(
      { owner: kp.publicKey, isDeposit: true, assetId: 1, amount: 1_000_000_000n },
      { signers: [kp] }
    );
    expect(capturedAccountsByCall[0]).toContain(expectedGradMicroPda);

    // JitoSOL deposit (assetId = 2)
    await client.depositOrWithdrawMargin(
      { owner: kp.publicKey, isDeposit: true, assetId: 2, amount: 1_000_000_000n },
      { signers: [kp] }
    );
    expect(capturedAccountsByCall[1]).toContain(expectedGradMicroPda);

    // 2. `[G5-P1-5]`: `buildConvertNegRiskSimplexIx` & `client.convertNegRiskSimplex` accept & auto-resolve
    //    trailing read-only `extraMarkets` (excluding Simplex legs)!
    const sxIx = buildConvertNegRiskSimplexIx(
      {
        keeper: kp.publicKey,
        globalConfig: client.globalConfigPda(),
        keeperMargin: client.marginPda(kp.publicKey, 0),
        marketStates: [client.marketPda(60), client.marketPda(61)],
        extraMarkets: [client.marketPda(gradMicroId), client.marketPda(60)],
      },
      { simplexGroupId: 7, nOutcomes: 2, maxQLots: 10n, minSurplusMicroUsdc: 1n }
    );
    expect(sxIx.keys.length).toBe(6); // 3 header + 2 simplex legs + 1 deduped trailing extraMarket
    expect(sxIx.keys[5]!.pubkey.toBase58()).toBe(expectedGradMicroPda);
    expect(sxIx.keys[5]!.isWritable).toBe(false);

    await client.convertNegRiskSimplex(
      { keeper: kp.publicKey, simplexGroupId: 7, marketIds: [60, 61], maxQLots: 10n },
      { signers: [kp] }
    );
    expect(capturedAccountsByCall[2]).toContain(expectedGradMicroPda);

    // Verify `buildConvertNegRiskSimplexIx` caps deduped trailing `extraMarkets` at 12 (`MAX_TRAILING_MARKET_ACCOUNTS`)!
    const manyExtras = [
      client.marketPda(60), // duplicate Simplex leg -> must be skipped before counting to 12
      ...Array.from({ length: 16 }, (_, i) => client.marketPda(100 + i)),
    ];
    const sxCapIx = buildConvertNegRiskSimplexIx(
      {
        keeper: kp.publicKey,
        globalConfig: client.globalConfigPda(),
        keeperMargin: client.marginPda(kp.publicKey, 0),
        marketStates: [client.marketPda(60), client.marketPda(61)],
        extraMarkets: manyExtras,
      },
      { simplexGroupId: 7, nOutcomes: 2, maxQLots: 10n, minSurplusMicroUsdc: 1n }
    );
    expect(sxCapIx.keys.length).toBe(3 + 2 + 12);
    expect(sxCapIx.keys[5]!.pubkey.toBase58()).toBe(client.marketPda(100).toBase58());
    expect(sxCapIx.keys[16]!.pubkey.toBase58()).toBe(client.marketPda(111).toBase58());

    // 3. `[G5-P1-4]`: Winning micro-slab trader during active 600s `#4B` anomaly cooldown MUST NOT
    //    double-deduct positive uPnL (`unwarmed === 0n` and `equity >= usdc`)!
    const nowTs = 1_700_000_010n;
    const rawMkt = new Uint8Array(MARKET_STATE_SIZE);
    new DataView(rawMkt.buffer).setBigUint64(0, DISC_MARKET_STATE, true);
    const baseMkt = decodeMarketState(rawMkt);
    const coolingMicroMkt = {
      ...baseMkt,
      marketId: gradMicroId,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 2,
      marketStatus: MARKET_STATUS_ACTIVE,
      markPriceQ64: 200_000_000n * ONE_Q64, // $200
      indexPriceQ64: 200_000_000n * ONE_Q64,
      lastLazerTsUs: 1_700_000_000_000_000n,
      anomalyCooldownRemS: 600,
      microSlabModeFlags: MICRO_FLAG_ISOLATED | MICRO_FLAG_GRADUATED,
      isMicroSlab: true,
      isMicroSlabGraduated: true,
      isMicroSlabIsolated: false,
    };
    expect(computeAnomalyCooldownRemainingS(coolingMicroMkt, nowTs)).toBe(590);
    const rawMargin = new Uint8Array(MARGIN_ACCOUNT_SIZE);
    new DataView(rawMargin.buffer).setBigUint64(0, DISC_MARGIN_ACCOUNT, true);
    const baseMargin = decodeMarginAccount(rawMargin);
    const winningMicroMargin = {
      ...baseMargin,
      usdcBalanceMicro: 1_000_000_000n,
      activePerpMask: 1,
      perpPositions: baseMargin.perpPositions.map((p, idx) =>
        idx === 0
          ? {
              ...p,
              isActive: true,
              marketId: gradMicroId,
              riskGroupId: 2,
              baseLots: 100n,
              quoteEntryMicroUsdc: -10_000_000_000n, // +$10,000 uPnL at $200 mark!
              cachedMarkPriceMicroUsdc: 200_000_000n,
              oiMultInitBps: 10_000,
              oiMultMaintBps: 10_000,
            }
          : p
      ),
    };
    const rawGlob = new Uint8Array(GLOBAL_CONFIG_SIZE);
    new DataView(rawGlob.buffer).setBigUint64(0, DISC_GLOBAL_CONFIG, true);
    const baseGlob = decodeGlobalConfig(rawGlob);
    const glob = {
      ...baseGlob,
      groupSpotPriceQ64: [200_000_000n * ONE_Q64, 90_000_000_000n * ONE_Q64, 200_000_000n * ONE_Q64] as [
        bigint,
        bigint,
        bigint,
      ],
      groupMaintRadiusBps: [850, 400, 450] as [number, number, number],
      groupInitRadiusBps: [1_000, 800, 900] as [number, number, number],
    };

    expect(computeUnwarmedAnomalyProfitMicro(winningMicroMargin, [coolingMicroMkt], nowTs)).toBe(0n);
    const imHealth = evaluateMarginAccountSpanHealth(glob, winningMicroMargin, nowTs, false, [
      coolingMicroMkt,
    ]);
    expect(imHealth.equityMicro).toBe(1_000_000_000n);

    // 4. `[G5-P1-7]`: `#6B` EQ_OP_FUNDING_RATE_EMA = 5 non-inverting MM < IM with init=1000, maint=850!
    const fundMkt = {
      ...baseMkt,
      marketId: 40,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      markPriceQ64: 120_000_000n * ONE_Q64,
      isEquationMarket: true,
      eqOp: EQ_OP_FUNDING_RATE_EMA,
      eqFeedBId: 100,
      eqLinkedEventMktId: 1,
      eqScaleExp: 0,
      fundingParMicroUsdc: 100_000_000n,
      fundingUnit100PctMicroUsdc: 100_000_000n,
    };
    const reqMm850 = computeEquationPerpStandaloneReqMicro(
      fundMkt,
      -10n,
      120_000_000n,
      850,
      10_000,
      [fundMkt],
      true
    );
    const reqIm1000 = computeEquationPerpStandaloneReqMicro(
      fundMkt,
      -10n,
      120_000_000n,
      1_000,
      10_000,
      [fundMkt],
      false
    );
    expect(reqMm850).toBe(204_000_000n); // 17% of $1,200
    expect(reqIm1000).toBe(300_000_000n); // 25% of $1,200
    expect(reqMm850 < reqIm1000).toBe(true);
  });
});
