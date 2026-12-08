import { describe, expect, test } from "bun:test";
import { Connection, Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import {
  COMPARE_GREATER_OR_EQUAL,
  COMPARE_IN_RANGE,
  COMPARE_LESS_OR_EQUAL,
  COMPARE_STRICTLY_LESS,
  DISC_MARKET_STATE,
  DISC_ORDERBOOK_SLAB,
  EQ_OP_FUNDING_RATE_EMA,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_RATIO,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MARKET_STATE_SIZE,
  MICRO_ACTION_EMERGENCY_VOID,
  MICRO_ACTION_GRADUATE,
  MICRO_ACTION_RECLAIM_BOND,
  MICRO_ACTION_RELEASE_FUNDING_CHILD,
  MICRO_FLAG_BOND_RECLAIMED,
  MICRO_FLAG_BOND_SLASHED,
  MICRO_FLAG_EMERGENCY_VOIDED,
  MICRO_FLAG_GRADUATED,
  MICRO_FLAG_ISOLATED,
  MICRO_FLAG_WIND_DOWN,
  MICRO_GRAD_BOND_LOCK_S,
  MICRO_MODE_MIRROR_MASK,
  MICRO_MIN_BOND_BINARY_MICRO_USDC,
  MICRO_MIN_BOND_MICRO_USDC,
  MICRO_MIN_BOND_SIMPLEX_MICRO_USDC,
  MeridianClient,
  ORDERBOOK_SLAB_SIZE,
  OR_FLAG_ENABLED,
  PROGRAM_ID,
  PYTH_FEED_CATALOG,
  RESOLUTION_NON_PARAMETRIC_DCR,
  RESOLUTION_PARAMETRIC_PYTH,
  SIMPLEX_FLAG_EMERGENCY_VOID,
  SIMPLEX_FLAG_ENABLED,
  SLAB_ALLOC_TX_COUNT,
  buildInitMarketAndSlabInstruction,
  buildManageMicroSlabInstruction,
  buildSettleParametricMarketInstruction,
  canonicalizeCommunityMetadata,
  computeMetadataHashBytes,
  computeMetadataHashHex,
  decodeMarketState,
  decodeSlabHeader,
  deriveGlobalConfigPda,
  deriveLpPositionPda,
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveMarketUsdcVaultPda,
  deriveOrderbookSlabPda,
  encodeInitMarketAndSlabIx,
  encodeManageMicroSlabIx,
  formatPythFeedLabel,
  getPythFeedById,
  type CommunityMarketMetadataV1,
} from "../src/index.js";

function baseInitArgs(overrides: Partial<Parameters<typeof encodeInitMarketAndSlabIx>[0]> = {}) {
  return {
    marketId: 0x8010,
    instrumentKind: INSTRUMENT_BINARY_OUTCOME,
    riskGroupId: 0,
    resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
    comparisonOp: COMPARE_GREATER_OR_EQUAL,
    bump: 255,
    vaultBump: 254,
    slabBump: 253,
    pythLazerFeedId: 6,
    baseTakerFeeBps: 10,
    baseMakerRebateBps: -2,
    ammFBaseBps: 30,
    initMarkProbOrPriceBps: 5_000,
    lotSizeMicroUsdc: 1_000_000n,
    expiryTsS: 1_800_000_000n,
    parametricStrikeMicroUsdc: 200_000_000n,
    ammInitialLLots: 500n,
    initDEffMicroUsdc: 0n,
    resolutionSpecHash: new Uint8Array(32),
    ...overrides,
  };
}

describe("MERIDIAN V6.2 Universal Permissionless Markets SDK", () => {
  test("PYTH_FEED_CATALOG exposes 33 verified live Crypto, Equity, FX & Commodity feeds with valid 64-hex Hermes IDs", () => {
    expect(PYTH_FEED_CATALOG.length).toBe(33);
    const ids = new Set<number>();
    for (const feed of PYTH_FEED_CATALOG) {
      expect(ids.has(feed.feedId)).toBe(false);
      ids.add(feed.feedId);
      expect(feed.hermesId).toMatch(/^[0-9a-f]{64}$/);
      expect(getPythFeedById(feed.feedId)?.symbol).toBe(feed.symbol);
      expect(formatPythFeedLabel(feed.feedId)).toBe(feed.baseAsset);
    }
    expect(getPythFeedById(1)?.baseAsset).toBe("BTC");
    expect(getPythFeedById(6)?.baseAsset).toBe("SOL");
    expect(getPythFeedById(15)?.baseAsset).toBe("HYPE");
    expect(getPythFeedById(1314)?.baseAsset).toBe("NVDA");
    expect(getPythFeedById(922)?.baseAsset).toBe("AAPL");
    expect(getPythFeedById(1435)?.baseAsset).toBe("TSLA");
    expect(getPythFeedById(327)?.symbol).toBe("EUR/USD");
    expect(getPythFeedById(340)?.symbol).toBe("USD/JPY");
    expect(getPythFeedById(346)?.symbol).toBe("XAU/USD");
    expect(getPythFeedById(657)?.symbol).toBe("WTI/USD");
    expect(formatPythFeedLabel(999)).toBe("FEED#999");
  });

  test("0x01 wire encoders (113B / 119B / 121B) & exact V6.2 [6..] account layouts for all 6 types", () => {
    const creator = Keypair.generate().publicKey;
    const globalPk = deriveGlobalConfigPda().address;
    const creatorMargin = deriveMarginAccountPda(creator, 0).address;
    const usdcMint = Keypair.generate().publicKey;

    // Type 1: Binary Pyth + MicroSlab (113 B) with LP position at [6]
    const m1 = 0x8010;
    const m1Pda = deriveMarketStatePda(m1).address;
    const lp1 = deriveLpPositionPda(m1Pda, creator).address;
    const ix1 = buildInitMarketAndSlabInstruction(
      {
        admin: creator,
        globalConfig: globalPk,
        marketState: m1Pda,
        orderbookSlab: deriveOrderbookSlabPda(m1).address,
        usdcVault: deriveMarketUsdcVaultPda(m1).address,
        creatorMargin,
        creatorLpPosition: lp1,
        usdcMint,
      },
      baseInitArgs({
        marketId: m1,
        microSlab: { bondMicroUsdc: MICRO_MIN_BOND_BINARY_MICRO_USDC },
      })
    );
    expect(ix1.data.byteLength).toBe(113);
    expect(ix1.keys[5]!.pubkey.equals(creatorMargin)).toBe(true);
    expect(ix1.keys[5]!.isWritable).toBe(true);
    expect(ix1.keys[6]!.pubkey.equals(lp1)).toBe(true);
    expect(ix1.keys[6]!.isWritable).toBe(true);

    // Type 3: Simplex Range Bucket (119 B) with COMPARE_IN_RANGE + u48 LE upperStrikeMicroUsdc + [6] anchor + [7] lpPos
    const anchorId = 0x8020;
    const childId = 0x8021;
    const anchorPk = deriveMarketStatePda(anchorId).address;
    const childPk = deriveMarketStatePda(childId).address;
    const lpChild = deriveLpPositionPda(childPk, creator).address;
    const upperStrike = 250_000_000n;
    const ix3 = buildInitMarketAndSlabInstruction(
      {
        admin: creator,
        globalConfig: globalPk,
        marketState: childPk,
        orderbookSlab: deriveOrderbookSlabPda(childId).address,
        usdcVault: deriveMarketUsdcVaultPda(childId).address,
        creatorMargin,
        anchorMarket: anchorPk,
        creatorLpPosition: lpChild,
      },
      baseInitArgs({
        marketId: childId,
        comparisonOp: COMPARE_IN_RANGE,
        parametricStrikeMicroUsdc: 200_000_000n,
        simplex: {
          simplexGroupId: anchorId,
          simplexNOutcomes: 3,
          simplexOutcomeIdx: 1,
          simplexAnchorMarketId: anchorId,
        },
        microSlab: {
          bondMicroUsdc: MICRO_MIN_BOND_SIMPLEX_MICRO_USDC,
          upperStrikeMicroUsdc: upperStrike,
        },
      })
    );
    expect(ix3.data.byteLength).toBe(119);
    // Verify u48 LE upperStrikeMicroUsdc at offsets [113..119] (= 97 base + 6 simplex + 8 bond + 2 creatorSubaccountId)
    let decodedUpper = 0n;
    for (let i = 0; i < 6; i += 1) {
      decodedUpper |= BigInt(ix3.data[113 + i]!) << BigInt(i * 8);
    }
    expect(decodedUpper).toBe(upperStrike);
    expect(ix3.keys[6]!.pubkey.equals(anchorPk)).toBe(true);
    expect(ix3.keys[6]!.isWritable).toBe(true);
    expect(ix3.keys[7]!.pubkey.equals(lpChild)).toBe(true);
    expect(ix3.keys[7]!.isWritable).toBe(true);

    // Reject upperStrikeMicroUsdc if not COMPARE_IN_RANGE
    expect(() =>
      encodeInitMarketAndSlabIx(
        baseInitArgs({
          marketId: childId,
          comparisonOp: COMPARE_STRICTLY_LESS,
          simplex: {
            simplexGroupId: anchorId,
            simplexNOutcomes: 3,
            simplexOutcomeIdx: 0,
            simplexAnchorMarketId: anchorId,
          },
          microSlab: {
            bondMicroUsdc: MICRO_MIN_BOND_SIMPLEX_MICRO_USDC,
            upperStrikeMicroUsdc: upperStrike,
          },
        })
      )
    ).toThrow(/COMPARE_IN_RANGE/);

    // Type 4: Permissionless Formula Perp (121 B) with PROB_WEIGHTED linkedEventMarket[R] at [6]
    const linkedEventPk = deriveMarketStatePda(4).address;
    const ix4 = buildInitMarketAndSlabInstruction(
      {
        admin: creator,
        globalConfig: globalPk,
        marketState: deriveMarketStatePda(0x8030).address,
        orderbookSlab: deriveOrderbookSlabPda(0x8030).address,
        usdcVault: deriveMarketUsdcVaultPda(0x8030).address,
        creatorMargin,
        linkedEventMarket: linkedEventPk,
      },
      baseInitArgs({
        marketId: 0x8030,
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        resolutionKind: 0,
        comparisonOp: 0,
        ammInitialLLots: 0n,
        expiryTsS: 0n,
        parametricStrikeMicroUsdc: 0n,
        equation: {
          feedBId: 0,
          eqOp: EQ_OP_PROB_WEIGHTED,
          linkedEventMktId: 4,
          scaleExp: 0,
        },
        microSlab: { bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC },
      })
    );
    expect(ix4.data.byteLength).toBe(121);
    expect(ix4.keys[6]!.pubkey.equals(linkedEventPk)).toBe(true);
    expect(ix4.keys[6]!.isWritable).toBe(false);

    // Type 5: Permissionless Funding-Rate Swap (121 B) with [6] sourceMarket[R] + [7] sourceSlab[W]
    const srcMktPk = deriveMarketStatePda(1).address;
    const srcSlabPk = deriveOrderbookSlabPda(1).address;
    const ix5 = buildInitMarketAndSlabInstruction(
      {
        admin: creator,
        globalConfig: globalPk,
        marketState: deriveMarketStatePda(0x8040).address,
        orderbookSlab: deriveOrderbookSlabPda(0x8040).address,
        usdcVault: deriveMarketUsdcVaultPda(0x8040).address,
        creatorMargin,
        sourceMarket: srcMktPk,
        sourceSlab: srcSlabPk,
      },
      baseInitArgs({
        marketId: 0x8040,
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        resolutionKind: 0,
        comparisonOp: 0,
        pythLazerFeedId: 0,
        ammInitialLLots: 0n,
        expiryTsS: 0n,
        parametricStrikeMicroUsdc: 0n,
        equation: {
          feedBId: 100,
          eqOp: EQ_OP_FUNDING_RATE_EMA,
          linkedEventMktId: 1,
          scaleExp: 0,
        },
        microSlab: { bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC },
      })
    );
    expect(ix5.data.byteLength).toBe(121);
    expect(ix5.keys[6]!.pubkey.equals(srcMktPk)).toBe(true);
    expect(ix5.keys[6]!.isWritable).toBe(false);
    expect(ix5.keys[7]!.pubkey.equals(srcSlabPk)).toBe(true);
    expect(ix5.keys[7]!.isWritable).toBe(true);

    // Type 6: Community DCR Binary (113 B)
    const ix6 = encodeInitMarketAndSlabIx(
      baseInitArgs({
        marketId: 0x8050,
        resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
        comparisonOp: COMPARE_LESS_OR_EQUAL,
        pythLazerFeedId: 0,
        microSlab: { bondMicroUsdc: MICRO_MIN_BOND_BINARY_MICRO_USDC },
      })
    );
    expect(ix6.byteLength).toBe(113);

    // Reject Simplex + Equation combo
    expect(() =>
      encodeInitMarketAndSlabIx(
        baseInitArgs({
          simplex: {
            simplexGroupId: 0x8060,
            simplexNOutcomes: 3,
            simplexOutcomeIdx: 0,
            simplexAnchorMarketId: 0x8060,
          },
          equation: { feedBId: 1, eqOp: EQ_OP_RATIO, linkedEventMktId: 0, scaleExp: 0 },
          microSlab: { bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC },
        })
      )
    ).toThrow(/cannot be combined/);
  });

  test("0x47 ManageMicroSlab Actions 0, 2 (+sourceSlab), 7 (EMERGENCY_VOID), 8 (RELEASE_FUNDING_CHILD) & 0x03 anchorMarket alias", () => {
    const signer = Keypair.generate().publicKey;
    const globalPk = deriveGlobalConfigPda().address;
    const mktPk = deriveMarketStatePda(0x8040).address;
    const slabPk = deriveOrderbookSlabPda(0x8040).address;
    const marginPk = deriveMarginAccountPda(signer, 0).address;
    const srcSlabPk = deriveOrderbookSlabPda(1).address;
    const anchorPk = deriveMarketStatePda(0x8020).address;
    const linkedPk = deriveMarketStatePda(4).address;

    expect(encodeManageMicroSlabIx({ action: MICRO_ACTION_EMERGENCY_VOID }).byteLength).toBe(17);
    expect(encodeManageMicroSlabIx({ action: MICRO_ACTION_RELEASE_FUNDING_CHILD })[1]).toBe(8);

    const ix0 = buildManageMicroSlabInstruction(
      {
        signer,
        globalConfig: globalPk,
        marketState: mktPk,
        orderbookSlab: slabPk,
        linkedEventMarket: linkedPk,
      },
      { action: MICRO_ACTION_GRADUATE }
    );
    expect(ix0.keys.length).toBe(5);
    expect(ix0.keys[4]!.pubkey.equals(linkedPk)).toBe(true);
    expect(ix0.keys[4]!.isWritable).toBe(false);

    const ix2 = buildManageMicroSlabInstruction(
      {
        signer,
        globalConfig: globalPk,
        marketState: mktPk,
        orderbookSlab: slabPk,
        primaryMargin: marginPk,
        sourceSlab: srcSlabPk,
      },
      { action: MICRO_ACTION_RECLAIM_BOND }
    );
    expect(ix2.keys.length).toBe(6);
    expect(ix2.keys[5]!.pubkey.equals(srcSlabPk)).toBe(true);
    expect(ix2.keys[5]!.isWritable).toBe(true);

    const ix7 = buildManageMicroSlabInstruction(
      {
        signer,
        globalConfig: globalPk,
        marketState: mktPk,
        orderbookSlab: slabPk,
        anchorMarket: anchorPk,
      },
      { action: MICRO_ACTION_EMERGENCY_VOID }
    );
    expect(ix7.keys.length).toBe(5);
    expect(ix7.keys[4]!.pubkey.equals(anchorPk)).toBe(true);
    expect(ix7.keys[4]!.isWritable).toBe(true);

    const ix8 = buildManageMicroSlabInstruction(
      {
        signer,
        globalConfig: globalPk,
        marketState: mktPk,
        orderbookSlab: slabPk,
        sourceSlab: srcSlabPk,
      },
      { action: MICRO_ACTION_RELEASE_FUNDING_CHILD }
    );
    expect(ix8.keys.length).toBe(5);
    expect(ix8.keys[4]!.pubkey.equals(srcSlabPk)).toBe(true);
    expect(ix8.keys[4]!.isWritable).toBe(true);

    const ix03 = buildSettleParametricMarketInstruction(
      {
        keeper: signer,
        globalConfig: globalPk,
        marketState: mktPk,
        anchorMarket: anchorPk,
      },
      { ed25519IxIdx: 0 }
    );
    expect(ix03.keys.some((k) => k.pubkey.equals(anchorPk) && k.isWritable)).toBe(true);
  });

  test("[P0-A] decodeMarketState Simplex _reserved[31..=35] guard + decodeSlabHeader microCreatedTsS & emergencyVoided", () => {
    const rawMkt = new Uint8Array(MARKET_STATE_SIZE);
    const mv = new DataView(rawMkt.buffer);
    mv.setBigUint64(0x00, DISC_MARKET_STATE, true);
    mv.setUint16(0x08, 0x8021, true);
    mv.setUint8(0x0a, INSTRUMENT_BINARY_OUTCOME);
    const R = 0x2b8;
    // Populate Simplex V6.2 words [31..=35] AND [39] with SIMPLEX_FLAG_ENABLED | SIMPLEX_FLAG_EMERGENCY_VOID
    mv.setBigUint64(R + 31 * 8, 0b0111n, true); // simplexInitMask = 0x07
    mv.setBigUint64(R + 32 * 8, 250_000_000n, true); // upperStrikeMicroUsdc
    mv.setBigUint64(R + 33 * 8, 250_000_000n, true); // simplexLastBoundaryMicro
    mv.setBigUint64(R + 34 * 8, 222_500_000n, true); // simplexSettledSpotMicro
    // Deliberately put OR_FLAG_ENABLED bits inside _reserved[35] (simplexCreatorPrefix!) to verify [P0-A] guard!
    const creatorPrefixWithOrBits = 0x123456789abcdef0n | BigInt(OR_FLAG_ENABLED);
    mv.setBigUint64(R + 35 * 8, creatorPrefixWithOrBits, true);
    mv.setUint16(R + 39 * 8, 0x8020, true);
    mv.setUint8(R + 39 * 8 + 2, (1 << 4) | 3); // outcomeIdx = 1, nOutcomes = 3
    mv.setUint16(R + 39 * 8 + 3, 0x8020, true);
    mv.setUint8(R + 39 * 8 + 5, SIMPLEX_FLAG_ENABLED | SIMPLEX_FLAG_EMERGENCY_VOID);
    mv.setUint16(0x2b2, MICRO_FLAG_ISOLATED | MICRO_FLAG_EMERGENCY_VOIDED, true); // _pad_dcr[0..2] microSlabModeFlags

    const dec = decodeMarketState(rawMkt);
    expect(dec.isSimplexMarket).toBe(true);
    expect(dec.simplexEmergencyVoid).toBe(true);
    expect(dec.isMicroSlab).toBe(true);
    expect(dec.isEmergencyVoided).toBe(true);
    expect(dec.simplexInitMask).toBe(0b0111);
    expect(dec.upperStrikeMicroUsdc).toBe(250_000_000n);
    expect(dec.simplexLastBoundaryMicro).toBe(250_000_000n);
    expect(dec.simplexSettledSpotMicro).toBe(222_500_000n);
    expect(dec.simplexCreatorPrefix).toBe(creatorPrefixWithOrBits);
    // [P0-A] CRITICAL: OR-pm-AMM MUST be forced disabled on Simplex!
    expect(dec.orEnabled).toBe(false);
    expect(dec.orFlags).toBe(0);
    expect(dec.orZOffsetQ64).toBe(0n);
    expect(dec.orRvLastSpotMicro).toBe(0n);
    expect(dec.orAnchorPoolZQ64).toBe(0n);

    // SlabHeader microCreatedTsS @ 0xD8 & isEmergencyVoided @ 0xB8 bit 5
    const rawSlab = new Uint8Array(ORDERBOOK_SLAB_SIZE);
    const sv = new DataView(rawSlab.buffer);
    sv.setBigUint64(0x00, DISC_ORDERBOOK_SLAB, true);
    sv.setUint16(0x08, 0x8021, true);
    sv.setBigUint64(0xb8, BigInt(MICRO_FLAG_ISOLATED | MICRO_FLAG_EMERGENCY_VOIDED) << 56n, true);
    sv.setBigInt64(0xd8, 1_760_000_123n, true);
    expect(MICRO_MODE_MIRROR_MASK).toBe(0x3f);
    expect(MICRO_MODE_MIRROR_MASK).toBe(
      MICRO_FLAG_ISOLATED |
        MICRO_FLAG_GRADUATED |
        MICRO_FLAG_BOND_SLASHED |
        MICRO_FLAG_WIND_DOWN |
        MICRO_FLAG_BOND_RECLAIMED |
        MICRO_FLAG_EMERGENCY_VOIDED
    );
    expect((MICRO_MODE_MIRROR_MASK & MICRO_FLAG_EMERGENCY_VOIDED) !== 0).toBe(true);
    expect(MICRO_GRAD_BOND_LOCK_S).toBe(30n * 86_400n);
    const slab = decodeSlabHeader(rawSlab);
    expect((slab.microSlab.flags & MICRO_FLAG_ISOLATED) !== 0).toBe(true);
    expect(slab.microSlab.isEmergencyVoided).toBe(true);
    expect(slab.microSlab.microCreatedTsS).toBe(1_760_000_123);
  });

  test("canonicalizeCommunityMetadata is key-order invariant and produces deterministic SHA-256 commitment", async () => {
    const creatorPk = Keypair.generate().publicKey.toBase58();
    const marketPk = deriveMarketStatePda(0x8010).address.toBase58();
    const metaA: CommunityMarketMetadataV1 = {
      version: "MeridianMarketMetaV1",
      marketId: 0x8010,
      marketPubkey: marketPk,
      slug: "sol-above-250-dec-31",
      symbol: "SOL-250-DEC31",
      title: "Will SOL close at or above $250 on Dec 31?",
      question: "Will SOL/USD Pyth price be >= $250.00 at expiry?",
      category: "Crypto",
      creatorPubkey: creatorPk,
      createdAtTsS: 1_760_000_000,
      resolutionSpec: {
        version: "ResolutionSpecV1",
        marketId: 0x8010,
        symbol: "SOL-250-DEC31",
        question: "Will SOL/USD Pyth price be >= $250.00 at expiry?",
        sourceUrl: "https://hermes.pyth.network",
        selector: "pyth_feed_6",
        cutoffTsS: 1_800_000_000,
        comparisonOp: ">=",
        thresholdBpsOrValue: "250000000",
        voidCondition: "Oracle offline > 48h",
        quorumRule: "Parametric Pyth Lazer",
      },
    };
    // Reversed key order
    const metaB: CommunityMarketMetadataV1 = {
      resolutionSpec: {
        quorumRule: "Parametric Pyth Lazer",
        voidCondition: "Oracle offline > 48h",
        thresholdBpsOrValue: "250000000",
        comparisonOp: ">=",
        cutoffTsS: 1_800_000_000,
        selector: "pyth_feed_6",
        sourceUrl: "https://hermes.pyth.network",
        question: "Will SOL/USD Pyth price be >= $250.00 at expiry?",
        symbol: "SOL-250-DEC31",
        marketId: 0x8010,
        version: "ResolutionSpecV1",
      },
      createdAtTsS: 1_760_000_000,
      creatorPubkey: creatorPk,
      category: "Crypto",
      question: "Will SOL/USD Pyth price be >= $250.00 at expiry?",
      title: "Will SOL close at or above $250 on Dec 31?",
      symbol: "SOL-250-DEC31",
      slug: "sol-above-250-dec-31",
      marketPubkey: marketPk,
      marketId: 0x8010,
      version: "MeridianMarketMetaV1",
    };

    expect(canonicalizeCommunityMetadata(metaA)).toBe(canonicalizeCommunityMetadata(metaB));
    const hashA = await computeMetadataHashHex(metaA);
    const hashB = await computeMetadataHashHex(metaB);
    expect(hashA).toBe(hashB);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    const bytes = await computeMetadataHashBytes(metaA);
    expect(bytes.byteLength).toBe(32);
  });

  test("deployPermissionlessMarket: 13 unique signatures (1 popup), resumable partial slab, SOL pre-flight", async () => {
    const creator = Keypair.generate();
    const usdcMint = Keypair.generate().publicKey;
    const recentBh = Keypair.generate().publicKey.toBase58();

    let mockBalance = 5_000_000_000; // 5 SOL
    let mockProbeInfos: Array<{ owner: PublicKey; data: Buffer } | null> = [null, null];
    const sentMessages: string[] = [];
    let signAllCalls = 0;

    const fakeConn = {
      getMultipleAccountsInfo: async () => mockProbeInfos,
      getBalance: async () => mockBalance,
      getLatestBlockhash: async () => ({ blockhash: recentBh, lastValidBlockHeight: 999 }),
      sendTransaction: async (tx: VersionedTransaction) => {
        const msgHex = Buffer.from(tx.message.serialize()).toString("hex");
        sentMessages.push(msgHex);
        return `sig-${sentMessages.length}`;
      },
      confirmTransaction: async () => ({ value: { err: null } }),
    } as unknown as Connection;

    const walletSigner = {
      publicKey: creator.publicKey,
      signAllTransactions: async (txs: VersionedTransaction[]) => {
        signAllCalls += 1;
        for (const tx of txs) {
          tx.sign([creator]);
        }
        return txs;
      },
    };

    const client = new MeridianClient({
      mode: "rpc",
      gatewayUrl: "http://127.0.0.1:8080",
      rpcUrl: "https://api.devnet.solana.com",
    });
    (client as unknown as { connection: Connection }).connection = fakeConn;

    const legSpec = {
      marketId: 0x8010,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 0,
      resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
      comparisonOp: COMPARE_GREATER_OR_EQUAL,
      pythLazerFeedId: 6,
      baseTakerFeeBps: 10,
      baseMakerRebateBps: -2,
      ammFBaseBps: 30,
      initMarkProbOrPriceBps: 5_000,
      lotSizeMicroUsdc: 1_000_000n,
      expiryTsS: 1_800_000_000n,
      parametricStrikeMicroUsdc: 200_000_000n,
      ammInitialLLots: 500n,
      resolutionSpecHash: new Uint8Array(32),
      microSlab: { bondMicroUsdc: MICRO_MIN_BOND_BINARY_MICRO_USDC },
    };

    // 1. Insufficient SOL pre-flight rejects BEFORE signing!
    mockBalance = 100_000_000; // 0.1 SOL < 0.93 SOL
    const lowSolRes = await client.deployPermissionlessMarket(
      { creator: creator.publicKey, usdcMint, legs: [legSpec] },
      { walletSigner }
    );
    expect(lowSolRes.ok).toBe(false);
    expect(lowSolRes.errorMessage).toMatch(/Insufficient Devnet SOL/);
    expect(signAllCalls).toBe(0);

    // 2. Fresh 128 KB deployment: 13 txs, 1 single signAllTransactions popup, 13 strictly distinct messages!
    mockBalance = 5_000_000_000;
    const freshRes = await client.deployPermissionlessMarket(
      { creator: creator.publicKey, usdcMint, legs: [legSpec] },
      { walletSigner }
    );
    expect(freshRes.ok).toBe(true);
    expect(freshRes.stepsExecuted).toBe(SLAB_ALLOC_TX_COUNT);
    expect(freshRes.resumedFromPartial).toBe(false);
    expect(signAllCalls).toBe(1);
    expect(new Set(sentMessages).size).toBe(SLAB_ALLOC_TX_COUNT);

    // 3. Resumable partial slab (80 KB already allocated -> only 5 remaining txs!)
    sentMessages.length = 0;
    signAllCalls = 0;
    mockProbeInfos = [null, { owner: PROGRAM_ID, data: Buffer.alloc(8 * 10_240) }];
    const resumeRes = await client.deployPermissionlessMarket(
      { creator: creator.publicKey, usdcMint, legs: [legSpec] },
      { walletSigner }
    );
    expect(resumeRes.ok).toBe(true);
    expect(resumeRes.resumedFromPartial).toBe(true);
    expect(resumeRes.stepsExecuted).toBe(5);
    expect(signAllCalls).toBe(1);
    expect(new Set(sentMessages).size).toBe(5);
  });
});
