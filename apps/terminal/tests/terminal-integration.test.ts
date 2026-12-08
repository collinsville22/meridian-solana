import { afterAll, beforeAll, expect, test } from "bun:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  MeridianClient,
  ORDER_FLAG_POST_ONLY,
  PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  computeRangeStripQuote,
  decodeMarketState,
  deriveMarketStatePda,
  deriveMarketUsdcVaultPda,
  deriveOrderbookSlabPda,
  hashSha256,
  simulateHybridSweep,
  decomposeTranchedCollarMicro,
  evaluateGroupSpanDetail,
} from "@meridian/sdk";
import { startIndexerServer } from "../../../services/indexer-api/src/server";
import { telemetryStore, normalCdfDisplay } from "../src/engine/telemetryStore";

beforeAll(() => {
  telemetryStore.reset();
});

afterAll(() => {
  telemetryStore.reset();
});

test("apps/terminal end-to-end SDK + Canvas Store + Rust FFI gateway smoke", async () => {
  const rt = startIndexerServer({ port: 4099 });
  try {
    const client = new MeridianClient({ mode: "gateway", gatewayUrl: "http://localhost:4099" });
    const markets = await client.getMarkets();
    expect(markets.length).toBe(4);

    const demo = (await fetch("http://localhost:4099/api/demo-accounts").then((r) =>
      r.json()
    )) as { demoTraderPubkey: string; demoMarginPubkey: string; juniorTailVault: string };
    const demoKeypair = Keypair.fromSeed(
      hashSha256(new TextEncoder().encode("MERIDIAN_GENESIS_V1:DEMO_INSTITUTIONAL_TRADER"))
    );
    expect(demoKeypair.publicKey.toBase58()).toBe(demo.demoTraderPubkey);
    const nowSec = BigInt(Math.floor(Date.now() / 1000));

    const book3 = (await fetch("http://localhost:4099/api/markets/3/book?depth=50&raw=1").then((r) =>
      r.json()
    )) as { rawMarketBase64: string; rawSlabBase64: string; book: { bids: unknown[]; asks: unknown[] } };
    expect(book3.book.bids.length).toBeGreaterThan(0);
    expect(book3.book.asks.length).toBeGreaterThan(0);

    // Verify client-side Telescoping Router simulation from raw bytes
    const rawMkt = Uint8Array.from(Buffer.from(book3.rawMarketBase64, "base64"));
    const rawSlab = Uint8Array.from(Buffer.from(book3.rawSlabBase64, "base64"));
    const decodedMkt = decodeMarketState(rawMkt);
    const sweep = simulateHybridSweep({
      market: decodedMkt,
      slabBytes: rawSlab,
      side: "buy",
      isNo: false,
      limitPriceBps: 4500,
      maxLots: 100n,
      nowTsS: nowSec,
    });
    expect(sweep.totalFilledLots).toBeGreaterThan(0n);

    // Verify Tranched Collar $1.00 physical conservation invariant
    const collar = decomposeTranchedCollarMicro(50n, 4200, 3360, 200);
    expect(collar).not.toBeNull();
    expect(collar!.cTraderMicro + collar!.cTailMicro + collar!.cShortMicro).toBe(50n * 1_000_000n);
    expect(collar!.badDebtOnZeroJumpMicro).toBe(0n);

    // Verify 9-node SPAN {K-, K+} cross-margin credit on SOL group
    const perpOnly = evaluateGroupSpanDetail({
      riskGroupId: 0,
      spotMicro: 185_000_000n,
      stressRadiusBps: 1000,
      nowTsS: nowSec,
      perps: [{ baseLots: -10n, markPriceMicro: 185_000_000n, oiMultBps: 10_000 }],
      outcomes: [],
    }).requiredMarginMicro;
    const outcomeOnly = evaluateGroupSpanDetail({
      riskGroupId: 0,
      spotMicro: 185_000_000n,
      stressRadiusBps: 1000,
      nowTsS: nowSec,
      perps: [],
      outcomes: [
        {
          yesLots: 250n,
          noLots: 0n,
          strikePriceMicro: 200_000_000n,
          markProbBps: 4200,
          phiZBps: 3900,
          expiryTsS: nowSec + 86_400n,
          comparisonOp: 0,
          isTranchedCollar: false,
          collarFloorBps: 0,
          remainingTraderCollMicro: 0n,
        },
      ],
    }).requiredMarginMicro;
    const crossMargined = evaluateGroupSpanDetail({
      riskGroupId: 0,
      spotMicro: 185_000_000n,
      stressRadiusBps: 1000,
      nowTsS: nowSec,
      perps: [{ baseLots: -10n, markPriceMicro: 185_000_000n, oiMultBps: 10_000 }],
      outcomes: [
        {
          yesLots: 250n,
          noLots: 0n,
          strikePriceMicro: 200_000_000n,
          markProbBps: 4200,
          phiZBps: 3900,
          expiryTsS: nowSec + 86_400n,
          comparisonOp: 0,
          isTranchedCollar: false,
          collarFloorBps: 0,
          remainingTraderCollMicro: 0n,
        },
      ],
    }).requiredMarginMicro;
    expect(crossMargined).toBeLessThan(perpOnly + outcomeOnly);

    // Verify sub-cent $0.01 SOL-PERP (#1) & $1.00 BTC-PERP (#2) base_global_tick offset & real order execution
    const book1 = (await fetch("http://localhost:4099/api/markets/1/book?depth=5&raw=1").then((r) =>
      r.json()
    )) as { rawSlabBase64: string; market: { tickSizeMicroUsdc: number } };
    expect(book1.market.tickSizeMicroUsdc).toBe(10_000);
    const solSlab = Uint8Array.from(Buffer.from(book1.rawSlabBase64, "base64"));
    const solBaseGlobalTick = Number(
      new DataView(solSlab.buffer, solSlab.byteOffset, solSlab.byteLength).getBigInt64(0x30, true)
    );
    const solAskOffset = Math.max(0, Math.min(9_983, 18_550 - solBaseGlobalTick));

    const book2 = (await fetch("http://localhost:4099/api/markets/2/book?depth=5&raw=1").then((r) =>
      r.json()
    )) as { rawSlabBase64: string; book: { bids: Array<{ priceBps: number }>; asks: Array<{ priceBps: number }> } };
    const btcSlab = Uint8Array.from(Buffer.from(book2.rawSlabBase64, "base64"));
    const btcBaseGlobalTick = Number(
      new DataView(btcSlab.buffer, btcSlab.byteOffset, btcSlab.byteLength).getBigInt64(0x30, true)
    );
    expect(btcBaseGlobalTick).toBeGreaterThan(80_000);
    const btcAskOffset = Math.max(0, Math.min(9_983, 95_010 - btcBaseGlobalTick));

    // Execute real Ed25519-signed binary instructions through Rust FFI gateway
    const traderPk = new PublicKey(demo.demoTraderPubkey);
    const resSol = await client.executeHybridTrade(
      {
        taker: traderPk,
        marketId: 1,
        trade: { side: 1, isNo: 0, limitPriceBps: solAskOffset, maxLots: 2n, tif: 1 },
      },
      { signers: [demoKeypair] }
    );
    expect(resSol.ok).toBe(true);

    const resBtc = await client.executeHybridTrade(
      {
        taker: traderPk,
        marketId: 2,
        trade: { side: 1, isNo: 0, limitPriceBps: btcAskOffset, maxLots: 1n, tif: 1 },
      },
      { signers: [demoKeypair] }
    );
    expect(resBtc.ok).toBe(true);

    const res1 = await client.executeHybridTrade(
      {
        taker: traderPk,
        marketId: 3,
        trade: { side: 1, isNo: 0, limitPriceBps: 4500, maxLots: 25n, tif: 1 },
      },
      { signers: [demoKeypair] }
    );
    expect(res1.ok).toBe(true);

    const res2 = await client.openTranchedCollar(
      {
        trader: traderPk,
        marketId: 3,
        lots: 50n,
        floorBps: 3360,
        limitPriceBps: 4500,
        juniorTailVault: new PublicKey(demo.juniorTailVault),
      },
      { signers: [demoKeypair] }
    );
    expect(res2.ok).toBe(true);

    const res3 = await client.providePmAmmLiquidity(
      {
        lpOwner: traderPk,
        marketId: 3,
        isDeposit: true,
        shareAmount: 100n,
      },
      { signers: [demoKeypair] }
    );
    expect(res3.ok).toBe(true);

    const res4 = await client.placeMakerOrder(
      {
        trader: traderPk,
        marketId: 4,
        order: {
          side: 1,
          isNo: 0,
          priceBps: 6100,
          qtyLots: 10n,
          clientId: 999999n,
          flags: ORDER_FLAG_POST_ONLY,
          pegOrTtl: 0,
        },
      },
      { signers: [demoKeypair] }
    );
    expect(res4.ok).toBe(true);

    // `[P1-1]` Gate 2.6: Verify injected browser wallet (`window.solana.signMessage`) + `/api/faucet`
    // + explicit 6-account custody deposit AND withdrawal (`USDC`, `SOL`, `JitoSOL`) succeed with `200 OK` & `0` drift!
    const { signEd25519 } = await import("@meridian/sdk");
    const browserWallet = Keypair.generate();
    const faucetResp = await client.requestFaucet({
      owner: browserWallet.publicKey.toBase58(),
    });
    expect(faucetResp.ok).toBe(true);
    const walletSigner = {
      publicKey: browserWallet.publicKey,
      signMessage: async (msg: Uint8Array) => ({
        signature: signEd25519(msg, browserWallet.secretKey.subarray(0, 32)).signature,
      }),
    };
    const depBrowserUsdc = await client.depositOrWithdrawMargin(
      {
        owner: browserWallet.publicKey,
        isDeposit: true,
        assetId: 0,
        amount: 15_000_000_000n,
        userTokenAccount: new PublicKey(faucetResp.userUsdcAccount),
        vaultTokenAccount: new PublicKey(faucetResp.insuranceVault),
      },
      { walletSigner }
    );
    expect(depBrowserUsdc.ok).toBe(true);

    const wdBrowserUsdc = await client.depositOrWithdrawMargin(
      {
        owner: browserWallet.publicKey,
        isDeposit: false,
        assetId: 0,
        amount: 5_000_000_000n,
        userTokenAccount: new PublicKey(faucetResp.userUsdcAccount),
        vaultTokenAccount: new PublicKey(faucetResp.insuranceVault),
      },
      { walletSigner }
    );
    expect(wdBrowserUsdc.ok).toBe(true);
    const browserMargin = await client.getMargin(browserWallet.publicKey);
    expect(browserMargin.usdcBalanceMicro).toBe("10000000000");

    const health = await client.getHealth();
    expect(health.conservationDriftMicro).toBe("0");
    expect(health.vaultConservationOk).toBe(true);

    // Verify local telemetry store & Phi(z) canvas helper
    expect(normalCdfDisplay(0)).toBeCloseTo(0.5, 4);
    telemetryStore.setActiveMarket(3);
    expect(telemetryStore.activeMarketId).toBe(3);
  } finally {
    rt.stop();
  }
}, 25_000);

test("Gate 3 live FFI: MeridianClient.executeRangeStrip (2x 0x40), Frechet-Simplex netting & 0x24 DuplicateAccountAlias guard", async () => {
  const rt = startIndexerServer({ port: 4098 });
  try {
    const client = new MeridianClient({ mode: "gateway", gatewayUrl: "http://localhost:4098" });
    const adminKeypair = Keypair.fromSecretKey(rt.genesis.adminKeypair.secretKey);
    const demoKeypair = Keypair.fromSecretKey(rt.genesis.demoTraderKeypair.secretKey);
    const adminUsdcAccount = new PublicKey(rt.genesis.adminUsdcAccount.toBytes());
    const insuranceVault = new PublicKey(rt.genesis.insuranceVault.toBytes());
    const usdcMint = new PublicKey(rt.genesis.usdcMint.toBytes());
    const juniorTailVault = client.liquidityVaultPda(1, 0);

    // 1. Dynamically initialize Market #7 (SOL > $220) in Risk Group 0 alongside Market #3 (SOL > $200)
    const m7 = deriveMarketStatePda(7, PROGRAM_ID);
    const s7 = deriveOrderbookSlabPda(7, PROGRAM_ID);
    const v7 = deriveMarketUsdcVaultPda(7, PROGRAM_ID);
    const init7 = new Uint8Array(97);
    const dv = new DataView(init7.buffer);
    init7[0] = 0x01;
    dv.setUint16(1, 7, true);
    init7[3] = 1; // INSTRUMENT_BINARY_OUTCOME
    init7[4] = 0; // risk_group_id = 0 (SOL)
    init7[5] = 1; // RESOLUTION_PARAMETRIC_PYTH
    init7[6] = 0; // >=
    init7[7] = m7.bump;
    init7[8] = v7.bump;
    init7[9] = s7.bump;
    dv.setUint32(13, 6, true);
    dv.setUint16(17, 5, true);
    dv.setInt16(19, -1, true);
    dv.setUint16(21, 10, true);
    dv.setUint16(23, 2_800, true); // 28% initial prob for SOL > $220
    dv.setBigUint64(25, 1_000_000n, true);
    dv.setBigInt64(33, BigInt(Math.floor(Date.now() / 1000) + 86_400), true);
    dv.setBigUint64(41, 220_000_000n, true);
    dv.setBigUint64(49, 2_000n, true);
    dv.setBigUint64(57, 50_000_000_000n, true);
    init7.fill(0x77, 65, 97);

    const initRes = await client.sendInstruction(
      {
        programId: PROGRAM_ID,
        keys: [
          { pubkey: adminKeypair.publicKey, isSigner: true, isWritable: true },
          { pubkey: client.globalConfigPda(), isSigner: false, isWritable: true },
          { pubkey: m7.address, isSigner: false, isWritable: true },
          { pubkey: s7.address, isSigner: false, isWritable: true },
          { pubkey: v7.address, isSigner: false, isWritable: true },
          { pubkey: adminUsdcAccount, isSigner: false, isWritable: true },
          { pubkey: insuranceVault, isSigner: false, isWritable: true },
          { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data: Buffer.from(init7),
      },
      { signers: [adminKeypair] }
    );
    expect(initRes.ok).toBe(true);
    expect(initRes.conservationDriftMicro).toBe("0");

    // 2. Reject invalid same-market strip cleanly on the client
    await expect(
      client.executeRangeStrip(
        {
          taker: demoKeypair.publicKey,
          lowStrikeMarketId: 3,
          highStrikeMarketId: 3,
          lots: 10n,
          lowYesLimitBps: 8_000,
          highNoLimitBps: 8_000,
        },
        { signers: [demoKeypair] }
      )
    ).rejects.toThrow("distinct strike markets");

    // 3. Provision a fresh trader and execute an atomic 2-leg Range Strip (YES_{$200} + NO_{$220})
    const stripTrader = Keypair.generate();
    await client.requestFaucet({
      owner: stripTrader.publicKey.toBase58(),
      usdcAmountMicro: "5000000000",
    });
    const depRes = await client.depositOrWithdrawMargin(
      {
        owner: stripTrader.publicKey,
        isDeposit: true,
        assetId: 0,
        amount: 5_000_000_000n,
        userTokenAccount: client.userTokenPda(stripTrader.publicKey, usdcMint),
        vaultTokenAccount: insuranceVault,
      },
      { signers: [stripTrader] }
    );
    expect(depRes.ok).toBe(true);

    const stripRes = await client.executeRangeStrip(
      {
        taker: stripTrader.publicKey,
        lowStrikeMarketId: 3,
        highStrikeMarketId: 7,
        lots: 100n,
        lowYesLimitBps: 8_500,
        highNoLimitBps: 8_500,
      },
      { signers: [stripTrader] }
    );
    expect(stripRes.ok).toBe(true);
    expect(stripRes.conservationDriftMicro).toBe("0");

    // Re-execute a 2nd time to confirm deduplicated extraMarkets work cleanly when positions already exist
    const stripRes2 = await client.executeRangeStrip(
      {
        taker: stripTrader.publicKey,
        lowStrikeMarketId: 3,
        highStrikeMarketId: 7,
        lots: 25n,
        lowYesLimitBps: 8_500,
        highNoLimitBps: 8_500,
      },
      { signers: [stripTrader] }
    );
    expect(stripRes2.ok).toBe(true);
    expect(stripRes2.conservationDriftMicro).toBe("0");

    const marginAfter = await client.getMargin(stripTrader.publicKey);
    const pos3 = marginAfter.outcomePositions.find((o) => o.marketId === 3);
    const pos7 = marginAfter.outcomePositions.find((o) => o.marketId === 7);
    expect(BigInt(pos3?.yesLots ?? "0")).toBe(125n);
    expect(BigInt(pos7?.noLots ?? "0")).toBe(125n);

    // Verify Fréchet-Simplex guaranteed $1.00/lot floor gives strictly positive SPAN margin savings
    const quote = computeRangeStripQuote({
      lots: 125n,
      lowStrikeMicro: 200_000_000n,
      highStrikeMicro: 220_000_000n,
      yesLowProbBps: 4_200,
      yesHighProbBps: 2_800,
      expiryTsS: BigInt(Math.floor(Date.now() / 1000) + 86_400),
    });
    expect(quote.frechetMarginSavingBps).toBeGreaterThan(5_000);
    expect(quote.netRangeCostMicro).toBeLessThan(quote.grossCostMicro);

    // 4. Verify 0x24 LiquidateCollarStop rejects self-liquidation cleanly with MeridianError::DuplicateAccountAlias (6001)
    const selfLiqRes = await client.liquidateCollarStop(
      {
        keeper: demoKeypair.publicKey,
        marketId: 3,
        liquidateeMargin: client.marginPda(demoKeypair.publicKey, 0),
        outcomeSlotIdx: 0,
        maxLots: 10n,
        juniorTailVault,
      },
      { signers: [demoKeypair] }
    );
    expect(selfLiqRes.ok).toBe(false);
    expect(selfLiqRes.errorCode).toBe(6001);

    const health = await client.getHealth();
    expect(health.conservationDriftMicro).toBe("0");
    expect(health.vaultConservationOk).toBe(true);
  } finally {
    rt.stop();
  }
}, 25_000);

test("Gate 4: solanaWallet.ts Phantom/Backpack/Solflare detection, v0+ALT VersionedTransaction signing & networks.ts", async () => {
  const {
    AddressLookupTableAccount,
    TransactionInstruction,
    VersionedTransaction,
  } = await import("@solana/web3.js");
  const {
    connectWallet,
    createMeridianWalletSigner,
    detectInstalledWallets,
    disconnectWallet,
  } = await import("../src/wallet/solanaWallet");
  const { resolveNetworkConfig, isDevnetDeployed } = await import("../src/config/networks");

  // 1. Empty / missing window returns []
  expect(detectInstalledWallets(null)).toEqual([]);
  expect(detectInstalledWallets({})).toEqual([]);

  // 2. Detects Phantom, Backpack, Solflare & deduplicates shared provider references
  const phantomKp = Keypair.generate();
  const backpackKp = Keypair.generate();
  const solflareKp = Keypair.generate();
  let disconnectedCount = 0;

  const makeMockProvider = (kp: Keypair, flags: { isPhantom?: boolean; isBackpack?: boolean; isSolflare?: boolean }) => ({
    ...flags,
    publicKey: kp.publicKey,
    connect: async () => ({ publicKey: kp.publicKey }),
    disconnect: async () => {
      disconnectedCount += 1;
    },
    signTransaction: async (tx: InstanceType<typeof VersionedTransaction>) => {
      tx.sign([kp]);
      return tx;
    },
    signAllTransactions: async (txs: InstanceType<typeof VersionedTransaction>[]) => {
      for (const tx of txs) tx.sign([kp]);
      return txs;
    },
  });

  const phantomProv = makeMockProvider(phantomKp, { isPhantom: true });
  const backpackProv = makeMockProvider(backpackKp, { isBackpack: true });
  const solflareProv = makeMockProvider(solflareKp, { isSolflare: true });

  const detected = detectInstalledWallets({
    phantom: { solana: phantomProv },
    solana: phantomProv, // duplicate reference must be deduplicated
    xnft: { solana: backpackProv },
    solflare: solflareProv,
  });
  expect(detected.map((w) => w.id)).toEqual(["phantom", "backpack", "solflare"]);

  // Also detect Backpack when injected directly at `window.solana` with `isBackpack: true`
  const backpackOnlyDetected = detectInstalledWallets({
    solana: backpackProv,
  });
  expect(backpackOnlyDetected.map((w) => w.id)).toEqual(["backpack"]);

  // Verify `signMessage` uses `"hex"` display for Phantom (never `"utf8"` on raw 32B SHA-256) and raw message for Backpack
  let phantomDisplayArg: string | undefined;
  let backpackArgCount = -1;
  const phantomMsgSigner = createMeridianWalletSigner(
    {
      ...phantomProv,
      signMessage: async (msg: Uint8Array, display?: string) => {
        phantomDisplayArg = display;
        return { signature: new Uint8Array(64).fill(1) };
      },
    },
    phantomKp.publicKey
  );
  const backpackMsgSigner = createMeridianWalletSigner(
    {
      ...backpackProv,
      signMessage: async (...args: unknown[]) => {
        backpackArgCount = args.length;
        return new Uint8Array(64).fill(2);
      },
    },
    backpackKp.publicKey
  );
  await phantomMsgSigner.signMessage!(new Uint8Array(32).fill(0xff));
  await backpackMsgSigner.signMessage!(new Uint8Array(32).fill(0xff));
  expect(phantomDisplayArg).toBe("hex");
  expect(backpackArgCount).toBe(1);

  // 3. Connect, createMeridianWalletSigner, and send real v0 + ALT VersionedTransaction via MeridianClient RPC mode
  const connected = await connectWallet(phantomProv);
  expect(connected.pubkeyStr).toBe(phantomKp.publicKey.toBase58());

  const walletSigner = createMeridianWalletSigner(phantomProv, connected.publicKey);
  expect(walletSigner.publicKey.equals(phantomKp.publicKey)).toBe(true);

  const altKey = Keypair.generate().publicKey;
  const mockAlt = new AddressLookupTableAccount({
    key: altKey,
    state: {
      deactivationSlot: BigInt("18446744073709551615"),
      lastExtendedSlot: 100,
      lastExtendedSlotStartIndex: 0,
      authority: phantomKp.publicKey,
      addresses: [PROGRAM_ID, Keypair.generate().publicKey, Keypair.generate().publicKey],
    },
  });

  let capturedTx: InstanceType<typeof VersionedTransaction> | null = null;
  const mockConn = {
    getLatestBlockhash: async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 123_456,
    }),
    getAddressLookupTable: async () => ({ value: mockAlt }),
    sendTransaction: async (tx: InstanceType<typeof VersionedTransaction>) => {
      capturedTx = tx;
      return "5MockDevnetV0AltSig1111111111111111111111111111111111111111111";
    },
  };

  const rpcClient = new MeridianClient({
    mode: "rpc",
    connection: mockConn as unknown as ConstructorParameters<typeof MeridianClient>[0]["connection"],
    lookupTableAddresses: [altKey],
  });

  const dummyIx = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: phantomKp.publicKey, isSigner: true, isWritable: true },
      { pubkey: mockAlt.state.addresses[1]!, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([0x10, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
  });

  const rpcRes = await rpcClient.sendInstruction(dummyIx, {
    walletSigner,
    computeUnitLimit: 200_000,
  });
  expect(rpcRes.ok).toBe(true);
  expect(capturedTx).not.toBeNull();
  expect(capturedTx!.version).toBe(0);
  expect(capturedTx!.message.addressTableLookups.length).toBe(1);
  expect(capturedTx!.signatures.length).toBe(1);
  expect(capturedTx!.signatures[0]!.some((b) => b !== 0)).toBe(true);

  // Also test signAllTransactions batch support
  const signedBatch = await walletSigner.signAllTransactions([capturedTx!]);
  expect(signedBatch.length).toBe(1);

  await disconnectWallet(phantomProv);
  expect(disconnectedCount).toBe(1);

  // 4. Verify networks.ts 100% Devnet-only safe defaults & env/deployment overrides
  const coercedNet = resolveNetworkConfig("local", { env: {}, deployment: null });
  expect(coercedNet.mode).toBe("devnet");
  expect(coercedNet.label).toBe("Solana Devnet");
  expect(coercedNet.gatewayUrl).toBe("http://localhost:4000");

  const devnetDefault = resolveNetworkConfig("devnet", { env: {}, deployment: null });
  expect(devnetDefault.mode).toBe("devnet");
  expect(devnetDefault.rpcUrl).toBe("https://api.devnet.solana.com");
  expect(devnetDefault.devnetDeployed).toBe(false);
  expect(isDevnetDeployed(null)).toBe(false);

  const devnetDeployed = resolveNetworkConfig("devnet", {
    env: {
      VITE_DEVNET_PROGRAM_ID: PROGRAM_ID.toBase58(),
      VITE_DEVNET_ALT: altKey.toBase58(),
    },
    deployment: null,
  });
  expect(devnetDeployed.devnetDeployed).toBe(true);
  expect(devnetDeployed.lookupTableAddress).toBe(altKey.toBase58());
  expect(devnetDeployed.solscanProgramUrl).toContain("cluster=devnet");
  expect(devnetDeployed.solscanAltUrl).toContain(altKey.toBase58());
});

test("Gate 4 + Gate 5: Live Devnet Proofs API normalizer & GatewayApiClient verify all 7 Devnet checks at 0 drift", async () => {
  const { GatewayApiClient } = await import("../src/engine/gatewayApi");
  const { normalizeGatewayDevnetProofs } = await import("../src/engine/devnetProofs");
  const { DEVNET_LOOKUP_TABLE_ADDRESS, DEVNET_PROGRAM_ID } = await import("../src/config/networks");

  const mockBackendPayload = {
    ok: true,
    allPassed: true,
    cluster: "devnet",
    rpcUrl: "https://api.devnet.solana.com",
    programId: DEVNET_PROGRAM_ID,
    lookupTableAddress: DEVNET_LOOKUP_TABLE_ADDRESS,
    slot: 459_102_844,
    verifiedAtUtc: "2026-11-23T16:00:00.000Z",
    vaultDriftMicroUsdc: "0",
    proofs: [
      {
        id: "devnet-program-executable",
        title: "BPF Upgradeable Program Executable & SHA-256 Verified",
        passed: true,
        status: "verified",
        summary: "Executable BPF program verified on Solana Devnet",
        metrics: { programId: DEVNET_PROGRAM_ID, executable: true, elfBytes: 642_112 },
        links: [{ label: "Program on Solscan", url: `https://solscan.io/account/${DEVNET_PROGRAM_ID}?cluster=devnet` }],
        durationMs: 42,
      },
      {
        id: "devnet-alt-active",
        title: "Address Lookup Table (ALT) Active",
        passed: true,
        status: "verified",
        summary: "41 protocol PDAs indexed in active Devnet ALT",
        metrics: { lookupTable: DEVNET_LOOKUP_TABLE_ADDRESS, indexedAddresses: 41 },
        links: [{ label: "ALT on Solscan", url: `https://solscan.io/account/${DEVNET_LOOKUP_TABLE_ADDRESS}?cluster=devnet` }],
        durationMs: 28,
      },
      {
        id: "devnet-global-config",
        title: "Global Config & Governance PDA",
        passed: true,
        status: "verified",
        summary: "GlobalConfig PDA verified (512 B)",
        metrics: { initialized: true, totalMarkets: 11 },
        links: [],
        durationMs: 24,
      },
      {
        id: "devnet-markets-slabs",
        title: "Live Market & 131 KB Orderbook Slabs",
        passed: true,
        status: "verified",
        summary: "11/11 markets and 131 KB orderbook slabs verified",
        metrics: { marketIds: "1,2,3,4", slabBytes: 131_072 },
        links: [],
        durationMs: 55,
      },
      {
        id: "devnet-vault-custody",
        title: "SPL Vault Custody & Solvency",
        passed: true,
        status: "verified",
        summary: "SPL Token & SOL custody vaults reconciled to $0.00 diff",
        metrics: { conservationOk: true, driftMicroUsdc: "0" },
        links: [],
        durationMs: 31,
      },
      {
        id: "devnet-oracle-freshness",
        title: "Live Pyth Oracle & Jito Rate Feeds",
        passed: true,
        status: "verified",
        summary: "On-chain oracle feeds verified (1 JitoSOL = 1.1850 SOL)",
        metrics: { jitoRateBps: 11_850, oracleLive: true },
        links: [],
        durationMs: 29,
      },
      {
        id: "devnet-liquidity-vaults",
        title: "Protocol Insurance Vaults",
        passed: true,
        status: "verified",
        summary: "Backstop MLP and Junior Tail Vault PDAs verified on Devnet",
        metrics: { backstopMlpActive: true, juniorTailActive: true },
        links: [],
        durationMs: 27,
      },
    ],
  };

  const normalized = normalizeGatewayDevnetProofs(
    mockBackendPayload,
    "https://api.devnet.solana.com",
    DEVNET_PROGRAM_ID,
    DEVNET_LOOKUP_TABLE_ADDRESS
  );
  expect(normalized).not.toBeNull();
  expect(normalized!.passedCount).toBe(7);
  expect(normalized!.totalCount).toBe(7);
  expect(normalized!.allPassed).toBe(true);
  expect(normalized!.vaultDriftMicroUsdc).toBe("0");
  expect(normalized!.checks.map((c) => c.id)).toEqual([
    "executable-program",
    "address-lookup-table",
    "global-config",
    "markets-and-slabs",
    "spl-vault-custody",
    "pyth-jito-oracles",
    "protocol-insurance-vaults",
  ]);
  expect(normalized!.checks[0]!.solscanUrl).toContain("cluster=devnet");

  const calls: string[] = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    return new Response(JSON.stringify(mockBackendPayload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const api = new GatewayApiClient({ baseUrl: "http://127.0.0.1:4097", fetchFn: mockFetch });
  const getReport = await api.getDevnetProofs();
  expect(getReport.passedCount).toBe(7);
  expect(getReport.totalCount).toBe(7);
  expect(getReport.vaultDriftMicroUsdc).toBe("0");

  const postReport = await api.verifyDevnetProofs();
  expect(postReport.allPassed).toBe(true);
  expect(postReport.checks.length).toBe(7);
  expect(calls).toEqual(["GET /api/devnet/proofs", "POST /api/devnet/proofs/verify"]);
});

test("Stream V3-E: 5-route wouter navigation (predict, perps, portfolio, earn, proofs) and PredictOutcomeTicket SSR", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { Router } = await import("wouter");
  const { AppHeader } = await import("../src/components/shell/AppHeader");
  const { PredictOutcomeTicket } = await import("../src/components/predict/PredictOutcomeTicket");
  const Q64 = 1n << 64n;

  for (const path of ["/predict", "/perps/sol-perp", "/portfolio", "/earn", "/proofs"] as const) {
    const navHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: path },
        React.createElement(AppHeader, {
          session: {
            mode: "external-wallet",
            pubkey: null,
            pubkeyStr: "",
            label: "Connect Wallet",
            subaccountId: 0,
            isRpcMode: true,
          },
          externalWallets: [],
          faucetBusy: false,
          health: {
            ok: true,
            slot: 1204,
            rssBytes: 0,
            rssMb: 0,
            activeMarkets: 11,
            conservationDriftMicro: "0",
            vaultConservationOk: true,
            uptimeSec: 10,
          },
          wsConnected: true,
          effectiveTime: path.startsWith("/perps") ? "midnight" : "noon",
          themeOverride: "auto",
          signalMode: "observatory",
          onToggleTime: () => {},
          onChangeThemeOverride: () => {},
          onChangeSignalMode: () => {},
          xrayMode: false,
          onToggleXray: () => {},
          onOpenDeposit: () => {},
          onOpenPalette: () => {},
          onOpenInspector: () => {},
          onDetectExternalWallets: async () => [],
          onConnectExternalWallet: async () => {},
        })
      )
    );
    expect(navHtml).toContain("Predict");
    expect(navHtml).toContain("Perps");
    expect(navHtml).toContain("Portfolio");
    expect(navHtml).toContain("Earn");
    expect(navHtml).toContain("Proofs");
    expect(navHtml).toContain('aria-current="page"');
  }

  const binMkt = {
    marketId: 3,
    pubkey: "Mkt3",
    slabPubkey: "Slab3",
    usdcVaultPubkey: "Vault3",
    symbol: "SOL-GE-K",
    title: "Will SOL close above strike?",
    instrumentKind: 1 as const,
    riskGroupId: 0,
    marketStatus: 1,
    resolutionKind: 1,
    markPriceQ64: ((5200n * Q64) / 10_000n).toString(),
    indexPriceQ64: (185_000_000n * Q64).toString(),
    parametricStrikeQ64: (190_000_000n * Q64).toString(),
    expiryTsS: Math.floor(Date.now() / 1000) + 86_400,
    ammScoreZQ64: "0",
    ammLEffQ64: (1000n * Q64).toString(),
    ammL0Q64: (1000n * Q64).toString(),
    ammDynamicFeeBps: 0,
    dEffMicroUsdc: "100000000000",
    openInterestLots: "500",
    vaultConservationOk: true,
    totalVaultUsdcMicro: "100000000000",
    printJitoYield: {
      jitosolExchangeRateQ64: "0",
      jitosolExchangeRateBps: 11_850,
      jitosolApyBps: null,
      jitosolApySource: "fixture-no-accrual" as const,
      observationCount: 0,
      jitosolStakingApyBps: 0,
      baseMakerRebateBps: 0,
      effectiveRestingYieldApyBps: 0,
    },
  };

  const ticketHtml = renderToStaticMarkup(
    React.createElement(PredictOutcomeTicket, {
      market: binMkt,
      allMarkets: [binMkt],
      margin: null,
      juniorTailVault: null,
      walletConnected: true,
      submitting: false,
      onSubmitOrder: async () => {},
      onSubmitAtomicPair: async () => {},
    })
  );
  expect(ticketHtml).toContain("Yes");
  expect(ticketHtml).toContain("No");
  expect(ticketHtml).toContain("52\u00A2");
  expect(ticketHtml).toContain("48\u00A2");
  expect(ticketHtml).toContain("To Win");
  expect(ticketHtml).toContain("Boost 2\u00D7\u201310\u00D7 \u00B7 Floor");
  expect(ticketHtml).toContain('aria-label="Boost 2x to 10x (No Liquidation)"');
  expect(ticketHtml).toContain("Hedge with Perp");
  expect(ticketHtml).not.toContain("8.5%");
});
