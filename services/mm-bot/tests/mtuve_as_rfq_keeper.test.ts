import { describe, expect, test } from "bun:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  COLL_EXT_SUBOP_PLEDGE,
  COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION,
  CollateralSourceKind,
  DISC_TRANCHE_VAULT,
  ED25519_PROGRAM_ID,
  FinalizeEpoch,
  GenesisPhase,
  MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
  MICRO_ACTION_CHECKPOINT,
  MeridianOpcode,
  NoteTemplateKind,
  PROGRAM_ID,
  RISK_SUBOP_SYNC_GRADUATION,
  SEED_TRANCHE_QUEUE_ESCROW,
  SEED_TRANCHE_RECEIPT_MINT,
  SERIES_STATUS_ACTIVE,
  SERIES_STATUS_CREDIT_DEFAULT,
  SERIES_STATUS_EMERGENCY_VOID,
  SERIES_STATUS_KNOCKED_OUT,
  TICKET_STATUS_QUEUED,
  TRANCHE_FLAG_SENIOR_TBILL_MODE,
  TRANCHE_SUBOP_DEPOSIT,
  TRANCHE_SUBOP_EXECUTE_WITHDRAW,
  TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI,
  TRANCHE_SUBOP_PRUNE_STALE_OR_DUST,
  TRANCHE_SUBOP_REQUEST_WITHDRAW,
  TRANCHE_SUBOP_ROTATE_EPOCH_MINT,
  TRANCHE_SUBOP_UPDATE_GATE_AND_IV,
  TRANCHE_VAULT_SIZE,
  TrancheKind,
  WATERFALL_SUBOP_ABSORB_BAD_DEBT,
  WATERFALL_SUBOP_ROUTE_YIELD,
  WATERFALL_SUBOP_SETTLE_SENIOR_BASIS,
  WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY,
  buildExecuteSafetyWaterfallInstruction,
  buildManageCollateralExtInstruction,
  buildManageTrancheVaultInstruction,
  decodeTrancheVaultState,
  deriveTrancheQueueEscrowPda,
  deriveTrancheReceiptMintPda,
  encodeObserveAutocallOrBreakerIx,
  encodeStructuredRfqQuoteMsg,
  signEd25519,
  u64LeBytes,
  verifyEd25519,
  type ObserveAutocallOrBreakerArgs,
} from "@meridian/sdk";
import {
  ALL_STRUCTURED_TEMPLATE_KINDS,
  CLN_DCR_EMERGENCY_VOID_S,
  DEFAULT_MLP_AS_QUOTER_CONFIG,
  DEFAULT_SVI_SURFACE,
  DUST_SWEEP_SHARES,
  GENESIS_FINALIZE_ABORT_UNMET,
  GENESIS_FINALIZE_DISPOSE_UNREVEALED,
  GENESIS_FINALIZE_P1_TO_P2,
  GENESIS_FINALIZE_P2_TO_SETTLED,
  GENESIS_FINALIZE_PARTIAL,
  GENESIS_FINALIZE_STEP_P2_EPOCH,
  GENESIS_FINALIZE_TEE_OFFLINE_SLASH,
  GENESIS_P1_REVEAL_GRACE_SLOTS,
  GRAD_BOND_LOCK_S,
  KEEPER_OPCODE_GENESIS_CLAIM_BOND,
  KEEPER_OPCODE_GENESIS_CLEAR,
  KEEPER_OPCODE_MANAGE_MICRO_SLAB,
  KEEPER_OPCODE_MANAGE_TRANCHE,
  KEEPER_OPCODE_OBSERVE_NOTE,
  KEEPER_OPCODE_RISK_LEDGER,
  KEEPER_OPCODE_SAFETY_WATERFALL,
  KeeperCrankScheduler,
  KeeperPriority,
  MBASIS_FUNDING_CHECK_INTERVAL_S,
  MIN_INSTITUTIONAL_RFQ_EDGE_BPS,
  MeridianMmBot,
  MlpAsQuoter,
  OBSERVE_ACTION_AUTOCALL,
  OBSERVE_ACTION_CLN_DCR,
  OBSERVE_ACTION_MATURITY_SETTLE,
  OBSERVE_ACTION_MBASIS_BREAKER,
  OBSERVE_ACTION_SHARK_FIN_KO,
  RFQ_I64_MAX,
  RFQ_I64_MIN,
  RFQ_MAX_NONCE_JUMP,
  RFQ_QUOTE_MSG_LEN,
  RFQ_U64_MAX,
  RfqLegKind,
  RfqMakerQuoter,
  StructuredTemplateKind,
  buildRfqTemplateLegs,
  computeAvellanedaStoikovQuote,
  decodeRfqQuoteMessage184,
  encodeRfqQuoteMessage184,
  evalSviImpliedVol,
  evaluateClobCashCovenant,
  evaluatePortfolioRiskAndHedges,
  planKeeperActions,
  priceBarrierDownInPut,
  priceBarrierUpOutCall,
  priceBlackScholesDigital,
  priceBlackScholesVanilla,
  priceStructuredRfq,
  resolveMlpAsQuoterConfig,
  verifySignedRfqQuoteLocally,
  type KeeperWorldSnapshot,
} from "../src/index.js";

function deterministicKeypair(seedByte: number): Keypair {
  const seed = new Uint8Array(32);
  seed.fill(seedByte);
  return Keypair.fromSeed(seed);
}

describe("Stage 3B — mLP Avellaneda-Stoikov Quoting Engine & CLOB Covenant", () => {
  test("exact AS reservation price r = s - q*gamma*sigma^2*tau and optimal half-spread with vol scaling", () => {
    const s = 150;
    const q = 40; // $6,000 inventory (well under 2% of $10M = $200,000)
    const gamma = 0.2;
    const k = 1.5;
    const sigma = 0.8;
    const tau = 1 / 365;

    const flat = computeAvellanedaStoikovQuote({
      marketId: 1,
      symbol: "SOL-PERP",
      midPriceUsd: s,
      inventoryUnits: 0,
      annualVol: sigma,
      tauYears: tau,
      tickSizeUsd: 0.01,
      mlpTvlUsd: 10_000_000,
      baseQuoteNotionalUsd: 25_000,
      gammaOverride: gamma,
      orderArrivalKOverride: k,
    });

    const longInv = computeAvellanedaStoikovQuote({
      marketId: 1,
      symbol: "SOL-PERP",
      midPriceUsd: s,
      inventoryUnits: q,
      annualVol: sigma,
      tauYears: tau,
      tickSizeUsd: 0.01,
      mlpTvlUsd: 10_000_000,
      baseQuoteNotionalUsd: 25_000,
      gammaOverride: gamma,
      orderArrivalKOverride: k,
    });

    const shortInv = computeAvellanedaStoikovQuote({
      marketId: 1,
      symbol: "SOL-PERP",
      midPriceUsd: s,
      inventoryUnits: -q,
      annualVol: sigma,
      tauYears: tau,
      tickSizeUsd: 0.01,
      mlpTvlUsd: 10_000_000,
      baseQuoteNotionalUsd: 25_000,
      gammaOverride: gamma,
      orderArrivalKOverride: k,
    });

    const perMarketCapUsd = 10_000_000 * 0.02;
    const qNorm = (q * s) / perMarketCapUsd;
    const expectedR = s * (1 - qNorm * gamma * sigma * sigma * tau);
    const expectedDelta =
      (gamma * sigma * sigma * tau) / 2 + (1 / gamma) * Math.log(1 + gamma / (k * 1_000));

    expect(flat.rawReservationPriceUsd).toBeCloseTo(s, 10);
    expect(longInv.rawReservationPriceUsd).toBeCloseTo(expectedR, 10);
    expect(shortInv.rawReservationPriceUsd).toBeCloseTo(s + (s - expectedR), 10);
    expect(longInv.asOptimalHalfSpreadRaw).toBeCloseTo(expectedDelta, 10);
    expect(longInv.rawReservationPriceUsd).toBeLessThan(flat.rawReservationPriceUsd);
    expect(shortInv.rawReservationPriceUsd).toBeGreaterThan(flat.rawReservationPriceUsd);
    expect(flat.regime).toBe("NORMAL");
    expect(flat.bidSuppressed).toBe(false);
    expect(flat.askSuppressed).toBe(false);
    expect(flat.bidPriceUsd!).toBeLessThan(flat.askPriceUsd!);

    // Higher vol regime scales half-spread wider
    const highVol = computeAvellanedaStoikovQuote({
      marketId: 1,
      symbol: "SOL-PERP",
      midPriceUsd: s,
      inventoryUnits: 0,
      annualVol: 1.8,
      tauYears: tau,
      tickSizeUsd: 0.01,
      mlpTvlUsd: 10_000_000,
      baseQuoteNotionalUsd: 25_000,
      gammaOverride: gamma,
      orderArrivalKOverride: k,
    });
    expect(highVol.volRegimeScale).toBeGreaterThan(flat.volRegimeScale);
    expect(highVol.effectiveHalfSpreadUsd).toBeGreaterThan(flat.effectiveHalfSpreadUsd);
  });

  test("per-market |inv_m| <= 2% TVL boundary: aggressive skew >= 80%, one-sided suppression at 100%", () => {
    const tvl = 10_000_000; // 2% cap = $200,000 -> at $100/SOL = 2,000 SOL
    const baseInput = {
      marketId: 1,
      symbol: "SOL-PERP",
      midPriceUsd: 100,
      annualVol: 0.75,
      tauYears: 1 / 365,
      tickSizeUsd: 0.01,
      mlpTvlUsd: tvl,
      baseQuoteNotionalUsd: 20_000,
    };

    // 50% of cap -> NORMAL
    const mid = computeAvellanedaStoikovQuote({ ...baseInput, inventoryUnits: 1_000 });
    expect(mid.regime).toBe("NORMAL");
    expect(mid.bidSuppressed).toBe(false);
    expect(mid.askSuppressed).toBe(false);

    // 90% of cap (long $180k / $200k) -> AGGRESSIVE_SKEW_LONG
    const highLong = computeAvellanedaStoikovQuote({ ...baseInput, inventoryUnits: 1_800 });
    expect(highLong.regime).toBe("AGGRESSIVE_SKEW_LONG");
    expect(highLong.bidSuppressed).toBe(false);
    expect(highLong.askSuppressed).toBe(false);
    // Bid skewed much further below mid and size tapered
    expect(highLong.midPriceUsd - highLong.bidPriceUsd!).toBeGreaterThan(
      mid.midPriceUsd - mid.bidPriceUsd!
    );
    expect(highLong.bidNotionalUsd).toBeLessThan(baseInput.baseQuoteNotionalUsd);

    // 100% of cap (long $200k) -> REDUCE_ONLY_ASK (bid completely suppressed!)
    const capLong = computeAvellanedaStoikovQuote({ ...baseInput, inventoryUnits: 2_000 });
    expect(capLong.regime).toBe("REDUCE_ONLY_ASK");
    expect(capLong.bidSuppressed).toBe(true);
    expect(capLong.bidPriceUsd).toBeNull();
    expect(capLong.bidNotionalUsd).toBe(0);
    expect(capLong.askSuppressed).toBe(false);
    expect(capLong.askPriceUsd).not.toBeNull();

    // 105% of cap (short -$210k) -> REDUCE_ONLY_BID (ask completely suppressed!)
    const capShort = computeAvellanedaStoikovQuote({ ...baseInput, inventoryUnits: -2_100 });
    expect(capShort.regime).toBe("REDUCE_ONLY_BID");
    expect(capShort.askSuppressed).toBe(true);
    expect(capShort.askPriceUsd).toBeNull();
    expect(capShort.askNotionalUsd).toBe(0);
    expect(capShort.bidSuppressed).toBe(false);
    expect(capShort.bidPriceUsd).not.toBeNull();
  });

  test("portfolio |NetDelta| <= 5% TVL hedge generation, <= 25% OP-AMM cap, & <= 80% SPAN cap", () => {
    const tvl = 10_000_000; // 5% delta cap = $500k; 25% OP-AMM cap = $2.5M; 80% SPAN cap = $8M
    const breached = evaluatePortfolioRiskAndHedges({
      mlpTvlUsd: tvl,
      spanInitMarginUsedUsd: 8_400_000, // 84% -> breaches 80%
      exposures: [
        { marketId: 1, symbol: "SOL-PERP", netDeltaUsd: 450_000, hedgeMarkPriceUsd: 150, hedgePerpMarketId: 1 },
        { marketId: 2, symbol: "BTC-PERP", netDeltaUsd: 300_000, hedgeMarkPriceUsd: 100_000, hedgePerpMarketId: 2 },
      ],
      opAmmProducts: [
        { productId: "SOL-AUTOCALL-1", templateKind: StructuredTemplateKind.SolAutocallable, underwrittenNotionalUsd: 2_800_000 },
        { productId: "MBASIS-SOL", templateKind: StructuredTemplateKind.MbasisSol, underwrittenNotionalUsd: 1_500_000 },
      ],
    });

    expect(breached.portfolioNetDeltaUsd).toBe(750_000);
    expect(breached.portfolioDeltaCapUsd).toBe(500_000);
    expect(breached.deltaCapBreached).toBe(true);
    expect(breached.hedgeOrders.length).toBe(2);
    for (const h of breached.hedgeOrders) {
      expect(h.side).toBe("SELL");
      expect(h.hedgeNotionalUsd).toBeGreaterThan(0);
    }
    expect(Math.abs(breached.postHedgeNetDeltaUsd)).toBeLessThan(1e-4);

    // OP-AMM 25% single-product cap
    expect(breached.opAmmCapBreached).toBe(true);
    expect(breached.opAmmProductStatuses[0]!.breached).toBe(true);
    expect(breached.opAmmProductStatuses[1]!.breached).toBe(false);

    // SPAN 80% cap
    expect(breached.spanCapBreached).toBe(true);
    expect(breached.spanUtilBps).toBe(8_400);
    expect(breached.canUnderwriteNewRisk).toBe(false);

    // Short portfolio delta generates BUY hedges
    const shortBreach = evaluatePortfolioRiskAndHedges({
      mlpTvlUsd: tvl,
      spanInitMarginUsedUsd: 4_000_000,
      exposures: [
        { marketId: 1, symbol: "SOL-PERP", netDeltaUsd: -650_000, hedgeMarkPriceUsd: 150, hedgePerpMarketId: 1 },
      ],
      opAmmProducts: [],
    });
    expect(shortBreach.deltaCapBreached).toBe(true);
    expect(shortBreach.hedgeOrders.length).toBe(1);
    expect(shortBreach.hedgeOrders[0]!.side).toBe("BUY");
    expect(shortBreach.hedgeOrders[0]!.hedgeNotionalUsd).toBeCloseTo(650_000, 6);
    expect(Math.abs(shortBreach.postHedgeNetDeltaUsd)).toBeLessThan(1e-4);

    // Stateful MlpAsQuoter throttles risk-increasing side under SPAN breach
    const quoter = new MlpAsQuoter();
    const snap = quoter.quotePortfolio({
      markets: [
        {
          marketId: 1,
          symbol: "SOL-PERP",
          midPriceUsd: 150,
          inventoryUnits: 100,
          annualVol: 0.75,
          tauYears: 1 / 365,
          tickSizeUsd: 0.01,
          mlpTvlUsd: tvl,
          baseQuoteNotionalUsd: 25_000,
        },
      ],
      risk: {
        mlpTvlUsd: tvl,
        spanInitMarginUsedUsd: 8_200_000,
        exposures: [],
        opAmmProducts: [],
      },
      covenant: {
        seniorTvlMicro: 50_000_000_000_000n,
        seniorCreditLineMicro: 2_000_000_000_000n,
        restingOrders: [
          { marketId: 1, orderId: 1n, lockedCashMicro: 5_000_000_000_000n, isActive: true, isCancelableIn1Slot: true },
        ],
      },
    });
    expect(snap.quotes[0]!.bidSuppressed).toBe(true);
    expect(snap.covenant.recommendedAction).toBe("OK");
  });

  test("1-slot instant cancelable CLOB cash covenant enforces <= min(0.132 * seniorTvl, clobCash)", () => {
    const seniorTvlMicro = 50_000_000_000_000n; // $50M -> 13.2% = $6.6M
    const orders = [
      { marketId: 1, orderId: 1n, lockedCashMicro: 3_000_000_000_000n, isActive: true, isCancelableIn1Slot: true },
      { marketId: 2, orderId: 2n, lockedCashMicro: 2_000_000_000_000n, isActive: true, isCancelableIn1Slot: true },
      // Must NOT count inactive or non-1-slot-cancelable orders!
      { marketId: 3, orderId: 3n, lockedCashMicro: 4_000_000_000_000n, isActive: false, isCancelableIn1Slot: true },
      { marketId: 4, orderId: 4n, lockedCashMicro: 4_000_000_000_000n, isActive: true, isCancelableIn1Slot: false },
    ];

    // Safe credit line ($4M <= min($6.6M, $5M) and <= 85% * $5M = $4.25M)
    const ok = evaluateClobCashCovenant({
      seniorTvlMicro,
      seniorCreditLineMicro: 4_000_000_000_000n,
      restingOrders: orders,
    });
    expect(ok.instantCancelableClobCashMicro).toBe(5_000_000_000_000n);
    expect(ok.activeCancelableOrderCount).toBe(2);
    expect(ok.seniorTvlCapMicro).toBe(6_600_000_000_000n);
    expect(ok.blueprintMaxCreditLineMicro).toBe(5_000_000_000_000n);
    expect(ok.onChainSafeCreditLineMicro).toBe(4_250_000_000_000n);
    expect(ok.covenantBreached).toBe(false);
    expect(ok.onChainSafetyBreached).toBe(false);
    expect(ok.recommendedAction).toBe("OK");

    // Credit line breaches CLOB cash ceiling ($5.5M > $5.0M) -> immediate shrink of $500k
    const breached = evaluateClobCashCovenant({
      seniorTvlMicro,
      seniorCreditLineMicro: 5_500_000_000_000n,
      restingOrders: orders,
    });
    expect(breached.covenantBreached).toBe(true);
    expect(breached.shrinkRequiredMicro).toBe(500_000_000_000n);
    expect(breached.onChainShrinkRequiredMicro).toBe(1_250_000_000_000n);
    expect(breached.recommendedAction).toBe("SHRINK_CREDIT_LINE_IMMEDIATELY");

    // When CLOB cash ($10M) exceeds 13.2% of Senior TVL ($6.6M), TVL cap binds!
    const tvlBound = evaluateClobCashCovenant({
      seniorTvlMicro,
      seniorCreditLineMicro: 7_000_000_000_000n,
      restingOrders: [
        { marketId: 1, orderId: 10n, lockedCashMicro: 10_000_000_000_000n, isActive: true, isCancelableIn1Slot: true },
      ],
    });
    expect(tvlBound.blueprintMaxCreditLineMicro).toBe(6_600_000_000_000n);
    expect(tvlBound.covenantBreached).toBe(true);
    expect(tvlBound.shrinkRequiredMicro).toBe(400_000_000_000n);
  });
});

describe("Stage 3B — Authorized Maker RFQ Ed25519 Quoting Engine (All 14 Templates & 0x82 Parity)", () => {
  const makerKp = deterministicKeypair(0x42);
  const seriesPk = deterministicKeypair(0x11).publicKey;
  const takerPk = deterministicKeypair(0x22).publicKey;

  test("prices all 14 canonical templates (0..=13) + custom <=6-leg basket with >= 10 bps edge floor", () => {
    const quoter = new RfqMakerQuoter(makerKp, {
      minEdgeBps: 2, // Must still clamp up to >= 10 bps institutional floor!
    });
    expect(quoter.getConfig().minEdgeBps).toBe(MIN_INSTITUTIONAL_RFQ_EDGE_BPS);

    for (const templateKind of ALL_STRUCTURED_TEMPLATE_KINDS) {
      const signed = quoter.quoteAndSign({
        seriesPubkey: seriesPk,
        takerPubkey: takerPk,
        side: 0,
        templateKind,
        sharesE6: 100_000_000_000n, // $100,000 par
        spotUsd: 150,
        strikeUsd: templateKind === StructuredTemplateKind.RangeAccrual ? 175 : 165,
        barrierUsd: templateKind === StructuredTemplateKind.SharkFin ? 195 : 120,
        couponBps: 750,
        tenorDays: 90,
        nowTsS: 1_750_000_000n,
        nonce: quoter.nextNonce(),
      });

      expect(signed.verifiedLocally).toBe(true);
      expect(signed.messageBytes.length).toBe(RFQ_QUOTE_MSG_LEN);
      expect(signed.signature.length).toBe(64);
      expect(Number.isFinite(signed.pricing.fairValueUsd)).toBe(true);
      expect(signed.pricing.quoteSpreadMicro).toBeGreaterThan(0n);
      expect(signed.pricing.effectiveEdgeBps).toBeGreaterThanOrEqual(
        MIN_INSTITUTIONAL_RFQ_EDGE_BPS - 1e-6
      );
      expect(signed.pricing.legCount).toBeGreaterThanOrEqual(2);
      expect(signed.pricing.legCount).toBeLessThanOrEqual(6);
    }

    // Verify delta netting on mBASIS-SOL and BasisTrade (~0 net delta)
    const basisQuote = priceStructuredRfq({
      seriesPubkey: seriesPk,
      side: 0,
      templateKind: StructuredTemplateKind.BasisTrade,
      sharesE6: 100_000_000_000n,
      spotUsd: 150,
      nowTsS: 1_750_000_000n,
      nonce: 1n,
    });
    expect(Math.abs(basisQuote.netDeltaUsd)).toBeLessThan(1e-6);

    // Custom <= 6-leg basket (Strangle: Long OTM Call + Long OTM Put)
    const customStrangle = quoter.quoteAndSign({
      seriesPubkey: seriesPk,
      side: 0,
      templateKind: StructuredTemplateKind.DeltaNeutralYield,
      customLegs: [
        { legKind: RfqLegKind.Option, qtyPerShare: 1 / 150, strikeUsd: 170, tauYears: 30 / 365, isPut: false },
        { legKind: RfqLegKind.Option, qtyPerShare: 1 / 150, strikeUsd: 130, tauYears: 30 / 365, isPut: true },
      ],
      sharesE6: 50_000_000_000n,
      spotUsd: 150,
      nowTsS: 1_750_000_000n,
      nonce: quoter.nextNonce(),
    });
    expect(customStrangle.verifiedLocally).toBe(true);
    expect(customStrangle.pricing.legCount).toBe(2);
    expect(customStrangle.pricing.gammaChargeUsd).toBeGreaterThan(0);

    // Inventory skew increases spread when trade increases maker delta magnitude
    const flatMaker = priceStructuredRfq({
      seriesPubkey: seriesPk,
      side: 0,
      templateKind: StructuredTemplateKind.SolCoveredCall,
      sharesE6: 100_000_000_000n,
      spotUsd: 150,
      strikeUsd: 170,
      makerInventoryDeltaUsd: 0,
      nowTsS: 1_750_000_000n,
      nonce: 1n,
    });
    const skewedMaker = priceStructuredRfq({
      seriesPubkey: seriesPk,
      side: 0,
      templateKind: StructuredTemplateKind.SolCoveredCall,
      sharesE6: 100_000_000_000n,
      spotUsd: 150,
      strikeUsd: 170,
      // User buys positive delta -> maker becomes MORE short delta when already short
      makerInventoryDeltaUsd: -500_000,
      nowTsS: 1_750_000_000n,
      nonce: 2n,
    });
    const reducingMaker = priceStructuredRfq({
      seriesPubkey: seriesPk,
      side: 0,
      templateKind: StructuredTemplateKind.SolCoveredCall,
      sharesE6: 100_000_000_000n,
      spotUsd: 150,
      strikeUsd: 170,
      // User buys positive delta -> maker REDUCES existing long delta
      makerInventoryDeltaUsd: 500_000,
      nowTsS: 1_750_000_000n,
      nonce: 3n,
    });
    expect(skewedMaker.inventoryChargeUsd).toBeGreaterThan(flatMaker.inventoryChargeUsd);
    expect(reducingMaker.inventoryChargeUsd).toBeLessThan(flatMaker.inventoryChargeUsd);
  });

  test("184-byte StructuredRfqQuoteMsg exact byte-for-byte Rust cpi.rs parity & Ed25519 verification", () => {
    const quoter = new RfqMakerQuoter(makerKp);
    const sharesE6 = 150_000_000_000n;
    const nowTsS = 1_750_000_100n;
    const expiryTsS = 1_750_000_160n;
    const nonce = 77n;

    const signed = quoter.quoteAndSign({
      seriesPubkey: seriesPk,
      takerPubkey: takerPk,
      side: 0,
      templateKind: StructuredTemplateKind.MbasisSol,
      sharesE6,
      spotUsd: 150,
      nowTsS,
      expiryTsS,
      nonce,
    });

    // Exact byte-for-byte parity with @meridian/sdk encodeStructuredRfqQuoteMsg & Rust StructuredRfqQuoteMsg
    const sdkEncoded = encodeStructuredRfqQuoteMsg({
      programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      seriesPubkey: seriesPk.toBytes(),
      makerPubkey: makerKp.publicKey.toBytes(),
      takerPubkey: takerPk.toBytes(),
      side: 0,
      shares: sharesE6,
      quoteSpreadMicro: signed.pricing.quoteSpreadMicro,
      expiryTsS,
      nonce,
    });
    expect(signed.messageBytes).toEqual(sdkEncoded);
    expect(signed.messageBytes.length).toBe(184);

    // Inspect EVERY single byte range directly against Rust payloads.rs:308-342
    const decoder = new TextDecoder();
    expect(decoder.decode(signed.messageBytes.slice(0, 15))).toBe("MERIDIAN_RFQ_V1");
    expect(signed.messageBytes[15]).toBe(0);
    expect(Array.from(signed.messageBytes.slice(16, 48))).toEqual(
      Array.from(MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES)
    );
    expect(Array.from(signed.messageBytes.slice(48, 80))).toEqual(Array.from(seriesPk.toBytes()));
    expect(Array.from(signed.messageBytes.slice(80, 112))).toEqual(
      Array.from(makerKp.publicKey.toBytes())
    );
    expect(Array.from(signed.messageBytes.slice(112, 144))).toEqual(Array.from(takerPk.toBytes()));
    expect(signed.messageBytes[144]).toBe(0);
    // [145..152] must be 7 zero bytes
    expect(Array.from(signed.messageBytes.slice(145, 152))).toEqual([0, 0, 0, 0, 0, 0, 0]);
    const view = new DataView(signed.messageBytes.buffer, signed.messageBytes.byteOffset, 184);
    expect(view.getBigUint64(152, true)).toBe(sharesE6);
    expect(view.getBigUint64(160, true)).toBe(signed.pricing.quoteSpreadMicro);
    expect(view.getBigInt64(168, true)).toBe(expiryTsS);
    expect(view.getBigUint64(176, true)).toBe(nonce);

    // Roundtrip decode
    const decoded = decodeRfqQuoteMessage184(signed.messageBytes);
    expect(decoded.shares).toBe(sharesE6);
    expect(decoded.quoteSpreadMicro).toBe(signed.pricing.quoteSpreadMicro);
    expect(decoded.expiryTsS).toBe(expiryTsS);
    expect(decoded.nonce).toBe(nonce);

    // Verify Solana Ed25519SigVerify precompile instruction layout (0xFFFF self-contained)
    const ix = signed.ed25519VerifyIx;
    expect(ix.programId.equals(ED25519_PROGRAM_ID)).toBe(true);
    expect(ix.keys.length).toBe(0);
    const ixView = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
    expect(ix.data[0]).toBe(1); // num_signatures = 1
    expect(ix.data[1]).toBe(0); // padding = 0
    expect(ixView.getUint16(4, true)).toBe(0xffff); // sig_ix_idx == SELF
    expect(ixView.getUint16(8, true)).toBe(0xffff); // pk_ix_idx == SELF
    expect(ixView.getUint16(12, true)).toBe(184);   // msg_size == 184
    expect(ixView.getUint16(14, true)).toBe(0xffff); // msg_ix_idx == SELF

    // Cryptographic verification & Rust validate_rfq_quote_msg rules
    expect(verifyEd25519(signed.signature, signed.messageBytes, makerKp.publicKey.toBytes())).toBe(true);
    const okCheck = verifySignedRfqQuoteLocally({
      messageBytes: signed.messageBytes,
      signature: signed.signature,
      expectedProgramId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      expectedSeriesPubkey: seriesPk,
      expectedTakerPubkey: takerPk,
      expectedSide: 0,
      requestedSharesE6: sharesE6,
      nowTsS,
      minReplayNonce: 76n,
    });
    expect(okCheck.ok).toBe(true);

    // Replay nonce rejection (`nonce <= minReplayNonce`)
    const replayFail = verifySignedRfqQuoteLocally({
      messageBytes: signed.messageBytes,
      signature: signed.signature,
      expectedProgramId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      expectedSeriesPubkey: seriesPk,
      expectedTakerPubkey: takerPk,
      expectedSide: 0,
      requestedSharesE6: sharesE6,
      nowTsS,
      minReplayNonce: 77n,
    });
    expect(replayFail.ok).toBe(false);

    // Expiry rejection (`nowTsS > expiryTsS`)
    const expiredFail = verifySignedRfqQuoteLocally({
      messageBytes: signed.messageBytes,
      signature: signed.signature,
      expectedProgramId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      expectedSeriesPubkey: seriesPk,
      expectedTakerPubkey: takerPk,
      expectedSide: 0,
      requestedSharesE6: sharesE6,
      nowTsS: expiryTsS + 1n,
      minReplayNonce: 0n,
    });
    expect(expiredFail.ok).toBe(false);

    // Tampered message byte fails Ed25519 verification
    const tampered = new Uint8Array(signed.messageBytes);
    tampered[160] ^= 0x01;
    const tamperFail = verifySignedRfqQuoteLocally({
      messageBytes: tampered,
      signature: signed.signature,
      expectedProgramId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      expectedSeriesPubkey: seriesPk,
      expectedTakerPubkey: takerPk,
      expectedSide: 0,
      requestedSharesE6: sharesE6,
      nowTsS,
      minReplayNonce: 0n,
    });
    expect(tamperFail.ok).toBe(false);

    // Open-taker quote ([0; 32]) accepts any taker
    const openMsg = encodeRfqQuoteMessage184({
      seriesPubkey: seriesPk,
      makerPubkey: makerKp.publicKey,
      side: 1,
      shares: 10_000_000n,
      quoteSpreadMicro: 25_000n,
      expiryTsS,
      nonce: 88n,
    });
    expect(Array.from(openMsg.slice(112, 144))).toEqual(new Array(32).fill(0));
  });
});

describe("Stage 3B — Institutional Keeper Crank Automation (0x83, 0x0C, 0x25, 0x35, 0x8D, 0x90)", () => {
  test("triggers all structured note (0x83), MTUVE vault (0x35/0x25/0x0C), and Fair-Genesis (0x8D/0x90) cranks with priority & deduplication", () => {
    const nowTsS = 1_750_000_000n;
    const nowSlot = 50_000n;
    const keeperOwnerPubkey = "KeeperOwner11111111111111111111111111111111";
    const clusterJellyPubkey = "ClusterJelly1111111111111111111111111111111";

    const noteMbasis = {
      seriesPubkey: "NoteMbasis111111111111111111111111111111111",
      seriesId: 1n,
      templateKind: StructuredTemplateKind.MbasisSol,
      status: SERIES_STATUS_ACTIVE,
      seriesType: 1,
      nextObsTsS: 0n,
      expiryTsS: 0n,
      lastFundingCheckTsS: nowTsS - 34_000n, // 9.4h -> before 10h markdown, critical!
      circuitBreakerTripped: false,
      barrierKiMicro: 0n,
      liveFundingAprBps: -6_000n,
    };

    const snapshot: KeeperWorldSnapshot = {
      notes: [
        noteMbasis,
        noteMbasis, // Intentional duplicate to verify deduplication!
        {
          seriesPubkey: "NoteAutocall1111111111111111111111111111111",
          seriesId: 2n,
          templateKind: StructuredTemplateKind.SolAutocallable,
          status: SERIES_STATUS_ACTIVE,
          seriesType: 0,
          nextObsTsS: nowTsS - 10n,
          expiryTsS: nowTsS + 86_400n,
          lastFundingCheckTsS: 0n,
          circuitBreakerTripped: false,
          barrierKiMicro: 120_000_000n,
        },
        {
          seriesPubkey: "NoteSharkFin1111111111111111111111111111111",
          seriesId: 3n,
          templateKind: StructuredTemplateKind.SharkFin,
          status: SERIES_STATUS_ACTIVE,
          seriesType: 0,
          nextObsTsS: 0n,
          expiryTsS: nowTsS + 86_400n,
          lastFundingCheckTsS: 0n,
          circuitBreakerTripped: false,
          barrierKiMicro: 190_000_000n,
          liveEmaSpotMicro: 192_000_000n, // Breached KO barrier
        },
        {
          seriesPubkey: "NoteClnVoid11111111111111111111111111111111",
          seriesId: 4n,
          templateKind: StructuredTemplateKind.CreditLinkedNote,
          status: SERIES_STATUS_ACTIVE,
          seriesType: 0,
          nextObsTsS: 0n,
          expiryTsS: nowTsS - CLN_DCR_EMERGENCY_VOID_S - 1n,
          lastFundingCheckTsS: 0n,
          circuitBreakerTripped: false,
          barrierKiMicro: 2_000n,
        },
        {
          seriesPubkey: "NoteExpired11111111111111111111111111111111",
          seriesId: 5n,
          templateKind: StructuredTemplateKind.SolCoveredCall,
          status: SERIES_STATUS_ACTIVE,
          seriesType: 0,
          nextObsTsS: 0n,
          expiryTsS: nowTsS, // Expired -> maturity settle
          lastFundingCheckTsS: 0n,
          circuitBreakerTripped: false,
          barrierKiMicro: 0n,
        },
      ],
      vaults: [
        {
          vaultPubkey: "VaultSenior11111111111111111111111111111111",
          trancheKind: TrancheKind.MusdSenior,
          shareEpoch: 2n,
          instantCancelableClobCashMicro: 0n,
          seniorLoanToMlpMicro: 4_000_000_000_000n,
          solBasisEma72hBps: 310, // < 420 bps -> switch to T-bill mode!
          inTbillFloorMode: false,
          pendingSeniorBasisPnlMicro: -150_000_000_000n,
        },
        {
          vaultPubkey: "VaultMlp11111111111111111111111111111111111",
          trancheKind: TrancheKind.MLp,
          shareEpoch: 1n,
          instantCancelableClobCashMicro: 6_000_000_000_000n,
          liveCancelableClobCashMicro: 4_000_000_000_000n, // Covenant pressure (loan $4M > 85% * $4M)
          seniorLoanToMlpMicro: 4_000_000_000_000n,
          pendingBadDebtMicro: 50_000_000_000n,
          badDebtMarketId: 7n,
          badDebtClusterId: 1n,
          accruedYieldMicro: 500_000_000n,
        },
      ],
      withdrawTickets: [
        // Matured normal ticket owned by keeper -> 0x35:2
        {
          ticketPubkey: "TicketMatured111111111111111111111111111111",
          vaultPubkey: "VaultSenior11111111111111111111111111111111",
          ownerPubkey: keeperOwnerPubkey,
          trancheKind: TrancheKind.MusdSenior,
          ticketId: 10n,
          shares: 5_000_000_000n,
          earliestSettleTsS: nowTsS - 60n,
          shareEpochAtReq: 2n,
          status: TICKET_STATUS_QUEUED,
        },
        // Stale epoch ticket -> 0x35:3
        {
          ticketPubkey: "TicketStale11111111111111111111111111111111",
          vaultPubkey: "VaultSenior11111111111111111111111111111111",
          ownerPubkey: "OtherUser1111111111111111111111111111111111",
          trancheKind: TrancheKind.MusdSenior,
          ticketId: 11n,
          shares: 5_000_000_000n,
          earliestSettleTsS: nowTsS + 3_600n,
          shareEpochAtReq: 1n, // < vault.shareEpoch (2)
          status: TICKET_STATUS_QUEUED,
        },
        // Dust ticket (<= 1_000_000n) matured -> 0x35:3
        {
          ticketPubkey: "TicketDust111111111111111111111111111111111",
          vaultPubkey: "VaultMlp11111111111111111111111111111111111",
          ownerPubkey: "OtherUser1111111111111111111111111111111111",
          trancheKind: TrancheKind.MLp,
          ticketId: 12n,
          shares: DUST_SWEEP_SHARES,
          earliestSettleTsS: nowTsS,
          shareEpochAtReq: 1n,
          status: TICKET_STATUS_QUEUED,
        },
      ],
      riskLedgers: [
        // JELLY Sybil anomaly + pre-grad checkpoint
        {
          ledgerPubkey: "LedgerJelly11111111111111111111111111111111",
          clusterPubkey: clusterJellyPubkey,
          marketId: 33_000n,
          clusterId: 2n,
          dEffMicro: 1_000_000_000_000n,
          aggBadDebt10mMicro: 90_000_000_000n, // 9% > 8% -> triggers 0x25:3
          inAnomalyCooldown: false,
          isPreGradMicroSlab: true,
          graduationCheckpointDue: true,
          graduatedAtTsS: 0n,
          gradActiveBondMicro: 500_000_000n,
        },
        // Day-31 bond expiry sync -> 0x0C:2
        {
          ledgerPubkey: "LedgerDay3111111111111111111111111111111111",
          marketId: 33_001n,
          clusterId: 2n,
          dEffMicro: 5_000_000_000_000n,
          aggBadDebt10mMicro: 0n,
          inAnomalyCooldown: false,
          isPreGradMicroSlab: false,
          graduatedAtTsS: nowTsS - GRAD_BOND_LOCK_S - 10n,
          gradActiveBondMicro: 500_000_000n,
        },
      ],
      genesisAuctions: [
        // TEE offline timeout slash -> 0x8D:5
        {
          auctionPubkey: "AucTeeSlash11111111111111111111111111111111",
          auctionId: 1n,
          phase: GenesisPhase.P1Open,
          wMaxSlot: nowSlot - 51n, // slot > wMaxSlot + 50
          challengeEndSlot: 0n,
          p2EndSlot: nowSlot + 500n,
          p2RevealEndSlot: nowSlot + 600n,
          currentP2Epoch: 0,
          p1QuorumMet: false,
          totalClearedUsdcMicro: 0n,
          organicQuorumMicro: 22_000_000_000n,
          allocatedSupplyLots: 0n,
          totalEscrowedUsdcMicro: 10_000_000_000n,
          polUsdcMicro: 0n,
          unrevealedCommittedCount: 5,
        },
        // P1 locked clear -> 0x8D:0 (partial)
        {
          auctionPubkey: "AucP1Clear111111111111111111111111111111111",
          auctionId: 2n,
          phase: GenesisPhase.P1Challenge,
          wMaxSlot: nowSlot - 200n,
          challengeEndSlot: nowSlot - 1n,
          p2EndSlot: nowSlot + 400n,
          p2RevealEndSlot: nowSlot + 500n,
          currentP2Epoch: 0,
          p1QuorumMet: true,
          totalClearedUsdcMicro: 30_000_000_000n,
          organicQuorumMicro: 22_000_000_000n,
          allocatedSupplyLots: 0n,
          totalEscrowedUsdcMicro: 30_000_000_000n,
          polUsdcMicro: 0n,
          unrevealedCommittedCount: 20,
          pendingP1ClearBidSeqs: [0, 1, 2, 3],
        },
        // P2 epoch step -> 0x8D:3
        {
          auctionPubkey: "AucP2Step1111111111111111111111111111111111",
          auctionId: 3n,
          phase: GenesisPhase.P2Cca,
          wMaxSlot: nowSlot - 300n,
          challengeEndSlot: nowSlot - 250n,
          p2EndSlot: nowSlot + 200n, // p2Start = nowSlot - 200; ep 0 close = nowSlot - 180 <= nowSlot
          p2RevealEndSlot: nowSlot + 300n,
          currentP2Epoch: 0,
          p1QuorumMet: true,
          totalClearedUsdcMicro: 25_000_000_000n,
          organicQuorumMicro: 22_000_000_000n,
          allocatedSupplyLots: 100_000n,
          totalEscrowedUsdcMicro: 50_000_000_000n,
          polUsdcMicro: 0n,
          unrevealedCommittedCount: 3,
        },
        // P2 settle -> 0x8D:2
        {
          auctionPubkey: "AucP2Settle11111111111111111111111111111111",
          auctionId: 4n,
          phase: GenesisPhase.P2Cca,
          wMaxSlot: nowSlot - 600n,
          challengeEndSlot: nowSlot - 550n,
          p2EndSlot: nowSlot,
          p2RevealEndSlot: nowSlot + 100n,
          currentP2Epoch: 20,
          p1QuorumMet: true,
          totalClearedUsdcMicro: 50_000_000_000n,
          organicQuorumMicro: 22_000_000_000n,
          allocatedSupplyLots: 100_000n,
          totalEscrowedUsdcMicro: 50_000_000_000n,
          polUsdcMicro: 1_000_000_000n,
          unrevealedCommittedCount: 0,
        },
        // Unmet quorum abort -> 0x8D:0xFF
        {
          auctionPubkey: "AucAbort11111111111111111111111111111111111",
          auctionId: 5n,
          phase: GenesisPhase.P2Cca,
          wMaxSlot: nowSlot - 600n,
          challengeEndSlot: nowSlot - 550n,
          p2EndSlot: nowSlot - 5n,
          p2RevealEndSlot: nowSlot - 1n,
          currentP2Epoch: 20,
          p1QuorumMet: false,
          totalClearedUsdcMicro: 5_000_000_000n,
          organicQuorumMicro: 22_000_000_000n,
          allocatedSupplyLots: 0n,
          totalEscrowedUsdcMicro: 5_000_000_000n,
          polUsdcMicro: 100_000_000n,
          unrevealedCommittedCount: 0,
          abortRefundBidSeqs: [0, 1],
        },
        // Settled unrevealed disposal -> 0x8D:0xFE
        {
          auctionPubkey: "AucDispose111111111111111111111111111111111",
          auctionId: 6n,
          phase: GenesisPhase.Settled,
          wMaxSlot: nowSlot - 800n,
          challengeEndSlot: nowSlot - 750n,
          p2EndSlot: nowSlot - 200n,
          p2RevealEndSlot: nowSlot - 1n,
          currentP2Epoch: 20,
          p1QuorumMet: true,
          totalClearedUsdcMicro: 60_000_000_000n,
          organicQuorumMicro: 22_000_000_000n,
          allocatedSupplyLots: 500_000n,
          totalEscrowedUsdcMicro: 2_000_000_000n,
          polUsdcMicro: 10_000_000_000n,
          unrevealedCommittedCount: 2,
          unrevealedSettledBidSeqs: [7, 8],
        },
        // Aborted POL sweep -> 0x90
        {
          auctionPubkey: "AucPolSweep11111111111111111111111111111111",
          auctionId: 7n,
          phase: GenesisPhase.Aborted,
          wMaxSlot: nowSlot - 900n,
          challengeEndSlot: nowSlot - 850n,
          p2EndSlot: nowSlot - 300n,
          p2RevealEndSlot: nowSlot - 200n,
          currentP2Epoch: 20,
          p1QuorumMet: false,
          totalClearedUsdcMicro: 0n,
          organicQuorumMicro: 22_000_000_000n,
          allocatedSupplyLots: 0n,
          totalEscrowedUsdcMicro: 0n,
          polUsdcMicro: 250_000_000n,
          unrevealedCommittedCount: 0,
        },
      ],
    };

    const plan = planKeeperActions(snapshot, nowTsS, nowSlot, {
      keeperPubkey: keeperOwnerPubkey,
    });

    // Deduplication check: duplicate mBASIS note emitted exactly once
    const mbasisActions = plan.actions.filter((a) => a.kind === "NOTE_MBASIS_FUNDING_CHECK");
    expect(mbasisActions.length).toBe(1);
    expect(mbasisActions[0]!.opcode).toBe(KEEPER_OPCODE_OBSERVE_NOTE);
    expect(mbasisActions[0]!.subOp).toBe(OBSERVE_ACTION_MBASIS_BREAKER);

    // Verify every expected action kind & opcode/subOp pair was emitted
    const byKind = new Map(plan.actions.map((a) => [a.kind, a]));
    expect(byKind.get("NOTE_AUTOCALL_OR_RANGE_OBS")?.subOp).toBe(OBSERVE_ACTION_AUTOCALL);
    expect(byKind.get("NOTE_SHARK_FIN_KO")?.subOp).toBe(OBSERVE_ACTION_SHARK_FIN_KO);
    expect(byKind.get("NOTE_CLN_DCR_OR_VOID")?.subOp).toBe(OBSERVE_ACTION_CLN_DCR);
    expect(byKind.get("NOTE_MATURITY_SETTLE")?.subOp).toBe(OBSERVE_ACTION_MATURITY_SETTLE);

    expect(byKind.get("WATERFALL_ABSORB_BAD_DEBT")?.opcode).toBe(KEEPER_OPCODE_SAFETY_WATERFALL);
    expect(byKind.get("WATERFALL_ABSORB_BAD_DEBT")?.subOp).toBe(WATERFALL_SUBOP_ABSORB_BAD_DEBT);
    expect(byKind.get("WATERFALL_ROUTE_YIELD")?.subOp).toBe(WATERFALL_SUBOP_ROUTE_YIELD);
    expect(byKind.get("WATERFALL_SETTLE_SENIOR_BASIS")?.subOp).toBe(WATERFALL_SUBOP_SETTLE_SENIOR_BASIS);
    const jellyAction = byKind.get("WATERFALL_JELLY_ANOMALY_COOLDOWN");
    expect(jellyAction?.subOp).toBe(WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY);
    expect(jellyAction?.targetPubkey).toBe(clusterJellyPubkey);
    expect(jellyAction?.params.clusterPubkey).toBe(clusterJellyPubkey);
    expect(jellyAction?.params.ledgerPubkey).toBe("LedgerJelly11111111111111111111111111111111");
    expect(jellyAction?.params.stressModeFlag).toBe(1);

    const tbillAction = byKind.get("VAULT_SENIOR_TBILL_SWITCH");
    expect(tbillAction?.opcode).toBe(KEEPER_OPCODE_MANAGE_TRANCHE);
    expect(tbillAction?.subOp).toBe(TRANCHE_SUBOP_UPDATE_GATE_AND_IV);
    expect(tbillAction?.params.ticketId).toBe(2);
    expect(tbillAction?.params.observedBasisAprBps).toBe(310);
    expect(tbillAction?.params.minSharesOrAssetsOut).toBe(310n);
    expect(tbillAction?.params.targetTbillMode).toBe(true);

    const clobSyncAction = byKind.get("VAULT_MLP_CLOB_CASH_SYNC");
    expect(clobSyncAction?.subOp).toBe(TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI);
    expect(clobSyncAction?.dedupeKey).toBe("0x35:4:clob:VaultMlp11111111111111111111111111111111111");
    expect(clobSyncAction?.params.ticketId).toBe(2);
    expect(clobSyncAction?.params.amountOrShares).toBe(4_000_000_000_000n);

    expect(byKind.get("VAULT_EXECUTE_WITHDRAW")?.subOp).toBe(TRANCHE_SUBOP_EXECUTE_WITHDRAW);
    expect(plan.actions.filter((a) => a.kind === "VAULT_PRUNE_STALE_OR_DUST").length).toBe(2);
    expect(byKind.get("VAULT_PRUNE_STALE_OR_DUST")?.subOp).toBe(TRANCHE_SUBOP_PRUNE_STALE_OR_DUST);

    expect(byKind.get("RISK_GRADUATION_CHECKPOINT_SYNC")?.opcode).toBe(
      KEEPER_OPCODE_MANAGE_MICRO_SLAB
    );
    expect(byKind.get("RISK_GRADUATION_CHECKPOINT_SYNC")?.subOp).toBe(MICRO_ACTION_CHECKPOINT);
    expect(byKind.get("RISK_GRADUATION_CHECKPOINT_SYNC")?.dedupeKey).toBe("0x47:3:checkpoint:33000");
    expect(byKind.get("RISK_DAY31_BOND_EXPIRY_SYNC")?.subOp).toBe(RISK_SUBOP_SYNC_GRADUATION);
    expect(byKind.get("RISK_DAY31_BOND_EXPIRY_SYNC")?.params.activeBondMicro).toBe(0n);

    expect(byKind.get("GENESIS_TEE_OFFLINE_SLASH")?.opcode).toBe(KEEPER_OPCODE_GENESIS_CLEAR);
    expect(byKind.get("GENESIS_TEE_OFFLINE_SLASH")?.subOp).toBe(GENESIS_FINALIZE_TEE_OFFLINE_SLASH);
    expect(byKind.get("GENESIS_P1_LOCKED_CLEAR")?.subOp).toBe(GENESIS_FINALIZE_PARTIAL);
    expect(byKind.get("GENESIS_P2_EPOCH_STEP")?.subOp).toBe(GENESIS_FINALIZE_STEP_P2_EPOCH);
    expect(byKind.get("GENESIS_P2_SETTLE")?.subOp).toBe(GENESIS_FINALIZE_P2_TO_SETTLED);
    expect(byKind.get("GENESIS_ABORT_UNMET_QUORUM")?.subOp).toBe(GENESIS_FINALIZE_ABORT_UNMET);
    expect(byKind.get("GENESIS_DISPOSE_UNREVEALED")?.subOp).toBe(GENESIS_FINALIZE_DISPOSE_UNREVEALED);
    expect(byKind.get("GENESIS_SWEEP_ABORTED_POL")?.opcode).toBe(KEEPER_OPCODE_GENESIS_CLAIM_BOND);

    // Strictly monotonic priority ordering (lowest priority number = most urgent first)
    for (let i = 1; i < plan.actions.length; i += 1) {
      const prev = plan.actions[i - 1]!;
      const curr = plan.actions[i]!;
      expect(curr.priority).toBeGreaterThanOrEqual(prev.priority);
      if (curr.priority === prev.priority) {
        expect(curr.dedupeKey > prev.dedupeKey).toBe(true);
      }
    }

    // P1 locked clear with all bids in batch finalizes P1 -> P2 (`subOp = 1`)
    const p1FinalPlan = planKeeperActions(
      {
        genesisAuctions: [
          {
            auctionPubkey: "AucP1Final111111111111111111111111111111111",
            auctionId: 99n,
            phase: GenesisPhase.P1Challenge,
            wMaxSlot: nowSlot - 200n,
            challengeEndSlot: nowSlot - 1n,
            p2EndSlot: nowSlot + 400n,
            p2RevealEndSlot: nowSlot + 500n,
            currentP2Epoch: 0,
            p1QuorumMet: true,
            totalClearedUsdcMicro: 30_000_000_000n,
            organicQuorumMicro: 22_000_000_000n,
            allocatedSupplyLots: 0n,
            totalEscrowedUsdcMicro: 30_000_000_000n,
            polUsdcMicro: 0n,
            unrevealedCommittedCount: 2,
            pendingP1ClearBidSeqs: [0, 1],
          },
        ],
      },
      nowTsS,
      nowSlot
    );
    expect(p1FinalPlan.actions[0]!.subOp).toBe(GENESIS_FINALIZE_P1_TO_P2);
  });

  test("no-op idempotency when state is up-to-date & KeeperCrankScheduler cooldown filtering", () => {
    const nowTsS = 1_750_000_000n;
    const nowSlot = 50_000n;

    const upToDateSnapshot: KeeperWorldSnapshot = {
      notes: [
        {
          seriesPubkey: "NoteMbasisFresh1111111111111111111111111111",
          seriesId: 1n,
          templateKind: StructuredTemplateKind.MbasisSol,
          status: SERIES_STATUS_ACTIVE,
          seriesType: 1,
          nextObsTsS: 0n,
          expiryTsS: 0n,
          lastFundingCheckTsS: nowTsS - MBASIS_FUNDING_CHECK_INTERVAL_S + 600n,
          circuitBreakerTripped: false,
          barrierKiMicro: 0n,
        },
        {
          seriesPubkey: "NoteAutocallFuture1111111111111111111111111",
          seriesId: 2n,
          templateKind: StructuredTemplateKind.SolAutocallable,
          status: SERIES_STATUS_ACTIVE,
          seriesType: 0,
          nextObsTsS: nowTsS + 3_600n,
          expiryTsS: nowTsS + 86_400n,
          lastFundingCheckTsS: 0n,
          circuitBreakerTripped: false,
          barrierKiMicro: 120_000_000n,
        },
      ],
      vaults: [
        {
          vaultPubkey: "VaultSeniorOk111111111111111111111111111111",
          trancheKind: TrancheKind.MusdSenior,
          shareEpoch: 1n,
          instantCancelableClobCashMicro: 0n,
          seniorLoanToMlpMicro: 2_000_000_000_000n,
          solBasisEma72hBps: 650, // >= 420 bps & already not in T-bill mode
          inTbillFloorMode: false,
          pendingSeniorBasisPnlMicro: 0n,
        },
        {
          vaultPubkey: "VaultMlpOk111111111111111111111111111111111",
          trancheKind: TrancheKind.MLp,
          shareEpoch: 1n,
          instantCancelableClobCashMicro: 5_000_000_000_000n,
          liveCancelableClobCashMicro: 5_050_000_000_000n, // 1% diff <= 2% tol
          seniorLoanToMlpMicro: 2_000_000_000_000n,
          pendingBadDebtMicro: 0n,
          accruedYieldMicro: 10_000_000n, // < $100 threshold
        },
      ],
      withdrawTickets: [
        {
          ticketPubkey: "TicketNotMature1111111111111111111111111111",
          vaultPubkey: "VaultSeniorOk111111111111111111111111111111",
          trancheKind: TrancheKind.MusdSenior,
          ticketId: 1n,
          shares: 10_000_000_000n,
          earliestSettleTsS: nowTsS + 3_600n,
          shareEpochAtReq: 1n,
          status: TICKET_STATUS_QUEUED,
        },
      ],
      riskLedgers: [
        {
          ledgerPubkey: "LedgerHealthy111111111111111111111111111111",
          marketId: 1n,
          clusterId: 0n,
          dEffMicro: 10_000_000_000_000n,
          aggBadDebt10mMicro: 100_000_000_000n, // 1% <= 8%
          inAnomalyCooldown: false,
          isPreGradMicroSlab: false,
          graduatedAtTsS: nowTsS - 86_400n,
          gradActiveBondMicro: 500_000_000n,
        },
      ],
      genesisAuctions: [
        {
          auctionPubkey: "AucActive1111111111111111111111111111111111",
          auctionId: 10n,
          phase: GenesisPhase.P1Open,
          wMaxSlot: nowSlot + 100n,
          challengeEndSlot: 0n,
          p2EndSlot: nowSlot + 600n,
          p2RevealEndSlot: nowSlot + 700n,
          currentP2Epoch: 0,
          p1QuorumMet: false,
          totalClearedUsdcMicro: 0n,
          organicQuorumMicro: 22_000_000_000n,
          allocatedSupplyLots: 0n,
          totalEscrowedUsdcMicro: 10_000_000_000n,
          polUsdcMicro: 0n,
          unrevealedCommittedCount: 3,
        },
      ],
    };

    const noopPlan = planKeeperActions(upToDateSnapshot, nowTsS, nowSlot);
    expect(noopPlan.actions.length).toBe(0);

    // Stateful scheduler cooldown deduplication across ticks
    const scheduler = new KeeperCrankScheduler({}, 10_000);
    const dueSnap: KeeperWorldSnapshot = {
      notes: [
        {
          seriesPubkey: "NoteDue111111111111111111111111111111111111",
          seriesId: 1n,
          templateKind: StructuredTemplateKind.MbasisSol,
          status: SERIES_STATUS_ACTIVE,
          seriesType: 1,
          nextObsTsS: 0n,
          expiryTsS: 0n,
          lastFundingCheckTsS: nowTsS - MBASIS_FUNDING_CHECK_INTERVAL_S,
          circuitBreakerTripped: false,
          barrierKiMicro: 0n,
        },
      ],
    };
    const p1 = scheduler.planDueActions(dueSnap, nowTsS, nowSlot, 1_000);
    expect(p1.actions.length).toBe(1);
    scheduler.markDispatched(p1.actions[0]!.dedupeKey, 1_000);

    // Within 10s cooldown -> suppressed
    const p2 = scheduler.planDueActions(dueSnap, nowTsS, nowSlot, 5_000);
    expect(p2.actions.length).toBe(0);

    // After 10s cooldown -> eligible again
    const p3 = scheduler.planDueActions(dueSnap, nowTsS, nowSlot, 12_000);
    expect(p3.actions.length).toBe(1);
  });

  test("MeridianMmBot exposes optional MlpAsQuoter, RfqMakerQuoter, and KeeperCrankScheduler hooks cleanly", async () => {
    const bot = new MeridianMmBot({ mode: "standalone", silent: true });
    expect(bot.getMlpAsQuoter()).toBeInstanceOf(MlpAsQuoter);
    expect(bot.getRfqQuoter()).toBeInstanceOf(RfqMakerQuoter);
    expect(bot.getKeeperScheduler()).toBeInstanceOf(KeeperCrankScheduler);
    expect(bot.getRfqQuoter().getMakerPubkey()).toBeInstanceOf(PublicKey);

    const tick = await bot.tickOnce();
    expect(tick.mode).toBe("standalone");
    expect(tick.marketsProcessed).toBeGreaterThanOrEqual(4);
    await bot.stop();
  });
});

describe("Stage 3B Round-1 Audit Regressions & Stage 3A SDK Parity", () => {
  const makerKp = deterministicKeypair(0x55);
  const seriesPk = deterministicKeypair(0x66).publicKey;
  const takerPk = deterministicKeypair(0x77).publicKey;

  test("[P1-3] Shark-Fin Up-and-Out Call reflection image sign: C_uo(S -> H-) -> 0 and C_uo(150,150,180) ~= $0.52 < vanilla", () => {
    const common = {
      strikeUsd: 150,
      barrierUsd: 180,
      tauYears: 60 / 365,
      sigma: 0.8,
      r: 0.042,
      q: 0,
      obsDtYears: 0,
    };
    const uo = priceBarrierUpOutCall({ ...common, spotUsd: 150 });
    const vanilla = priceBlackScholesVanilla({
      spotUsd: 150,
      strikeUsd: 150,
      tauYears: common.tauYears,
      sigma: common.sigma,
      r: common.r,
      q: common.q,
      isPut: false,
    });
    expect(uo.price).toBeGreaterThan(0.45);
    expect(uo.price).toBeLessThan(0.6);
    expect(uo.price).toBeLessThan(vanilla.price);

    // Continuity at upper barrier: S -> H- drives C_uo -> 0 monotonically
    const near1 = priceBarrierUpOutCall({ ...common, spotUsd: 179.5 }).price;
    const near2 = priceBarrierUpOutCall({ ...common, spotUsd: 179.95 }).price;
    const near3 = priceBarrierUpOutCall({ ...common, spotUsd: 179.999 }).price;
    const atBarrier = priceBarrierUpOutCall({ ...common, spotUsd: 180 }).price;
    expect(near1).toBeGreaterThanOrEqual(0);
    expect(near2).toBeLessThan(near1);
    expect(near3).toBeLessThan(near2);
    expect(near3).toBeLessThan(0.01);
    expect(atBarrier).toBe(0);
  });

  test("[P2-1] RFQ validation & wire hardening: customLegs+spotUsd, SVI/inventory/tenor, 64-bit bounds, & nonce rules", () => {
    const quoter = new RfqMakerQuoter(makerKp);
    const baseReq = {
      seriesPubkey: seriesPk,
      takerPubkey: takerPk,
      side: 0 as const,
      templateKind: StructuredTemplateKind.SolCoveredCall,
      sharesE6: 10_000_000_000n,
      spotUsd: 150,
      tenorDays: 30,
      nowTsS: 1_750_000_000n,
      nonce: 1n,
    };

    // customLegs with invalid spotUsd must throw BEFORE returning custom legs
    const validCustomLeg = {
      legKind: RfqLegKind.Option,
      qtyPerShare: 1 / 150,
      strikeUsd: 160,
      tauYears: 30 / 365,
      isPut: false,
    };
    for (const badSpot of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        buildRfqTemplateLegs({ ...baseReq, spotUsd: badSpot, customLegs: [validCustomLeg] })
      ).toThrow(RangeError);
    }

    // Invalid custom leg fields rejected
    expect(() =>
      buildRfqTemplateLegs({
        ...baseReq,
        customLegs: [{ ...validCustomLeg, strikeUsd: 0 }],
      })
    ).toThrow(RangeError);
    expect(() =>
      buildRfqTemplateLegs({
        ...baseReq,
        customLegs: [{ ...validCustomLeg, qtyPerShare: Number.NaN }],
      })
    ).toThrow(RangeError);
    expect(() =>
      buildRfqTemplateLegs({
        ...baseReq,
        customLegs: [{ ...validCustomLeg, barrierUsd: -5 }],
      })
    ).toThrow(RangeError);

    // Invalid SVI, inventory, tenorDays, and navPerShareMicro rejected before BigInt conversion
    expect(() => priceStructuredRfq({ ...baseReq, svi: { rho: 1.0 } })).toThrow(RangeError);
    expect(() => priceStructuredRfq({ ...baseReq, svi: { sigma: 0 } })).toThrow(RangeError);
    expect(() => priceStructuredRfq({ ...baseReq, svi: { a: Number.NaN } })).toThrow(RangeError);
    expect(() => priceStructuredRfq({ ...baseReq, tenorDays: 0 })).toThrow(RangeError);
    expect(() =>
      priceStructuredRfq({ ...baseReq, makerInventoryDeltaUsd: Number.POSITIVE_INFINITY })
    ).toThrow(RangeError);
    expect(() => priceStructuredRfq({ ...baseReq, navPerShareMicro: 0n })).toThrow(RangeError);

    // encodeRfqQuoteMessage184 throws RangeError on > u64::MAX or out-of-range i64 (no silent wrap!)
    const validWire = {
      seriesPubkey: seriesPk,
      makerPubkey: makerKp.publicKey,
      side: 0 as const,
      shares: 1_000_000n,
      quoteSpreadMicro: 10_000n,
      expiryTsS: 1_750_000_060n,
      nonce: 1n,
    };
    expect(() => encodeRfqQuoteMessage184({ ...validWire, shares: RFQ_U64_MAX + 1n })).toThrow(
      RangeError
    );
    expect(() =>
      encodeRfqQuoteMessage184({ ...validWire, quoteSpreadMicro: RFQ_U64_MAX + 1n })
    ).toThrow(RangeError);
    expect(() => encodeRfqQuoteMessage184({ ...validWire, nonce: RFQ_U64_MAX + 1n })).toThrow(
      RangeError
    );
    expect(() => encodeRfqQuoteMessage184({ ...validWire, nonce: -1n })).toThrow(RangeError);
    expect(() => encodeRfqQuoteMessage184({ ...validWire, expiryTsS: RFQ_I64_MAX + 1n })).toThrow(
      RangeError
    );
    expect(() => encodeRfqQuoteMessage184({ ...validWire, expiryTsS: RFQ_I64_MIN - 1n })).toThrow(
      RangeError
    );

    // quoteAndSign rejects nonce === 0n, u64::MAX, and > minReplayNonce + 1_000_000n
    expect(() => quoter.quoteAndSign({ ...baseReq, nonce: 0n })).toThrow(RangeError);
    expect(() => quoter.quoteAndSign({ ...baseReq, nonce: RFQ_U64_MAX })).toThrow(RangeError);
    expect(() =>
      quoter.quoteAndSign({ ...baseReq, minReplayNonce: 10n, nonce: 10n + RFQ_MAX_NONCE_JUMP + 1n })
    ).toThrow(RangeError);

    // verifySignedRfqQuoteLocally accepts valid nonce and rejects 0n, u64::MAX, and > minReplayNonce + 1_000_000n
    const okSigned = quoter.quoteAndSign({ ...baseReq, minReplayNonce: 5n, nonce: 10n });
    const okVerify = verifySignedRfqQuoteLocally({
      messageBytes: okSigned.messageBytes,
      signature: okSigned.signature,
      expectedProgramId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      expectedSeriesPubkey: seriesPk,
      expectedTakerPubkey: takerPk,
      expectedSide: 0,
      requestedSharesE6: baseReq.sharesE6,
      nowTsS: baseReq.nowTsS,
      minReplayNonce: 5n,
    });
    expect(okVerify.ok).toBe(true);

    // Construct validly Ed25519-signed quotes with bad nonces (0n, u64::MAX, jump > 1_000_000n)
    // and assert the nonce guard specifically rejects each one
    for (const badNonce of [0n, RFQ_U64_MAX, 5n + RFQ_MAX_NONCE_JUMP + 1n]) {
      const badMsg = encodeRfqQuoteMessage184({
        seriesPubkey: seriesPk,
        makerPubkey: makerKp.publicKey,
        takerPubkey: takerPk,
        side: 0,
        shares: baseReq.sharesE6,
        quoteSpreadMicro: okSigned.pricing.quoteSpreadMicro,
        expiryTsS: baseReq.nowTsS + 30n,
        nonce: badNonce,
      });
      const { signature: validBadNonceSig } = signEd25519(badMsg, makerKp.secretKey);
      const res = verifySignedRfqQuoteLocally({
        messageBytes: badMsg,
        signature: validBadNonceSig,
        expectedProgramId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
        expectedSeriesPubkey: seriesPk,
        expectedTakerPubkey: takerPk,
        expectedSide: 0,
        requestedSharesE6: baseReq.sharesE6,
        nowTsS: baseReq.nowTsS,
        minReplayNonce: 5n,
      });
      expect(res.ok).toBe(false);
      expect(res.reason?.toLowerCase()).toContain("nonce");
    }
  });

  test("[P1-5] AS Quoter scale invariance on BONK ($0.00002), SOL ($150), BTC ($95k), PostOnly, sanitization, deltaCapBreached & aligned hedge allocation", () => {
    const tvl = 10_000_000; // 2% cap = $200,000
    const invUsd = 100_000; // 50% of per-market cap on every asset

    const bonk = computeAvellanedaStoikovQuote({
      marketId: 11,
      symbol: "BONK-PERP",
      midPriceUsd: 0.00002,
      inventoryUnits: invUsd / 0.00002,
      annualVol: 0.8,
      tauYears: 1 / 365,
      tickSizeUsd: 1e-8,
      mlpTvlUsd: tvl,
      baseQuoteNotionalUsd: 25_000,
    });
    const sol = computeAvellanedaStoikovQuote({
      marketId: 1,
      symbol: "SOL-PERP",
      midPriceUsd: 150,
      inventoryUnits: invUsd / 150,
      annualVol: 0.8,
      tauYears: 1 / 365,
      tickSizeUsd: 0.01,
      mlpTvlUsd: tvl,
      baseQuoteNotionalUsd: 25_000,
    });
    const btc = computeAvellanedaStoikovQuote({
      marketId: 2,
      symbol: "BTC-PERP",
      midPriceUsd: 95_000,
      inventoryUnits: invUsd / 95_000,
      annualVol: 0.8,
      tauYears: 1 / 365,
      tickSizeUsd: 1.0,
      mlpTvlUsd: tvl,
      baseQuoteNotionalUsd: 25_000,
    });

    // Exact relative scale-invariance across 10 orders of magnitude in price
    expect(bonk.effectiveHalfSpreadUsd / bonk.midPriceUsd).toBeCloseTo(
      sol.effectiveHalfSpreadUsd / sol.midPriceUsd,
      10
    );
    expect(btc.effectiveHalfSpreadUsd / btc.midPriceUsd).toBeCloseTo(
      sol.effectiveHalfSpreadUsd / sol.midPriceUsd,
      10
    );
    expect((bonk.midPriceUsd - bonk.rawReservationPriceUsd) / bonk.midPriceUsd).toBeCloseTo(
      (btc.midPriceUsd - btc.rawReservationPriceUsd) / btc.midPriceUsd,
      10
    );

    // Strictly PostOnly: tick <= bid < mid < ask on every asset even under extreme 95% skew
    for (const q of [bonk, sol, btc]) {
      expect(q.bidPriceUsd).not.toBeNull();
      expect(q.askPriceUsd).not.toBeNull();
      expect(q.bidPriceUsd!).toBeLessThan(q.midPriceUsd);
      expect(q.askPriceUsd!).toBeGreaterThan(q.midPriceUsd);
      expect(q.bidPriceUsd!).toBeLessThan(q.askPriceUsd!);
    }
    const extremeShortSkew = computeAvellanedaStoikovQuote({
      marketId: 1,
      symbol: "SOL-PERP",
      midPriceUsd: 150,
      inventoryUnits: -1_300, // -$195k (97.5% of $200k cap -> strong upward reservation shift)
      annualVol: 1.2,
      tauYears: 1 / 365,
      tickSizeUsd: 0.01,
      mlpTvlUsd: tvl,
      baseQuoteNotionalUsd: 25_000,
      bestBidUsd: 149.98,
      bestAskUsd: 150.02,
    });
    expect(extremeShortSkew.bidPriceUsd!).toBeLessThanOrEqual(149.98);
    expect(extremeShortSkew.bidPriceUsd!).toBeLessThan(150.02);
    expect(extremeShortSkew.askPriceUsd!).toBeGreaterThanOrEqual(150.02);

    // NaN / Infinity overrides sanitized safely to finite config defaults
    const sanitized = computeAvellanedaStoikovQuote({
      marketId: 1,
      symbol: "SOL-PERP",
      midPriceUsd: 150,
      inventoryUnits: 10,
      annualVol: 0.8,
      tauYears: 1 / 365,
      tickSizeUsd: 0.01,
      mlpTvlUsd: tvl,
      baseQuoteNotionalUsd: Number.NaN,
      gammaOverride: Number.NaN,
      orderArrivalKOverride: Number.POSITIVE_INFINITY,
    });
    expect(Number.isFinite(sanitized.rawReservationPriceUsd)).toBe(true);
    expect(Number.isFinite(sanitized.effectiveHalfSpreadUsd)).toBe(true);
    expect(Number.isFinite(sanitized.bidPriceUsd!)).toBe(true);
    expect(Number.isFinite(sanitized.askPriceUsd!)).toBe(true);
    expect(sanitized.bidNotionalUsd).toBe(0);
    expect(sanitized.askNotionalUsd).toBe(0);

    // deltaCapBreached suppresses delta-increasing quotes in quotePortfolio (even when SPAN is healthy)
    const quoter = new MlpAsQuoter();
    const longDeltaSnap = quoter.quotePortfolio({
      markets: [
        {
          marketId: 1,
          symbol: "SOL-PERP",
          midPriceUsd: 150,
          inventoryUnits: 0,
          annualVol: 0.75,
          tauYears: 1 / 365,
          tickSizeUsd: 0.01,
          mlpTvlUsd: tvl,
          baseQuoteNotionalUsd: 25_000,
        },
      ],
      risk: {
        mlpTvlUsd: tvl,
        spanInitMarginUsedUsd: 2_000_000, // 20% SPAN (not breached)
        exposures: [
          { marketId: 1, symbol: "SOL-PERP", netDeltaUsd: 600_000, hedgeMarkPriceUsd: 150, hedgePerpMarketId: 1 },
        ],
        opAmmProducts: [],
      },
      covenant: {
        seniorTvlMicro: 50_000_000_000_000n,
        seniorCreditLineMicro: 1_000_000_000_000n,
        restingOrders: [
          { marketId: 1, orderId: 1n, lockedCashMicro: 5_000_000_000_000n, isActive: true, isCancelableIn1Slot: true },
        ],
      },
    });
    expect(longDeltaSnap.riskReport.deltaCapBreached).toBe(true);
    expect(longDeltaSnap.riskReport.spanCapBreached).toBe(false);
    expect(longDeltaSnap.quotes[0]!.bidSuppressed).toBe(true);
    expect(longDeltaSnap.quotes[0]!.bidPriceUsd).toBeNull();
    expect(longDeltaSnap.quotes[0]!.askSuppressed).toBe(false);

    // Proportional hedge allocation strictly excludes opposite-sign markets:
    // SOL +$600k, ETH +$600k, BTC -$200k => net +$1,000k (> $500k cap) => SELL $500k SOL, SELL $500k ETH, NEVER short BTC!
    const multiHedge = evaluatePortfolioRiskAndHedges({
      mlpTvlUsd: tvl,
      spanInitMarginUsedUsd: 2_000_000,
      exposures: [
        { marketId: 1, symbol: "SOL-PERP", netDeltaUsd: 600_000, hedgeMarkPriceUsd: 150, hedgePerpMarketId: 1 },
        { marketId: 2, symbol: "ETH-PERP", netDeltaUsd: 600_000, hedgeMarkPriceUsd: 3_000, hedgePerpMarketId: 2 },
        { marketId: 3, symbol: "BTC-PERP", netDeltaUsd: -200_000, hedgeMarkPriceUsd: 95_000, hedgePerpMarketId: 3 },
      ],
      opAmmProducts: [],
    });
    expect(multiHedge.portfolioNetDeltaUsd).toBe(1_000_000);
    expect(multiHedge.hedgeOrders.length).toBe(2);
    expect(multiHedge.hedgeOrders.find((h) => h.symbol === "BTC-PERP")).toBeUndefined();
    const solHedge = multiHedge.hedgeOrders.find((h) => h.symbol === "SOL-PERP");
    const ethHedge = multiHedge.hedgeOrders.find((h) => h.symbol === "ETH-PERP");
    expect(solHedge?.side).toBe("SELL");
    expect(ethHedge?.side).toBe("SELL");
    expect(solHedge?.hedgeNotionalUsd).toBeCloseTo(500_000, 6);
    expect(ethHedge?.hedgeNotionalUsd).toBeCloseTo(500_000, 6);
    expect(Math.abs(multiHedge.postHedgeNetDeltaUsd)).toBeLessThan(1e-4);
  });

  test("[P1-2][P1-4][P2-2] Keeper owner-gated 0x35:2, negative Senior EMA two's-complement, & Fair-Genesis P2 settle before 0x8D:0xFF", () => {
    const nowTsS = 1_750_000_000n;
    const nowSlot = 60_000n;

    // 1. Third-party keeper (no keeperPubkey or non-matching keeperPubkey) MUST NOT emit 0x35:2,
    //    but MUST still emit permissionless 0x35:3 dust/stale pruning!
    const ticketSnap: KeeperWorldSnapshot = {
      withdrawTickets: [
        {
          ticketPubkey: "TicketUserOwned1111111111111111111111111111",
          vaultPubkey: "VaultSenior11111111111111111111111111111111",
          ownerPubkey: "UserOwner1111111111111111111111111111111111",
          trancheKind: TrancheKind.MusdSenior,
          ticketId: 1n,
          shares: 5_000_000_000n,
          earliestSettleTsS: nowTsS - 10n,
          shareEpochAtReq: 1n,
          status: TICKET_STATUS_QUEUED,
        },
        {
          ticketPubkey: "TicketDustPerm11111111111111111111111111111",
          vaultPubkey: "VaultSenior11111111111111111111111111111111",
          ownerPubkey: "UserOwner1111111111111111111111111111111111",
          trancheKind: TrancheKind.MusdSenior,
          ticketId: 2n,
          shares: DUST_SWEEP_SHARES,
          earliestSettleTsS: nowTsS - 10n,
          shareEpochAtReq: 1n,
          status: TICKET_STATUS_QUEUED,
        },
      ],
    };
    const anonPlan = planKeeperActions(ticketSnap, nowTsS, nowSlot);
    expect(anonPlan.actions.some((a) => a.kind === "VAULT_EXECUTE_WITHDRAW")).toBe(false);
    expect(anonPlan.actions.some((a) => a.kind === "VAULT_PRUNE_STALE_OR_DUST")).toBe(true);

    const otherKeeperPlan = planKeeperActions(ticketSnap, nowTsS, nowSlot, {
      keeperPubkey: "DifferentKeeper1111111111111111111111111111",
    });
    expect(otherKeeperPlan.actions.some((a) => a.kind === "VAULT_EXECUTE_WITHDRAW")).toBe(false);

    const ownerPlan = planKeeperActions(ticketSnap, nowTsS, nowSlot, {
      keeperPubkey: "UserOwner1111111111111111111111111111111111",
    });
    expect(ownerPlan.actions.some((a) => a.kind === "VAULT_EXECUTE_WITHDRAW")).toBe(true);

    // 2. Negative Senior 72h basis EMA encodes unsigned two's-complement u64 for stage2_handlers.rs:2650
    const negEmaPlan = planKeeperActions(
      {
        vaults: [
          {
            vaultPubkey: "VaultSeniorNeg11111111111111111111111111111",
            trancheKind: TrancheKind.MusdSenior,
            shareEpoch: 1n,
            instantCancelableClobCashMicro: 0n,
            seniorLoanToMlpMicro: 0n,
            solBasisEma72hBps: -250,
            inTbillFloorMode: false,
          },
        ],
      },
      nowTsS,
      nowSlot
    );
    const tbill = negEmaPlan.actions.find((a) => a.kind === "VAULT_SENIOR_TBILL_SWITCH");
    expect(tbill?.params.ticketId).toBe(2);
    expect(tbill?.params.observedBasisAprBps).toBe(-250);
    expect(tbill?.params.minSharesOrAssetsOut).toBe(BigInt.asUintN(64, -250n));

    // 3. Fair-Genesis P2 deadlock prevention: when p2RevealedPendingSettle > 0, emit 0x8D:0 BEFORE 0x8D:0xFF!
    const teeFallbackAuc = {
      auctionPubkey: "AucTeeFallbackDeadlock111111111111111111111",
      auctionId: 77n,
      phase: GenesisPhase.TeeFallbackReveal,
      wMaxSlot: nowSlot - 600n,
      challengeEndSlot: nowSlot - 550n,
      p2EndSlot: nowSlot - 20n,
      p2RevealEndSlot: nowSlot - 1n,
      currentP2Epoch: 20,
      p1QuorumMet: false,
      totalClearedUsdcMicro: 0n, // Below quorum BEFORE P2 bids are settled!
      organicQuorumMicro: 22_000_000_000n,
      allocatedSupplyLots: 0n,
      totalEscrowedUsdcMicro: 40_000_000_000n,
      polUsdcMicro: 0n,
      unrevealedCommittedCount: 0,
      p2RevealedPendingSettle: 3,
      pendingP2SettleBidSeqs: [10, 11, 12],
      abortRefundBidSeqs: [10, 11, 12],
    };
    const settleFirstPlan = planKeeperActions(
      { genesisAuctions: [teeFallbackAuc] },
      nowTsS,
      nowSlot
    );
    expect(settleFirstPlan.actions.length).toBe(1);
    expect(settleFirstPlan.actions[0]!.kind).toBe("GENESIS_FINALIZE_LOCK_P2_AND_SETTLE_BATCH");
    expect(settleFirstPlan.actions[0]!.subOp).toBe(GENESIS_FINALIZE_PARTIAL);
    expect(settleFirstPlan.actions[0]!.params.batchBidSeqs).toEqual([10, 11, 12]);

    // Once p2RevealedPendingSettle drops to 0 and quorum is still unmet, 0x8D:0xFF is emitted
    const afterSettlePlan = planKeeperActions(
      { genesisAuctions: [{ ...teeFallbackAuc, p2RevealedPendingSettle: 0 }] },
      nowTsS,
      nowSlot
    );
    expect(afterSettlePlan.actions.length).toBe(1);
    expect(afterSettlePlan.actions[0]!.kind).toBe("GENESIS_ABORT_UNMET_QUORUM");
    expect(afterSettlePlan.actions[0]!.subOp).toBe(GENESIS_FINALIZE_ABORT_UNMET);
  });

  test("[P2-4] Stage 3A SDK parity: TRANCHE_SUBOP_ROTATE_EPOCH_MINT, TRANCHE_FLAG_SENIOR_TBILL_MODE, epoch PDAs & decodeTrancheVaultState", () => {
    expect(TRANCHE_SUBOP_ROTATE_EPOCH_MINT).toBe(6);
    expect(TRANCHE_FLAG_SENIOR_TBILL_MODE).toBe(1);

    // Epoch 0 (2-seed) vs Epoch 1 (3-seed) tranche receipt mint & queue escrow PDAs
    const mintEp0 = deriveTrancheReceiptMintPda(TrancheKind.MLp, PROGRAM_ID, 0n);
    const mintEp0Default = deriveTrancheReceiptMintPda(TrancheKind.MLp, PROGRAM_ID);
    const mintEp1 = deriveTrancheReceiptMintPda(TrancheKind.MLp, PROGRAM_ID, 1n);
    const [expectedMintEp1] = PublicKey.findProgramAddressSync(
      [SEED_TRANCHE_RECEIPT_MINT, Uint8Array.of(TrancheKind.MLp), u64LeBytes(1n)],
      PROGRAM_ID
    );
    expect(mintEp0.address.equals(mintEp0Default.address)).toBe(true);
    expect(mintEp1.address.equals(expectedMintEp1)).toBe(true);
    expect(mintEp1.address.equals(mintEp0.address)).toBe(false);

    const escEp0 = deriveTrancheQueueEscrowPda(TrancheKind.MusdSenior, PROGRAM_ID, 0n);
    const escEp1 = deriveTrancheQueueEscrowPda(TrancheKind.MusdSenior, PROGRAM_ID, 1n);
    const [expectedEscEp1] = PublicKey.findProgramAddressSync(
      [SEED_TRANCHE_QUEUE_ESCROW, Uint8Array.of(TrancheKind.MusdSenior), u64LeBytes(1n)],
      PROGRAM_ID
    );
    expect(escEp1.address.equals(expectedEscEp1)).toBe(true);
    expect(escEp1.address.equals(escEp0.address)).toBe(false);

    // decodeTrancheVaultState exact byte offsets: flags@179, queueEscrowAta@400..432, activeMintEpoch@432,
    // seniorBasisEmaLastTsS@440, seniorBasisEmaAprBps@448
    const buf = new Uint8Array(TRANCHE_VAULT_SIZE);
    const view = new DataView(buf.buffer);
    view.setBigUint64(0, DISC_TRANCHE_VAULT, true);
    view.setUint8(172, TrancheKind.MusdSenior);
    view.setUint8(179, TRANCHE_FLAG_SENIOR_TBILL_MODE);
    buf.set(escEp1.address.toBytes(), 400);
    view.setBigUint64(432, 3n, true);
    view.setBigInt64(440, 1_750_000_123n, true);
    view.setInt32(448, -185, true);

    const decoded = decodeTrancheVaultState(buf);
    expect(decoded.flags).toBe(TRANCHE_FLAG_SENIOR_TBILL_MODE);
    expect(decoded.isSeniorTbillMode).toBe(true);
    expect(decoded.queueEscrowAta).toBe(escEp1.address.toBase58());
    expect(decoded.activeMintEpoch).toBe(3n);
    expect(decoded.seniorBasisEmaLastTsS).toBe(1_750_000_123n);
    expect(decoded.seniorBasisEmaAprBps).toBe(-185);
  });
});

describe("Stage 3B Round-2 Adversarial Audit Regressions", () => {
  const makerKp = deterministicKeypair(0x88);
  const seriesPk = deterministicKeypair(0x99).publicKey;
  const takerPk = deterministicKeypair(0xaa).publicKey;

  test("[R2 P1-1 & P2-3] SharkFin survivalWeight=1.0 default, degenerate KO barrier<=strike -> $0, barrier validation, & fractional defaultQuoteTtlSec", () => {
    const baseReq = {
      seriesPubkey: seriesPk,
      takerPubkey: takerPk,
      side: 0 as const,
      templateKind: StructuredTemplateKind.SharkFin,
      sharesE6: 100_000_000_000n,
      spotUsd: 150,
      strikeUsd: 150,
      barrierUsd: 185,
      tenorDays: 60,
      nowTsS: 1_750_000_000n,
      nonce: 1n,
    };

    // 1. SharkFin default survivalWeight is 1.0 (matching Rust DEFAULT_SURVIVAL_WEIGHT_BPS = 10_000), NOT 0.65
    const sfLegsDefault = buildRfqTemplateLegs(baseReq);
    const sfOptionLeg = sfLegsDefault.find((l) => l.legKind === RfqLegKind.Option);
    expect(sfOptionLeg).toBeDefined();
    expect(sfOptionLeg!.isKnockOutCall).toBe(true);
    expect(sfOptionLeg!.survivalWeight).toBe(1.0);

    // Explicit survivalWeight override still clamps into [0.1, 1.0]
    const sfLegsOverride = buildRfqTemplateLegs({ ...baseReq, survivalWeight: 0.72 });
    expect(sfLegsOverride.find((l) => l.legKind === RfqLegKind.Option)!.survivalWeight).toBe(0.72);
    const sfLegsClamped = buildRfqTemplateLegs({ ...baseReq, survivalWeight: 2.5 });
    expect(sfLegsClamped.find((l) => l.legKind === RfqLegKind.Option)!.survivalWeight).toBe(1.0);

    // 2. Degenerate custom isKnockOutCall with barrierUsd <= strikeUsd prices at exact $0 (NEVER vanilla Black-Scholes!)
    for (const barrierUsd of [140, 150]) {
      const degenerateKo = priceStructuredRfq({
        ...baseReq,
        customLegs: [
          {
            legKind: RfqLegKind.Option,
            qtyPerShare: 1 / 150,
            strikeUsd: 150,
            barrierUsd,
            tauYears: 60 / 365,
            isPut: false,
            isKnockOutCall: true,
          },
        ],
      });
      expect(degenerateKo.fairValueUsd).toBe(0);
      expect(degenerateKo.netDeltaUsd).toBe(0);
      expect(degenerateKo.netGammaUsd).toBe(0);
      expect(degenerateKo.netVegaUsd).toBe(0);
    }

    // 3. validateCustomLeg rejects missing barrierUsd on barrier legs and conflicting barrier flags
    expect(() =>
      buildRfqTemplateLegs({
        ...baseReq,
        customLegs: [
          {
            legKind: RfqLegKind.Option,
            qtyPerShare: 1 / 150,
            strikeUsd: 150,
            tauYears: 30 / 365,
            isPut: false,
            isKnockOutCall: true,
          },
        ],
      })
    ).toThrow(RangeError);
    expect(() =>
      buildRfqTemplateLegs({
        ...baseReq,
        customLegs: [
          {
            legKind: RfqLegKind.Option,
            qtyPerShare: -1 / 150,
            strikeUsd: 150,
            tauYears: 30 / 365,
            isPut: true,
            isBarrierDownIn: true,
          },
        ],
      })
    ).toThrow(RangeError);
    expect(() =>
      buildRfqTemplateLegs({
        ...baseReq,
        customLegs: [
          {
            legKind: RfqLegKind.Option,
            qtyPerShare: 1 / 150,
            strikeUsd: 150,
            barrierUsd: 180,
            tauYears: 30 / 365,
            isBarrierDownIn: true,
            isKnockOutCall: true,
          },
        ],
      })
    ).toThrow(RangeError);

    // 4. Fractional defaultQuoteTtlSec (30.5) truncates cleanly to 30n without throwing RangeError
    const fracQuoter = new RfqMakerQuoter(makerKp, { defaultQuoteTtlSec: 30.5 });
    const fracSigned = fracQuoter.quoteAndSign({ ...baseReq, nonce: fracQuoter.nextNonce() });
    expect(fracSigned.verifiedLocally).toBe(true);
    expect(fracSigned.fields.expiryTsS).toBe(baseReq.nowTsS + 30n);

    // Invalid TTLs (< 1 after truncation, negative, NaN, Infinity) throw RangeError
    for (const badTtl of [0.5, 0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new RfqMakerQuoter(makerKp, { defaultQuoteTtlSec: badTtl })).toThrow(RangeError);
    }
  });

  test("[R2 P1-2] Keeper pre-grad 0x47:3 checkpoint, P1->P2 50-slot reveal grace wait, & mLP covenantPressure from Senior vault", () => {
    const nowTsS = 1_750_000_000n;
    const challengeEndSlot = 10_000n;

    // 1. Pre-grad micro-slab checkpoint emits 0x47:3 (MICRO_ACTION_CHECKPOINT), NOT reverting 0x0C:2;
    //    graduated micro-slab sync emits 0x0C:2 (RISK_SUBOP_SYNC_GRADUATION).
    const gradPlan = planKeeperActions(
      {
        riskLedgers: [
          {
            ledgerPubkey: "LedgerPreGrad111111111111111111111111111111",
            marketPubkey: "MarketPreGrad111111111111111111111111111111",
            marketId: 40_001n,
            clusterId: 3n,
            dEffMicro: 1_000_000_000_000n,
            aggBadDebt10mMicro: 0n,
            inAnomalyCooldown: false,
            isPreGradMicroSlab: true,
            graduationCheckpointDue: true,
            graduatedAtTsS: 0n,
            gradActiveBondMicro: 500_000_000n,
          },
          {
            ledgerPubkey: "LedgerGradSync11111111111111111111111111111",
            marketId: 40_002n,
            clusterId: 3n,
            dEffMicro: 2_000_000_000_000n,
            aggBadDebt10mMicro: 0n,
            inAnomalyCooldown: false,
            isPreGradMicroSlab: false,
            graduationSyncDue: true,
            graduatedAtTsS: nowTsS - 1_000n,
            gradActiveBondMicro: 500_000_000n,
          },
        ],
      },
      nowTsS,
      challengeEndSlot
    );
    expect(gradPlan.actions.length).toBe(2);
    const preGradAct = gradPlan.actions.find((a) => a.dedupeKey === "0x47:3:checkpoint:40001");
    expect(preGradAct).toBeDefined();
    expect(preGradAct!.opcode).toBe(MeridianOpcode.ManageMicroSlab);
    expect(preGradAct!.subOp).toBe(MICRO_ACTION_CHECKPOINT);
    expect(preGradAct!.params.action).toBe(MICRO_ACTION_CHECKPOINT);
    expect(preGradAct!.targetPubkey).toBe("MarketPreGrad111111111111111111111111111111");

    const postGradAct = gradPlan.actions.find(
      (a) => a.dedupeKey === "0x0C:2:grad:LedgerGradSync11111111111111111111111111111"
    );
    expect(postGradAct).toBeDefined();
    expect(postGradAct!.opcode).toBe(KEEPER_OPCODE_RISK_LEDGER);
    expect(postGradAct!.subOp).toBe(RISK_SUBOP_SYNC_GRADUATION);

    // 2. Fair-Genesis P1->P2 waits during 50-slot reveal grace window when p1QuorumMet && unrevealedCommittedCount > 0 && pendingSeqs === []
    const baseP1Auc = {
      auctionPubkey: "AucP1Grace111111111111111111111111111111111",
      auctionId: 88n,
      phase: GenesisPhase.P1Challenge,
      wMaxSlot: challengeEndSlot - 100n,
      challengeEndSlot,
      p2EndSlot: challengeEndSlot + 500n,
      p2RevealEndSlot: challengeEndSlot + 600n,
      currentP2Epoch: 0,
      p1QuorumMet: true,
      totalClearedUsdcMicro: 30_000_000_000n,
      organicQuorumMicro: 22_000_000_000n,
      allocatedSupplyLots: 0n,
      totalEscrowedUsdcMicro: 30_000_000_000n,
      polUsdcMicro: 0n,
      unrevealedCommittedCount: 4,
      pendingP1ClearBidSeqs: [] as number[],
    };

    // Inside default 50-slot reveal grace window (challengeEndSlot + 49) -> MUST NOT emit 0x8D:1!
    const waitDefaultPlan = planKeeperActions(
      { genesisAuctions: [baseP1Auc] },
      nowTsS,
      challengeEndSlot + GENESIS_P1_REVEAL_GRACE_SLOTS - 1n
    );
    expect(waitDefaultPlan.actions.length).toBe(0);

    // At default reveal grace deadline (challengeEndSlot + 50) -> emits 0x8D:1!
    const fireDefaultPlan = planKeeperActions(
      { genesisAuctions: [baseP1Auc] },
      nowTsS,
      challengeEndSlot + GENESIS_P1_REVEAL_GRACE_SLOTS
    );
    expect(fireDefaultPlan.actions.length).toBe(1);
    expect(fireDefaultPlan.actions[0]!.opcode).toBe(KEEPER_OPCODE_GENESIS_CLEAR);
    expect(fireDefaultPlan.actions[0]!.subOp).toBe(GENESIS_FINALIZE_P1_TO_P2);

    // Explicit p1RevealEndSlot > challengeEndSlot + 50 is honored strictly
    const explicitRevealEnd = challengeEndSlot + 80n;
    const waitExplicitPlan = planKeeperActions(
      { genesisAuctions: [{ ...baseP1Auc, p1RevealEndSlot: explicitRevealEnd }] },
      nowTsS,
      explicitRevealEnd - 1n
    );
    expect(waitExplicitPlan.actions.length).toBe(0);
    const fireExplicitPlan = planKeeperActions(
      { genesisAuctions: [{ ...baseP1Auc, p1RevealEndSlot: explicitRevealEnd }] },
      nowTsS,
      explicitRevealEnd
    );
    expect(fireExplicitPlan.actions.length).toBe(1);
    expect(fireExplicitPlan.actions[0]!.subOp).toBe(GENESIS_FINALIZE_P1_TO_P2);

    // 3. mLP covenantPressure reads seniorLoanToMlpMicro from MusdSenior vault when mLP.seniorLoanToMlpMicro === 0n
    const covenantPlan = planKeeperActions(
      {
        vaults: [
          {
            vaultPubkey: "VaultSeniorOnChain1111111111111111111111111",
            trancheKind: TrancheKind.MusdSenior,
            shareEpoch: 1n,
            instantCancelableClobCashMicro: 0n,
            seniorLoanToMlpMicro: 4_500_000_000_000n, // $4.5M > 85% of $5M ($4.25M)
          },
          {
            vaultPubkey: "VaultMlpOnChain1111111111111111111111111111",
            trancheKind: TrancheKind.MLp,
            shareEpoch: 1n,
            instantCancelableClobCashMicro: 5_000_000_000_000n,
            liveCancelableClobCashMicro: 4_999_000_000_000n, // 0.02% sub-tolerance diff, so ONLY covenantPressure triggers sync!
            seniorLoanToMlpMicro: 0n, // On-chain decoded mLP account has 0 here
          },
        ],
      },
      nowTsS,
      challengeEndSlot
    );
    const syncAct = covenantPlan.actions.find((a) => a.kind === "VAULT_MLP_CLOB_CASH_SYNC");
    expect(syncAct).toBeDefined();
    expect(syncAct!.priority).toBe(KeeperPriority.CRITICAL_SAFETY);
    expect(syncAct!.params.covenantPressure).toBe(true);
  });

  test("[R2 P2-3] mlp_as_quoter.ts sanitizes NaN/Infinity/negative & inverted config overrides without NaN quotes or RangeError", () => {
    const poisoned = {
      gamma: Number.NaN,
      orderArrivalK: Number.POSITIVE_INFINITY,
      minHalfSpreadBps: Number.NaN,
      maxHalfSpreadBps: -25,
      feeFloorBps: Number.POSITIVE_INFINITY,
      volRegimeBaseline: 0,
      volRegimeMinScale: 4.5,
      volRegimeMaxScale: 0.4,
      perMarketInvCapBps: Number.NaN,
      aggressiveSkewStartRatio: 2.5,
      aggressiveSkewMultiplier: Number.NEGATIVE_INFINITY,
      portfolioNetDeltaCapBps: -100,
      hedgeTargetDeltaRatio: Number.NaN,
      singleProductOpAmmCapBps: Number.POSITIVE_INFINITY,
      spanUtilCapBps: 0,
      seniorCreditTvlCapBps: Number.NaN,
      onChainClobCovenantBps: Number.POSITIVE_INFINITY,
      covenantWarningRatioBps: -50,
    };

    const resolved = resolveMlpAsQuoterConfig(poisoned);
    for (const val of Object.values(resolved)) {
      expect(Number.isFinite(val)).toBe(true);
    }
    expect(resolved.minHalfSpreadBps).toBeLessThanOrEqual(resolved.maxHalfSpreadBps);
    expect(resolved.feeFloorBps).toBeGreaterThanOrEqual(0);
    expect(resolved.feeFloorBps).toBeLessThanOrEqual(resolved.maxHalfSpreadBps);
    expect(resolved.volRegimeMinScale).toBe(0.4);
    expect(resolved.volRegimeMaxScale).toBe(4.5);
    expect(resolved.seniorCreditTvlCapBps).toBe(DEFAULT_MLP_AS_QUOTER_CONFIG.seniorCreditTvlCapBps);
    expect(resolved.onChainClobCovenantBps).toBe(
      DEFAULT_MLP_AS_QUOTER_CONFIG.onChainClobCovenantBps
    );
    expect(resolved.covenantWarningRatioBps).toBe(
      DEFAULT_MLP_AS_QUOTER_CONFIG.covenantWarningRatioBps
    );

    const quote = computeAvellanedaStoikovQuote(
      {
        marketId: 1,
        symbol: "SOL-PERP",
        midPriceUsd: 150,
        inventoryUnits: 50,
        annualVol: 0.8,
        tauYears: 1 / 365,
        tickSizeUsd: 0.01,
        mlpTvlUsd: 10_000_000,
        baseQuoteNotionalUsd: 25_000,
      },
      poisoned
    );
    expect(Number.isFinite(quote.rawReservationPriceUsd)).toBe(true);
    expect(Number.isFinite(quote.effectiveHalfSpreadUsd)).toBe(true);
    expect(Number.isFinite(quote.bidPriceUsd!)).toBe(true);
    expect(Number.isFinite(quote.askPriceUsd!)).toBe(true);
    expect(quote.bidPriceUsd!).toBeLessThan(quote.askPriceUsd!);

    const risk = evaluatePortfolioRiskAndHedges(
      {
        mlpTvlUsd: 10_000_000,
        spanInitMarginUsedUsd: 1_000_000,
        exposures: [
          {
            marketId: 1,
            symbol: "SOL-PERP",
            netDeltaUsd: 100_000,
            hedgeMarkPriceUsd: 150,
            hedgePerpMarketId: 1,
          },
        ],
        opAmmProducts: [],
      },
      poisoned
    );
    expect(Number.isFinite(risk.portfolioDeltaCapUsd)).toBe(true);
    expect(Number.isFinite(risk.spanCapUsd)).toBe(true);

    // Must NEVER throw RangeError from BigInt(Math.round(NaN))!
    const cov = evaluateClobCashCovenant(
      {
        seniorTvlMicro: 50_000_000_000_000n,
        seniorCreditLineMicro: 3_000_000_000_000n,
        restingOrders: [
          {
            marketId: 1,
            orderId: 1n,
            lockedCashMicro: 5_000_000_000_000n,
            isActive: true,
            isCancelableIn1Slot: true,
          },
        ],
      },
      poisoned
    );
    expect(cov.seniorTvlCapMicro).toBe(6_600_000_000_000n);
    expect(cov.onChainSafeCreditLineMicro).toBe(4_250_000_000_000n);
    expect(cov.recommendedAction).toBe("OK");
  });

  test("[R2 P2-1] SDK buildExecuteSafetyWaterfallInstruction marks globalConfig writable by default on 0x25:0 and respects globalConfigWritable override", () => {
    const globalConfig = deterministicKeypair(0xb1).publicKey;
    const authority = deterministicKeypair(0xb2).publicKey;
    const ledger = deterministicKeypair(0xb3).publicKey;

    // Default on subOp = 0 (WATERFALL_SUBOP_ABSORB_BAD_DEBT) -> globalConfig is writable
    const absorbDefaultIx = buildExecuteSafetyWaterfallInstruction(
      { globalConfig, authority, writableAccounts: [ledger] },
      { subOp: WATERFALL_SUBOP_ABSORB_BAD_DEBT, amountMicro: 1_000_000n }
    );
    expect(absorbDefaultIx.keys[0]!.pubkey.equals(globalConfig)).toBe(true);
    expect(absorbDefaultIx.keys[0]!.isWritable).toBe(true);

    // Default on subOp = 1 (WATERFALL_SUBOP_ROUTE_YIELD) -> globalConfig is read-only
    const routeDefaultIx = buildExecuteSafetyWaterfallInstruction(
      { globalConfig, authority, writableAccounts: [ledger] },
      { subOp: WATERFALL_SUBOP_ROUTE_YIELD, amountMicro: 1_000_000n }
    );
    expect(routeDefaultIx.keys[0]!.isWritable).toBe(false);

    // Explicit globalConfigWritable override respected in both directions
    const absorbRoIx = buildExecuteSafetyWaterfallInstruction(
      { globalConfig, authority, writableAccounts: [ledger], globalConfigWritable: false },
      { subOp: WATERFALL_SUBOP_ABSORB_BAD_DEBT, amountMicro: 1_000_000n }
    );
    expect(absorbRoIx.keys[0]!.isWritable).toBe(false);

    const routeRwIx = buildExecuteSafetyWaterfallInstruction(
      { globalConfig, authority, writableAccounts: [ledger], globalConfigWritable: true },
      { subOp: WATERFALL_SUBOP_ROUTE_YIELD, amountMicro: 1_000_000n }
    );
    expect(routeRwIx.keys[0]!.isWritable).toBe(true);
  });
});

describe("Stage 3B Round-3 Certification Regressions", () => {
  test("[R3 P1-1/P2-1/P2-2/P2-4] SDK 0x4B:3 seize metas, 0x35 callerWritable & queueEscrowBump, 0x83 action 2/3/4, & Rust enum parity", () => {
    const globalConfig = deterministicKeypair(0xc1).publicKey;
    const signer = deterministicKeypair(0xc2).publicKey;
    const marginAccount = deterministicKeypair(0xc3).publicKey;
    const collateralExt = deterministicKeypair(0xc4).publicKey;
    const receiptMint = deterministicKeypair(0xc5).publicKey;
    const sourceState = deterministicKeypair(0xc6).publicKey;
    const destAta = deterministicKeypair(0xc7).publicKey;
    const vaultAta = deterministicKeypair(0xc8).publicKey;
    const liqMarginAccount = deterministicKeypair(0xc9).publicKey;
    const extraMarket = deterministicKeypair(0xca).publicKey;
    const trancheVault = deterministicKeypair(0xcb).publicKey;

    // 1. buildManageCollateralExtInstruction: 0x4B:3 defaults globalConfig writable & appends writable liquidatorMarginAccount before extraMarkets
    const seizeIx = buildManageCollateralExtInstruction(
      {
        globalConfig,
        signer,
        marginAccount,
        collateralExt,
        receiptMint,
        sourceState,
        userOrDestReceiptAta: destAta,
        vaultReceiptAta: vaultAta,
        liquidatorMarginAccount: liqMarginAccount,
        extraMarkets: [extraMarket],
      },
      {
        subOp: COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION,
        sourceKind: CollateralSourceKind.TrancheVaultSpl,
        amount: 5_000_000n,
        seizeDeficitMicro: 1_000_000n,
      }
    );
    expect(seizeIx.keys[0]!.pubkey.equals(globalConfig)).toBe(true);
    expect(seizeIx.keys[0]!.isWritable).toBe(true);
    const liqIdx = seizeIx.keys.findIndex((k) => k.pubkey.equals(liqMarginAccount));
    const mktIdx = seizeIx.keys.findIndex((k) => k.pubkey.equals(extraMarket));
    expect(liqIdx).toBeGreaterThan(0);
    expect(mktIdx).toBeGreaterThan(liqIdx);
    expect(seizeIx.keys[liqIdx]!.isWritable).toBe(true);
    expect(seizeIx.keys[liqIdx]!.isSigner).toBe(false);
    expect(seizeIx.keys[mktIdx]!.isWritable).toBe(false);

    // Explicit globalConfigWritable override & default read-only on pledge (0x4B:0)
    const seizeRoGlobalIx = buildManageCollateralExtInstruction(
      {
        globalConfig,
        signer,
        marginAccount,
        collateralExt,
        receiptMint,
        sourceState,
        globalConfigWritable: false,
      },
      {
        subOp: COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION,
        sourceKind: CollateralSourceKind.TrancheVaultSpl,
        amount: 5_000_000n,
      }
    );
    expect(seizeRoGlobalIx.keys[0]!.isWritable).toBe(false);

    const pledgeIx = buildManageCollateralExtInstruction(
      {
        globalConfig,
        signer,
        marginAccount,
        collateralExt,
        receiptMint,
        sourceState,
      },
      {
        subOp: COLL_EXT_SUBOP_PLEDGE,
        sourceKind: CollateralSourceKind.TrancheVaultSpl,
        amount: 5_000_000n,
      }
    );
    expect(pledgeIx.keys[0]!.isWritable).toBe(false);

    // 2. buildManageTrancheVaultInstruction: 0x35:0/1/6 default callerWritable = true + queueEscrowBump at byte 1 + 0x03
    for (const subOp of [
      TRANCHE_SUBOP_DEPOSIT,
      TRANCHE_SUBOP_REQUEST_WITHDRAW,
      TRANCHE_SUBOP_ROTATE_EPOCH_MINT,
    ]) {
      const ix = buildManageTrancheVaultInstruction(
        { globalConfig, caller: signer, trancheVault },
        {
          subOp,
          trancheKind: TrancheKind.MLp,
          bump: 253,
          queueEscrowBump: 251,
        }
      );
      expect(ix.keys[1]!.pubkey.equals(signer)).toBe(true);
      expect(ix.keys[1]!.isSigner).toBe(true);
      expect(ix.keys[1]!.isWritable).toBe(true);
      expect(ix.data[1 + 0x02]).toBe(253);
      expect(ix.data[1 + 0x03]).toBe(251);
    }

    const execWithdrawIx = buildManageTrancheVaultInstruction(
      { globalConfig, caller: signer, trancheVault },
      { subOp: TRANCHE_SUBOP_EXECUTE_WITHDRAW, trancheKind: TrancheKind.MLp, ticketId: 7n }
    );
    expect(execWithdrawIx.keys[1]!.isWritable).toBe(false);
    expect(execWithdrawIx.data[1 + 0x03]).toBe(0);

    const rotateOverrideRoIx = buildManageTrancheVaultInstruction(
      { globalConfig, caller: signer, trancheVault, callerWritable: false },
      { subOp: TRANCHE_SUBOP_ROTATE_EPOCH_MINT, trancheKind: TrancheKind.MLp, queueEscrowBump: 249 }
    );
    expect(rotateOverrideRoIx.keys[1]!.isWritable).toBe(false);
    expect(rotateOverrideRoIx.data[1 + 0x03]).toBe(249);

    // 3. ObserveAutocallOrBreakerArgs.action widens to 0 | 1 | 2 | 3 | 4
    const actions: readonly ObserveAutocallOrBreakerArgs["action"][] = [0, 1, 2, 3, 4];
    for (const action of actions) {
      const encoded = encodeObserveAutocallOrBreakerIx({ action });
      expect(encoded.length).toBe(17);
      expect(encoded[1 + 0x01]).toBe(action);
    }

    // 4. Rust-parity constants: NoteTemplateKind (0..=13), FinalizeEpoch (3,4,5), SERIES_STATUS_* (7,8,9)
    const templateValues = Object.values(NoteTemplateKind).sort((a, b) => a - b);
    expect(templateValues).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(NoteTemplateKind.MbasisSol).toBe(0);
    expect(NoteTemplateKind.SharkFin).toBe(7);
    expect(NoteTemplateKind.Cln).toBe(9);
    expect(NoteTemplateKind.DeltaNeutralYield).toBe(13);

    expect(FinalizeEpoch.StepP2Epoch).toBe(3);
    expect(FinalizeEpoch.RevealOnly).toBe(4);
    expect(FinalizeEpoch.TeeOfflineSlash).toBe(5);
    expect(FinalizeEpoch.DisposeUnrevealedSettled).toBe(0xfe);
    expect(FinalizeEpoch.AbortUnmetGenesis).toBe(0xff);

    expect(SERIES_STATUS_KNOCKED_OUT).toBe(7);
    expect(SERIES_STATUS_CREDIT_DEFAULT).toBe(8);
    expect(SERIES_STATUS_EMERGENCY_VOID).toBe(9);
  });

  test("[R3 P1-2 & P2-3] Keeper multi-batch P1 clear after p1RevealEndSlot emits 0x8D:0 first, & CLOB cash sync is idempotent when diff === 0n", () => {
    const nowTsS = 1_750_000_000n;
    const challengeEndSlot = 20_000n;
    const p1RevealEndSlot = challengeEndSlot + GENESIS_P1_REVEAL_GRACE_SLOTS;
    const pending32 = Array.from({ length: 32 }, (_, i) => i);

    // 1. 32 pending P1 bids with genesisMaxBatchSize = 16 AFTER p1RevealEndSlot:
    //    Batch 1 MUST emit 0x8D:0 (Partial), NEVER 0x8D:1 (P1ToP2) which would slash bids 16..31!
    const batch1Plan = planKeeperActions(
      {
        genesisAuctions: [
          {
            auctionPubkey: "AucMultiBatchP11111111111111111111111111111",
            auctionId: 99n,
            phase: GenesisPhase.P1Challenge,
            wMaxSlot: challengeEndSlot - 100n,
            challengeEndSlot,
            p1RevealEndSlot,
            p2EndSlot: challengeEndSlot + 500n,
            p2RevealEndSlot: challengeEndSlot + 600n,
            currentP2Epoch: 0,
            p1QuorumMet: true,
            totalClearedUsdcMicro: 50_000_000_000n,
            organicQuorumMicro: 22_000_000_000n,
            allocatedSupplyLots: 0n,
            totalEscrowedUsdcMicro: 50_000_000_000n,
            polUsdcMicro: 0n,
            unrevealedCommittedCount: 32,
            pendingP1ClearBidSeqs: pending32,
          },
        ],
      },
      nowTsS,
      p1RevealEndSlot + 10n,
      { genesisMaxBatchSize: 16 }
    );
    expect(batch1Plan.actions.length).toBe(1);
    expect(batch1Plan.actions[0]!.kind).toBe("GENESIS_P1_LOCKED_CLEAR");
    expect(batch1Plan.actions[0]!.opcode).toBe(KEEPER_OPCODE_GENESIS_CLEAR);
    expect(batch1Plan.actions[0]!.subOp).toBe(GENESIS_FINALIZE_PARTIAL);
    expect(batch1Plan.actions[0]!.params.finalizeEpoch).toBe(GENESIS_FINALIZE_PARTIAL);
    expect(batch1Plan.actions[0]!.params.batchBidSeqs).toEqual(pending32.slice(0, 16));

    // Final batch (remaining 16 bids <= genesisMaxBatchSize) cleanly emits 0x8D:1 (P1ToP2)
    const batch2Plan = planKeeperActions(
      {
        genesisAuctions: [
          {
            auctionPubkey: "AucMultiBatchP11111111111111111111111111111",
            auctionId: 99n,
            phase: GenesisPhase.P1Challenge,
            wMaxSlot: challengeEndSlot - 100n,
            challengeEndSlot,
            p1RevealEndSlot,
            p2EndSlot: challengeEndSlot + 500n,
            p2RevealEndSlot: challengeEndSlot + 600n,
            currentP2Epoch: 0,
            p1QuorumMet: true,
            totalClearedUsdcMicro: 50_000_000_000n,
            organicQuorumMicro: 22_000_000_000n,
            allocatedSupplyLots: 0n,
            totalEscrowedUsdcMicro: 50_000_000_000n,
            polUsdcMicro: 0n,
            unrevealedCommittedCount: 16,
            pendingP1ClearBidSeqs: pending32.slice(16),
          },
        ],
      },
      nowTsS,
      p1RevealEndSlot + 10n,
      { genesisMaxBatchSize: 16 }
    );
    expect(batch2Plan.actions.length).toBe(1);
    expect(batch2Plan.actions[0]!.subOp).toBe(GENESIS_FINALIZE_P1_TO_P2);
    expect(batch2Plan.actions[0]!.params.batchBidSeqs).toEqual(pending32.slice(16));

    // 2. VAULT_MLP_CLOB_CASH_SYNC idempotency: emits 0 actions when onChainCash === liveCash even under covenantPressure
    const idempotentPlan = planKeeperActions(
      {
        vaults: [
          {
            vaultPubkey: "VaultSeniorIdem1111111111111111111111111111",
            trancheKind: TrancheKind.MusdSenior,
            shareEpoch: 1n,
            instantCancelableClobCashMicro: 0n,
            seniorLoanToMlpMicro: 4_500_000_000_000n, // $4.5M > 85% of $5M ($4.25M) -> covenantPressure = true
          },
          {
            vaultPubkey: "VaultMlpIdem1111111111111111111111111111111",
            trancheKind: TrancheKind.MLp,
            shareEpoch: 1n,
            instantCancelableClobCashMicro: 5_000_000_000_000n,
            liveCancelableClobCashMicro: 5_000_000_000_000n, // diff === 0n -> already synced!
            seniorLoanToMlpMicro: 4_500_000_000_000n,
          },
        ],
      },
      nowTsS,
      challengeEndSlot
    );
    expect(idempotentPlan.actions.filter((a) => a.kind === "VAULT_MLP_CLOB_CASH_SYNC").length).toBe(0);
    expect(idempotentPlan.actions.length).toBe(0);
  });

  test("[R3 P2-1] rfq_quoter.ts sub-cent BONK/USD (2.2e-6) Down-In Put & Shark-Fin Up-Out Call compute accurate scale-invariant delta & gamma", () => {
    const bonkSpot = 2.2e-6;
    const solSpot = 220;
    const scale = solSpot / bonkSpot; // 1e8

    const bonkDi = priceBarrierDownInPut({
      spotUsd: bonkSpot,
      strikeUsd: bonkSpot,
      barrierUsd: bonkSpot * 0.8,
      tauYears: 30 / 365,
      sigma: 1.2,
      r: 0.042,
      q: 0,
      obsDtYears: 0,
    });
    const solDi = priceBarrierDownInPut({
      spotUsd: solSpot,
      strikeUsd: solSpot,
      barrierUsd: solSpot * 0.8,
      tauYears: 30 / 365,
      sigma: 1.2,
      r: 0.042,
      q: 0,
      obsDtYears: 0,
    });

    expect(bonkDi.price).toBeGreaterThan(0);
    expect(Number.isFinite(bonkDi.delta)).toBe(true);
    expect(Number.isFinite(bonkDi.gamma)).toBe(true);
    expect(bonkDi.delta).toBeLessThan(-0.1);
    expect(bonkDi.delta).toBeCloseTo(solDi.delta, 6);
    expect(bonkDi.gamma / scale).toBeCloseTo(solDi.gamma, 6);

    const bonkUo = priceBarrierUpOutCall({
      spotUsd: bonkSpot,
      strikeUsd: bonkSpot,
      barrierUsd: bonkSpot * 1.5,
      tauYears: 60 / 365,
      sigma: 0.6,
      r: 0.042,
      q: 0,
      obsDtYears: 0,
    });
    const solUo = priceBarrierUpOutCall({
      spotUsd: solSpot,
      strikeUsd: solSpot,
      barrierUsd: solSpot * 1.5,
      tauYears: 60 / 365,
      sigma: 0.6,
      r: 0.042,
      q: 0,
      obsDtYears: 0,
    });

    expect(bonkUo.price).toBeGreaterThan(0);
    expect(Number.isFinite(bonkUo.delta)).toBe(true);
    expect(Number.isFinite(bonkUo.gamma)).toBe(true);
    expect(bonkUo.delta).toBeGreaterThan(0.05);
    expect(Math.abs(bonkUo.gamma)).toBeGreaterThan(0);
    expect(bonkUo.delta).toBeCloseTo(solUo.delta, 6);
    expect(bonkUo.gamma / scale).toBeCloseTo(solUo.gamma, 6);
  });

  test("[R3 P2-2] mlp_as_quoter.ts nets offsetting per-perp exposures before hedge allocation & filters non-finite netDeltaUsd with zero NaN hedges", () => {
    // 1. SOL Perp +$100k + SOL Autocallable -$100k (both hedgePerpMarketId=1) + BTC Perp +$100k (hedgePerpMarketId=2)
    //    Portfolio net delta = +$100k > 5% of $1M ($50k) -> SOL nets to $0, hedges ONLY BTC!
    const report = evaluatePortfolioRiskAndHedges({
      mlpTvlUsd: 1_000_000,
      spanInitMarginUsedUsd: 200_000,
      exposures: [
        {
          marketId: 1,
          symbol: "SOL-PERP",
          netDeltaUsd: 100_000,
          hedgeMarkPriceUsd: 150,
          hedgePerpMarketId: 1,
        },
        {
          marketId: 101,
          symbol: "SOL-AUTOCALLABLE",
          netDeltaUsd: -100_000,
          hedgeMarkPriceUsd: 150,
          hedgePerpMarketId: 1,
        },
        {
          marketId: 2,
          symbol: "BTC-PERP",
          netDeltaUsd: 100_000,
          hedgeMarkPriceUsd: 90_000,
          hedgePerpMarketId: 2,
        },
      ],
      opAmmProducts: [],
    });

    expect(report.portfolioNetDeltaUsd).toBeCloseTo(100_000, 6);
    expect(report.deltaCapBreached).toBe(true);
    expect(report.hedgeOrders.length).toBe(1);
    expect(report.hedgeOrders[0]!.hedgePerpMarketId).toBe(2);
    expect(report.hedgeOrders[0]!.symbol).toBe("BTC-PERP");
    expect(report.hedgeOrders[0]!.side).toBe("SELL");
    expect(report.hedgeOrders[0]!.hedgeNotionalUsd).toBeCloseTo(100_000, 6);
    expect(Math.abs(report.postHedgeNetDeltaUsd)).toBeLessThanOrEqual(1e-6);

    // 2. Non-finite netDeltaUsd (Infinity / -Infinity / NaN) is filtered out cleanly with zero NaN hedges
    const infReport = evaluatePortfolioRiskAndHedges({
      mlpTvlUsd: 1_000_000,
      spanInitMarginUsedUsd: 200_000,
      exposures: [
        {
          marketId: 1,
          symbol: "SOL-POISON-INF",
          netDeltaUsd: Number.POSITIVE_INFINITY,
          hedgeMarkPriceUsd: 150,
          hedgePerpMarketId: 1,
        },
        {
          marketId: 3,
          symbol: "ETH-POISON-NAN",
          netDeltaUsd: Number.NaN,
          hedgeMarkPriceUsd: 3_000,
          hedgePerpMarketId: 3,
        },
        {
          marketId: 2,
          symbol: "BTC-PERP",
          netDeltaUsd: 120_000,
          hedgeMarkPriceUsd: 90_000,
          hedgePerpMarketId: 2,
        },
      ],
      opAmmProducts: [],
    });

    expect(Number.isFinite(infReport.portfolioNetDeltaUsd)).toBe(true);
    expect(infReport.portfolioNetDeltaUsd).toBeCloseTo(120_000, 6);
    expect(infReport.hedgeOrders.length).toBe(1);
    expect(infReport.hedgeOrders[0]!.hedgePerpMarketId).toBe(2);
    for (const order of infReport.hedgeOrders) {
      expect(Number.isFinite(order.hedgeNotionalUsd)).toBe(true);
      expect(Number.isFinite(order.hedgeUnits)).toBe(true);
      expect(order.hedgeNotionalUsd).toBeGreaterThan(0);
    }
  });

  test("[R4 Regression] keeper_crank !p1QuorumMet with > 16 pending P1 bids emits 0x8D:1 with empty batchBidSeqs", () => {
    const nowTsS = 1_750_000_000n;
    const challengeEndSlot = 30_000n;
    const pending24 = Array.from({ length: 24 }, (_, i) => i);

    const plan = planKeeperActions(
      {
        genesisAuctions: [
          {
            auctionPubkey: "AucUnmetP1Quorum111111111111111111111111111",
            auctionId: 108n,
            phase: GenesisPhase.P1Challenge,
            wMaxSlot: challengeEndSlot - 100n,
            challengeEndSlot,
            p2EndSlot: challengeEndSlot + 400n,
            p2RevealEndSlot: challengeEndSlot + 500n,
            currentP2Epoch: 0,
            p1QuorumMet: false,
            totalClearedUsdcMicro: 5_000_000_000n,
            organicQuorumMicro: 22_000_000_000n,
            allocatedSupplyLots: 0n,
            totalEscrowedUsdcMicro: 5_000_000_000n,
            polUsdcMicro: 0n,
            unrevealedCommittedCount: 24,
            pendingP1ClearBidSeqs: pending24,
          },
        ],
      },
      nowTsS,
      challengeEndSlot + 1n,
      { genesisMaxBatchSize: 16 }
    );

    expect(plan.actions.length).toBe(1);
    expect(plan.actions[0]!.kind).toBe("GENESIS_P1_LOCKED_CLEAR");
    expect(plan.actions[0]!.opcode).toBe(KEEPER_OPCODE_GENESIS_CLEAR);
    expect(plan.actions[0]!.subOp).toBe(GENESIS_FINALIZE_P1_TO_P2);
    expect(plan.actions[0]!.params.finalizeEpoch).toBe(GENESIS_FINALIZE_P1_TO_P2);
    expect(plan.actions[0]!.params.batchBidSeqs).toEqual([]);
  });

  test("[R4 Regression] rfq_quoter sub-micro-dollar (5e-7) SharkFin, PPN, & RangeAccrual produce positive valuation & non-zero Greeks", () => {
    const seriesPk = deterministicKeypair(0x55).publicKey;
    const spotUsd = 5e-7;
    const templates = [
      StructuredTemplateKind.SharkFin,
      StructuredTemplateKind.PrincipalProtectedNote,
      StructuredTemplateKind.RangeAccrual,
    ] as const;

    for (const templateKind of templates) {
      const pricing = priceStructuredRfq({
        seriesPubkey: seriesPk,
        side: 0,
        templateKind,
        sharesE6: 100_000_000_000n, // $100,000 par
        spotUsd,
        strikeUsd:
          templateKind === StructuredTemplateKind.RangeAccrual
            ? spotUsd * 1.15
            : templateKind === StructuredTemplateKind.PrincipalProtectedNote
            ? spotUsd * 1.15
            : spotUsd,
        barrierUsd:
          templateKind === StructuredTemplateKind.SharkFin
            ? spotUsd * 1.25
            : templateKind === StructuredTemplateKind.RangeAccrual
            ? spotUsd * 0.85
            : spotUsd,
        couponBps: templateKind === StructuredTemplateKind.PrincipalProtectedNote ? 5_000 : 750,
        tenorDays: 60,
        nowTsS: 1_750_000_000n,
        nonce: 1n,
      });

      expect(Number.isFinite(pricing.fairValueUsd)).toBe(true);
      expect(pricing.fairValueUsd).toBeGreaterThan(0);
      expect(pricing.quoteSpreadMicro).toBeGreaterThan(0n);
      expect(Number.isFinite(pricing.netDeltaUsd)).toBe(true);
      expect(Number.isFinite(pricing.netGammaUsd)).toBe(true);
      expect(Number.isFinite(pricing.netVegaUsd)).toBe(true);
      expect(Math.abs(pricing.netDeltaUsd)).toBeGreaterThan(0);
      expect(Math.abs(pricing.netGammaUsd)).toBeGreaterThan(0);
      expect(Math.abs(pricing.netVegaUsd)).toBeGreaterThan(0);
    }
  });

  test("[R6 Regression] evalSviImpliedVol, priceBlackScholesVanilla, & priceBlackScholesDigital stay strictly finite across extreme IEEE-754 bounds", () => {
    const sviCases = [
      evalSviImpliedVol(100, 100, 200, { ...DEFAULT_SVI_SURFACE, riskFreeRate: 4.0, carryYield: 0, rho: 0.25 }),
      evalSviImpliedVol(Number.MAX_VALUE, 100, 1, { ...DEFAULT_SVI_SURFACE, rho: 0 }),
      evalSviImpliedVol(100, 100, Number.MAX_VALUE, { ...DEFAULT_SVI_SURFACE, rho: 0.25 }),
      evalSviImpliedVol(1e-300, 1e-300, 15, { ...DEFAULT_SVI_SURFACE, riskFreeRate: 0, carryYield: 5 }),
    ];
    for (const v of sviCases) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0.15);
      expect(v).toBeLessThanOrEqual(3.5);
    }

    const vanillaCases = [
      priceBlackScholesVanilla({ spotUsd: Number.MIN_VALUE, strikeUsd: Number.MAX_VALUE, tauYears: 0.25, sigma: 0.5, r: 0.042, q: 0, isPut: false }),
      priceBlackScholesVanilla({ spotUsd: Number.MAX_VALUE, strikeUsd: Number.MIN_VALUE, tauYears: 1, sigma: 0.5, r: 0.042, q: -0.05, isPut: true }),
      priceBlackScholesVanilla({ spotUsd: Number.MAX_VALUE, strikeUsd: Number.MAX_VALUE, tauYears: 1, sigma: 0.5, r: -0.05, q: -0.05, isPut: false }),
    ];
    for (const v of vanillaCases) {
      expect(Number.isFinite(v.price)).toBe(true);
      expect(Number.isFinite(v.delta)).toBe(true);
      expect(Number.isFinite(v.gamma)).toBe(true);
      expect(Number.isFinite(v.vega)).toBe(true);
    }

    const digitalCases = [
      priceBlackScholesDigital({ spotUsd: 1e-200, strikeUsd: 100, tauYears: 1, sigma: 0.8, r: 0.042, q: 0, isAbove: true }),
      priceBlackScholesDigital({ spotUsd: 1e-165, strikeUsd: 1e-165, tauYears: 0.25, sigma: 0.5, r: 0.042, q: 0, isAbove: true }),
      priceBlackScholesDigital({ spotUsd: Number.MIN_VALUE, strikeUsd: Number.MAX_VALUE, tauYears: 0.25, sigma: 0.5, r: 0.042, q: 0, isAbove: true }),
      priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: Number.MAX_VALUE, sigma: 3.5, r: 0.042, q: 0, isAbove: true }),
    ];
    for (const v of digitalCases) {
      expect(Number.isFinite(v.price)).toBe(true);
      expect(Number.isFinite(v.delta)).toBe(true);
      expect(Number.isFinite(v.gamma)).toBe(true);
      expect(Number.isFinite(v.vega)).toBe(true);
    }

    // [R7 Regression]: d1/d2 sign preservation, SVI asymptotic continuity, & log-domain negative-rate Greeks
    const bigTauCall = priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 3e307, sigma: 3.5, r: 0, q: 0, isPut: false });
    const bigTauPut = priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 3e307, sigma: 3.5, r: 0, q: 0, isPut: true });
    expect(bigTauCall.price).toBeCloseTo(100, 6);
    expect(bigTauPut.price).toBeCloseTo(100, 6);
    const bigTauDigAbove = priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 3e307, sigma: 3.5, r: 0, q: 0, isAbove: true });
    const bigTauDigBelow = priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 3e307, sigma: 3.5, r: 0, q: 0, isAbove: false });
    expect(bigTauDigAbove.price).toBeCloseTo(0, 6);
    expect(bigTauDigBelow.price).toBeCloseTo(1, 6);

    // SVI asymptotic vol = sqrt(0.32 * (10 + 2.5)) = 2.0 smoothly across tau = 1e307..2e307 (no 3.5 jump)
    const sviAsymp = { a: 0.04, b: 0.32, rho: -0.25, m: 0, sigma: 0.25, riskFreeRate: 5, carryYield: -5 };
    expect(evalSviImpliedVol(100, 100, 1.5e307, sviAsymp)).toBeCloseTo(2.0, 6);
    expect(evalSviImpliedVol(100, 100, 2e307, sviAsymp)).toBeCloseTo(2.0, 6);
    expect(evalSviImpliedVol(100, 100, 1.5e308, { ...sviAsymp, b: 0, riskFreeRate: 1, carryYield: 0 })).toBeCloseTo(0.15, 6);

    // Negative rate t=142 (e^{710} = Infinity): exact finite vanilla gamma & digital Greeks (no 0 collapse!)
    const negRateVan = priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 142, sigma: 0.25, r: -5, q: -5, isPut: false });
    expect(negRateVan.price).toBe(Number.MAX_VALUE);
    expect(negRateVan.gamma).toBeGreaterThan(1e304);
    expect(negRateVan.vega).toBe(Number.MAX_VALUE);
    const negRateDig = priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 142, sigma: 0.25, r: -5, q: -5, isAbove: true });
    expect(negRateDig.delta).toBeGreaterThan(1e304);
    expect(negRateDig.gamma).toBeLessThan(-1e302);
    expect(negRateDig.vega).toBeLessThan(-1e307);

    // [R8 Regression]: Shared log-PDF + full-precision erfcx (zero ULP cliffs, zero seam spike, exact digital parity)
    expect(priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 1, sigma: 0.25, r: -1e16, q: -1e16, isPut: false }).price).toBe(Number.MAX_VALUE);
    expect(priceBlackScholesVanilla({ spotUsd: 99, strikeUsd: 100, tauYears: 2, sigma: 0.25, r: -1e308, q: -1e308, isPut: false }).price).toBe(Number.MAX_VALUE);
    expect(priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 3e307, sigma: 0.5, r: -5, q: -4.5, isPut: false }).price).toBe(Number.MAX_VALUE);
    expect(priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 1e16, sigma: 1.5, r: -4, q: -2, isPut: false }).price).toBe(Number.MAX_VALUE);

    // 1-ULP sqrt(t)^2 smoothness on exact binary64 cancellation point (r = q = -2, sigma = 4) & exact cross-term preservation
    const ulpSmoothAt = priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 5.76e20, sigma: 4, r: -2, q: -2, isAbove: true });
    const ulpSmoothPlus = priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 5.76e20 + 65536, sigma: 4, r: -2, q: -2, isAbove: true });
    expect(ulpSmoothPlus.price).toBeCloseTo(ulpSmoothAt.price, 14);
    expect(ulpSmoothPlus.price).toBeGreaterThan(1e-12);
    expect(ulpSmoothPlus.price).toBeLessThan(1e-10);
    const ulpNonDyadicAt = priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 6.0025e20, sigma: 0.05, r: -2.0, q: -1.90125, isPut: false });
    const ulpNonDyadicMinus = priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 6.0025e20 - 131072, sigma: 0.05, r: -2.0, q: -1.90125, isPut: false });
    expect(ulpNonDyadicMinus.price).toBe(ulpNonDyadicAt.price);
    const crossTermVan = priceBlackScholesVanilla({ spotUsd: 1e300, strikeUsd: 1e-300, tauYears: 1e308, sigma: 4, r: -2, q: -2, isPut: false });
    expect(crossTermVan.vega).toBeGreaterThan(3e153);
    expect(crossTermVan.vega).toBeLessThan(5e153);

    // Overflowed d1 with exact binary64 d2=0 in Digital (exact logAbsD1 via d1PerSqrtT)
    const digOv = priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 1.7e308, sigma: 2 ** 512, r: 0, q: -(2 ** 1023), isAbove: true });
    expect(Math.abs(digOv.gamma)).toBeLessThan(1e-300);
    expect(digOv.vega).toBeLessThan(-4e153);
    expect(digOv.vega).toBeGreaterThan(-6e153);

    // Digital negative-rate no-arbitrage parity D_above + D_below === exp(-r * t)
    const dAboveNeg = priceBlackScholesDigital({ spotUsd: 200, strikeUsd: 100, tauYears: 1, sigma: 0.2, r: -0.05, q: 0, isAbove: true }).price;
    const dBelowNeg = priceBlackScholesDigital({ spotUsd: 200, strikeUsd: 100, tauYears: 1, sigma: 0.2, r: -0.05, q: 0, isAbove: false }).price;
    expect(dAboveNeg + dBelowNeg).toBeCloseTo(Math.exp(0.05), 10);

    // Full-precision erfcx seam continuity at x = -6 (no 386x spike)
    const seamCall = priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100.030004575, tauYears: 1e-6, sigma: 0.05, r: 0, q: 0, isPut: false });
    expect(seamCall.price).toBeGreaterThan(5e-13);
    expect(seamCall.price).toBeLessThan(2e-12);

    // [R9 Regression]: Sterbenz cancellation, shifted-square r/q isolation, scaled Mills & asymptotic Mills diff
    const logMaxMin = Math.log(Number.MAX_VALUE) - Math.log(Number.MIN_VALUE);
    const qAtmFwd = logMaxMin / 1e-6 - 0.5 * 0.05 * 0.05 - 1e-6;
    const dAboveAtm = priceBlackScholesDigital({ spotUsd: Number.MAX_VALUE, strikeUsd: Number.MIN_VALUE, tauYears: 1e-6, sigma: 0.05, r: 0, q: qAtmFwd, isAbove: true }).price;
    const dBelowAtm = priceBlackScholesDigital({ spotUsd: Number.MAX_VALUE, strikeUsd: Number.MIN_VALUE, tauYears: 1e-6, sigma: 0.05, r: 0, q: qAtmFwd, isAbove: false }).price;
    expect(dAboveAtm + dBelowAtm).toBeCloseTo(1.0, 9);

    const atmSterbenz = priceBlackScholesVanilla({ spotUsd: 1e100, strikeUsd: 1e-100, tauYears: 1e-6, sigma: 0.05, q: 0, r: -Math.log(1e200) / 1e-6, isPut: false });
    expect(atmSterbenz.price).toBeGreaterThan(1.9e95);
    expect(atmSterbenz.price).toBeLessThan(2.1e95);

    // Shifted-square r/q isolation (r = 2^-53, q = -2, sigma = 2, t = 1e19 -> Put = 0, not $50)
    expect(priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 1e19, sigma: 2.0, r: 2 ** -53, q: -2.0, isPut: true }).price).toBe(0);
    expect(priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 1e19, sigma: 2.0, r: -(2 ** -53), q: -2.0, isAbove: true }).price).toBe(Number.MAX_VALUE);

    // Overflowed xDelta / xDig === -Infinity with +Infinity or finite logSharedPdf (no 0 collapse!)
    expect(priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 1.7e308, sigma: 1e153, r: -1.7e308, q: -1.55e308, isPut: false }).delta).toBe(Number.MAX_VALUE);
    expect(priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 1.7e308, sigma: 1e153, r: -1.7e308, q: -1.55e308, isAbove: true }).price).toBe(Number.MAX_VALUE);

    // Negative-tail cancellation-free Mills difference when d1 === d2 or m1 === m2 (no $0 collapse!)
    const d1EqD2 = priceBlackScholesVanilla({ spotUsd: 1e100, strikeUsd: 1e100, tauYears: 1, sigma: 0.25, r: -(2 ** 99) - 2 ** 47, q: -(2 ** 99) + 2 ** 47, isPut: false });
    expect(d1EqD2.price).toBeGreaterThan(7e68);
    expect(d1EqD2.price).toBeLessThan(8.5e68);
    const m1EqM2 = priceBlackScholesVanilla({ spotUsd: 1e300, strikeUsd: 1e300, tauYears: 1, sigma: 1, q: -(2 ** 103 - 2 ** 51), r: -(2 ** 103 + 2 ** 51), isPut: false });
    expect(m1EqM2.price).toBeGreaterThan(1e268);
    expect(m1EqM2.price).toBeLessThan(3e268);

    // [R10 Regression]: 3-way symmetric Sterbenz split in computeSharedBsLogPdf (small-drift, large-drift, & Branch 1 0.5-ULP)
    expect(priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 1, sigma: 0.25, q: -(2 ** 101), r: -(2 ** 101) - 2 ** 49, isPut: false }).price).toBe(Number.MAX_VALUE);
    const smallDriftDig = priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 1e19, sigma: 2.0, r: -0.5, q: -0.5 - 2 ** -53, isAbove: true });
    expect(smallDriftDig.price).toBeGreaterThan(1e230);
    const branch1HalfUlp = priceBlackScholesVanilla({ spotUsd: 1, strikeUsd: Math.exp(700), tauYears: 700 * 2 ** 54, sigma: 2.0, r: -0.5 + 2 ** -54, q: -0.5, isPut: true });
    expect(Math.abs(branch1HalfUlp.delta)).toBeLessThan(1e-8);
    expect(branch1HalfUlp.gamma).toBeLessThan(1e-9);

    // [R11 Regression]: 106-bit double-double EFT + Shewchuk compensated sum across ALL counterexamples
    expect(priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 2 ** 93, sigma: 3.0, r: -(2 ** -53) - 2 ** -81, q: -4.5 + 3 * 2 ** -26, isAbove: true }).price).toBe(0);
    expect(priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 2 ** 90, sigma: 2.0, r: -(2 ** -53), q: -2 - 2 ** -25, isPut: true }).price).toBe(Number.MAX_VALUE);
    expect(priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 2 ** 68, sigma: 2.0, r: -0.125 - 2 ** -52 - 2 ** -55, q: -1.125 + 3 * 2 ** -52, isAbove: true }).price).toBe(Number.MAX_VALUE);
    expect(priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 2 ** 65, sigma: 2.0, r: -0.5 - 2 ** -50 - 2 ** -53, q: -4.5 - 3 * 2 ** -50, isPut: true }).price).toBe(Number.MAX_VALUE);
    expect(priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 2 ** 69, sigma: 1 + 5 * 2 ** -28, r: -0.125 - 5 * 2 ** -29 - 2 ** -54, q: -0.125 - 5 * 2 ** -29 - 2 ** -54, isAbove: true }).price).toBe(Number.MAX_VALUE);
    const r11ExactZero = priceBlackScholesVanilla({ spotUsd: 1, strikeUsd: 1, tauYears: 2000, sigma: 2.0, r: -(2 ** 53), q: -(2 ** 53) - 2 ** 28 - 2, isPut: true });
    expect(r11ExactZero.vega).toBeCloseTo(17.84124, 3);
    expect(r11ExactZero.gamma).toBeCloseTo(0.0044603, 5);
    const r11Compensated = priceBlackScholesVanilla({ spotUsd: Math.exp(709), strikeUsd: Math.exp(197 - 2 ** -19), tauYears: 2 ** -19, sigma: 2.0, r: -(2 ** 107) - 2 ** 81, q: -(2 ** 107) - 2 ** 81 - 2 ** 55, isPut: false });
    expect(r11Compensated.vega).toBeGreaterThan(1e137);
    expect(r11Compensated.vega).toBeLessThan(1e139);

    // [R12 Regression]: deferBaseRate subnormal flush guard, twoProd |a*b|<2^1023 guard, & 106-bit crossTerm
    expect(priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: 2 ** 1023, sigma: 2 ** 495, r: -(2 ** -1011), q: -(2 ** 989), isPut: true }).price).toBe(Number.MAX_VALUE);
    expect(priceBlackScholesDigital({ spotUsd: 100, strikeUsd: 100, tauYears: 2 ** 1023, sigma: 2 ** 495, r: -(2 ** -1011), q: -(2 ** 989), isAbove: true }).price).toBe(Number.MAX_VALUE);
    const xBound = (2 - 2 ** -52) * 2 ** 511;
    expect(priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: xBound, sigma: 1, r: -xBound, q: -xBound, isPut: false }).price).toBe(Number.MAX_VALUE);
    expect(priceBlackScholesVanilla({ spotUsd: 100, strikeUsd: 100, tauYears: xBound, sigma: 1, r: xBound, q: xBound, isPut: false }).price).toBe(0);
  });
});
