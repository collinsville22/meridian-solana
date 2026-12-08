import { describe, expect, test } from "bun:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  BAM_ACE_MAX_MAKER_REBATE_BOOST_BPS,
  BAM_FLAG_ENABLED,
  BAM_FLAG_PRIORITY_REBATE,
  BAM_FLAG_REQUIRE_TIP_FLOOR,
  BAM_VALID_FLAGS_MASK,
  DEVNET_CLEARING_PROGRAM_ID_STR,
  DEVNET_STRUCTURED_PROGRAM_ID_STR,
  DISC_GLOBAL_CONFIG,
  DISC_GOVERNANCE_TIMELOCK,
  DISC_NOTE_RECEIPT_ACCOUNT,
  DISC_OP_AMM_POOL_STATE,
  DISC_SERIES_POOL_BINDING,
  DISC_STRUCTURED_NOTE_SERIES,
  DISC_TRANCHE_VAULT,
  FinalizeEpoch,
  GLOBAL_BAM_FLAGS_MASK,
  GLOBAL_CONFIG_SIZE,
  GLOBAL_FLAG_BAM_ENABLED,
  GLOBAL_FLAG_BAM_PRIORITY_REBATE,
  GLOBAL_FLAG_BAM_REQUIRE_TIP_FLOOR,
  GLOBAL_FLAG_FLOAT_DOLLAR_SCALE,
  GOVERNANCE_TIMELOCK_SIZE,
  GOV_ACTION_SET_BAM_ACE_CONFIG,
  MICRO_ACTION_EMERGENCY_VOID,
  MeridianV8Opcode,
  NO_ED25519_IX,
  NOTE_RECEIPT_ACCOUNT_SIZE,
  OP_AMM_POOL_STATE_SIZE,
  RECEIPT_POOL_FLAG_BOUND,
  RECEIPT_POOL_FLAG_CAP_TRACKED,
  SEED_SERIES_POOL,
  SERIES_EARLY_EXIT_FEE_BPS_MASK,
  SERIES_FEE_FLAG_CAP_TRACKED,
  SERIES_FEE_FLAG_POOL_BOUND,
  SERIES_POOL_BINDING_SIZE,
  SPL_TOKEN_PROGRAM_ID,
  STAGE2_AND_STRUCTURED_DISCRIMINATOR_ASCII,
  STRUCTURED_NOTE_SERIES_SIZE,
  STRUCTURED_PROGRAM_ID,
  Stage2Opcode,
  StructuredOpcode,
  TRANCHE_ADMIN_SET_TVL_CAP,
  TRANCHE_DUST_SWEEP_SHARES,
  TRANCHE_SUBOP_UPDATE_GATE_AND_IV,
  TRANCHE_VAULT_SIZE,
  TrancheKind,
  buildManageMicroSlabInstruction,
  buildManageTrancheVaultInstruction,
  buildMintStructuredNoteInstruction,
  buildRedeemStructuredNoteInstruction,
  buildRevealAndClearGenesisBatchInstruction,
  buildSetBamAceConfigInstruction,
  buildSetTrancheTvlCapInstruction,
  buildUpdateGlobalConfigInstruction,
  buildUpdateOpAmmPoolInstruction,
  decodeGlobalConfig,
  decodeGovernanceTimelock,
  decodeNoteReceiptAccount,
  decodeOpAmmPoolState,
  decodeSeriesPoolBinding,
  decodeStructuredNoteSeries,
  decodeTrancheVaultState,
  deriveSeriesPoolBindingPda,
  encodeInitOpAmmPoolIx,
  encodeSetBamAceConfigIx,
  encodeUpdateGlobalConfigIx,
  encodeUpdateOpAmmPoolIx,
  getGlobalBamAceTierFlags,
  isGlobalDollarFloatScale,
} from "../src/index.js";

describe("Phase 2 SDK Rust-ABI Parity (TVL Caps, BAM/ACE Governance, Dollar Scale & 0x85 opAmmPool)", () => {
  test("constants match Rust state.rs, payloads.rs, and stage2_payloads.rs bit-for-bit", () => {
    expect(TRANCHE_ADMIN_SET_TVL_CAP).toBe(3);
    expect(GOV_ACTION_SET_BAM_ACE_CONFIG).toBe(10);
    expect(BAM_FLAG_ENABLED).toBe(1 << 0);
    expect(BAM_FLAG_PRIORITY_REBATE).toBe(1 << 1);
    expect(BAM_FLAG_REQUIRE_TIP_FLOOR).toBe(1 << 2);
    expect(BAM_VALID_FLAGS_MASK).toBe(0x07);
    expect(BAM_ACE_MAX_MAKER_REBATE_BOOST_BPS).toBe(10);
    expect(GLOBAL_FLAG_BAM_ENABLED).toBe(1 << 3);
    expect(GLOBAL_FLAG_BAM_PRIORITY_REBATE).toBe(1 << 4);
    expect(GLOBAL_FLAG_BAM_REQUIRE_TIP_FLOOR).toBe(1 << 5);
    expect(GLOBAL_BAM_FLAGS_MASK).toBe(0x38);
    expect(GLOBAL_FLAG_FLOAT_DOLLAR_SCALE).toBe(1 << 7);
  });

  test("decodeTrancheVaultState decodes depositTvlCapMicro at exact byte offset 456..464", () => {
    const buf = new Uint8Array(TRANCHE_VAULT_SIZE);
    const v = new DataView(buf.buffer);
    v.setBigUint64(0, DISC_TRANCHE_VAULT, true);
    v.setUint8(172, TrancheKind.MusdSenior);
    v.setBigUint64(456, 25_000_000_000_000n, true); // $25M progressive cap

    const dec = decodeTrancheVaultState(buf);
    expect(dec.trancheKind).toBe(TrancheKind.MusdSenior);
    expect(dec.depositTvlCapMicro).toBe(25_000_000_000_000n);
  });

  test("decodeOpAmmPoolState decodes maxPoolTvlCapMicro @0x170 and activeUnderwrittenPrincipalMicro @0x178", () => {
    const buf = new Uint8Array(OP_AMM_POOL_STATE_SIZE);
    const v = new DataView(buf.buffer);
    v.setBigUint64(0, DISC_OP_AMM_POOL_STATE, true);
    v.setUint16(0x048, 2, true); // pool_id
    v.setBigUint64(0x168, 99n, true); // rfq_replay_nonce_epoch
    v.setBigUint64(0x170, 10_000_000_000_000n, true); // max_pool_tvl_cap_micro ($10M)
    v.setBigUint64(0x178, 3_450_000_000_000n, true); // active_underwritten_principal_micro ($3.45M)

    const dec = decodeOpAmmPoolState(buf);
    expect(dec.poolId).toBe(2);
    expect(dec.rfqReplayNonceEpoch).toBe(99n);
    expect(dec.maxPoolTvlCapMicro).toBe(10_000_000_000_000n);
    expect(dec.activeUnderwrittenPrincipalMicro).toBe(3_450_000_000_000n);
  });

  test("decodeGlobalConfig exposes isDollarFloatScale (bit 7) and bamAceTierFlags (bits 3..=5 >> 3)", () => {
    const buf = new Uint8Array(GLOBAL_CONFIG_SIZE);
    const v = new DataView(buf.buffer);
    v.setBigUint64(0, DISC_GLOBAL_CONFIG, true);
    // pause bit 0 + BAM_ENABLED + BAM_REQUIRE_TIP_FLOOR + FLOAT_DOLLAR_SCALE
    const rawFlags =
      (1 << 0) |
      GLOBAL_FLAG_BAM_ENABLED |
      GLOBAL_FLAG_BAM_REQUIRE_TIP_FLOOR |
      GLOBAL_FLAG_FLOAT_DOLLAR_SCALE;
    v.setUint8(0x1f0, rawFlags);
    // total_borrowed_usdc_cents = 500 -> $500 in dollar scale (500 * 1_000_000)
    v.setUint32(0x1f5, 500, true);
    // protocol_usdc_float_cents = 2_000 -> $2,000 in dollar scale
    v.setUint16(0x1f9, 2_000, true);
    v.setUint16(0x1fe, 0, true);

    const dec = decodeGlobalConfig(buf);
    expect(dec.globalPauseFlags).toBe(rawFlags);
    expect(dec.isDollarFloatScale).toBe(true);
    expect(isGlobalDollarFloatScale(rawFlags)).toBe(true);
    expect(dec.bamAceTierFlags).toBe(BAM_FLAG_ENABLED | BAM_FLAG_REQUIRE_TIP_FLOOR);
    expect(getGlobalBamAceTierFlags(rawFlags)).toBe(0x05);
    expect(dec.totalBorrowedUsdcMicro).toBe(500_000_000n);
    expect(dec.protocolUsdcFloatMicro).toBe(2_000_000_000n);

    // Cent-scale default when bit 7 is cleared
    v.setUint8(0x1f0, GLOBAL_FLAG_BAM_ENABLED | GLOBAL_FLAG_BAM_PRIORITY_REBATE);
    const centDec = decodeGlobalConfig(buf);
    expect(centDec.isDollarFloatScale).toBe(false);
    expect(centDec.bamAceTierFlags).toBe(BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE);
    expect(centDec.totalBorrowedUsdcMicro).toBe(5_000_000n); // 500 cents = $5.00
  });

  test("decodeGovernanceTimelock decodes packed 64-bit BAM/ACE config word at @136..144 (_reserved[0])", () => {
    const buf = new Uint8Array(GOVERNANCE_TIMELOCK_SIZE);
    const v = new DataView(buf.buffer);
    v.setBigUint64(0, DISC_GOVERNANCE_TIMELOCK, true);
    const tierFlags = BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE | BAM_FLAG_REQUIRE_TIP_FLOOR; // 0x07
    const boostBps = 8; // <= 10
    const minTipK = 250; // 250_000 lamports
    const packed =
      BigInt(tierFlags) | (BigInt(boostBps) << 8n) | (BigInt(minTipK) << 16n);
    v.setBigUint64(136, packed, true);

    const dec = decodeGovernanceTimelock(buf);
    expect(dec.bamAceConfigWord).toBe(packed);
    expect(dec.bamAceTierFlags).toBe(tierFlags);
    expect(dec.bamAceMakerRebateBoostBps).toBe(boostBps);
    expect(dec.bamAceMinTipLamportsK).toBe(minTipK);
    expect(dec.bamAceMinTipLamports).toBe(250_000n);
  });

  test("GOV_ACTION_SET_BAM_ACE_CONFIG (10) packs slot_idx/u8_arg/amount_or_delay matching governance.rs", () => {
    const tierFlags = BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE;
    const boostBps = 10;
    const minTipK = 1_500;

    // 1. Semantic alias form via encodeUpdateGlobalConfigIx
    const ixDataA = encodeUpdateGlobalConfigIx({
      action: GOV_ACTION_SET_BAM_ACE_CONFIG,
      bamAceTierFlags: tierFlags,
      bamAceMakerRebateBoostBps: boostBps,
      bamAceMinTipLamportsK: minTipK,
      timelockBump: 253,
    });
    // 2. Convenience helper encodeSetBamAceConfigIx
    const ixDataB = encodeSetBamAceConfigIx({
      tierFlags,
      makerRebateBoostBps: boostBps,
      minTipLamportsK: minTipK,
      timelockBump: 253,
    });

    expect(ixDataA.byteLength).toBe(49);
    expect(Buffer.from(ixDataA).equals(Buffer.from(ixDataB))).toBe(true);
    const v = new DataView(ixDataA.buffer);
    expect(ixDataA[0]).toBe(MeridianV8Opcode.UpdateGlobalConfig); // 0x04
    expect(ixDataA[1]).toBe(10); // action = GOV_ACTION_SET_BAM_ACE_CONFIG
    expect(ixDataA[2]).toBe(boostBps); // slot_idx = maker_rebate_boost_bps
    expect(ixDataA[3]).toBe(tierFlags); // u8_arg = tier_flags
    expect(ixDataA[4]).toBe(253); // timelock_bump
    expect(v.getBigUint64(1 + 8, true)).toBe(BigInt(minTipK)); // amount_or_delay = min_tip_lamports_k

    // Builder parity
    const admin = Keypair.generate().publicKey;
    const globalConfig = Keypair.generate().publicKey;
    const timelock = Keypair.generate().publicKey;
    const ixBuilt = buildSetBamAceConfigInstruction(
      { admin, globalConfig, governanceTimelock: timelock },
      { tierFlags, makerRebateBoostBps: boostBps, minTipLamportsK: minTipK, timelockBump: 253 }
    );
    const ixDirect = buildUpdateGlobalConfigInstruction(
      { caller: admin, globalConfig, governanceTimelock: timelock },
      {
        action: GOV_ACTION_SET_BAM_ACE_CONFIG,
        slotIdx: boostBps,
        u8Arg: tierFlags,
        timelockBump: 253,
        amountOrDelay: BigInt(minTipK),
      }
    );
    expect(Buffer.from(ixBuilt.data).equals(Buffer.from(ixDirect.data))).toBe(true);
    expect(ixBuilt.keys.length).toBe(3);

    // Validation bounds: boost > 10, unknown flags, u16 overflow rejected
    expect(() =>
      encodeSetBamAceConfigIx({ tierFlags: BAM_FLAG_ENABLED, makerRebateBoostBps: 11, minTipLamportsK: 0 })
    ).toThrow();
    expect(() =>
      encodeSetBamAceConfigIx({ tierFlags: 0x08, makerRebateBoostBps: 5, minTipLamportsK: 0 })
    ).toThrow();
    expect(() =>
      encodeSetBamAceConfigIx({ tierFlags: BAM_FLAG_ENABLED, makerRebateBoostBps: 5, minTipLamportsK: 70_000 })
    ).toThrow();
  });

  test("0x80 InitOpAmmPool & 0x86 UpdateOpAmmPool encode optional trailing TVL cap and active principal sync", () => {
    const initBase = {
      poolId: 1,
      riskGroupId: 0,
      bump: 254,
      minDigitalCliffTauMin: 30,
      eMlpMicro: 1_000_000_000_000n,
      sviAQ64: 1n,
      sviBQ64: 2n,
      sviRhoQ64: -3n,
      sviMQ64: 4n,
      sviSigmaQ64: 5n,
      rfRateQ64: 6n,
      qYieldQ64: 7n,
    };
    const rawInit129 = encodeInitOpAmmPoolIx(initBase);
    expect(rawInit129.byteLength).toBe(129);
    expect(rawInit129[0]).toBe(StructuredOpcode.InitOpAmmPool);

    const rawInit137 = encodeInitOpAmmPoolIx({
      ...initBase,
      maxPoolTvlCapMicro: 50_000_000_000_000n,
    });
    expect(rawInit137.byteLength).toBe(137);
    expect(new DataView(rawInit137.buffer).getBigUint64(129, true)).toBe(50_000_000_000_000n);

    const updBase = {
      sviAQ64: 1n,
      sviBQ64: 2n,
      sviRhoQ64: -3n,
      sviMQ64: 4n,
      sviSigmaQ64: 5n,
      rfRateQ64: 6n,
      qYieldQ64: 7n,
      eMlpMicro: 2_000_000_000_000n,
      isPaused: false,
      minDigitalCliffTauMin: 30,
    };
    const rawUpd129 = encodeUpdateOpAmmPoolIx(updBase);
    expect(rawUpd129.byteLength).toBe(129);
    expect(rawUpd129[0]).toBe(StructuredOpcode.UpdateOpAmmPool);

    const rawUpd137 = encodeUpdateOpAmmPoolIx({
      ...updBase,
      maxPoolTvlCapMicro: 75_000_000_000_000n,
    });
    expect(rawUpd137.byteLength).toBe(137);
    expect(new DataView(rawUpd137.buffer).getBigUint64(129, true)).toBe(75_000_000_000_000n);

    const rawUpd145 = encodeUpdateOpAmmPoolIx({
      ...updBase,
      maxPoolTvlCapMicro: 75_000_000_000_000n,
      activeUnderwrittenPrincipalMicro: 12_500_000_000_000n,
    });
    expect(rawUpd145.byteLength).toBe(145);
    const uv = new DataView(rawUpd145.buffer);
    expect(uv.getBigUint64(129, true)).toBe(75_000_000_000_000n);
    expect(uv.getBigUint64(137, true)).toBe(12_500_000_000_000n);
  });

  test("0x85 RedeemStructuredNote appends optional trailing writable opAmmPool in both 13-acct and 15-acct modes", () => {
    const baseAccts = {
      user: Keypair.generate().publicKey,
      userUsdcAta: Keypair.generate().publicKey,
      userReceiptAta: Keypair.generate().publicKey,
      noteReceiptPda: Keypair.generate().publicKey,
      seriesPda: Keypair.generate().publicKey,
      seriesAuthPda: Keypair.generate().publicKey,
      receiptMint: Keypair.generate().publicKey,
      seriesUsdcVault: Keypair.generate().publicKey,
      seriesMarginPda: Keypair.generate().publicKey,
      globalConfig: Keypair.generate().publicKey,
      insuranceVault: Keypair.generate().publicKey,
    };
    const opAmmPool = Keypair.generate().publicKey;

    const ix13 = buildRedeemStructuredNoteInstruction(baseAccts, { shares: 1_000_000n });
    expect(ix13.keys.length).toBe(13);

    const ix14WithPool = buildRedeemStructuredNoteInstruction(
      { ...baseAccts, opAmmPool },
      { shares: 1_000_000n, lazerEd25519Ix: NO_ED25519_IX }
    );
    expect(ix14WithPool.keys.length).toBe(14);
    expect(ix14WithPool.keys[13]!.pubkey.equals(opAmmPool)).toBe(true);
    expect(ix14WithPool.keys[13]!.isWritable).toBe(true);
    expect(ix14WithPool.keys[13]!.isSigner).toBe(false);

    const ix16WithLazerAndPool = buildRedeemStructuredNoteInstruction(
      { ...baseAccts, opAmmPool },
      { shares: 1_000_000n, lazerEd25519Ix: 0 }
    );
    expect(ix16WithLazerAndPool.keys.length).toBe(16);
    expect(ix16WithLazerAndPool.keys[15]!.pubkey.equals(opAmmPool)).toBe(true);
    expect(ix16WithLazerAndPool.keys[15]!.isWritable).toBe(true);
  });

  test("buildSetTrancheTvlCapInstruction encodes 0x35:5 with ticketId=3n and amountOrShares=depositTvlCapMicro", () => {
    const globalConfig = Keypair.generate().publicKey;
    const adminAuthority = Keypair.generate().publicKey;
    const trancheVault = Keypair.generate().publicKey;
    const cap = 5_000_000_000_000n;

    const ix = buildSetTrancheTvlCapInstruction(
      { globalConfig, adminAuthority, trancheVault },
      { trancheKind: TrancheKind.MLp, depositTvlCapMicro: cap }
    );
    const ixManual = buildManageTrancheVaultInstruction(
      { globalConfig, caller: adminAuthority, trancheVault },
      {
        subOp: TRANCHE_SUBOP_UPDATE_GATE_AND_IV,
        trancheKind: TrancheKind.MLp,
        amountOrShares: cap,
        ticketId: 3n,
      }
    );

    expect(ix.data.byteLength).toBe(41);
    expect(Buffer.from(ix.data).equals(Buffer.from(ixManual.data))).toBe(true);
    const v = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
    expect(ix.data[0]).toBe(Stage2Opcode.ManageTrancheVault); // 0x35
    expect(ix.data[1]).toBe(TRANCHE_SUBOP_UPDATE_GATE_AND_IV); // 5
    expect(ix.data[2]).toBe(TrancheKind.MLp); // 2
    expect(v.getBigUint64(1 + 0x08, true)).toBe(cap);
    expect(v.getBigUint64(1 + 0x10, true)).toBe(3n);
    expect(ix.keys.length).toBe(3);
    expect(ix.keys[1]!.isSigner).toBe(true);
    expect(ix.keys[2]!.isWritable).toBe(true);
  });

  test("0x47:7 EMERGENCY_VOID marks anchorMarket writable and appends splVoidRefundAccounts matching processor.rs", () => {
    const signer = Keypair.generate().publicKey;
    const globalConfig = Keypair.generate().publicKey;
    const marketState = Keypair.generate().publicKey;
    const orderbookSlab = Keypair.generate().publicKey;
    const anchorMarket = Keypair.generate().publicKey;
    const marketUsdcVault = Keypair.generate().publicKey;
    const proposerUsdcAta = Keypair.generate().publicKey;
    const challengerUsdcAta = Keypair.generate().publicKey;
    const customTokenProgram = Keypair.generate().publicKey;

    const ixFull = buildManageMicroSlabInstruction(
      {
        signer,
        globalConfig,
        marketState,
        orderbookSlab,
        anchorMarket,
        splVoidRefundAccounts: {
          marketUsdcVault,
          proposerUsdcAta,
          challengerUsdcAta,
        },
      },
      { action: MICRO_ACTION_EMERGENCY_VOID }
    );
    expect(ixFull.keys.length).toBe(9);
    expect(ixFull.keys[4]!.pubkey.equals(anchorMarket)).toBe(true);
    expect(ixFull.keys[4]!.isWritable).toBe(true);
    expect(ixFull.keys[4]!.isSigner).toBe(false);
    expect(ixFull.keys[5]!.pubkey.equals(marketUsdcVault)).toBe(true);
    expect(ixFull.keys[5]!.isWritable).toBe(true);
    expect(ixFull.keys[6]!.pubkey.equals(SPL_TOKEN_PROGRAM_ID)).toBe(true);
    expect(ixFull.keys[6]!.isWritable).toBe(false);
    expect(ixFull.keys[7]!.pubkey.equals(proposerUsdcAta)).toBe(true);
    expect(ixFull.keys[7]!.isWritable).toBe(true);
    expect(ixFull.keys[8]!.pubkey.equals(challengerUsdcAta)).toBe(true);
    expect(ixFull.keys[8]!.isWritable).toBe(true);

    // Same-owner dedup + custom tokenProgram override
    const ixSameOwner = buildManageMicroSlabInstruction(
      {
        signer,
        globalConfig,
        marketState,
        orderbookSlab,
        splVoidRefundAccounts: {
          marketUsdcVault,
          tokenProgram: customTokenProgram,
          proposerUsdcAta,
          challengerUsdcAta: proposerUsdcAta,
        },
      },
      { action: MICRO_ACTION_EMERGENCY_VOID }
    );
    expect(ixSameOwner.keys.length).toBe(7);
    expect(ixSameOwner.keys[4]!.pubkey.equals(marketUsdcVault)).toBe(true);
    expect(ixSameOwner.keys[4]!.isWritable).toBe(true);
    expect(ixSameOwner.keys[5]!.pubkey.equals(customTokenProgram)).toBe(true);
    expect(ixSameOwner.keys[5]!.isWritable).toBe(false);
    expect(ixSameOwner.keys[6]!.pubkey.equals(proposerUsdcAta)).toBe(true);
    expect(ixSameOwner.keys[6]!.isWritable).toBe(true);
  });

  test("0x86 buildUpdateOpAmmPoolInstruction appends optional read-only globalConfig at accounts[2]", () => {
    const authority = Keypair.generate().publicKey;
    const opAmmPool = Keypair.generate().publicKey;
    const globalConfig = Keypair.generate().publicKey;
    const args = {
      sviAQ64: 1n,
      sviBQ64: 2n,
      sviRhoQ64: -3n,
      sviMQ64: 4n,
      sviSigmaQ64: 5n,
      rfRateQ64: 6n,
      qYieldQ64: 7n,
      eMlpMicro: 2_000_000_000_000n,
      isPaused: false,
      minDigitalCliffTauMin: 30,
    };

    const ix2 = buildUpdateOpAmmPoolInstruction({ authority, opAmmPool }, args);
    expect(ix2.keys.length).toBe(2);
    expect(ix2.keys[0]!.pubkey.equals(authority)).toBe(true);
    expect(ix2.keys[0]!.isSigner).toBe(true);
    expect(ix2.keys[1]!.pubkey.equals(opAmmPool)).toBe(true);
    expect(ix2.keys[1]!.isWritable).toBe(true);

    const ix3 = buildUpdateOpAmmPoolInstruction({ authority, opAmmPool, globalConfig }, args);
    expect(ix3.keys.length).toBe(3);
    expect(ix3.keys[2]!.pubkey.equals(globalConfig)).toBe(true);
    expect(ix3.keys[2]!.isSigner).toBe(false);
    expect(ix3.keys[2]!.isWritable).toBe(false);
  });

  test("Devnet program IDs, TRANCHE_DUST_SWEEP_SHARES, and SeriesPoolBinding constants match Rust ABI", () => {
    expect(DEVNET_CLEARING_PROGRAM_ID_STR).toBe("6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG");
    expect(DEVNET_STRUCTURED_PROGRAM_ID_STR).toBe("6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq");
    expect(TRANCHE_DUST_SWEEP_SHARES).toBe(1_000_000n);
    expect(RECEIPT_POOL_FLAG_BOUND).toBe(1 << 0);
    expect(RECEIPT_POOL_FLAG_CAP_TRACKED).toBe(1 << 1);
    expect(SERIES_EARLY_EXIT_FEE_BPS_MASK).toBe(0x3fff);
    expect(SERIES_FEE_FLAG_CAP_TRACKED).toBe(1 << 14);
    expect(SERIES_FEE_FLAG_POOL_BOUND).toBe(1 << 15);
    expect(SEED_SERIES_POOL).toBe("meridian_series_pool");
    expect(DISC_SERIES_POOL_BINDING).toBe(0x0142_5053_4452_454dn);
    expect(SERIES_POOL_BINDING_SIZE).toBe(32);
  });

  test("decodeStructuredNoteSeries masks earlyExitFeeBps @0x0f4 and decodes pool-binding flags", () => {
    const buf = new Uint8Array(STRUCTURED_NOTE_SERIES_SIZE);
    const v = new DataView(buf.buffer);
    v.setBigUint64(0x000, DISC_STRUCTURED_NOTE_SERIES, true);
    v.setBigUint64(0x008, 777n, true);
    const rawFee = 125 | SERIES_FEE_FLAG_POOL_BOUND | SERIES_FEE_FLAG_CAP_TRACKED;
    v.setUint16(0x0f4, rawFee, true);

    const decBoth = decodeStructuredNoteSeries(buf);
    expect(decBoth.seriesId).toBe(777n);
    expect(decBoth.earlyExitFeeBps).toBe(125);
    expect(decBoth.seriesPoolBound).toBe(true);
    expect(decBoth.seriesPoolCapTracked).toBe(true);

    // Only POOL_BOUND set, CAP_TRACKED cleared
    v.setUint16(0x0f4, 250 | SERIES_FEE_FLAG_POOL_BOUND, true);
    const decBoundOnly = decodeStructuredNoteSeries(buf);
    expect(decBoundOnly.earlyExitFeeBps).toBe(250);
    expect(decBoundOnly.seriesPoolBound).toBe(true);
    expect(decBoundOnly.seriesPoolCapTracked).toBe(false);

    // Neither flag set
    v.setUint16(0x0f4, 75, true);
    const decPlain = decodeStructuredNoteSeries(buf);
    expect(decPlain.earlyExitFeeBps).toBe(75);
    expect(decPlain.seriesPoolBound).toBe(false);
    expect(decPlain.seriesPoolCapTracked).toBe(false);
  });

  test("decodeNoteReceiptAccount decodes boundPoolFlags @0xb3 and boundPoolId @0xb4", () => {
    const buf = new Uint8Array(NOTE_RECEIPT_ACCOUNT_SIZE);
    const v = new DataView(buf.buffer);
    v.setBigUint64(0x00, DISC_NOTE_RECEIPT_ACCOUNT, true);
    v.setBigUint64(0x48, 42n, true);
    v.setUint8(0xb2, 0x05); // flags
    v.setUint8(0xb3, RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED);
    v.setUint16(0xb4, 7, true);

    const dec = decodeNoteReceiptAccount(buf);
    expect(dec.seriesId).toBe(42n);
    expect(dec.flags).toBe(0x05);
    expect(dec.boundPoolFlags).toBe(RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED);
    expect(dec.boundPoolId).toBe(7);
  });

  test("decodeSeriesPoolBinding and deriveSeriesPoolBindingPda match exact 32 B layout and seeds", () => {
    const seriesPda = Keypair.generate().publicKey;
    const derived = deriveSeriesPoolBindingPda(seriesPda);
    const [expectedAddr, expectedBump] = PublicKey.findProgramAddressSync(
      [Buffer.from(SEED_SERIES_POOL), seriesPda.toBuffer()],
      STRUCTURED_PROGRAM_ID
    );
    expect(derived.address.equals(expectedAddr)).toBe(true);
    expect(derived.bump).toBe(expectedBump);

    const devnetProgram = new PublicKey(DEVNET_STRUCTURED_PROGRAM_ID_STR);
    const derivedDevnet = deriveSeriesPoolBindingPda(seriesPda, devnetProgram);
    const [expectedDevnetAddr, expectedDevnetBump] = PublicKey.findProgramAddressSync(
      [Buffer.from(SEED_SERIES_POOL), seriesPda.toBuffer()],
      devnetProgram
    );
    expect(derivedDevnet.address.equals(expectedDevnetAddr)).toBe(true);
    expect(derivedDevnet.bump).toBe(expectedDevnetBump);

    const buf = new Uint8Array(SERIES_POOL_BINDING_SIZE);
    const v = new DataView(buf.buffer);
    v.setBigUint64(0x00, DISC_SERIES_POOL_BINDING, true);
    v.setBigUint64(0x08, 1_337n, true);
    v.setUint16(0x10, 3, true);
    v.setUint8(0x12, RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED);
    v.setUint8(0x13, derived.bump);
    v.setBigUint64(0x18, 9_876_543_210n, true);

    const dec = decodeSeriesPoolBinding(buf);
    expect(dec.discriminator).toBe(DISC_SERIES_POOL_BINDING);
    expect(dec.seriesId).toBe(1_337n);
    expect(dec.boundPoolId).toBe(3);
    expect(dec.flags).toBe(RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED);
    expect(dec.bump).toBe(derived.bump);
    expect(dec.activePrincipalMicro).toBe(9_876_543_210n);
    expect(dec.isBound).toBe(true);
    expect(dec.isCapTracked).toBe(true);

    // Invalid discriminator rejected
    v.setBigUint64(0x00, 0n, true);
    expect(() => decodeSeriesPoolBinding(buf)).toThrow(/Invalid SeriesPoolBinding discriminator/);
  });

  test("0x82 MintStructuredNote and 0x85 RedeemStructuredNote append optional writable seriesPoolBinding", () => {
    const seriesPoolBinding = Keypair.generate().publicKey;
    const opAmmPool = Keypair.generate().publicKey;

    const mintBase = {
      user: Keypair.generate().publicKey,
      userUsdcAta: Keypair.generate().publicKey,
      userReceiptAta: Keypair.generate().publicKey,
      noteReceiptPda: Keypair.generate().publicKey,
      seriesPda: Keypair.generate().publicKey,
      seriesAuthPda: Keypair.generate().publicKey,
      receiptMint: Keypair.generate().publicKey,
      seriesUsdcVault: Keypair.generate().publicKey,
      opAmmPool,
      seriesMarginPda: Keypair.generate().publicKey,
      globalConfig: Keypair.generate().publicKey,
      insuranceVault: Keypair.generate().publicKey,
      lazerStorage: Keypair.generate().publicKey,
    };
    const mintArgs = { sharesToMint: 1_000_000n, maxTotalDebitMicro: 2_000_000n };

    const mint17 = buildMintStructuredNoteInstruction(mintBase, mintArgs);
    expect(mint17.keys.length).toBe(17);

    const mint18 = buildMintStructuredNoteInstruction(
      { ...mintBase, seriesPoolBinding },
      mintArgs
    );
    expect(mint18.keys.length).toBe(18);
    expect(mint18.keys[17]!.pubkey.equals(seriesPoolBinding)).toBe(true);
    expect(mint18.keys[17]!.isSigner).toBe(false);
    expect(mint18.keys[17]!.isWritable).toBe(true);

    const redeemBase = {
      user: Keypair.generate().publicKey,
      userUsdcAta: Keypair.generate().publicKey,
      userReceiptAta: Keypair.generate().publicKey,
      noteReceiptPda: Keypair.generate().publicKey,
      seriesPda: Keypair.generate().publicKey,
      seriesAuthPda: Keypair.generate().publicKey,
      receiptMint: Keypair.generate().publicKey,
      seriesUsdcVault: Keypair.generate().publicKey,
      seriesMarginPda: Keypair.generate().publicKey,
      globalConfig: Keypair.generate().publicKey,
      insuranceVault: Keypair.generate().publicKey,
    };

    const redeemWithBoth = buildRedeemStructuredNoteInstruction(
      { ...redeemBase, opAmmPool, seriesPoolBinding },
      { shares: 1_000_000n, lazerEd25519Ix: NO_ED25519_IX }
    );
    expect(redeemWithBoth.keys.length).toBe(15);
    expect(redeemWithBoth.keys[13]!.pubkey.equals(opAmmPool)).toBe(true);
    expect(redeemWithBoth.keys[13]!.isWritable).toBe(true);
    expect(redeemWithBoth.keys[14]!.pubkey.equals(seriesPoolBinding)).toBe(true);
    expect(redeemWithBoth.keys[14]!.isSigner).toBe(false);
    expect(redeemWithBoth.keys[14]!.isWritable).toBe(true);

    const redeemWithBindingOnly = buildRedeemStructuredNoteInstruction(
      { ...redeemBase, seriesPoolBinding },
      { shares: 1_000_000n, lazerEd25519Ix: 0 }
    );
    expect(redeemWithBindingOnly.keys.length).toBe(16);
    expect(redeemWithBindingOnly.keys[15]!.pubkey.equals(seriesPoolBinding)).toBe(true);
    expect(redeemWithBindingOnly.keys[15]!.isWritable).toBe(true);
  });

  test("0x8D:5 TeeOfflineSlash appends writable callerUsdcAta at keys[5] when items.length === 0", () => {
    const caller = Keypair.generate().publicKey;
    const auctionPda = Keypair.generate().publicKey;
    const auctionAuthPda = Keypair.generate().publicKey;
    const usdcVault = Keypair.generate().publicKey;
    const callerUsdcAta = Keypair.generate().publicKey;

    const ixWithBounty = buildRevealAndClearGenesisBatchInstruction(
      { caller, auctionPda, auctionAuthPda, usdcVault, callerUsdcAta },
      { finalizeEpoch: FinalizeEpoch.TeeOfflineSlash, items: [] }
    );
    expect(ixWithBounty.data[0]).toBe(StructuredOpcode.RevealAndClearGenesisBatch);
    expect(ixWithBounty.data[1]).toBe(0);
    expect(ixWithBounty.data[2]).toBe(0);
    expect(ixWithBounty.data[3]).toBe(FinalizeEpoch.TeeOfflineSlash);
    expect(ixWithBounty.keys.length).toBe(6);
    expect(ixWithBounty.keys[5]!.pubkey.equals(callerUsdcAta)).toBe(true);
    expect(ixWithBounty.keys[5]!.isSigner).toBe(false);
    expect(ixWithBounty.keys[5]!.isWritable).toBe(true);

    const ixNoAta = buildRevealAndClearGenesisBatchInstruction(
      { caller, auctionPda, auctionAuthPda, usdcVault },
      { finalizeEpoch: FinalizeEpoch.TeeOfflineSlash, items: [] }
    );
    expect(ixNoAta.keys.length).toBe(5);
  });

  test("[For P2-4b] STAGE2_AND_STRUCTURED_DISCRIMINATOR_ASCII.SeriesPoolBinding matches MERDSPB\\x01 and DISC_SERIES_POOL_BINDING", () => {
    const ascii = STAGE2_AND_STRUCTURED_DISCRIMINATOR_ASCII.SeriesPoolBinding;
    expect(ascii).toBe("MERDSPB\x01");
    expect(ascii.length).toBe(8);
    const bytes = new Uint8Array(8);
    for (let i = 0; i < 8; i += 1) {
      bytes[i] = ascii.charCodeAt(i);
    }
    const leU64 = new DataView(bytes.buffer).getBigUint64(0, true);
    expect(leU64).toBe(DISC_SERIES_POOL_BINDING);
  });
});
