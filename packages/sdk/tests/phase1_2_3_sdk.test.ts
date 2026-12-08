import { describe, expect, test } from "bun:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  CLOSE_TARGET_HYPER_MARKET,
  CLOSE_TARGET_MARKET_AND_SLAB,
  COMPACT_SLAB_SIZE,
  DISC_COMPACT_SLAB,
  DISC_GOVERNANCE_TIMELOCK,
  DISC_HYPER_SIMPLEX_MARKET,
  DISC_HYPER_SIMPLEX_POSITION,
  GOV_ACTION_ENABLE_DOLLAR_SCALE,
  GOV_ACTION_PROPOSE_TEE_SIGNER,
  GOV_ACTION_SWEEP_PROTOCOL_FEES,
  GOVERNANCE_TIMELOCK_SIZE,
  HYPER_RESOLVE_DCR_PROPOSE,
  HYPER_SIMPLEX_MARKET_SIZE,
  HYPER_SIMPLEX_POSITION_SIZE,
  MICRO_ACTION_EMERGENCY_VOID,
  MeridianOpcode,
  MeridianV8Opcode,
  PYTH_LAZER_PROGRAM_ID,
  buildCloseAccountRentInstruction,
  buildExecuteCompactSlabTradeInstruction,
  buildExecuteHyperSimplexTradeInstruction,
  buildInitCompactBinaryMarketInstruction,
  buildInitHyperSimplexMarketInstruction,
  buildManageHyperSimplexLiquidityInstruction,
  buildManageMicroSlabInstruction,
  buildPlaceCompactSlabOrderInstruction,
  buildRedeemHyperSimplexPositionInstruction,
  buildResolveHyperSimplexInstruction,
  buildSweepEvictedOrphansInstruction,
  buildUpdateGlobalConfigInstruction,
  buildVaultLpDepositOrWithdrawInstruction,
  decodeCompactBinarySlab,
  decodeGovernanceTimelock,
  decodeHyperSimplexMarket,
  decodeHyperSimplexPosition,
  decodeMeridianErrorMessage,
  deriveCompactSlabPda,
  deriveGovernanceTimelockPda,
  deriveHyperSimplexMarketPda,
  deriveHyperSimplexPositionPda,
  derivePromotedCompactSlabPda,
  encodeRpiVrfAttestationMessageV2,
  quoteHyperSimplexBuyYes,
} from "../src/index.js";

describe("Phase 1 / 2 / 3 SDK PDAs, Codecs, & Wire Encoders", () => {
  test("derives deterministic Hyper-Simplex, CompactBinarySlab, and GovernanceTimelock PDAs", () => {
    const owner = Keypair.generate().publicKey;
    const hm1 = deriveHyperSimplexMarketPda(42);
    const hm2 = deriveHyperSimplexMarketPda(42);
    expect(hm1.address.toBase58()).toBe(hm2.address.toBase58());
    expect(hm1.bump).toBe(hm2.bump);

    const pos = deriveHyperSimplexPositionPda(42, owner, 0);
    const posSub1 = deriveHyperSimplexPositionPda(42, owner, 1);
    expect(pos.address.equals(posSub1.address)).toBe(false);

    const standaloneSlab = deriveCompactSlabPda(77);
    const promotedSlab = derivePromotedCompactSlabPda(42, 3);
    expect(standaloneSlab.address.equals(promotedSlab.address)).toBe(false);

    const gov = deriveGovernanceTimelockPda();
    expect(gov.address).toBeInstanceOf(PublicKey);
    expect(PYTH_LAZER_PROGRAM_ID.toBase58()).toBe(
      "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt"
    );
  });

  test("encodes all 12 new opcodes with exact wire byte lengths matching Rust payloads.rs", () => {
    const pk = () => Keypair.generate().publicKey;
    const hash32 = new Uint8Array(32).fill(0xab);

    const ix04 = buildUpdateGlobalConfigInstruction(
      { caller: pk(), globalConfig: pk(), governanceTimelock: pk() },
      { action: GOV_ACTION_PROPOSE_TEE_SIGNER, slotIdx: 2, pubkeyArg: pk() }
    );
    expect(ix04.data[0]).toBe(MeridianV8Opcode.UpdateGlobalConfig);
    expect(ix04.data.length).toBe(1 + 48);

    const ix04Scale = buildUpdateGlobalConfigInstruction(
      { caller: pk(), globalConfig: pk(), governanceTimelock: pk() },
      { action: GOV_ACTION_ENABLE_DOLLAR_SCALE }
    );
    expect(ix04Scale.data[1]).toBe(GOV_ACTION_ENABLE_DOLLAR_SCALE);

    const sweepSlab = pk();
    const ix04SweepWithSlab = buildUpdateGlobalConfigInstruction(
      {
        caller: pk(),
        globalConfig: pk(),
        governanceTimelock: pk(),
        marketOrHyperMarket: pk(),
        vaultUsdc: pk(),
        destUsdc: pk(),
        tokenProgram: pk(),
        orderbookSlab: sweepSlab,
      },
      { action: GOV_ACTION_SWEEP_PROTOCOL_FEES }
    );
    expect(ix04SweepWithSlab.data[0]).toBe(MeridianV8Opcode.UpdateGlobalConfig);
    expect(ix04SweepWithSlab.data[1]).toBe(GOV_ACTION_SWEEP_PROTOCOL_FEES);
    expect(ix04SweepWithSlab.keys.length).toBe(8);
    expect(ix04SweepWithSlab.keys[7]!.pubkey.equals(sweepSlab)).toBe(true);
    expect(ix04SweepWithSlab.keys[7]!.isSigner).toBe(false);
    expect(ix04SweepWithSlab.keys[7]!.isWritable).toBe(true);

    const ix05Withdraw = buildVaultLpDepositOrWithdrawInstruction(
      {
        lpAuthority: pk(),
        globalConfig: pk(),
        liquidityVault: pk(),
        lpMargin: pk(),
        lpPosition: pk(),
      },
      {
        vaultKind: 0,
        marketId: 0,
        depositAmountMicroUsdc: 50_000_000n,
        isWithdraw: true,
      }
    );
    expect(ix05Withdraw.data[0]).toBe(MeridianOpcode.InitOrFundLiquidityVault);
    expect(ix05Withdraw.data.length).toBe(1 + 20 + 8);
    expect(ix05Withdraw.data[21]).toBe(1);

    const ix06 = buildInitHyperSimplexMarketInstruction(
      {
        creator: pk(),
        globalConfig: pk(),
        hyperMarket: pk(),
        creatorMargin: pk(),
        creatorHyperPos: pk(),
      },
      {
        eventId: 1001,
        nOutcomes: 36,
        resolutionKind: 2,
        bump: 251,
        expiryTsS: 1_900_000_000n,
        initialBMicro: 500_000_000n,
        initialSubsidyMicro: 2_000_000_000n,
        creatorBondMicro: 100_000_000n,
        resolutionSpecHash: hash32,
      }
    );
    expect(ix06.data[0]).toBe(MeridianV8Opcode.InitHyperSimplexMarket);
    expect(ix06.data.length).toBe(1 + 88);

    const ix07 = buildInitCompactBinaryMarketInstruction(
      {
        creatorOrPayer: pk(),
        globalConfig: pk(),
        marketOrHyperMarket: pk(),
        compactSlab: pk(),
        creatorMargin: pk(),
      },
      {
        marketId: 800,
        resolutionKind: 2,
        marketBump: 250,
        slabBump: 249,
        expiryTsS: 1_900_000_000n,
        bondMicroUsdc: 100_000_000n,
        resolutionSpecHash: hash32,
      }
    );
    expect(ix07.data[0]).toBe(MeridianV8Opcode.InitCompactBinaryMarket);
    expect(ix07.data.length).toBe(1 + 96);

    const ix08 = buildResolveHyperSimplexInstruction(
      { caller: pk(), globalConfig: pk(), hyperMarket: pk() },
      { action: HYPER_RESOLVE_DCR_PROPOSE, outcomeIdx: 7, evidenceHash: hash32 }
    );
    expect(ix08.data[0]).toBe(MeridianV8Opcode.ResolveOrEliminateHyperSimplex);
    expect(ix08.data.length).toBe(1 + 48);

    // BUG-21 regression: councilMerkleProof MUST write 1-byte depth prefix before sibling hashes!
    const ix08Proof0 = buildResolveHyperSimplexInstruction(
      { caller: pk(), globalConfig: pk(), hyperMarket: pk() },
      { action: HYPER_RESOLVE_DCR_PROPOSE, outcomeIdx: 7, councilMerkleProof: [] }
    );
    expect(ix08Proof0.data.length).toBe(1 + 48 + 1);
    expect(ix08Proof0.data[1 + 48]).toBe(0);
    const ix08Proof1 = buildResolveHyperSimplexInstruction(
      { caller: pk(), globalConfig: pk(), hyperMarket: pk() },
      { action: HYPER_RESOLVE_DCR_PROPOSE, outcomeIdx: 7, councilMerkleProof: [hash32] }
    );
    expect(ix08Proof1.data.length).toBe(1 + 48 + 1 + 32);
    expect(ix08Proof1.data[1 + 48]).toBe(1);
    expect(ix08Proof1.data[1 + 49]).toBe(hash32[0]);

    const ix09 = buildCloseAccountRentInstruction(
      { authorityOrPayer: pk(), recipient: pk(), targetPda: pk(), companionPda: pk(), companionWritable: true },
      { targetKind: CLOSE_TARGET_MARKET_AND_SLAB, marketId: 800 }
    );
    expect(ix09.data[0]).toBe(MeridianV8Opcode.CloseAccountRent);
    expect(ix09.data.length).toBe(1 + 8);
    expect(ix09.keys.length).toBe(4);

    const ix09Hyper = buildCloseAccountRentInstruction(
      { authorityOrPayer: pk(), recipient: pk(), targetPda: pk() },
      { targetKind: CLOSE_TARGET_HYPER_MARKET, eventId: 1001 }
    );
    expect(ix09Hyper.keys.length).toBe(3);

    const ix13 = buildSweepEvictedOrphansInstruction(
      { keeper: pk(), marketState: pk(), orderbookSlab: pk(), ownerMargins: [pk(), pk()] },
      16
    );
    expect(ix13.data[0]).toBe(MeridianV8Opcode.SweepEvictedOrphans);
    expect(ix13.data.length).toBe(1 + 4);

    const ix33 = buildPlaceCompactSlabOrderInstruction(
      {
        traderOrDelegate: pk(),
        globalConfig: pk(),
        marketOrHyperMarket: pk(),
        compactSlab: pk(),
        marginAccount: pk(),
      },
      { side: 1, isNo: 0, priceCents: 45, qtyLots: 50n, clientId: 123n }
    );
    expect(ix33.data[0]).toBe(MeridianV8Opcode.PlaceCompactSlabOrder);
    expect(ix33.data.length).toBe(1 + 20);

    const ix34 = buildManageHyperSimplexLiquidityInstruction(
      {
        lp: pk(),
        globalConfig: pk(),
        hyperMarket: pk(),
        lpMargin: pk(),
        lpHyperPos: pk(),
      },
      { isDeposit: 1, posBump: 244, shareAmount: 500_000_000n }
    );
    expect(ix34.data[0]).toBe(MeridianV8Opcode.ManageHyperSimplexLiquidity);
    expect(ix34.data.length).toBe(1 + 16);

    const ix48 = buildExecuteHyperSimplexTradeInstruction(
      {
        trader: pk(),
        globalConfig: pk(),
        hyperMarket: pk(),
        traderMargin: pk(),
        traderHyperPos: pk(),
      },
      { outcomeIdx: 12, side: 1, isNo: 0, posBump: 244, qtyMicro: 10_000_000n }
    );
    expect(ix48.data[0]).toBe(MeridianV8Opcode.ExecuteHyperSimplexTrade);
    expect(ix48.data.length).toBe(1 + 24);

    const ix49 = buildRedeemHyperSimplexPositionInstruction(
      { trader: pk(), hyperMarket: pk(), traderMargin: pk(), traderHyperPos: pk() },
      { eventId: 1001, subaccountId: 0 }
    );
    expect(ix49.data[0]).toBe(MeridianV8Opcode.RedeemHyperSimplexPosition);
    expect(ix49.data.length).toBe(1 + 8);

    const ix4a = buildExecuteCompactSlabTradeInstruction(
      {
        taker: pk(),
        globalConfig: pk(),
        marketOrHyperMarket: pk(),
        compactSlab: pk(),
        takerMargin: pk(),
        makerAccounts: [pk()],
      },
      { side: 1, isNo: 0, limitPriceCents: 60, maxLots: 10n }
    );
    expect(ix4a.data[0]).toBe(MeridianV8Opcode.ExecuteCompactSlabTrade);
    expect(ix4a.data.length).toBe(1 + 12);

    // P1-6 fix: 0x47:7 EMERGENCY_VOID passes optional primaryMargin & victimMargin for DCR bond refund
    const proposerMargin = pk();
    const challengerMargin = pk();
    const ixVoid = buildManageMicroSlabInstruction(
      {
        signer: pk(),
        globalConfig: pk(),
        marketState: pk(),
        orderbookSlab: pk(),
        primaryMargin: proposerMargin,
        victimMargin: challengerMargin,
      },
      { action: MICRO_ACTION_EMERGENCY_VOID, amountMicroUsdc: 0n }
    );
    expect(ixVoid.keys.some((k) => k.pubkey.equals(proposerMargin))).toBe(true);
    expect(ixVoid.keys.some((k) => k.pubkey.equals(challengerMargin))).toBe(true);

    // P1-1: V2 VRF message is 96 bytes with SHA-256 payload commitment
    const vrfV2 = encodeRpiVrfAttestationMessageV2({
      marketPubkey: pk(),
      slot: 12345n,
      vrfBatchSeq: 7n,
      batchPayload: new Uint8Array([1, 2, 3, 4]),
    });
    expect(vrfV2.length).toBe(96);
  });

  test("decodes HyperSimplexMarket, HyperSimplexPosition, CompactBinarySlab, GovernanceTimelock & MeridianError", () => {
    const hmBuf = new Uint8Array(HYPER_SIMPLEX_MARKET_SIZE);
    const hmView = new DataView(hmBuf.buffer);
    hmView.setBigUint64(0x000, DISC_HYPER_SIMPLEX_MARKET, true);
    hmView.setBigUint64(0x0b0, 500_000_000n, true); // b_micro_q64 high 64 bits
    hmView.setBigUint64(0x0c8, 1_800_000_000n, true); // total_minted_micro_sets
    hmView.setUint32(0x148, 777, true); // event_id
    hmView.setUint8(0x156, 3); // n_outcomes = 3
    hmView.setBigUint64(0x200, 1_000_000_000n, true);
    hmView.setBigUint64(0x208, 1_000_000_000n, true);
    hmView.setBigUint64(0x210, 1_000_000_000n, true);
    hmView.setUint16(0x400, 3334, true);
    hmView.setUint16(0x402, 3333, true);
    hmView.setUint16(0x404, 3333, true);

    const hm = decodeHyperSimplexMarket(hmBuf);
    expect(hm.eventId).toBe(777);
    expect(hm.nOutcomes).toBe(3);
    expect(hm.cachedProbBps).toEqual([3334, 3333, 3333]);
    expect(hm.netVaultUsdcMicro).toBe(1_800_000_000n);

    const quote = quoteHyperSimplexBuyYes({
      poolYesMicro: hm.poolYesMicro,
      eliminatedMask: 0n,
      bMicroQ64: hm.bMicroQ64,
      outcomeIdx: 0,
      qtyMicro: 10_000_000n,
      takerFeeBps: 15,
    });
    expect(quote.grossCostMicro).toBeGreaterThan(3_300_000n);
    expect(quote.grossCostMicro).toBeLessThan(3_600_000n);

    const posBuf = new Uint8Array(HYPER_SIMPLEX_POSITION_SIZE);
    const posView = new DataView(posBuf.buffer);
    posView.setBigUint64(0x000, DISC_HYPER_SIMPLEX_POSITION, true);
    posView.setUint32(0x048, 777, true);
    posView.setBigUint64(0x080, 10_000_000n, true);
    const pos = decodeHyperSimplexPosition(posBuf);
    expect(pos.eventId).toBe(777);
    expect(pos.yesMicro[0]).toBe(10_000_000n);

    const csBuf = new Uint8Array(COMPACT_SLAB_SIZE);
    const csView = new DataView(csBuf.buffer);
    csView.setBigUint64(0x000, DISC_COMPACT_SLAB, true);
    csView.setUint16(0x048, 800, true);
    csView.setBigUint64(0x0f0, 1n << 45n, true); // bid @ 45c
    csView.setBigUint64(0x100, 1n << 48n, true); // ask @ 48c
    const cs = decodeCompactBinarySlab(csBuf);
    expect(cs.marketId).toBe(800);
    expect(cs.bestBidCents).toBe(45);
    expect(cs.bestAskCents).toBe(48);

    const govBuf = new Uint8Array(GOVERNANCE_TIMELOCK_SIZE);
    const govView = new DataView(govBuf.buffer);
    govView.setBigUint64(0x000, DISC_GOVERNANCE_TIMELOCK, true);
    govView.setBigInt64(0x078, 86_400n, true);
    const gov = decodeGovernanceTimelock(govBuf);
    expect(gov.timelockDelayS).toBe(86_400n);

    // P1-6: Exact 1-to-1 MeridianError code table parity with `crates/meridian-core/src/error.rs`
    expect(
      decodeMeridianErrorMessage(new Error("Transaction failed: custom program error: 0x177b"))
    ).toContain("Orderbook slab is full");
    expect(
      decodeMeridianErrorMessage(new Error("Transaction failed: custom program error: 0x177c"))
    ).toContain("Order not found");
    expect(
      decodeMeridianErrorMessage(new Error("MeridianError::Custom(6030)"))
    ).toContain("MarketState");
  });
});
