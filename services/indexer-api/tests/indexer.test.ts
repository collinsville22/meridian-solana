import { describe, expect, test, afterAll } from "bun:test";
import { Keypair, PublicKey } from "../src/solana_lite";
import { createHash } from "node:crypto";
import { startIndexerServer, computeGatewayTxDigest, type IndexerRuntime } from "../src/server";
import {
  ED25519_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID,
  PYTH_LAZER_STORAGE_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  deriveGlobalConfigPda,
  deriveLiquidityVaultPda,
  deriveLpPositionPda,
  deriveMarginPda,
  deriveMarketPda,
  deriveMarketVaultPda,
  deriveSlabPda,
  deriveUserTokenPda,
} from "../src/pda";
import * as SdkPda from "../../../packages/sdk/src/pda";
import {
  buildEd25519IxData,
  buildLazerMessage,
  signEd25519WithSeed,
} from "../src/genesis";
import { decodeMarketState } from "../src/decoders";

let runtime: IndexerRuntime | null = null;

afterAll(() => {
  runtime?.stop();
  runtime = null;
});

function toHex(u8: Uint8Array): string {
  return Buffer.from(u8).toString("hex");
}

function encodeDepositIx(isDeposit: boolean, assetId: number, amount: bigint): Uint8Array {
  const out = new Uint8Array(11);
  out[0] = 0x42;
  out[1] = isDeposit ? 1 : 0;
  out[2] = assetId;
  new DataView(out.buffer).setBigUint64(3, amount, true);
  return out;
}

function encodePlaceMakerIx(args: {
  side: 0 | 1;
  isNo: 0 | 1;
  priceBps: number;
  qtyLots: bigint;
  clientId: bigint;
  flags: number;
  pegOrTtl: number;
}): Uint8Array {
  const out = new Uint8Array(23);
  const v = new DataView(out.buffer);
  out[0] = 0x30;
  out[1] = args.side;
  out[2] = args.isNo;
  v.setUint16(3, args.priceBps, true);
  v.setBigUint64(5, args.qtyLots, true);
  v.setBigUint64(13, args.clientId, true);
  out[21] = args.flags;
  v.setInt8(22, args.pegOrTtl);
  return out;
}

function encodeHybridTradeIx(args: {
  side: 0 | 1;
  isNo: 0 | 1;
  limitPriceBps: number;
  maxLots: bigint;
  tif: number;
}): Uint8Array {
  const out = new Uint8Array(14);
  const v = new DataView(out.buffer);
  out[0] = 0x40;
  out[1] = args.side;
  out[2] = args.isNo;
  v.setUint16(3, args.limitPriceBps, true);
  v.setBigUint64(5, args.maxLots, true);
  out[13] = args.tif;
  return out;
}

function encodeTranchedCollarIx(lots: bigint, floorBps: number, limitPriceBps: number): Uint8Array {
  const out = new Uint8Array(13);
  const v = new DataView(out.buffer);
  out[0] = 0x32;
  v.setBigUint64(1, lots, true);
  v.setUint16(9, floorBps, true);
  v.setUint16(11, limitPriceBps, true);
  return out;
}

function encodeReduceOrderIx(orderSlotIdx: number, newQtyLots: bigint): Uint8Array {
  const out = new Uint8Array(11);
  const v = new DataView(out.buffer);
  out[0] = 0x12;
  v.setUint16(1, orderSlotIdx, true);
  v.setBigUint64(3, newQtyLots, true);
  return out;
}

function encodeCancelOrderIx(orderSlotIdx: number, orderId: bigint): Uint8Array {
  const out = new Uint8Array(11);
  const v = new DataView(out.buffer);
  out[0] = 0x10;
  v.setUint16(1, orderSlotIdx, true);
  v.setBigUint64(3, orderId, true);
  return out;
}

function encodeLiquidateIx(targetGroup: number, maxLots: bigint): Uint8Array {
  const out = new Uint8Array(10);
  const v = new DataView(out.buffer);
  out[0] = 0x20;
  out[1] = targetGroup;
  v.setBigUint64(2, maxLots, true);
  return out;
}

function encodeDcrAttestationMessage(args: {
  marketPubkey: Uint8Array;
  resolutionSpecHash: Uint8Array;
  evidenceHash: Uint8Array;
  attestationTsS: bigint;
  outcomeBps: 0 | 5000 | 10000;
}): Uint8Array {
  const out = new Uint8Array(122);
  const domain = "MERIDIAN_DCR_V1\0";
  for (let i = 0; i < 16; i++) out[i] = domain.charCodeAt(i);
  out.set(args.marketPubkey, 0x10);
  out.set(args.resolutionSpecHash, 0x30);
  out.set(args.evidenceHash, 0x50);
  const v = new DataView(out.buffer);
  v.setBigInt64(0x70, args.attestationTsS, true);
  v.setUint16(0x78, args.outcomeBps, true);
  return out;
}

describe("services/indexer-api + real Rust svm-bridge FFI", () => {
  let suiteBaselineRssMb = 0;

  test("boots deterministic 4-market genesis with 0 micro-USDC drift and <90MB RSS", async () => {
    Bun.gc(true);
    suiteBaselineRssMb = process.memoryUsage().rss / (1024 * 1024);
    runtime = startIndexerServer({ port: 0 });
    const baseUrl = `http://127.0.0.1:${runtime.server.port}`;

    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      slot: number;
      rssMb: number;
      activeMarkets: number;
      conservationDriftMicro: string;
      vaultConservationOk: boolean;
      pmAmmSolvencyOk: boolean;
      slabIntegrityOk: boolean;
    };
    expect(health.ok).toBe(true);
    expect(health.activeMarkets).toBe(4);
    expect(health.conservationDriftMicro).toBe("0");
    expect(health.vaultConservationOk).toBe(true);
    expect(health.pmAmmSolvencyOk).toBe(true);
    expect(health.slabIntegrityOk).toBe(true);
    expect(health.rssMb - suiteBaselineRssMb).toBeLessThan(45);
    if (suiteBaselineRssMb < 60) {
      expect(health.rssMb).toBeLessThan(90);
    }
    const isoBoot = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        "import { startIndexerServer } from './src/server'; const rt = startIndexerServer({ port: 0 }); const h = await (await fetch(`http://127.0.0.1:${rt.server.port}/api/health`)).json(); console.log(h.rssMb); rt.stop();",
      ],
      { cwd: new URL("..", import.meta.url).pathname, env: process.env }
    );
    expect(isoBoot.exitCode).toBe(0);
    const isolatedRssMb = Number.parseFloat(isoBoot.stdout.toString().trim().split("\n").pop() ?? "999");
    expect(isolatedRssMb).toBeLessThan(90);

    const marketsRes = await fetch(`${baseUrl}/api/markets`);
    expect(marketsRes.status).toBe(200);
    const markets = (await marketsRes.json()) as Array<{
      marketId: number;
      symbol: string;
      instrumentKind: number;
      vaultConservationOk: boolean;
    }>;
    expect(markets.length).toBe(4);
    expect(markets.map((m) => m.symbol)).toEqual([
      "SOL-PERP",
      "BTC-PERP",
      "SOL-200-24H",
      "FOMC-CUT25",
    ]);

    // Check Market 3 hybrid CLOB + pm-AMM book + Gaussian cone + maker resolution
    const bookRes = await fetch(`${baseUrl}/api/markets/3/book?raw=1`);
    expect(bookRes.status).toBe(200);
    const bookJson = (await bookRes.json()) as {
      book: {
        bids: Array<{ priceBps: number; pmAmmCurveLots: string }>;
        asks: Array<{ priceBps: number; clobSyntheticNoLots: string; pmAmmCurveLots: string }>;
        topAskMakerMargins: string[];
        topBidMakerMargins: string[];
        vaultConservationOk: boolean;
      };
      cone: { points: Array<{ medianBps: number; upper1SigmaBps: number; lower1SigmaBps: number }> };
      rawMarketBase64: string;
      rawSlabBase64: string;
    };
    expect(bookJson.book.vaultConservationOk).toBe(true);
    expect(bookJson.book.bids.length).toBeGreaterThan(2);
    expect(bookJson.book.asks.length).toBeGreaterThan(2);
    expect(bookJson.book.asks.some((a) => BigInt(a.clobSyntheticNoLots) > 0n)).toBe(true);
    expect(bookJson.book.asks.some((a) => BigInt(a.pmAmmCurveLots) > 0n)).toBe(true);
    expect(bookJson.book.topAskMakerMargins.length).toBeGreaterThan(0);
    expect(bookJson.cone.points.length).toBe(24);
    expect(bookJson.rawMarketBase64.length).toBeGreaterThan(100);

    // Check DCR explorer hash verification on Market 4
    const dcrRes = await fetch(`${baseUrl}/api/markets/4/dcr`);
    expect(dcrRes.status).toBe(200);
    const dcr = (await dcrRes.json()) as { hashVerified: boolean; teeEnclaveSigners: string[] };
    expect(dcr.hashVerified).toBe(true);
    expect(dcr.teeEnclaveSigners.length).toBe(5);

    // Check Demo Trader SPAN telemetry
    const marginRes = await fetch(`${baseUrl}/api/margin/${runtime.genesis.demoTraderKeypair.publicKey.toBase58()}`);
    expect(marginRes.status).toBe(200);
    const marginJson = (await marginRes.json()) as {
      usdcBalanceMicro: string;
      solLamports: string;
      jitosolLamports: string;
      span: { groups: Array<{ scenarioPnlNodesMicro: string[] }> };
    };
    expect(marginJson.usdcBalanceMicro).toBe("100000000000");
    expect(marginJson.solLamports).toBe("50000000000");
    expect(marginJson.jitosolLamports).toBe("50000000000");
    expect(marginJson.span.groups.length).toBe(3);

    // Check Makers resolve endpoint
    const makersRes = await fetch(`${baseUrl}/api/makers/resolve?marketId=3&side=buy`);
    expect(makersRes.status).toBe(200);
    const makers = (await makersRes.json()) as { makerMarginPubkeys: string[] };
    expect(makers.makerMarginPubkeys).toContain(runtime.genesis.mmMarginPubkey.toBase58());

    // Check Vaults endpoint
    const vaultsRes = await fetch(`${baseUrl}/api/vaults`);
    expect(vaultsRes.status).toBe(200);
    const vaults = (await vaultsRes.json()) as Array<{ name: string; totalEquityMicroUsdc: string }>;
    expect(vaults.length).toBe(2);
    expect(vaults[0].totalEquityMicroUsdc).toBe("500000000000");
    expect(vaults[1].totalEquityMicroUsdc).toBe("250000000000");

    // `[P0-13]`: Verify `/api/demo-accounts` exposes ZERO plaintext secret keys!
    const demoRes = await fetch(`${baseUrl}/api/demo-accounts`);
    expect(demoRes.status).toBe(200);
    const demoJson = (await demoRes.json()) as Record<string, unknown>;
    expect(demoJson.lazerSignerSecretHex).toBeUndefined();
    expect(demoJson.teeEnclaveSecretsHex).toBeUndefined();
    expect(demoJson.demoTraderSecretHex).toBeUndefined();
    expect(typeof demoJson.demoTraderPubkey).toBe("string");
  });

  test("executes real Rust 0x02..0x43 opcodes, broadcasts WS <20ms, and maintains 0 drift", async () => {
    expect(runtime).not.toBeNull();
    const rt = runtime!;
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;
    const wsUrl = `ws://127.0.0.1:${rt.server.port}/ws`;

    // Connect WebSocket subscriber and wait for initial snapshots
    const receivedFrames: Array<{ type?: string; topic?: string; recvMs: number }> = [];
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("WS connect timeout")), 3000);
      ws.onopen = () => {
        clearTimeout(t);
        ws.send(
          JSON.stringify({
            op: "subscribe",
            topics: ["book:3", "trades:3", "cone:3", "dcr:4", "oracle:lazer"],
          })
        );
        resolve();
      };
      ws.onerror = (e) => reject(e);
    });
    ws.onmessage = (evt) => {
      const msg = JSON.parse(String(evt.data)) as { type?: string; topic?: string };
      receivedFrames.push({ ...msg, recvMs: performance.now() });
    };
    await Bun.sleep(30);

    const signerRegistry = new Map<string, Keypair>([
      [rt.genesis.adminKeypair.publicKey.toBase58(), rt.genesis.adminKeypair],
      [rt.genesis.demoTraderKeypair.publicKey.toBase58(), rt.genesis.demoTraderKeypair],
      [rt.genesis.mmMakerKeypair.publicKey.toBase58(), rt.genesis.mmMakerKeypair],
    ]);

    let txNonceSeq = 0;
    const postTx = async (
      instructions: Array<{
        programId: string;
        accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
        data: Uint8Array;
      }>,
      aceOrdered = false
    ) => {
      const nonce = `idx-t1-${++txNonceSeq}`;
      const dtoIxs = instructions.map((ix) => ({
        programId: ix.programId,
        accounts: ix.accounts,
        dataHex: toHex(ix.data),
      }));
      const digest = computeGatewayTxDigest(dtoIxs, { aceOrdered, nonce });
      const signatures: Array<{ pubkey: string; signatureHex: string }> = [];
      const seen = new Set<string>();
      for (const ix of dtoIxs) {
        for (const a of ix.accounts) {
          if (a.isSigner && !seen.has(a.pubkey)) {
            seen.add(a.pubkey);
            const kp = signerRegistry.get(a.pubkey);
            if (!kp) throw new Error(`Test missing signer Keypair for ${a.pubkey}`);
            const sig = signEd25519WithSeed(kp.secretKey.subarray(0, 32), digest);
            signatures.push({ pubkey: a.pubkey, signatureHex: toHex(sig) });
          }
        }
      }
      const res = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          aceOrdered,
          nonce,
          instructions: dtoIxs,
          signatures,
        }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        slot: number;
        conservationDriftMicro?: string;
        errorCode?: number;
        errorMessage?: string;
      };
      return json;
    };

    const gPk = rt.genesis.globalConfigPubkey.toBase58();
    const [m1Pk] = deriveMarketPda(1);
    const [s1Pk] = deriveSlabPda(1);
    const [m2Pk] = deriveMarketPda(2);
    const [m3Pk] = deriveMarketPda(3);
    const [s3Pk] = deriveSlabPda(3);
    const [m4Pk] = deriveMarketPda(4);
    const [s4Pk] = deriveSlabPda(4);
    const [v4Pk] = deriveMarketVaultPda(4);
    const [mlpPk] = deriveLiquidityVaultPda(0, 0);
    const [tailPk] = deriveLiquidityVaultPda(1, 0);
    const insVaultB58 = rt.genesis.insuranceVault.toBase58();
    const splTokenB58 = SPL_TOKEN_PROGRAM_ID.toBase58();

    const demoOwner = rt.genesis.demoTraderKeypair.publicKey;
    const demoMargin = rt.genesis.demoMarginPubkey;
    const mmMargin = rt.genesis.mmMarginPubkey;

    // 1. Fresh trader deposit (0x42) — first verify unsigned spoof is rejected with HTTP 401 (`[P0-13]`)
    // AND 3-account unbacked deposit is rejected (`[P1-1]`)!
    const freshTrader = Keypair.generate();
    signerRegistry.set(freshTrader.publicKey.toBase58(), freshTrader);
    const [freshMargin] = deriveMarginPda(freshTrader.publicKey, 0);
    const faucetFreshRes = await fetch(`${baseUrl}/api/faucet`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ owner: freshTrader.publicKey.toBase58() }),
    });
    expect(faucetFreshRes.status).toBe(200);
    const faucetFresh = (await faucetFreshRes.json()) as { userUsdcAccount: string };

    const spoofHttpRes = await fetch(`${baseUrl}/api/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        instructions: [
          {
            programId: MERIDIAN_PROGRAM_ID.toBase58(),
            accounts: [
              { pubkey: freshTrader.publicKey.toBase58(), isSigner: true, isWritable: false },
              { pubkey: gPk, isSigner: false, isWritable: false },
              { pubkey: freshMargin.toBase58(), isSigner: false, isWritable: true },
            ],
            dataHex: toHex(encodeDepositIx(true, 0, 25_000_000_000n)),
          },
        ],
      }),
    });
    expect(spoofHttpRes.status).toBe(401);

    // `[P1-1]`: Signed 3-account unbacked 0x42 deposit MUST fail (`NotEnoughAccountKeys`)!
    const unbackedDepRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: freshTrader.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: false },
          { pubkey: freshMargin.toBase58(), isSigner: false, isWritable: true },
        ],
        data: encodeDepositIx(true, 0, 25_000_000_000n),
      },
    ]);
    expect(unbackedDepRes.ok).toBe(false);

    // Full 6-account SPL-backed deposit (`[P1-1]`):
    const depRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: freshTrader.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: true },
          { pubkey: freshMargin.toBase58(), isSigner: false, isWritable: true },
          { pubkey: faucetFresh.userUsdcAccount, isSigner: false, isWritable: true },
          { pubkey: insVaultB58, isSigner: false, isWritable: true },
          { pubkey: splTokenB58, isSigner: false, isWritable: false },
        ],
        data: encodeDepositIx(true, 0, 25_000_000_000n), // $25,000 USDC
      },
    ]);
    if (!depRes.ok) throw new Error(`depRes failed: ${JSON.stringify(depRes)}`);
    expect(depRes.ok).toBe(true);
    expect(depRes.conservationDriftMicro).toBe("0");

    // 2. Fresh trader places maker order (0x30), reduces it (0x12), and cancels it (0x10)
    const placeRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: freshTrader.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: false },
          { pubkey: m3Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: s3Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: freshMargin.toBase58(), isSigner: false, isWritable: true },
        ],
        data: encodePlaceMakerIx({
          side: 1,
          isNo: 0,
          priceBps: 3_900,
          qtyLots: 50n,
          clientId: 777n,
          flags: 0x08,
          pegOrTtl: 0,
        }),
      },
    ]);
    expect(placeRes.ok).toBe(true);

    // Find slotIdx of clientId 777
    const b3 = await (await fetch(`${baseUrl}/api/markets/3/book`)).json() as {
      restingOrders: Array<{ slotIdx: number; clientOrderId: string }>;
    };
    const slot777 = b3.restingOrders.find((o) => o.clientOrderId === "777")!.slotIdx;
    expect(slot777).toBeGreaterThanOrEqual(0);

    const redRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: freshTrader.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: m3Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: s3Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: freshMargin.toBase58(), isSigner: false, isWritable: true },
        ],
        data: encodeReduceOrderIx(slot777, 25n),
      },
    ]);
    expect(redRes.ok).toBe(true);

    const canRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: freshTrader.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: m3Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: s3Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: freshMargin.toBase58(), isSigner: false, isWritable: true },
        ],
        data: encodeCancelOrderIx(slot777, 777n),
      },
    ]);
    expect(canRes.ok).toBe(true);

    // 3. Demo Trader executes Hybrid Trade (0x40) on Market 3 sweeping CLOB + pm-AMM & measures WS broadcast latency
    const makersBuy = (await (
      await fetch(`${baseUrl}/api/makers/resolve?marketId=3&side=buy`)
    ).json()) as { makerMarginPubkeys: string[] };
    const makerAccts = makersBuy.makerMarginPubkeys.map((pk) => ({
      pubkey: pk,
      isSigner: false,
      isWritable: true,
    }));

    const preCount = receivedFrames.length;
    const t0 = performance.now();
    const tradeRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: demoOwner.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: true },
          { pubkey: m3Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: s3Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: demoMargin.toBase58(), isSigner: false, isWritable: true },
          ...makerAccts,
        ],
        data: encodeHybridTradeIx({
          side: 1,
          isNo: 0,
          limitPriceBps: 4_500,
          maxLots: 400n,
          tif: 1, // IOC
        }),
      },
    ]);
    const tPostDone = performance.now();
    expect(tradeRes.ok).toBe(true);
    expect(tradeRes.conservationDriftMicro).toBe("0");

    // Wait briefly for WS frames
    await Bun.sleep(25);
    const newFrames = receivedFrames.slice(preCount);
    expect(newFrames.some((f) => f.topic === "book:3")).toBe(true);
    expect(newFrames.some((f) => f.topic === "trades:3")).toBe(true);
    const bookFrame = newFrames.find((f) => f.topic === "book:3")!;
    const wsRoundtripMs = bookFrame.recvMs - t0;
    const wsDispatchDeltaMs = bookFrame.recvMs - tPostDone;
    expect(wsDispatchDeltaMs).toBeLessThan(10);
    expect(wsRoundtripMs).toBeLessThan(50);

    // 4. Demo Trader opens a Tranched Collar (0x32) on Market 3 against real short counterparty liquidity
    const collarRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: demoOwner.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: true },
          { pubkey: m3Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: s3Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: demoMargin.toBase58(), isSigner: false, isWritable: true },
          { pubkey: tailPk.toBase58(), isSigner: false, isWritable: true },
          ...makerAccts,
        ],
        data: encodeTranchedCollarIx(500n, 3_800, 4_600),
      },
    ]);
    expect(collarRes.ok).toBe(true);
    expect(collarRes.conservationDriftMicro).toBe("0");

    // 5. ACE-ordered SOL-PERP trade ($0.01 sub-cent/cent ticks) + Keeper 0x02 Price Move + Partial SPAN Liquidation (0x20)
    const levTrader = Keypair.generate();
    signerRegistry.set(levTrader.publicKey.toBase58(), levTrader);
    const [levMargin] = deriveMarginPda(levTrader.publicKey, 0);
    const faucetLev = (await (
      await fetch(`${baseUrl}/api/faucet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ owner: levTrader.publicKey.toBase58() }),
      })
    ).json()) as { userUsdcAccount: string };
    const levDep = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: levTrader.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: true },
          { pubkey: levMargin.toBase58(), isSigner: false, isWritable: true },
          { pubkey: faucetLev.userUsdcAccount, isSigner: false, isWritable: true },
          { pubkey: insVaultB58, isSigner: false, isWritable: true },
          { pubkey: splTokenB58, isSigner: false, isWritable: false },
        ],
        data: encodeDepositIx(true, 0, 8_400_000_000n), // $8,400 USDC (healthy at $185, underwater at $230 with 2.5% maint radius)
      },
    ]);
    expect(levDep.ok).toBe(true);

    const rawSlab1 = rt.arena.readAccount(s1Pk.toBytes())!;
    const baseGlobal1 = Number(new DataView(rawSlab1.buffer, rawSlab1.byteOffset).getBigInt64(0x30, true));
    const solShortLimitOffset = 18_000 - baseGlobal1; // $180.00 at $0.01 ticks

    const perpTradeRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: levTrader.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: true },
          { pubkey: m1Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: s1Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: levMargin.toBase58(), isSigner: false, isWritable: true },
          { pubkey: mmMargin.toBase58(), isSigner: false, isWritable: true },
          // `[R3-P1-3]`: Complete active MarketStates for matched maker `mmMargin` (BTC-PERP #2, Binary #3/#4)
          { pubkey: rt.genesis.markets.get(2)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
          { pubkey: rt.genesis.markets.get(3)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
          { pubkey: rt.genesis.markets.get(4)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
        ],
        data: encodeHybridTradeIx({
          side: 0, // Short 170 SOL-PERP against MM bids ($184.75/$184.00)
          isNo: 0,
          limitPriceBps: solShortLimitOffset,
          maxLots: 170n,
          tif: 1,
        }),
      },
    ]);
    if (!perpTradeRes.ok) {
      throw new Error(`perpTradeRes failed: ${JSON.stringify(perpTradeRes)}`);
    }
    expect(perpTradeRes.ok).toBe(true);

    // Keeper pushes SOL spot $185 -> $230 (170 * $230 * 5% = $1,955 maint req > ~$1,400 equity -> liquidatable!)
    const m1BeforePush = decodeMarketState(rt.arena.readAccount(m1Pk.toBytes())!);
    const liveBaseTsS = m1BeforePush.lastLazerTsUs / 1_000_000n;
    const pushLazer = async (tsSec: bigint, solMicro: bigint) => {
      const msg = buildLazerMessage(tsSec * 1_000_000n, [
        { feedId: 6, priceMicroUsdc: solMicro, confBps: 10 },
      ]);
      const sig = signEd25519WithSeed(rt.genesis.lazerSignerKeypair.secretKey.subarray(0, 32), msg);
      const edIx = buildEd25519IxData([rt.genesis.lazerSignerKeypair.publicKey.toBytes()], [sig], msg);
      const r = await postTx([
        { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: edIx },
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gPk, isSigner: false, isWritable: true },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: rt.genesis.jitoStakePool.toBase58(), isSigner: false, isWritable: false },
            { pubkey: m1Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1Pk.toBase58(), isSigner: false, isWritable: true },
          ],
          data: Uint8Array.of(0x02, 1, 0),
        },
      ]);
      expect(r.ok).toBe(true);
    };
    await pushLazer(liveBaseTsS + 20n, 230_000_000n);

    const liqRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: rt.genesis.mmMakerKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: true },
          { pubkey: m1Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: s1Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: levMargin.toBase58(), isSigner: false, isWritable: true },
          { pubkey: mmMargin.toBase58(), isSigner: false, isWritable: true },
          { pubkey: mlpPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: m2Pk.toBase58(), isSigner: false, isWritable: false },
          { pubkey: m3Pk.toBase58(), isSigner: false, isWritable: false },
          { pubkey: m4Pk.toBase58(), isSigner: false, isWritable: false },
        ],
        data: encodeLiquidateIx(0, 170n),
      },
    ]);
    expect(liqRes.ok).toBe(true);
    expect(liqRes.conservationDriftMicro).toBe("0");

    // 6. 3-of-5 122-byte TEE DCR Fast-Track (0x21) + Finalize (0x23) + Redeem (0x43) on Market 4
    const m4State = decodeMarketState(rt.arena.readAccount(m4Pk.toBytes())!);
    const m4BaseTsS = m4State.lastLazerTsUs / 1_000_000n;
    const m4SpecHash = new Uint8Array(Buffer.from(m4State.resolutionSpecHashHex, "hex"));
    const evHash = new Uint8Array(createHash("sha256").update("FOMC_CUT_25BPS_CONFIRMED").digest());
    const dcrMsg = encodeDcrAttestationMessage({
      marketPubkey: m4Pk.toBytes(),
      resolutionSpecHash: m4SpecHash,
      evidenceHash: evHash,
      attestationTsS: m4BaseTsS + 30n,
      outcomeBps: 10_000,
    });
    const teeSigners = rt.genesis.teeEnclaveKeypairs.slice(0, 3);
    const teeSigs = teeSigners.map((k) => signEd25519WithSeed(k.secretKey.subarray(0, 32), dcrMsg));
    const teeEdIx = buildEd25519IxData(
      teeSigners.map((k) => k.publicKey.toBytes()),
      teeSigs,
      dcrMsg
    );
    const dcrPropIx = new Uint8Array(36);
    dcrPropIx[0] = 0x21;
    new DataView(dcrPropIx.buffer).setUint16(1, 10_000, true);
    dcrPropIx[3] = 0; // ed25519_ix_idx
    dcrPropIx.set(evHash, 4);

    const dcrSubRes = await postTx([
      { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: teeEdIx },
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: rt.genesis.mmMakerKeypair.publicKey.toBase58(), isSigner: true, isWritable: true },
          { pubkey: gPk, isSigner: false, isWritable: true },
          { pubkey: m4Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: mmMargin.toBase58(), isSigner: false, isWritable: true },
          { pubkey: v4Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
          { pubkey: m1Pk.toBase58(), isSigner: false, isWritable: false },
          { pubkey: m2Pk.toBase58(), isSigner: false, isWritable: false },
          { pubkey: m3Pk.toBase58(), isSigner: false, isWritable: false },
        ],
        data: dcrPropIx,
      },
    ]);
    expect(dcrSubRes.ok).toBe(true);

    // Advance Market 4 timestamp past 900s fast-track window via 0x02 so FinalizeDcrResolution (0x23) unlocks
    const dcrLazerMsg = buildLazerMessage((m4BaseTsS + 950n) * 1_000_000n, [
      { feedId: 99, priceMicroUsdc: 640_000n, confBps: 5 },
    ]);
    const dcrLazerSig = signEd25519WithSeed(
      rt.genesis.lazerSignerKeypair.secretKey.subarray(0, 32),
      dcrLazerMsg
    );
    const dcrLazerEd = buildEd25519IxData(
      [rt.genesis.lazerSignerKeypair.publicKey.toBytes()],
      [dcrLazerSig],
      dcrLazerMsg
    );
    const syncM4 = await postTx([
      { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: dcrLazerEd },
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: true },
          { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
          { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
          { pubkey: rt.genesis.jitoStakePool.toBase58(), isSigner: false, isWritable: false },
          { pubkey: m4Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: s4Pk.toBase58(), isSigner: false, isWritable: true },
        ],
        data: Uint8Array.of(0x02, 1, 0),
      },
    ]);
    expect(syncM4.ok).toBe(true);

    const finRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: rt.genesis.mmMakerKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: true },
          { pubkey: m4Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: v4Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: mmMargin.toBase58(), isSigner: false, isWritable: true },
        ],
        data: Uint8Array.of(0x23, 0, 0xff),
      },
    ]);
    expect(finRes.ok).toBe(true);

    // 7. Parametric Market 3 auto-settlement (0x03) at exact canonical expiry print ([G3-P0-5]) + Redeem (0x43)
    const m3StateBeforeSettle = decodeMarketState(rt.arena.readAccount(m3Pk.toBytes())!);
    const m3CanonicalExpiryTs = m3StateBeforeSettle.expiryTsS;
    const settleMsg = buildLazerMessage(m3CanonicalExpiryTs * 1_000_000n, [
      { feedId: 6, priceMicroUsdc: 215_000_000n, confBps: 5 },
    ]);
    const settleSig = signEd25519WithSeed(
      rt.genesis.lazerSignerKeypair.secretKey.subarray(0, 32),
      settleMsg
    );
    const settleEd = buildEd25519IxData(
      [rt.genesis.lazerSignerKeypair.publicKey.toBytes()],
      [settleSig],
      settleMsg
    );
    const settleRes = await postTx([
      { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: settleEd },
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: false },
          { pubkey: m3Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
          { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
        ],
        data: Uint8Array.of(0x03, 0),
      },
    ]);
    expect(settleRes.ok).toBe(true);

    // Demo Trader redeems Market 3 (Spot + 10x Tranched Collar!) via 0x43
    const redeemIx = new Uint8Array(3);
    redeemIx[0] = 0x43;
    new DataView(redeemIx.buffer).setUint16(1, 3, true);
    const redeemRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: demoOwner.toBase58(), isSigner: true, isWritable: false },
          { pubkey: m3Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: demoMargin.toBase58(), isSigner: false, isWritable: true },
          { pubkey: tailPk.toBase58(), isSigner: false, isWritable: true },
        ],
        data: redeemIx,
      },
    ]);
    expect(redeemRes.ok).toBe(true);

    // Final Conservation & RSS Audit across entire live FFI session
    const finalHealth = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
      ok: boolean;
      conservationDriftMicro: string;
      vaultConservationOk: boolean;
      pmAmmSolvencyOk: boolean;
      slabIntegrityOk: boolean;
      rssMb: number;
    };
    expect(finalHealth.ok).toBe(true);
    expect(finalHealth.conservationDriftMicro).toBe("0");
    expect(finalHealth.vaultConservationOk).toBe(true);
    expect(finalHealth.pmAmmSolvencyOk).toBe(true);
    expect(finalHealth.slabIntegrityOk).toBe(true);
    expect(finalHealth.rssMb - suiteBaselineRssMb).toBeLessThan(45);
    if (suiteBaselineRssMb < 60) {
      expect(finalHealth.rssMb).toBeLessThan(90);
    }

    console.log(
      `[indexer.test] rss=${finalHealth.rssMb}MB, wsDispatchDelta=${wsDispatchDeltaMs.toFixed(2)}ms, wsRoundtrip=${wsRoundtripMs.toFixed(2)}ms, drift=${finalHealth.conservationDriftMicro}`
    );

    ws.close();
  });

  test("verifies PDA parity with @meridian/sdk, 0x11 CancelUpToTick, 0x41 BatchUpdate, and 0x22 DCR Challenge", async () => {
    // 1. Exact PDA byte-for-byte parity with @meridian/sdk
    expect(MERIDIAN_PROGRAM_ID.toBase58()).toBe(SdkPda.PROGRAM_ID.toBase58());
    expect(deriveGlobalConfigPda()[0].toBase58()).toBe(SdkPda.deriveGlobalConfigPda().address.toBase58());
    for (const id of [1, 2, 3, 4]) {
      expect(deriveMarketPda(id)[0].toBase58()).toBe(SdkPda.deriveMarketStatePda(id).address.toBase58());
      expect(deriveSlabPda(id)[0].toBase58()).toBe(SdkPda.deriveOrderbookSlabPda(id).address.toBase58());
      expect(deriveMarketVaultPda(id)[0].toBase58()).toBe(SdkPda.deriveMarketUsdcVaultPda(id).address.toBase58());
    }
    const sampleOwner = Keypair.generate().publicKey;
    expect(deriveMarginPda(sampleOwner, 0)[0].toBase58()).toBe(
      SdkPda.deriveMarginAccountPda(sampleOwner.toBytes(), 0).address.toBase58()
    );
    expect(deriveLiquidityVaultPda(0, 0)[0].toBase58()).toBe(
      SdkPda.deriveLiquidityVaultPda(0, 0).address.toBase58()
    );
    expect(deriveLpPositionPda(deriveMarketPda(3)[0], sampleOwner)[0].toBase58()).toBe(
      SdkPda.deriveLpPositionPda(SdkPda.deriveMarketStatePda(3).address, sampleOwner.toBytes()).address.toBase58()
    );

    // 2. Test 0x11 CancelUpToTick and 0x41 BatchUpdateMarket with aceOrdered=true on Market 2 (BTC-PERP)
    const rt = runtime!;
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;
    const gPk = rt.genesis.globalConfigPubkey.toBase58();
    const [m2Pk] = deriveMarketPda(2);
    const [s2Pk] = deriveSlabPda(2);
    const taker = Keypair.generate();
    const [takerMargin] = deriveMarginPda(taker.publicKey, 0);

    let txNonceSeq2 = 0;
    const postTx = async (
      instructions: Array<{
        programId: string;
        accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
        data: Uint8Array;
      }>,
      aceOrdered = false
    ) => {
      const nonce = `idx-t2-${++txNonceSeq2}`;
      const dtoIxs = instructions.map((ix) => ({
        programId: ix.programId,
        accounts: ix.accounts,
        dataHex: toHex(ix.data),
      }));
      const digest = computeGatewayTxDigest(dtoIxs, { aceOrdered, nonce });
      const sig = signEd25519WithSeed(taker.secretKey.subarray(0, 32), digest);
      const res = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          aceOrdered,
          nonce,
          instructions: dtoIxs,
          signatures: [{ pubkey: taker.publicKey.toBase58(), signatureHex: toHex(sig) }],
        }),
      });
      return (await res.json()) as { ok: boolean; slot: number; conservationDriftMicro?: string; errorMessage?: string };
    };

    // `[P1-6]` Regressions:
    // (a) Failed transaction from a brand-new wallet rolls back pre-provisioned MarginAccount & Signer!
    const failWallet = Keypair.generate();
    const [failMargin] = deriveMarginPda(failWallet.publicKey, 0);
    const [failUsdc] = deriveUserTokenPda(failWallet.publicKey, rt.genesis.usdcMint);
    const failDtoIxs = [
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: failWallet.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: true },
          { pubkey: failMargin.toBase58(), isSigner: false, isWritable: true },
          { pubkey: failUsdc.toBase58(), isSigner: false, isWritable: true },
          { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
        ],
        dataHex: toHex(encodeDepositIx(true, 0, 18_446_744_073_709_551_615n)), // u64::MAX sign-wrap `[P0-1]`!
      },
    ];
    const failDigest = computeGatewayTxDigest(failDtoIxs, { aceOrdered: false, nonce: "fail-rollback-1" });
    const failSig = signEd25519WithSeed(failWallet.secretKey.subarray(0, 32), failDigest);
    const failHttp = await fetch(`${baseUrl}/api/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        aceOrdered: false,
        nonce: "fail-rollback-1",
        instructions: failDtoIxs,
        signatures: [{ pubkey: failWallet.publicKey.toBase58(), signatureHex: toHex(failSig) }],
      }),
    });
    expect(failHttp.status).toBe(400);
    expect(rt.arena.hasAccount(failMargin.toBytes())).toBe(false);
    expect(rt.arena.hasAccount(failWallet.publicKey.toBytes())).toBe(false);

    // (b) Replaying an identical signed digest returns HTTP 409 (`6013`), and flipping `aceOrdered` without re-signing returns HTTP 401!
    const replayHttp = await fetch(`${baseUrl}/api/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        aceOrdered: false,
        nonce: "fail-rollback-1",
        instructions: failDtoIxs,
        signatures: [{ pubkey: failWallet.publicKey.toBase58(), signatureHex: toHex(failSig) }],
      }),
    });
    expect(replayHttp.status).toBe(409);

    const tamperAceHttp = await fetch(`${baseUrl}/api/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        aceOrdered: true, // tampered from `false`!
        nonce: "fail-rollback-1",
        instructions: failDtoIxs,
        signatures: [{ pubkey: failWallet.publicKey.toBase58(), signatureHex: toHex(failSig) }],
      }),
    });
    expect(tamperAceHttp.status).toBe(401);

    const faucetTaker = (await (
      await fetch(`${baseUrl}/api/faucet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ owner: taker.publicKey.toBase58() }),
      })
    ).json()) as { userUsdcAccount: string; insuranceVault: string };

    // `[P1-1]`: Also verify browser-wallet `{ pubkey, signature }` (base64) in `signers` succeeds with HTTP 200!
    const depDtoIxs = [
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: taker.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: true },
          { pubkey: takerMargin.toBase58(), isSigner: false, isWritable: true },
          { pubkey: faucetTaker.userUsdcAccount, isSigner: false, isWritable: true },
          { pubkey: faucetTaker.insuranceVault, isSigner: false, isWritable: true },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
        ],
        dataHex: toHex(encodeDepositIx(true, 0, 50_000_000_000n)),
      },
    ];
    const depNonce = "browser-wallet-sig-1";
    const depDigest = computeGatewayTxDigest(depDtoIxs, { aceOrdered: false, nonce: depNonce });
    const depSigB64 = Buffer.from(
      signEd25519WithSeed(taker.secretKey.subarray(0, 32), depDigest)
    ).toString("base64");
    const depHttp = await fetch(`${baseUrl}/api/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        aceOrdered: false,
        nonce: depNonce,
        instructions: depDtoIxs,
        signers: [{ pubkey: taker.publicKey.toBase58(), signature: depSigB64 }],
      }),
    });
    expect(depHttp.status).toBe(200);
    const dep = (await depHttp.json()) as { ok: boolean };
    expect(dep.ok).toBe(true);

    // Read BTC-PERP baseGlobalTick to compute valid offset ticks
    const btcBook = (await (await fetch(`${baseUrl}/api/markets/2/book`)).json()) as {
      book: { bids: Array<{ priceBps: number }> };
    };
    const bestBidGlobal = btcBook.book.bids[0].priceBps;
    const rawSlab2 = rt.arena.readAccount(s2Pk.toBytes())!;
    const baseGlobal2 = Number(new DataView(rawSlab2.buffer, rawSlab2.byteOffset).getBigInt64(0x30, true));
    const lowOffset = bestBidGlobal - 20 - baseGlobal2;

    // Deliberately submit Tier 3 PlaceMakerOrder BEFORE Tier 1 CancelUpToTick with aceOrdered=true
    const pOrder = encodePlaceMakerIx({
      side: 1,
      isNo: 0,
      priceBps: lowOffset,
      qtyLots: 5n,
      clientId: 888n,
      flags: 0x08,
      pegOrTtl: 0,
    });
    const cancelUpTo = new Uint8Array(5);
    cancelUpTo[0] = 0x11;
    cancelUpTo[1] = 1; // is_bid = 1
    new DataView(cancelUpTo.buffer).setUint16(2, lowOffset - 1, true);
    cancelUpTo[4] = 4;

    const batchPost = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: taker.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: false },
          { pubkey: m2Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: s2Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: takerMargin.toBase58(), isSigner: false, isWritable: true },
        ],
        data: pOrder,
      },
    ]);
    expect(batchPost.ok).toBe(true);

    const cancelUpRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: taker.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: m2Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: s2Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: takerMargin.toBase58(), isSigner: false, isWritable: true },
        ],
        data: cancelUpTo,
      },
    ]);
    expect(cancelUpRes.ok).toBe(true);

    // 0x41 BatchUpdateMarket (0 cancels, 1 post, 0 takes)
    const batchIx = new Uint8Array(1 + 3 + 22);
    batchIx[0] = 0x41;
    batchIx[1] = 0; // n_cancels
    batchIx[2] = 1; // n_posts
    batchIx[3] = 0; // n_takes
    batchIx.set(pOrder.subarray(1), 4);
    const batchRes = await postTx([
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: taker.publicKey.toBase58(), isSigner: true, isWritable: false },
          { pubkey: gPk, isSigner: false, isWritable: true },
          { pubkey: m2Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: s2Pk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: takerMargin.toBase58(), isSigner: false, isWritable: true },
        ],
        data: batchIx,
      },
    ]);
    expect(batchRes.ok).toBe(true);
    expect(batchRes.conservationDriftMicro).toBe("0");

    // 3. Verify SOL-PERP candle & fill tape units are USD ($185 / $230), NOT 1,000,000x micro-USDC
    const perpTradesRes = await fetch(`${baseUrl}/api/markets/1/trades`);
    expect(perpTradesRes.status).toBe(200);
    const perpTradesJson = (await perpTradesRes.json()) as {
      trades: Array<{ priceBps: number; priceMicro: string; outcome: string }>;
      candles: Array<{ open: number; high: number; low: number; close: number }>;
    };
    expect(perpTradesJson.trades.length).toBeGreaterThanOrEqual(1);
    expect(perpTradesJson.trades[0].outcome).toBe("PERP");
    // `[P0-02]`: Maker fill executes at resting maker bid prices ($184.75 / $184.00 -> avg ~$184.22 USD)
    expect(perpTradesJson.trades[0].priceBps).toBeGreaterThan(183);
    expect(perpTradesJson.trades[0].priceBps).toBeLessThan(185);
    expect(perpTradesJson.candles[0].open).toBe(185);
    expect(perpTradesJson.candles[0].close).toBe(230);

    // 4. Verify Curve25519 precompile check rejects a forged non-zero Ed25519 signature (6019)
    const [m1Pk] = deriveMarketPda(1);
    const [s1Pk] = deriveSlabPda(1);
    const forgedMsg = buildLazerMessage(1_700_000_050n * 1_000_000n, [
      { feedId: 6, priceMicroUsdc: 240_000_000n, confBps: 10 },
    ]);
    const forgedSig = new Uint8Array(64).fill(0xab);
    const forgedEdIx = buildEd25519IxData(
      [rt.genesis.lazerSignerKeypair.publicKey.toBytes()],
      [forgedSig],
      forgedMsg
    );
    const forgedHttpRes = await fetch(`${baseUrl}/api/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        instructions: [
          { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], dataHex: toHex(forgedEdIx) },
          {
            programId: MERIDIAN_PROGRAM_ID.toBase58(),
            accounts: [
              { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
              { pubkey: gPk, isSigner: false, isWritable: true },
              { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
              { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
              { pubkey: rt.genesis.jitoStakePool.toBase58(), isSigner: false, isWritable: false },
              { pubkey: m1Pk.toBase58(), isSigner: false, isWritable: true },
              { pubkey: s1Pk.toBase58(), isSigner: false, isWritable: true },
            ],
            dataHex: toHex(Uint8Array.of(0x02, 1, 0)),
          },
        ],
      }),
    });
    expect(forgedHttpRes.status).toBe(400);
    const forgedJson = (await forgedHttpRes.json()) as { ok: boolean; errorCode?: number };
    expect(forgedJson.ok).toBe(false);
    expect(forgedJson.errorCode).toBe(6019);
  });

  test("Faucet tracks live SvmArena SOL lamports across 0x42 SystemProgram CPIs", async () => {
    const rt = runtime!;
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;
    const kp = Keypair.generate();
    const [marginPk] = deriveMarginPda(kp.publicKey, 0);
    const [gPkObj] = deriveGlobalConfigPda();
    const sysProgB58 = "11111111111111111111111111111111";

    const toHexLocal = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
    const encodeSolCollateralHex = (isDeposit: boolean, lamports: bigint): string => {
      const b = new Uint8Array(11);
      b[0] = 0x42;
      b[1] = isDeposit ? 1 : 0;
      b[2] = 1; // ASSET_SOL
      new DataView(b.buffer).setBigUint64(3, lamports, true);
      return toHexLocal(b);
    };
    const sendSolTx = async (isDeposit: boolean, lamports: bigint, solVaultB58: string, nonce: string) => {
      const dtoIxs = [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: kp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: gPkObj.toBase58(), isSigner: false, isWritable: false },
            { pubkey: marginPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: kp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: solVaultB58, isSigner: false, isWritable: true },
            { pubkey: sysProgB58, isSigner: false, isWritable: false },
          ],
          dataHex: encodeSolCollateralHex(isDeposit, lamports),
        },
      ];
      const digest = computeGatewayTxDigest(dtoIxs, { aceOrdered: true, nonce });
      const sigB64 = Buffer.from(signEd25519WithSeed(kp.secretKey.subarray(0, 32), digest)).toString("base64");
      const res = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          aceOrdered: true,
          nonce,
          instructions: dtoIxs,
          signers: [{ pubkey: kp.publicKey.toBase58(), signature: sigB64 }],
        }),
      });
      return (await res.json()) as { ok: boolean; conservationDriftMicro?: string };
    };

    // 1. Provision exact 20 SOL via /api/faucet
    const f1 = (await (
      await fetch(`${baseUrl}/api/faucet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: kp.publicKey.toBase58(),
          usdcAmountMicro: "0",
          solLamports: "20000000000",
          jitosolAmountLamports: "0",
        }),
      })
    ).json()) as { solLamports: string; solVault: string };
    expect(f1.solLamports).toBe("20000000000");
    expect(rt.arena.getAccountLamports(kp.publicKey.toBytes())).toBe(20_000_000_000n);

    // 2. Deposit 8 SOL via 0x42 -> live wallet lamports drop 20 SOL -> 12 SOL
    const depSol = await sendSolTx(true, 8_000_000_000n, f1.solVault, "faucet-sol-dep-1");
    expect(depSol.ok).toBe(true);
    expect(depSol.conservationDriftMicro).toBe("0");
    expect(rt.arena.getAccountLamports(kp.publicKey.toBytes())).toBe(12_000_000_000n);

    // 3. Call /api/faucet with +5 SOL -> MUST add to live 12 SOL (= 17 SOL), NOT stale 20 SOL!
    const f2 = (await (
      await fetch(`${baseUrl}/api/faucet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: kp.publicKey.toBase58(),
          usdcAmountMicro: "0",
          solLamports: "5000000000",
          jitosolAmountLamports: "0",
        }),
      })
    ).json()) as { solLamports: string };
    expect(f2.solLamports).toBe("17000000000");
    expect(rt.arena.getAccountLamports(kp.publicKey.toBytes())).toBe(17_000_000_000n);

    // 4. Withdraw 3 SOL via 0x42 -> live wallet lamports rise 17 SOL -> 20 SOL, and 0-grant faucet query preserves 20 SOL!
    const wdSol = await sendSolTx(false, 3_000_000_000n, f1.solVault, "faucet-sol-wd-1");
    expect(wdSol.ok).toBe(true);
    expect(wdSol.conservationDriftMicro).toBe("0");
    expect(rt.arena.getAccountLamports(kp.publicKey.toBytes())).toBe(20_000_000_000n);
  });

  test("Gate 3 live FFI: Dynamic 0x01 Contingent Perp, 100% JitoSOL Binary Trade & 0-CU OraclePegged Book at 0 drift", async () => {
    const rt = runtime!;
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;
    const [gPkObj] = deriveGlobalConfigPda();
    const splTokenB58 = SPL_TOKEN_PROGRAM_ID.toBase58();

    const toHexLocal = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
    const signAndSend = async (
      dtoIxs: Array<{
        programId: string;
        accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
        dataHex: string;
      }>,
      signers: Keypair[],
      nonce: string
    ) => {
      const digest = computeGatewayTxDigest(dtoIxs, { aceOrdered: true, nonce });
      const sigs = signers.map((kp) => ({
        pubkey: kp.publicKey.toBase58(),
        signature: Buffer.from(signEd25519WithSeed(kp.secretKey.subarray(0, 32), digest)).toString("base64"),
      }));
      const res = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          aceOrdered: true,
          nonce,
          instructions: dtoIxs,
          signers: sigs,
        }),
      });
      return (await res.json()) as {
        ok: boolean;
        errorCode?: number;
        errorMessage?: string;
        conservationDriftMicro?: string;
      };
    };

    // 1. Kill-Shot #2: 100% JitoSOL ($0 Idle USDC) trader executes Binary YES trade on Market 3!
    const jitoTrader = Keypair.generate();
    const [jitoMargin] = deriveMarginPda(jitoTrader.publicKey, 0);
    const faucetJito = (await (
      await fetch(`${baseUrl}/api/faucet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: jitoTrader.publicKey.toBase58(),
          usdcAmountMicro: "0",
          solLamports: "0",
          jitosolAmountLamports: "25000000000", // 25 JitoSOL (~$5,500)
        }),
      })
    ).json()) as { userJitosolAccount: string; jitosolVault: string };

    const depJitoData = new Uint8Array(11);
    depJitoData[0] = 0x42;
    depJitoData[1] = 1;
    depJitoData[2] = 2; // ASSET_JITOSOL
    new DataView(depJitoData.buffer).setBigUint64(3, 25_000_000_000n, true);

    const depJitoRes = await signAndSend(
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: jitoTrader.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gPkObj.toBase58(), isSigner: false, isWritable: false },
            { pubkey: jitoMargin.toBase58(), isSigner: false, isWritable: true },
            { pubkey: faucetJito.userJitosolAccount, isSigner: false, isWritable: true },
            { pubkey: faucetJito.jitosolVault, isSigner: false, isWritable: true },
            { pubkey: splTokenB58, isSigner: false, isWritable: false },
          ],
          dataHex: toHexLocal(depJitoData),
        },
      ],
      [jitoTrader],
      "g3-jito-dep-1"
    );
    expect(depJitoRes.ok).toBe(true);
    expect(depJitoRes.conservationDriftMicro).toBe("0");

    // 1b. Dynamically initialize a fresh Binary pm-AMM market #7 (`SOL>220`) via `0x01` so it is guaranteed ACTIVE
    const [m7Pk, m7Bump] = deriveMarketPda(7);
    const [s7Pk, s7Bump] = deriveSlabPda(7);
    const [v7Pk, v7Bump] = deriveMarketVaultPda(7);
    const init7 = new Uint8Array(97);
    const v7 = new DataView(init7.buffer);
    init7[0] = 0x01;
    v7.setUint16(1, 7, true); // market_id = 7
    init7[3] = 1; // INSTRUMENT_BINARY_OUTCOME
    init7[4] = 0; // risk_group_id = 0 (SOL)
    init7[5] = 1; // RESOLUTION_PARAMETRIC_PYTH
    init7[6] = 0; // comparison_op >=
    init7[7] = m7Bump;
    init7[8] = v7Bump;
    init7[9] = s7Bump;
    // bytes 10..12: _pad0 (tick_size_micro_usdc = 0 -> default 100 for binary)
    v7.setUint32(13, 6, true); // SOL Pyth Lazer feed
    v7.setUint16(17, 5, true);
    v7.setInt16(19, -1, true);
    v7.setUint16(21, 10, true);
    v7.setUint16(23, 4_200, true); // 42% initial prob
    v7.setBigUint64(25, 1_000_000n, true);
    v7.setBigInt64(33, BigInt(Math.floor(Date.now() / 1000) + 86_400 * 14), true);
    v7.setBigUint64(41, 220_000_000n, true); // $220 strike
    v7.setBigUint64(49, 2_000n, true); // 2,000 lots pm-AMM L0
    v7.setBigUint64(57, 50_000_000_000n, true);
    init7.fill(0x77, 65, 97);

    const init7Res = await signAndSend(
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: gPkObj.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m7Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s7Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: v7Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.adminUsdcAccount.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
            { pubkey: splTokenB58, isSigner: false, isWritable: false },
          ],
          dataHex: toHexLocal(init7),
        },
      ],
      [rt.genesis.adminKeypair],
      "g3-init-bin-7"
    );
    if (!init7Res.ok) throw new Error(`init7Res failed: ${JSON.stringify(init7Res)}`);
    expect(init7Res.ok).toBe(true);
    expect(init7Res.conservationDriftMicro).toBe("0");

    // Trade 20 lots YES on fresh Binary Market 7 with $0 USDC balance (100% JitoSOL-backed!)
    const buyData = new Uint8Array(14);
    const buyView = new DataView(buyData.buffer);
    buyData[0] = 0x40;
    buyData[1] = 1; // BUY
    buyData[2] = 0; // YES
    buyView.setUint16(3, 8_000, true);
    buyView.setBigUint64(5, 20n, true);
    buyData[13] = 1; // IOC

    const jitoTradeRes = await signAndSend(
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: jitoTrader.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gPkObj.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m7Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s7Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: jitoMargin.toBase58(), isSigner: false, isWritable: true },
          ],
          dataHex: toHexLocal(buyData),
        },
      ],
      [jitoTrader],
      "g3-jito-bin-buy-1"
    );
    if (!jitoTradeRes.ok) throw new Error(`jitoTradeRes failed: ${JSON.stringify(jitoTradeRes)}`);
    expect(jitoTradeRes.ok).toBe(true);
    expect(jitoTradeRes.conservationDriftMicro).toBe("0");

    const jitoMarginJson = (await (
      await fetch(`${baseUrl}/api/margin/${jitoTrader.publicKey.toBase58()}`)
    ).json()) as { usdcBalanceMicro: string; outcomePositions: Array<{ marketId: number; yesLots: string }> };
    expect(BigInt(jitoMarginJson.usdcBalanceMicro)).toBeLessThan(0n);
    const jitoPos = jitoMarginJson.outcomePositions.find((p) => p.marketId === 7);
    expect(BigInt(jitoPos?.yesLots ?? "0")).toBeGreaterThan(0n);

    // 2. Kill-Shot #3: HumidiFi-style 0-CU intrusive OraclePegged maker order on SOL-PERP (Market 1)
    const m1Meta = rt.genesis.markets.get(1)!;
    const pegOrderData = new Uint8Array(23);
    const pegView = new DataView(pegOrderData.buffer);
    pegOrderData[0] = 0x30;
    pegOrderData[1] = 1; // BID
    pegOrderData[2] = 0;
    pegView.setUint16(3, 5_000, true);
    pegView.setBigUint64(5, 10n, true);
    pegView.setBigUint64(13, 998877n, true);
    pegOrderData[21] = 0x08 | 0x10; // POST_ONLY | ORACLE_PEGGED
    pegView.setInt8(22, -2); // -2 ticks from Pyth Lazer mark

    const pegRes = await signAndSend(
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.demoTraderKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gPkObj.toBase58(), isSigner: false, isWritable: false },
            { pubkey: m1Meta.marketPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m1Meta.slabPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.markets.get(2)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: rt.genesis.markets.get(3)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: rt.genesis.markets.get(4)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
          ],
          dataHex: toHexLocal(pegOrderData),
        },
      ],
      [rt.genesis.demoTraderKeypair],
      "g3-oracle-peg-1"
    );
    if (!pegRes.ok) throw new Error(`pegRes failed: ${JSON.stringify(pegRes)}`);
    expect(pegRes.ok).toBe(true);
    expect(pegRes.conservationDriftMicro).toBe("0");

    const book1 = (await (await fetch(`${baseUrl}/api/markets/1/book`)).json()) as {
      book: { oraclePegCount?: number; bids: Array<{ oraclePeggedLots: string }> };
    };
    expect(book1.book.oraclePegCount).toBeGreaterThanOrEqual(1);
    expect(book1.book.bids.some((b) => BigInt(b.oraclePeggedLots) >= 10n)).toBe(true);

    // 3. Kill-Shot #1: Dynamically initialize a Multiverse Event-Contingent Perp (`0x01` 102B payload)
    //    `SOL-PERP | IF FOMC-CUT25 (mkt 4) == YES -> activates into SOL-PERP (mkt 1)`
    const [m8Pk, m8Bump] = deriveMarketPda(8);
    const [s8Pk, s8Bump] = deriveSlabPda(8);
    const [v8Pk, v8Bump] = deriveMarketVaultPda(8);
    const init8 = new Uint8Array(102);
    const v8 = new DataView(init8.buffer);
    init8[0] = 0x01;
    v8.setUint16(1, 8, true); // market_id = 8
    init8[3] = 0; // INSTRUMENT_LINEAR_PERP
    init8[4] = 0; // risk_group_id = 0 (SOL)
    init8[5] = 0; // RESOLUTION_PERPETUAL
    init8[6] = 0; // comparison_op
    init8[7] = m8Bump;
    init8[8] = v8Bump;
    init8[9] = s8Bump;
    // bytes 10..12: _pad0 (tick_size_micro_usdc = 0 -> default)
    v8.setUint32(13, 6, true); // SOL Pyth Lazer feed
    v8.setUint16(17, 5, true);
    v8.setInt16(19, -1, true);
    v8.setUint16(21, 0, true);
    v8.setUint16(23, 185, true); // $185 whole dollars
    v8.setBigUint64(25, 1_000_000n, true);
    v8.setBigInt64(33, 0n, true);
    v8.setBigUint64(41, 0n, true);
    v8.setBigUint64(49, 0n, true);
    v8.setBigUint64(57, 50_000_000_000n, true);
    init8.fill(0x33, 65, 97); // resolution_spec_hash
    // 5-byte ContingentPerpInitExt at [97..102]
    v8.setUint16(97, 4, true); // event_market_id = 4 (FOMC-CUT25)
    init8[99] = 1; // trigger_outcome = YES
    v8.setUint16(100, 1, true); // target_perp_market_id = 1 (SOL-PERP)

    const init8Res = await signAndSend(
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: gPkObj.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m8Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s8Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: v8Pk.toBase58(), isSigner: false, isWritable: true },
          ],
          dataHex: toHexLocal(init8),
        },
      ],
      [rt.genesis.adminKeypair],
      "g3-contingent-init-8"
    );
    if (!init8Res.ok) throw new Error(`init8Res failed: ${JSON.stringify(init8Res)}`);
    expect(init8Res.ok).toBe(true);
    expect(init8Res.conservationDriftMicro).toBe("0");

    const allMarkets = (await (await fetch(`${baseUrl}/api/markets`)).json()) as Array<{
      marketId: number;
      symbol: string;
      isContingentPerp?: boolean;
      contingentEventMarketId?: number;
      contingentTriggerOutcome?: number;
      contingentTargetPerpMarketId?: number;
    }>;
    const m8Dto = allMarkets.find((m) => m.marketId === 8);
    expect(m8Dto).toBeDefined();
    expect(m8Dto!.isContingentPerp).toBe(true);
    expect(m8Dto!.contingentEventMarketId).toBe(4);
    expect(m8Dto!.contingentTriggerOutcome).toBe(1);
    expect(m8Dto!.contingentTargetPerpMarketId).toBe(1);
  });

  test("[G3.5-P2-1] decodeSlabL2Book enforces Binary OraclePegged Synthetic-NO cap/floor parity", async () => {
    const {
      DISC_ORDERBOOK_SLAB,
      INSTRUMENT_BINARY_OUTCOME,
      ORDERBOOK_SLAB_SIZE,
      ORDER_FLAG_ACTIVE,
      ORDER_FLAG_IS_BID,
      ORDER_FLAG_ORACLE_PEGGED,
      ORDER_FLAG_SYNTHETIC_NO,
      SENTINEL_SLOT,
      MakerPrefixIndex,
      decodeSlabL2Book,
    } = await import("../src/decoders");

    const buf = new Uint8Array(ORDERBOOK_SLAB_SIZE);
    const v = new DataView(buf.buffer);
    v.setBigUint64(0x00, DISC_ORDERBOOK_SLAB, true);
    v.setUint16(0x48, 3, true);
    v.setUint16(0x4c, SENTINEL_SLOT, true);
    v.setUint16(0x4e, 4, true);
    v.setUint16(0x50, SENTINEL_SLOT, true);
    v.setUint16(0x52, SENTINEL_SLOT, true);
    v.setUint16(0x54, 0, true); // oraclePegHeadBid
    v.setUint16(0x56, 2, true); // oraclePegHeadAsk
    v.setUint8(0x59, INSTRUMENT_BINARY_OUTCOME);
    v.setBigInt64(0x60, 6_000n, true);
    v.setBigUint64(0x68, 4n, true);

    const TICKS_OFF = 0x00b00;
    const ORDERS_OFF = 0x14380;
    for (let i = 0; i < 10_000; i++) {
      v.setUint16(TICKS_OFF + i * 8, SENTINEL_SLOT, true);
      v.setUint16(TICKS_OFF + i * 8 + 2, SENTINEL_SLOT, true);
    }

    const putPeg = (
      slot: number,
      qty: bigint,
      cid: bigint,
      storedPrice: number,
      prev: number,
      next: number,
      flags: number,
      peg: number
    ) => {
      const off = ORDERS_OFF + slot * 32;
      v.setBigUint64(off + 0x00, qty, true);
      v.setBigUint64(off + 0x08, cid, true);
      v.setBigUint64(off + 0x10, 0xbbbb_0000n + BigInt(slot), true);
      v.setUint16(off + 0x18, storedPrice, true);
      v.setUint16(off + 0x1a, prev, true);
      v.setUint16(off + 0x1c, next, true);
      v.setUint8(off + 0x1e, flags);
      v.setInt8(off + 0x1f, peg);
    };

    putPeg(0, 100n, 1n, 5_500, SENTINEL_SLOT, 1, ORDER_FLAG_ACTIVE | ORDER_FLAG_IS_BID | ORDER_FLAG_ORACLE_PEGGED, 100);
    putPeg(1, 70n, 2n, 5_500, 0, SENTINEL_SLOT, ORDER_FLAG_ACTIVE | ORDER_FLAG_IS_BID | ORDER_FLAG_SYNTHETIC_NO | ORDER_FLAG_ORACLE_PEGGED, 100);
    putPeg(2, 80n, 3n, 4_500, SENTINEL_SLOT, 3, ORDER_FLAG_ACTIVE | ORDER_FLAG_SYNTHETIC_NO | ORDER_FLAG_ORACLE_PEGGED, -100);
    putPeg(3, 60n, 4n, 4_500, 2, SENTINEL_SLOT, ORDER_FLAG_ACTIVE | ORDER_FLAG_ORACLE_PEGGED, -100);

    const idx = new MakerPrefixIndex();
    const highBook = decodeSlabL2Book(buf, idx, 50, 6_000);
    // Buy YES capped at 5500; Sell NO reprices freely to 6100
    expect(highBook.restingOrders.find((o) => o.slotIdx === 0)?.priceTick).toBe(5_500);
    expect(highBook.restingOrders.find((o) => o.slotIdx === 1)?.priceTick).toBe(6_100);

    const lowBook = decodeSlabL2Book(buf, idx, 50, 4_000);
    // Buy NO floored at 4500; Sell YES reprices freely to 3900
    expect(lowBook.restingOrders.find((o) => o.slotIdx === 2)?.priceTick).toBe(4_500);
    expect(lowBook.restingOrders.find((o) => o.slotIdx === 3)?.priceTick).toBe(3_900);
  });

  test("Gate 3.8 live FFI: OR-pm-AMM/RPI/Cashback DTOs, 0x01 103B Simplex + 0x45 Arb & 0x01 105B Equation Perp at 0 drift", async () => {
    expect(runtime).not.toBeNull();
    const rt = runtime!;
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;
    const [gPkObj] = deriveGlobalConfigPda();
    const gPk = gPkObj.toBase58();

    const signAndPost = async (
      instructions: Array<{
        programId: string;
        accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
        data: Uint8Array;
      }>,
      signers: Keypair[],
      nonce: string
    ) => {
      const dtoIxs = instructions.map((ix) => ({
        programId: ix.programId,
        accounts: ix.accounts,
        dataHex: toHex(ix.data),
      }));
      const digest = computeGatewayTxDigest(dtoIxs, { aceOrdered: false, nonce });
      const signatures = signers.map((kp) => ({
        pubkey: kp.publicKey.toBase58(),
        signatureHex: toHex(signEd25519WithSeed(kp.secretKey.subarray(0, 32), digest)),
      }));
      const res = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ aceOrdered: false, nonce, instructions: dtoIxs, signatures }),
      });
      return (await res.json()) as {
        ok: boolean;
        slot: number;
        conservationDriftMicro?: string;
        errorCode?: number;
        errorMessage?: string;
      };
    };

    // 1. Verify Gate 3.8 DTO fields on genesis markets (`orPmAmm`, `cashbackPoolMicroUsdc`, `anomalyCooldown`)
    const marketsBefore = (await (await fetch(`${baseUrl}/api/markets`)).json()) as Array<{
      marketId: number;
      orPmAmm?: { enabled: boolean; sigmaBps: number; rebalFeeBps: number; skewSlopeBps: number; zOffsetQ64: string };
      cashbackPoolMicroUsdc?: string;
      anomalyCooldown?: { cooldownRemS: number; liveCooldownRemS: number; anchorPxMicro: string };
    }>;
    const m3Dto = marketsBefore.find((m) => m.marketId === 3);
    expect(m3Dto).toBeDefined();
    expect(m3Dto!.orPmAmm?.enabled).toBe(true);
    expect(m3Dto!.orPmAmm?.sigmaBps).toBe(8_000);
    expect(m3Dto!.orPmAmm?.rebalFeeBps).toBe(2);
    expect(m3Dto!.orPmAmm?.skewSlopeBps).toBe(40);
    expect(typeof m3Dto!.cashbackPoolMicroUsdc).toBe("string");
    expect(m3Dto!.anomalyCooldown).toBeDefined();

    // 2. Place an ORDER_FLAG_RPI (0x80) maker order on Market 1 (SOL-PERP) & verify `isRpi`, `rpiOrderCount`, `vrfBatchSeq`
    const [m1Pk] = deriveMarketPda(1);
    const [s1Pk] = deriveSlabPda(1);
    const rpiMaker = Keypair.generate();
    const [rpiMargin] = deriveMarginPda(rpiMaker.publicKey, 0);
    const rpiFaucet = (await (
      await fetch(`${baseUrl}/api/faucet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ owner: rpiMaker.publicKey.toBase58(), usdcAmountMicro: "20000000000" }),
      })
    ).json()) as { userUsdcAccount: string; insuranceVault: string };

    const rpiDep = await signAndPost(
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rpiMaker.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gPk, isSigner: false, isWritable: true },
            { pubkey: rpiMargin.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rpiFaucet.userUsdcAccount, isSigner: false, isWritable: true },
            { pubkey: rpiFaucet.insuranceVault, isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeDepositIx(true, 0, 10_000_000_000n),
        },
      ],
      [rpiMaker],
      "g38-rpi-dep"
    );
    expect(rpiDep.ok).toBe(true);

    const rawSlab1 = rt.arena.readAccount(s1Pk.toBytes())!;
    const baseGlobal1 = Number(new DataView(rawSlab1.buffer, rawSlab1.byteOffset).getBigInt64(0x30, true));
    const m1Decoded = decodeMarketState(rt.arena.readAccount(m1Pk.toBytes())!);
    const m1MarkTick = Number((m1Decoded.markPriceQ64 >> 64n) / BigInt(m1Decoded.tickSizeMicroUsdc || 10_000));
    const rpiBidOffset = Math.max(10, m1MarkTick - baseGlobal1 - 50);

    const rpiOrderRes = await signAndPost(
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rpiMaker.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gPk, isSigner: false, isWritable: false },
            { pubkey: m1Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rpiMargin.toBase58(), isSigner: false, isWritable: true },
          ],
          data: encodePlaceMakerIx({
            side: 1,
            isNo: 0,
            priceBps: rpiBidOffset,
            qtyLots: 5n,
            clientId: 38_001n,
            flags: 0x08 | 0x80, // ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI
            pegOrTtl: 0,
          }),
        },
      ],
      [rpiMaker],
      "g38-rpi-post"
    );
    expect(rpiOrderRes.ok).toBe(true);
    expect(rpiOrderRes.conservationDriftMicro).toBe("0");

    const book1Rpi = (await (await fetch(`${baseUrl}/api/markets/1/book`)).json()) as {
      book: {
        vrfBatchSeq?: string;
        rpiOrderCount?: number;
        bids: Array<{
          priceBps: number;
          clobDirectLots: string;
          clobSyntheticNoLots: string;
          oraclePeggedLots: string;
        }>;
        topBidMakerMargins: string[];
      };
      restingOrders: Array<{ clientOrderId: string; isRpi?: boolean; priceTick: number }>;
    };
    expect(book1Rpi.book.vrfBatchSeq).toBeDefined();
    expect(book1Rpi.book.rpiOrderCount ?? 0).toBeGreaterThanOrEqual(1);
    const rpiOrderDto = book1Rpi.restingOrders.find((o) => o.clientOrderId === "38001");
    expect(rpiOrderDto).toBeDefined();
    expect(rpiOrderDto!.isRpi).toBe(true);
    // `[G3.8c-P1-4a]` + `[G3.8d-P2-2]`: RPI maker MUST NOT pollute public L2 `bids` or `topBidMakerMargins`!
    expect(book1Rpi.book.topBidMakerMargins.includes(rpiMargin.toBase58())).toBe(false);
    const sumPublicBidLotsAtTick = (
      bids: Array<{
        priceBps: number;
        clobDirectLots: string;
        clobSyntheticNoLots: string;
        oraclePeggedLots: string;
      }>,
      tick: number
    ) =>
      bids
        .filter((b) => b.priceBps === tick)
        .reduce(
          (acc, b) =>
            acc + BigInt(b.clobDirectLots) + BigInt(b.clobSyntheticNoLots) + BigInt(b.oraclePeggedLots),
          0n
        );
    const publicLotsAtRpiTick = sumPublicBidLotsAtTick(book1Rpi.book.bids, rpiOrderDto!.priceTick);
    const publicRestingAtRpiTick = book1Rpi.restingOrders
      .filter((o) => !o.isRpi && o.priceTick === rpiOrderDto!.priceTick)
      .length;
    expect(publicRestingAtRpiTick).toBe(0);
    expect(publicLotsAtRpiTick).toBe(0n);

    // `[G3.8d-P2-2]`: Non-vacuous positive control — post a non-RPI public bid at a distinct tick
    // (`rpiBidOffset - 5`) and verify it DOES appear in public L2 `book.bids` with `> 0n` lots
    // while the RPI tick remains strictly `0n`!
    const pubBidRes = await signAndPost(
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rpiMaker.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gPk, isSigner: false, isWritable: false },
            { pubkey: m1Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rpiMargin.toBase58(), isSigner: false, isWritable: true },
          ],
          data: encodePlaceMakerIx({
            side: 1,
            isNo: 0,
            priceBps: Math.max(5, rpiBidOffset - 5),
            qtyLots: 5n,
            clientId: 38_002n,
            flags: 0x08, // ORDER_FLAG_POST_ONLY (public, non-RPI)
            pegOrTtl: 0,
          }),
        },
      ],
      [rpiMaker],
      "g38-pub-bid-control"
    );
    expect(pubBidRes.ok).toBe(true);
    expect(pubBidRes.conservationDriftMicro).toBe("0");
    const book1AfterPub = (await (await fetch(`${baseUrl}/api/markets/1/book`)).json()) as typeof book1Rpi;
    const pubOrderDto = book1AfterPub.restingOrders.find((o) => o.clientOrderId === "38002");
    expect(pubOrderDto).toBeDefined();
    expect(pubOrderDto!.isRpi).toBeFalsy();
    expect(pubOrderDto!.priceTick).not.toBe(rpiOrderDto!.priceTick);
    expect(sumPublicBidLotsAtTick(book1AfterPub.book.bids, pubOrderDto!.priceTick)).toBeGreaterThanOrEqual(5n);
    expect(sumPublicBidLotsAtTick(book1AfterPub.book.bids, rpiOrderDto!.priceTick)).toBe(0n);

    // Check `/api/margin/:owner` exposes `anomalyProfitMask`
    const rpiMarginDto = (await (await fetch(`${baseUrl}/api/margin/${rpiMaker.publicKey.toBase58()}`)).json()) as {
      anomalyProfitMask?: number;
    };
    expect(rpiMarginDto.anomalyProfitMask).toBe(0);

    // `[G3.8c-P2-4a]`: Verify `formatEquationFormula` renders `EQ_OP_SPREAD` as `(A - B) * 10^k + $bias`!
    const { formatEquationFormula } = await import("../src/projector");
    expect(
      formatEquationFormula({
        pythLazerFeedId: 1,
        eqOp: 2, // EQ_OP_SPREAD
        eqFeedBId: 2,
        eqLinkedEventMktId: 0,
        eqSpreadBiasUsd: 1000,
        eqScaleExp: -1,
      })
    ).toBe("(BTC - ETH) * 10^-1 + $1000");

    // 3. Create 3-outcome Simplex NegRisk cluster (IDs 20, 21, 22; sum(P_i)=1.20 > 1.00) via 0x01 (103B)
    // and execute 0x45 ConvertNegRiskSimplex to capture atomic arb surplus at 0 micro-USDC drift!
    const simplexAnchor = 20;
    const simplexGroupId = 1;
    const simplexMktPks: string[] = [];
    for (let idx = 0; idx < 3; idx++) {
      const mid = simplexAnchor + idx;
      const [mPk, mBump] = deriveMarketPda(mid);
      const [sPk, sBump] = deriveSlabPda(mid);
      const [vPk, vBump] = deriveMarketVaultPda(mid);
      simplexMktPks.push(mPk.toBase58());

      const buf = new Uint8Array(103); // 97B base + 6B SimplexMarketInitExt
      const v = new DataView(buf.buffer);
      buf[0] = 0x01;
      v.setUint16(1, mid, true);
      buf[3] = 1; // INSTRUMENT_BINARY_OUTCOME
      buf[4] = 255; // isolated macro group
      buf[5] = 2; // RESOLUTION_NON_PARAMETRIC_DCR
      buf[6] = 0;
      buf[7] = mBump;
      buf[8] = vBump;
      buf[9] = sBump;
      v.setUint32(13, 120 + idx, true);
      v.setUint16(17, 5, true);
      v.setInt16(19, -1, true);
      v.setUint16(21, 10, true);
      v.setUint16(23, 4_000, true); // 40.00% each -> sum = 120.00% (> 100%)
      v.setBigUint64(25, 1_000_000n, true);
      v.setBigInt64(33, BigInt(Math.floor(Date.now() / 1000) + 14 * 86_400), true);
      v.setBigUint64(41, 0n, true);
      v.setBigUint64(49, 10_000n, true); // ammInitialLLots = 10,000
      v.setBigUint64(57, 50_000_000_000n, true);
      buf.set(createHash("sha256").update(`SIMPLEX_MKT_${mid}`).digest(), 65);
      // 6B SimplexMarketInitExt at offset 97
      v.setUint16(97, simplexGroupId, true);
      buf[99] = 3; // nOutcomes
      buf[100] = idx; // outcomeIdx
      v.setUint16(101, simplexAnchor, true);

      const initSimpRes = await signAndPost(
        [
          {
            programId: MERIDIAN_PROGRAM_ID.toBase58(),
            accounts: [
              { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: true },
              { pubkey: gPk, isSigner: false, isWritable: true },
              { pubkey: mPk.toBase58(), isSigner: false, isWritable: true },
              { pubkey: sPk.toBase58(), isSigner: false, isWritable: true },
              { pubkey: vPk.toBase58(), isSigner: false, isWritable: true },
              { pubkey: rt.genesis.adminUsdcAccount.toBase58(), isSigner: false, isWritable: true },
              { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
              { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            ],
            data: buf,
          },
        ],
        [rt.genesis.adminKeypair],
        `g38-simplex-init-${mid}`
      );
      if (!initSimpRes.ok) throw new Error(`initSimpRes ${mid} failed: ${JSON.stringify(initSimpRes)}`);
      expect(initSimpRes.ok).toBe(true);
      expect(initSimpRes.conservationDriftMicro).toBe("0");
    }

    // Execute 0x45 ConvertNegRiskSimplex to harvest complete-set arbitrage surplus!
    const keeperUsdcPre = BigInt(
      ((await (await fetch(`${baseUrl}/api/margin/${rpiMaker.publicKey.toBase58()}`)).json()) as {
        usdcBalanceMicro: string;
      }).usdcBalanceMicro
    );
    const convIx = new Uint8Array(20);
    const cv = new DataView(convIx.buffer);
    convIx[0] = 0x45;
    cv.setUint16(1, simplexGroupId, true);
    convIx[3] = 3;
    cv.setBigUint64(4, 2_000n, true); // maxQLots
    cv.setBigUint64(12, 1n, true); // minSurplusMicroUsdc >= 1

    const convRes = await signAndPost(
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rpiMaker.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gPk, isSigner: false, isWritable: true },
            { pubkey: rpiMargin.toBase58(), isSigner: false, isWritable: true },
            ...simplexMktPks.map((pk) => ({ pubkey: pk, isSigner: false, isWritable: true })),
          ],
          data: convIx,
        },
      ],
      [rpiMaker],
      "g38-simplex-arb-0x45"
    );
    if (!convRes.ok) throw new Error(`convRes failed: ${JSON.stringify(convRes)}`);
    expect(convRes.ok).toBe(true);
    expect(convRes.conservationDriftMicro).toBe("0");

    const keeperUsdcPost = BigInt(
      ((await (await fetch(`${baseUrl}/api/margin/${rpiMaker.publicKey.toBase58()}`)).json()) as {
        usdcBalanceMicro: string;
      }).usdcBalanceMicro
    );
    expect(keeperUsdcPost).toBeGreaterThan(keeperUsdcPre);

    const marketsAfterSimplex = (await (await fetch(`${baseUrl}/api/markets`)).json()) as Array<{
      marketId: number;
      markPriceQ64: string;
      simplex?: {
        groupId: number;
        nOutcomes: number;
        outcomeIdx: number;
        anchorMktId: number;
        netCompleteSetsLots: string;
      };
    }>;
    const m20Dto = marketsAfterSimplex.find((m) => m.marketId === 20);
    expect(m20Dto?.simplex).toBeDefined();
    expect(m20Dto!.simplex!.groupId).toBe(1);
    expect(m20Dto!.simplex!.nOutcomes).toBe(3);
    expect(BigInt(m20Dto!.simplex!.netCompleteSetsLots)).not.toBe(0n);

    // 4. Create Rational Market Equation Perp (SOL / ETH * 10^3 -> ~$50.00) via 0x01 (105B) + 0x02 multi-feed sync
    const eqMktId = 25;
    const [m25Pk, m25Bump] = deriveMarketPda(eqMktId);
    const [s25Pk, s25Bump] = deriveSlabPda(eqMktId);
    const [v25Pk, v25Bump] = deriveMarketVaultPda(eqMktId);
    const eqBuf = new Uint8Array(105); // 97B base + 8B MarketEquationInitExt
    const ev = new DataView(eqBuf.buffer);
    eqBuf[0] = 0x01;
    ev.setUint16(1, eqMktId, true);
    eqBuf[3] = 0; // INSTRUMENT_LINEAR_PERP
    eqBuf[4] = 0; // SOL risk group
    eqBuf[5] = 0; // RESOLUTION_PERPETUAL
    eqBuf[6] = 0;
    eqBuf[7] = m25Bump;
    eqBuf[8] = v25Bump;
    eqBuf[9] = s25Bump;
    // tickSizeMicroUsdc = 10_000 ($0.01)
    eqBuf[10] = 10_000 & 0xff;
    eqBuf[11] = (10_000 >>> 8) & 0xff;
    eqBuf[12] = (10_000 >>> 16) & 0xff;
    ev.setUint32(13, 6, true); // feed A = SOL (6)
    ev.setUint16(17, 4, true);
    ev.setInt16(19, -1, true);
    ev.setUint16(21, 0, true);
    ev.setUint16(23, 50, true); // $50 initial mark
    ev.setBigUint64(25, 1_000_000n, true);
    ev.setBigInt64(33, 0n, true);
    ev.setBigUint64(41, 0n, true);
    ev.setBigUint64(49, 0n, true);
    ev.setBigUint64(57, 100_000_000_000n, true);
    // 8B MarketEquationInitExt at offset 97: feedB=2 (ETH), eqOp=1 (RATIO), linkedEvent=0, scaleExp=3
    ev.setUint32(97, 2, true);
    eqBuf[101] = 1; // EQ_OP_RATIO
    ev.setUint16(102, 0, true);
    ev.setInt8(104, 3); // scaleExp = +3 => (185 / 3700) * 1000 = $50.00

    const initEqRes = await signAndPost(
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: gPk, isSigner: false, isWritable: true },
            { pubkey: m25Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s25Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: v25Pk.toBase58(), isSigner: false, isWritable: true },
          ],
          data: eqBuf,
        },
      ],
      [rt.genesis.adminKeypair],
      "g38-eq-init-25"
    );
    if (!initEqRes.ok) throw new Error(`initEqRes failed: ${JSON.stringify(initEqRes)}`);
    expect(initEqRes.ok).toBe(true);
    expect(initEqRes.conservationDriftMicro).toBe("0");

    // Sync SOL=$200 (feed 6) & ETH=$2500 (feed 2) => Ratio * 1000 = $80.00 (80_000_000 micro-USDC)
    const m25Pre = decodeMarketState(rt.arena.readAccount(m25Pk.toBytes())!);
    const eqSyncTs = m25Pre.lastLazerTsUs / 1_000_000n + 20n;
    const eqLazerMsg = buildLazerMessage(eqSyncTs * 1_000_000n, [
      { feedId: 6, priceMicroUsdc: 200_000_000n, confBps: 8 },
      { feedId: 2, priceMicroUsdc: 2_500_000_000n, confBps: 8 },
    ]);
    const eqLazerSig = signEd25519WithSeed(
      rt.genesis.lazerSignerKeypair.secretKey.subarray(0, 32),
      eqLazerMsg
    );
    const eqEdIx = buildEd25519IxData(
      [rt.genesis.lazerSignerKeypair.publicKey.toBytes()],
      [eqLazerSig],
      eqLazerMsg
    );
    const eqSyncRes = await signAndPost(
      [
        { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: eqEdIx },
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gPk, isSigner: false, isWritable: true },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: rt.genesis.jitoStakePool.toBase58(), isSigner: false, isWritable: false },
            { pubkey: m25Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s25Pk.toBase58(), isSigner: false, isWritable: true },
          ],
          data: Uint8Array.of(0x02, 1, 0),
        },
      ],
      [rt.genesis.adminKeypair],
      "g38-eq-sync-25"
    );
    if (!eqSyncRes.ok) throw new Error(`eqSyncRes failed: ${JSON.stringify(eqSyncRes)}`);
    expect(eqSyncRes.ok).toBe(true);
    expect(eqSyncRes.conservationDriftMicro).toBe("0");

    const marketsAfterEq = (await (await fetch(`${baseUrl}/api/markets`)).json()) as Array<{
      marketId: number;
      markPriceQ64: string;
      equation?: { eqOp: number; feedBId: number; scaleExp: number; formula?: string };
    }>;
    const m25Dto = marketsAfterEq.find((m) => m.marketId === 25);
    expect(m25Dto?.equation).toBeDefined();
    expect(m25Dto!.equation!.eqOp).toBe(1);
    expect(m25Dto!.equation!.feedBId).toBe(2);
    expect(m25Dto!.equation!.scaleExp).toBe(3);
    expect(m25Dto!.equation!.formula).toBe("SOL / ETH * 10^3");
    // Mark price moved from $50 toward $80 (twist-guarded up to +25% = $62.50 on single slot)
    const m25MarkUsd = Number(BigInt(m25Dto!.markPriceQ64) >> 64n) / 1_000_000;
    expect(m25MarkUsd).toBeGreaterThan(55);
  });

  test("Gate 3.8e: resolveLiveMarketMarkMicro & buildUnifiedBookSnapshot live PROB_WEIGHTED repricing (incl. marketId=0 & sub-tick floor)", async () => {
    const {
      DISC_MARKET_STATE,
      DISC_ORDERBOOK_SLAB,
      INSTRUMENT_BINARY_OUTCOME,
      INSTRUMENT_LINEAR_PERP,
      MARKET_STATE_SIZE,
      ORDERBOOK_SLAB_SIZE,
      ORDER_FLAG_ACTIVE,
      ORDER_FLAG_ORACLE_PEGGED,
      SENTINEL_SLOT,
      EQ_OP_PROB_WEIGHTED,
      MakerPrefixIndex,
    } = await import("../src/decoders");
    const SLAB_ORDERS_OFF = 0x14380;
    const { buildUnifiedBookSnapshot, resolveLiveMarketMarkMicro } = await import(
      "../src/projector"
    );

    const ONE_Q64 = 1n << 64n;
    const [ev0Pk] = deriveMarketPda(0);
    const [pw91Pk] = deriveMarketPda(91);
    const [pw91SlabPk] = deriveSlabPda(91);

    const ev0Buf = new Uint8Array(MARKET_STATE_SIZE);
    const evV = new DataView(ev0Buf.buffer);
    evV.setBigUint64(0x000, DISC_MARKET_STATE, true);
    evV.setUint16(0x008, 0, true); // marketId = 0!
    evV.setUint8(0x00a, INSTRUMENT_BINARY_OUTCOME);
    evV.setUint8(0x00c, 1); // ACTIVE
    const p80Q64 = (ONE_Q64 * 8_000n) / 10_000n;
    evV.setBigUint64(0x090, p80Q64 & ((1n << 64n) - 1n), true);
    evV.setBigInt64(0x098, p80Q64 >> 64n, true);

    const pw91Buf = new Uint8Array(MARKET_STATE_SIZE);
    const pwV = new DataView(pw91Buf.buffer);
    pwV.setBigUint64(0x000, DISC_MARKET_STATE, true);
    pwV.setUint16(0x008, 91, true);
    pwV.setUint8(0x00a, INSTRUMENT_LINEAR_PERP);
    pwV.setUint8(0x00c, 1); // ACTIVE
    pwV.setBigUint64(0x090, 0n, true);
    pwV.setBigInt64(0x098, 100_000_000n, true); // stale mark = $100
    pwV.setBigUint64(0x0a0, 0n, true);
    pwV.setBigInt64(0x0a8, 200_000_000n, true); // index = $200
    pwV.setUint32(0x2b4, 1_000_000, true); // tick_size_micro_usdc = $1
    pwV.setBigUint64(0x2b8 + 38 * 8, BigInt(EQ_OP_PROB_WEIGHTED) << 32n, true); // linkedEventMktId = 0!

    const slab91Buf = new Uint8Array(ORDERBOOK_SLAB_SIZE);
    const sv = new DataView(slab91Buf.buffer);
    sv.setBigUint64(0x000, DISC_ORDERBOOK_SLAB, true);
    sv.setBigInt64(0x030, 0n, true);
    sv.setUint16(0x048, 91, true);
    sv.setUint16(0x04c, SENTINEL_SLOT, true);
    sv.setUint16(0x04e, 1, true);
    sv.setUint16(0x050, SENTINEL_SLOT, true);
    sv.setUint16(0x052, SENTINEL_SLOT, true);
    sv.setUint16(0x054, SENTINEL_SLOT, true);
    sv.setUint16(0x056, 0, true); // oracle_peg_head_ask = slot 0
    sv.setUint8(0x059, INSTRUMENT_LINEAR_PERP);
    sv.setUint16(0x05a, 1, true);
    sv.setUint32(0x05c, 1_000_000, true); // $1 tick size
    sv.setBigInt64(0x060, 100n, true); // stale lastOracleMarkTick = 100
    sv.setBigUint64(SLAB_ORDERS_OFF + 0x00, 5n, true);
    sv.setBigUint64(SLAB_ORDERS_OFF + 0x08, 1n, true);
    sv.setBigUint64(SLAB_ORDERS_OFF + 0x10, 0x2222n, true);
    sv.setUint16(SLAB_ORDERS_OFF + 0x1a, SENTINEL_SLOT, true);
    sv.setUint16(SLAB_ORDERS_OFF + 0x1c, SENTINEL_SLOT, true);
    sv.setUint8(SLAB_ORDERS_OFF + 0x1e, ORDER_FLAG_ACTIVE | ORDER_FLAG_ORACLE_PEGGED);
    sv.setInt8(SLAB_ORDERS_OFF + 0x1f, 0);

    const store = new Map<string, Uint8Array>([
      [Buffer.from(ev0Pk.toBytes()).toString("hex"), ev0Buf],
      [Buffer.from(pw91Pk.toBytes()).toString("hex"), pw91Buf],
      [Buffer.from(pw91SlabPk.toBytes()).toString("hex"), slab91Buf],
    ]);
    const mockArena = {
      readAccount: (pk: Uint8Array) => store.get(Buffer.from(pk).toString("hex")) ?? null,
      readSmallIntoScratch: (pk: Uint8Array) => store.get(Buffer.from(pk).toString("hex")) ?? null,
      readSlabIntoScratch: (pk: Uint8Array) => store.get(Buffer.from(pk).toString("hex")) ?? null,
    } as unknown as Parameters<typeof buildUnifiedBookSnapshot>[0];
    const mockMeta: Parameters<typeof buildUnifiedBookSnapshot>[1] = {
      marketId: 91,
      symbol: "SOL-PW",
      title: "SOL Prob Weighted",
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      resolutionKind: 0,
      resolutionSpecHash: new Uint8Array(32),
      marketPubkey: pw91Pk,
      marketBytes: pw91Pk.toBytes(),
      slabPubkey: pw91SlabPk,
      slabBytes: pw91SlabPk.toBytes(),
      vaultPubkey: pw91Pk,
      vaultBytes: pw91Pk.toBytes(),
    };

    const decodedPw = decodeMarketState(pw91Buf);
    // 1. Live mark resolves exact $160 even when linkedEventMktId === 0!
    expect(resolveLiveMarketMarkMicro(mockArena, decodedPw)).toBe(160_000_000n);

    // 2. Unified book snapshot projects OraclePegged Ask at live tick 160 (NOT stale 100!)
    const snap = buildUnifiedBookSnapshot(
      mockArena,
      mockMeta,
      new MakerPrefixIndex(),
      { slot: 1, conservationOk: true } as unknown as Parameters<typeof buildUnifiedBookSnapshot>[3]
    );
    expect(snap).not.toBeNull();
    expect(snap!.book.asks.length).toBe(1);
    expect(snap!.book.asks[0].priceBps).toBe(160);
    expect(snap!.book.asks[0].oraclePeggedLots).toBe("5");

    // 3. Sub-tick live mark (`p_yes = 0%` -> live mark = `1` micro-USDC < `$1` tickUnit)
    //    MUST clamp to tick `1`, NEVER falling back to stale `lastOracleMarkTick = 100`!
    evV.setBigUint64(0x090, 0n, true);
    evV.setBigInt64(0x098, 0n, true);
    pwV.setUint32(0x2b4, 1, true); // floor = 1 micro-USDC (< $1 slab tickSize -> 1 / 1_000_000 == 0 -> clamps to tick 1!)
    const snapZero = buildUnifiedBookSnapshot(
      mockArena,
      mockMeta,
      new MakerPrefixIndex(),
      { slot: 2, conservationOk: true } as unknown as Parameters<typeof buildUnifiedBookSnapshot>[3]
    );
    expect(snapZero!.book.asks[0].priceBps).toBe(1);
  });

  test("Gate 4 Adversarial Chaos Cockpit: GET /api/chaos/scenarios & POST /api/chaos/run (all 8 real-kernel proofs at 0 drift)", async () => {
    expect(runtime).not.toBeNull();
    const rt = runtime!;
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    // Snapshot live arena slot before running isolated chaos scenarios
    const healthBefore = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
      slot: number;
      conservationDriftMicro: string;
      activeMarkets: number;
    };
    expect(healthBefore.conservationDriftMicro).toBe("0");

    // 1. Catalog endpoint lists all 11 canonical Adversarial Chaos Scenarios (Gate 5)
    const catRes = await fetch(`${baseUrl}/api/chaos/scenarios`);
    expect(catRes.status).toBe(200);
    const catJson = (await catRes.json()) as {
      scenarios: Array<{ id: string; title: string; opcodes: string[] }>;
    };
    expect(catJson.scenarios.length).toBe(11);
    expect(catJson.scenarios.map((s) => s.id)).toEqual([
      "or-pm-amm",
      "simplex-arb",
      "rpi-vrf-cashback",
      "market-equations",
      "jump-cvar-cooldown",
      "jelly-flash-crash",
      "ace-anti-snipe",
      "conservation-audit",
      "atomic-pair-flow",
      "boros-funding-perp",
      "micro-slab-hip3",
    ]);

    // 2. Edge cases: unknown scenarioId returns 404; missing scenarioId returns 400
    const badRes = await fetch(`${baseUrl}/api/chaos/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenarioId: "nonexistent-scenario" }),
    });
    expect(badRes.status).toBe(404);

    const emptyRes = await fetch(`${baseUrl}/api/chaos/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenarioId: "" }),
    });
    expect(emptyRes.status).toBe(400);

    // 3. Run all 8 real-kernel scenarios via POST /api/chaos/run { scenarioId: "all" }
    const allRes = await fetch(`${baseUrl}/api/chaos/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenarioId: "all" }),
    });
    expect(allRes.status).toBe(200);
    const allJson = (await allRes.json()) as {
      ok: boolean;
      allPassed: boolean;
      totalDurationMs: number;
      results: Array<{
        id: string;
        passed: boolean;
        driftMicroUsdc: string;
        vaultOk: boolean;
        ammOk: boolean;
        slabOk: boolean;
        opcodesExecuted: string[];
        metrics: Array<{ label: string; value: string }>;
        steps: Array<{ label: string; ok: boolean }>;
        error?: string;
      }>;
    };
    for (const r of allJson.results) {
      if (!r.passed) {
        throw new Error(`Chaos scenario [${r.id}] failed: ${r.error ?? JSON.stringify(r)}`);
      }
      expect(r.passed).toBe(true);
      expect(r.driftMicroUsdc).toBe("0");
      expect(r.vaultOk).toBe(true);
      expect(r.ammOk).toBe(true);
      expect(r.slabOk).toBe(true);
      expect(r.opcodesExecuted.length).toBeGreaterThan(0);
      expect(r.metrics.length).toBeGreaterThanOrEqual(3);
      expect(r.steps.length).toBeGreaterThanOrEqual(2);
    }
    expect(allJson.ok).toBe(true);
    expect(allJson.allPassed).toBe(true);
    expect(allJson.results.length).toBe(11);

    // Verify Gate 5 Scenarios 9, 10, 11 explicitly
    const pairFlowRes = allJson.results.find((r) => r.id === "atomic-pair-flow")!;
    expect(pairFlowRes.opcodesExecuted).toContain("0x46");
    expect(pairFlowRes.metrics.some((m) => m.label === "Leg Risk" && m.value === "0.00 bps")).toBe(true);

    const borosRes = allJson.results.find((r) => r.id === "boros-funding-perp")!;
    expect(borosRes.opcodesExecuted).toContain("0x01");
    expect(borosRes.opcodesExecuted).toContain("0x02");
    expect(borosRes.metrics.some((m) => m.label === "EMA Funding APR")).toBe(true);

    const microRes = allJson.results.find((r) => r.id === "micro-slab-hip3")!;
    expect(microRes.opcodesExecuted).toContain("0x47");
    expect(microRes.metrics.some((m) => m.label === "Core MLP Contagion" && m.value.includes("0.00%"))).toBe(true);

    // Verify Print-Jito zero-byte yield DTO is exposed on live /api/markets
    const mktsRes = await fetch(`${baseUrl}/api/markets`);
    expect(mktsRes.status).toBe(200);
    const mktsPayload = (await mktsRes.json()) as
      | Array<{
          marketId: number;
          printJitoYield?: {
            jitosolExchangeRateQ64: string;
            jitosolExchangeRateBps: number;
            jitosolApyBps: number | null;
            jitosolApySource: "onchain-accrual" | "fixture-no-accrual" | "warming";
            observationCount: number;
            jitosolStakingApyBps: number;
            baseMakerRebateBps: number;
            effectiveRestingYieldApyBps: number;
          };
        }>
      | {
          markets: Array<{
            marketId: number;
            printJitoYield?: {
              jitosolExchangeRateQ64: string;
              jitosolExchangeRateBps: number;
              jitosolApyBps: number | null;
              jitosolApySource: "onchain-accrual" | "fixture-no-accrual" | "warming";
              observationCount: number;
              jitosolStakingApyBps: number;
              baseMakerRebateBps: number;
              effectiveRestingYieldApyBps: number;
            };
          }>;
        };
    const mktsList = Array.isArray(mktsPayload) ? mktsPayload : mktsPayload.markets;
    const solPerpDto = mktsList.find((m) => m.marketId === 1)!;
    expect(solPerpDto.printJitoYield).toBeDefined();
    expect(solPerpDto.printJitoYield!.jitosolExchangeRateBps).toBeGreaterThan(10_000);
    // V2 P0-1: Honest JitoSOL APY — static localnet fixture has zero accrual (no fabricated 850 bps!)
    expect(solPerpDto.printJitoYield!.jitosolApySource).toBe("fixture-no-accrual");
    expect(solPerpDto.printJitoYield!.jitosolApyBps).toBeNull();
    expect(solPerpDto.printJitoYield!.jitosolStakingApyBps).toBe(0);
    expect(solPerpDto.printJitoYield!.observationCount).toBeGreaterThanOrEqual(2);
    expect(solPerpDto.printJitoYield!.effectiveRestingYieldApyBps).toBeGreaterThanOrEqual(
      solPerpDto.printJitoYield!.jitosolStakingApyBps
    );

    // Verify Scenario 1 (OR-pm-AMM) clean 0.000σ formatting & asymmetric LVR fee telemetry
    const orRes = allJson.results.find((r) => r.id === "or-pm-amm")!;
    expect(orRes.metrics.some((m) => m.label === "Asym LVR Fee")).toBe(true);
    expect(JSON.stringify(orRes)).not.toContain("-0.000σ");

    // Verify Scenario 6 (Anti-JELLY + Flash-Crash) genuinely exercises Rust 6003 OiCapExceeded
    const jellyRes = allJson.results.find((r) => r.id === "jelly-flash-crash")!;
    expect(jellyRes.metrics.some((m) => m.label === "Anti-JELLY Cap" && m.value.includes("6003"))).toBe(true);
    expect(jellyRes.steps.some((s) => s.ok && s.label.includes("6003"))).toBe(true);

    // 4. Verify single-scenario execution endpoint too
    const singleRes = await fetch(`${baseUrl}/api/chaos/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenarioId: "or-pm-amm" }),
    });
    expect(singleRes.status).toBe(200);
    const singleJson = (await singleRes.json()) as {
      ok: boolean;
      result: { id: string; passed: boolean; driftMicroUsdc: string };
    };
    expect(singleJson.ok).toBe(true);
    expect(singleJson.result.id).toBe("or-pm-amm");
    expect(singleJson.result.driftMicroUsdc).toBe("0");

    // 5. Verify live trading arena was NOT mutated or corrupted by isolated ephemeral arenas!
    const healthAfter = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
      slot: number;
      conservationDriftMicro: string;
      activeMarkets: number;
      vaultConservationOk: boolean;
      pmAmmSolvencyOk: boolean;
      slabIntegrityOk: boolean;
    };
    expect(healthAfter.slot).toBe(healthBefore.slot);
    expect(healthAfter.activeMarkets).toBe(healthBefore.activeMarkets);
    expect(healthAfter.conservationDriftMicro).toBe("0");
    expect(healthAfter.vaultConservationOk).toBe(true);
    expect(healthAfter.pmAmmSolvencyOk).toBe(true);
    expect(healthAfter.slabIntegrityOk).toBe(true);
  });

  test("Gate 5 Live Gateway + FFI E2E: 0x01 113B Micro-Slab + 0x47 TOPUP_BOND (6) & RECLAIM_BOND (2) + 0x46 Trade Tape at 0 drift", async () => {
    const gw = startIndexerServer({ port: 0 });
    try {
      const baseUrl = `http://127.0.0.1:${gw.server.port}`;
      const creator = Keypair.generate();
      const taker = Keypair.generate();
      const cpty = Keypair.generate();
      const signers = new Map<string, Keypair>([
        [creator.publicKey.toBase58(), creator],
        [taker.publicKey.toBase58(), taker],
        [cpty.publicKey.toBase58(), cpty],
      ]);

      let nonceSeq = 0;
      const postTx = async (
        instructions: Array<{
          programId: string;
          accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
          data: Uint8Array;
        }>
      ) => {
        const nonce = `g5-e2e-${++nonceSeq}`;
        const dtoIxs = instructions.map((ix) => ({
          programId: ix.programId,
          accounts: ix.accounts,
          dataHex: toHex(ix.data),
        }));
        const digest = computeGatewayTxDigest(dtoIxs, { aceOrdered: true, nonce });
        const signatures: Array<{ pubkey: string; signatureHex: string }> = [];
        const seen = new Set<string>();
        for (const ix of dtoIxs) {
          for (const a of ix.accounts) {
            if (a.isSigner && !seen.has(a.pubkey)) {
              seen.add(a.pubkey);
              const kp = signers.get(a.pubkey)!;
              const sig = signEd25519WithSeed(kp.secretKey.subarray(0, 32), digest);
              signatures.push({ pubkey: a.pubkey, signatureHex: toHex(sig) });
            }
          }
        }
        const res = await fetch(`${baseUrl}/api/tx`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ instructions: dtoIxs, aceOrdered: true, nonce, signatures }),
        });
        const body = (await res.json()) as { ok: boolean; errorCode?: number; errorMessage?: string };
        return { status: res.status, body };
      };

      const fundUser = async (kp: Keypair, usdcMicro: bigint) => {
        const faucet = await fetch(`${baseUrl}/api/faucet`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ owner: kp.publicKey.toBase58(), usdcMicro: usdcMicro.toString() }),
        });
        expect(faucet.status).toBe(200);
        const [marginPk] = deriveMarginPda(kp.publicKey, 0);
        const [userUsdcPk] = deriveUserTokenPda(kp.publicKey, gw.genesis.usdcMint);
        const dep = await postTx([
          {
            programId: MERIDIAN_PROGRAM_ID.toBase58(),
            accounts: [
              { pubkey: kp.publicKey.toBase58(), isSigner: true, isWritable: false },
              { pubkey: gw.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
              { pubkey: marginPk.toBase58(), isSigner: false, isWritable: true },
              { pubkey: userUsdcPk.toBase58(), isSigner: false, isWritable: true },
              { pubkey: gw.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
              { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            ],
            data: encodeDepositIx(true, 0, usdcMicro),
          },
        ]);
        expect(dep.status).toBe(200);
        expect(dep.body.ok).toBe(true);
        return marginPk;
      };

      const creatorMargin = await fundUser(creator, 2_000_000_000n);
      const takerMargin = await fundUser(taker, 20_000_000_000n);
      const cptyMargin = await fundUser(cpty, 20_000_000_000n);

      // 1. Non-admin 0x01 113B Micro-Slab deploy ($500 bond) via live POST /api/tx
      const microId = 0x8007;
      const [mPk, mBump] = deriveMarketPda(microId);
      const [sPk, sBump] = deriveSlabPda(microId);
      const [vPk, vBump] = deriveMarketVaultPda(microId);
      const ix113 = new Uint8Array(113);
      const v113 = new DataView(ix113.buffer);
      ix113[0] = 0x01;
      v113.setUint16(1, microId, true);
      ix113[3] = 0; // LinearPerp
      ix113[4] = 2; // Group 2
      ix113[5] = 0; // Perpetual
      ix113[6] = 0;
      ix113[7] = mBump;
      ix113[8] = vBump;
      ix113[9] = sBump;
      ix113[10] = 10_000 & 0xff;
      ix113[11] = (10_000 >>> 8) & 0xff;
      v113.setUint32(13, 888, true);
      v113.setUint16(17, 20, true);
      v113.setInt16(19, -5, true);
      v113.setUint16(21, 10, true);
      v113.setUint16(23, 10, true);
      v113.setBigUint64(25, 1_000_000n, true);
      v113.setBigUint64(97, 500_000_000n, true); // $500 bond
      v113.setUint16(105, 0, true); // creator subaccount 0

      const deployRes = await postTx([
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: creator.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: gw.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: mPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: sPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: vPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: creatorMargin.toBase58(), isSigner: false, isWritable: true },
          ],
          data: ix113,
        },
      ]);
      expect(deployRes.status).toBe(200);
      expect(deployRes.body.ok).toBe(true);

      // Verify /api/markets exposes microSlab DTO AND includes $500 bond in totalVaultUsdcMicro!
      const fetchMicroDto = async () => {
        const list = (await (await fetch(`${baseUrl}/api/markets`)).json()) as Array<{
          marketId: number;
          symbol: string;
          marketStatus: number;
          totalVaultUsdcMicro: string;
          microSlab?: {
            isolated: boolean;
            graduated: boolean;
            windDown: boolean;
            bondMicroUsdc: string;
          };
        }>;
        return list.find((m) => m.marketId === microId)!;
      };
      const mAfterInit = await fetchMicroDto();
      expect(mAfterInit).toBeDefined();
      expect(mAfterInit.symbol).toBe("MICRO-8007");
      expect(mAfterInit.microSlab?.isolated).toBe(true);
      expect(mAfterInit.microSlab?.bondMicroUsdc).toBe("500000000");
      expect(mAfterInit.totalVaultUsdcMicro).toBe("500000000");

      // 2. 0x47 Action 6 (TOPUP_BOND +$100 -> $600 bond)
      const enc47 = (action: number, amt: bigint) => {
        const b = new Uint8Array(17);
        b[0] = 0x47;
        b[1] = action;
        new DataView(b.buffer).setBigUint64(9, amt, true);
        return b;
      };
      const topupRes = await postTx([
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: creator.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gw.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: mPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: sPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: creatorMargin.toBase58(), isSigner: false, isWritable: true },
          ],
          data: enc47(6, 100_000_000n),
        },
      ]);
      expect(topupRes.status).toBe(200);
      expect(topupRes.body.ok).toBe(true);
      const mAfterTopup = await fetchMicroDto();
      expect(mAfterTopup.microSlab?.bondMicroUsdc).toBe("600000000");
      expect(mAfterTopup.totalVaultUsdcMicro).toBe("600000000");

      // 3. 0x47 Action 2 (RECLAIM_BOND on zero-OI micro-slab -> WIND_DOWN + REDUCE_ONLY)
      const reclaimRes = await postTx([
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: creator.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gw.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: mPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: sPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: creatorMargin.toBase58(), isSigner: false, isWritable: true },
          ],
          data: enc47(2, 0n),
        },
      ]);
      expect(reclaimRes.status).toBe(200);
      expect(reclaimRes.body.ok).toBe(true);
      const mAfterReclaim = await fetchMicroDto();
      expect(mAfterReclaim.microSlab?.bondMicroUsdc).toBe("0");
      expect(mAfterReclaim.microSlab?.windDown).toBe(true);
      expect(mAfterReclaim.marketStatus).toBe(2); // REDUCE_ONLY

      // 4. 0x46 AtomicPairFlow Mode 2 (BilateralFlowCross) via POST /api/tx emits fills on BOTH Market 1 & Market 3!
      const m1 = gw.genesis.markets.get(1)!;
      const m3 = gw.genesis.markets.get(3)!;
      const m1State = decodeMarketState(gw.arena.readAccount(m1.marketBytes)!);
      const m3State = decodeMarketState(gw.arena.readAccount(m3.marketBytes)!);
      const slab1BaseTick = Number(
        new DataView(gw.arena.readAccount(m1.slabBytes)!.buffer).getBigInt64(0x30, true)
      );
      const crossTickA = Math.max(
        1,
        Number((m1State.markPriceQ64 >> 64n) / BigInt(m1State.tickSizeMicroUsdc || 10_000)) -
          slab1BaseTick
      );
      const crossProbB = Math.max(100, Math.min(9_900, Number((m3State.markPriceQ64 * 10_000n) >> 64n)));
      const ix46 = new Uint8Array(43);
      const v46 = new DataView(ix46.buffer);
      ix46[0] = 0x46;
      ix46[1] = 2; // PAIR_MODE_BILATERAL_FLOW_CROSS
      ix46[2] = 0;
      ix46[3] = 1; // sideA = Buy
      ix46[4] = 0;
      v46.setUint16(5, crossTickA, true);
      ix46[7] = 1; // sideB = Buy
      ix46[8] = 0;
      v46.setUint16(9, crossProbB, true);
      v46.setUint32(11, 1, true);
      v46.setUint32(15, 5, true);
      v46.setBigUint64(19, 2n, true);
      v46.setBigUint64(27, 2n, true);
      v46.setBigInt64(35, 0n, true);

      const pairRes = await postTx([
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: taker.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gw.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m1.slabPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m3.slabPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: takerMargin.toBase58(), isSigner: false, isWritable: true },
            { pubkey: cptyMargin.toBase58(), isSigner: false, isWritable: true },
            { pubkey: cpty.publicKey.toBase58(), isSigner: true, isWritable: false },
          ],
          data: ix46,
        },
      ]);
      expect(pairRes.status).toBe(200);
      expect(pairRes.body.ok).toBe(true);

      const book1 = (await (await fetch(`${baseUrl}/api/markets/1/book`)).json()) as {
        recentTrades: Array<{ marketId: number; lots: string; taker: string }>;
      };
      const book3 = (await (await fetch(`${baseUrl}/api/markets/3/book`)).json()) as {
        recentTrades: Array<{ marketId: number; lots: string; taker: string }>;
      };
      expect(book1.recentTrades.some((t) => t.taker === takerMargin.toBase58() && t.lots === "2")).toBe(true);
      expect(book3.recentTrades.some((t) => t.taker === takerMargin.toBase58() && t.lots === "10")).toBe(true);

      // `[G5-P2-4]`: Execute a REDUCING `0x46` Mode 2 Perp leg (Sell 1 lot on Market 1 at +$0.05 above mark,
      // closing half of taker's +2 long) and verify emitted trade price falls back cleanly to `markPrice`!
      const ix46Reduce = new Uint8Array(43);
      const v46r = new DataView(ix46Reduce.buffer);
      ix46Reduce[0] = 0x46;
      ix46Reduce[1] = 2; // PAIR_MODE_BILATERAL_FLOW_CROSS
      ix46Reduce[2] = 0;
      ix46Reduce[3] = 0; // sideA = Sell (reduces taker's +2 -> +1!)
      ix46Reduce[4] = 0;
      v46r.setUint16(5, crossTickA + 5, true);
      ix46Reduce[7] = 0; // sideB = Sell YES
      ix46Reduce[8] = 0;
      v46r.setUint16(9, crossProbB, true);
      v46r.setUint32(11, 1, true);
      v46r.setUint32(15, 2, true);
      v46r.setBigUint64(19, 1n, true);
      v46r.setBigUint64(27, 1n, true);
      v46r.setBigInt64(35, 0n, true);
      const reduceRes = await postTx([
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: taker.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: gw.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m1.slabPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m3.slabPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: takerMargin.toBase58(), isSigner: false, isWritable: true },
            { pubkey: cptyMargin.toBase58(), isSigner: false, isWritable: true },
            { pubkey: cpty.publicKey.toBase58(), isSigner: true, isWritable: false },
          ],
          data: ix46Reduce,
        },
      ]);
      expect(reduceRes.status).toBe(200);
      expect(reduceRes.body.ok).toBe(true);
      const postM1Mark = decodeMarketState(gw.arena.readAccount(m1.marketBytes)!).markPriceQ64 >> 64n;
      const book1AfterReduce = (await (await fetch(`${baseUrl}/api/markets/1/book`)).json()) as {
        recentTrades: Array<{ marketId: number; side: string; lots: string; priceMicro: string; taker: string }>;
      };
      const reduceTrade = book1AfterReduce.recentTrades.find(
        (t) => t.taker === takerMargin.toBase58() && t.side === "sell" && t.lots === "1"
      );
      expect(reduceTrade).toBeDefined();
      expect(reduceTrade!.priceMicro).toBe(postM1Mark.toString());

      const health = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
        conservationDriftMicro: string;
        vaultConservationOk: boolean;
        pmAmmSolvencyOk: boolean;
        slabIntegrityOk: boolean;
      };
      expect(health.conservationDriftMicro).toBe("0");
      expect(health.vaultConservationOk).toBe(true);
      expect(health.pmAmmSolvencyOk).toBe(true);
      expect(health.slabIntegrityOk).toBe(true);
    } finally {
      gw.stop();
    }
  });
});
