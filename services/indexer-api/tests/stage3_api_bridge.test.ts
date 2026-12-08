import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { startIndexerServer, computeGatewayTxDigest, type IndexerRuntime } from "../src/server";
import { Keypair } from "../src/solana_lite";
import {
  ED25519_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID_BYTES,
  MERIDIAN_STRUCTURED_PROGRAM_ID,
  MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
  PYTH_LAZER_STORAGE_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_ID,
  deriveAuctionAuthPda,
  deriveCollateralExtPda,
  deriveCollateralVaultPda,
  deriveFairGenesisPda,
  deriveGenesisBidPda,
  deriveGenesisTokenVaultPda,
  deriveGenesisUsdcVaultPda,
  deriveNoteReceiptPda,
  deriveOpAmmPoolPda,
  deriveSeriesAuthPda,
  deriveSeriesMarginPda,
  deriveSeriesReceiptMintPda,
  deriveSeriesUsdcVaultPda,
  deriveStructuredSeriesPda,
  deriveTrancheQueueEscrowPda,
  deriveTrancheReceiptMintPda,
  deriveTrancheUsdcVaultPda,
  deriveTrancheVaultPda,
  deriveUserTokenPda,
  deriveWithdrawTicketPda,
  parsePubkeyBytes,
} from "../src/pda";
import {
  buildEd25519IxData,
  buildLazerMessage,
  signEd25519WithSeed,
} from "../src/genesis";

function makeMintAccountBytes(mintAuthority: Uint8Array, supply: bigint, decimals: number): Uint8Array {
  const out = new Uint8Array(82);
  const v = new DataView(out.buffer);
  v.setUint32(0, 1, true);
  out.set(mintAuthority, 4);
  v.setBigUint64(36, supply, true);
  out[44] = decimals;
  out[45] = 1;
  return out;
}
import {
  COLLATERAL_EXT_SIZE,
  OP_AMM_POOL_STATE_SIZE,
  decodeCollateralExt,
  decodeGlobalConfig,
  decodeMarginAccount,
  decodeOpAmmPoolState,
  decodeTrancheVaultState,
  encodeGenesisVrfPayload,
} from "../src/decoders";
import {
  ReferenceMakerRfqQuoter,
  SELF_INSTRUCTION_INDEX,
  buildEd25519VerifyIxData,
  encodeStructuredRfqQuoteMsg,
  type RfqQuoteResponseDto,
} from "../src/rfq-quoter";

let runtime: IndexerRuntime | null = null;
let nonceCounter = 1;

afterAll(() => {
  runtime?.stop();
  runtime = null;
});

function toBase64(u8: Uint8Array): string {
  return Buffer.from(u8).toString("base64");
}

function toHex(u8: Uint8Array): string {
  return Buffer.from(u8).toString("hex");
}

function detKp(tag: string): Keypair {
  const seed = new Uint8Array(createHash("sha256").update(tag).digest());
  return Keypair.fromSeed(seed);
}

interface TxIxSpec {
  programId: string;
  accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
  data: Uint8Array;
}

async function submitSignedTx(
  baseUrl: string,
  ixs: TxIxSpec[],
  signerKeypairs: Keypair[]
): Promise<{ status: number; json: Record<string, unknown> }> {
  const nonce = `stage3-test-${Date.now()}-${nonceCounter++}`;
  const reqIxs = ixs.map((ix) => ({
    programId: ix.programId,
    accounts: ix.accounts,
    dataBase64: toBase64(ix.data),
  }));
  const digest = computeGatewayTxDigest(reqIxs, { nonce });
  const signatures = signerKeypairs.map((kp) => ({
    pubkey: kp.publicKey.toBase58(),
    signatureHex: toHex(signEd25519WithSeed(kp.secretKey.subarray(0, 32), digest)),
  }));
  const resp = await fetch(`${baseUrl}/api/tx`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      instructions: reqIxs,
      nonce,
      signatures,
    }),
  });
  const json = (await resp.json()) as Record<string, unknown>;
  return { status: resp.status, json };
}

function encodeTrancheManage(
  subOp: number,
  trancheKind: number,
  bump: number,
  amountOrShares: bigint,
  ticketId: bigint,
  minOut: bigint
): Uint8Array {
  const out = new Uint8Array(41);
  const dv = new DataView(out.buffer);
  out[0] = 0x35;
  out[1] = subOp;
  out[2] = trancheKind;
  out[3] = bump;
  dv.setBigUint64(9, amountOrShares, true);
  dv.setBigUint64(17, ticketId, true);
  dv.setBigUint64(25, minOut, true);
  return out;
}

function encodeCollateralExtIx(
  subOp: number,
  sourceKind: number,
  ceBump: number,
  cvBump: number,
  haircutBpsHint: number,
  amount: bigint
): Uint8Array {
  const out = new Uint8Array(33);
  const dv = new DataView(out.buffer);
  out[0] = 0x4b;
  out[1] = subOp;
  out[2] = sourceKind;
  out[3] = ceBump;
  out[4] = cvBump;
  dv.setUint16(5, haircutBpsHint, true);
  dv.setBigUint64(9, amount, true);
  return out;
}

function encodeMintStructuredNoteIx(params: {
  sharesToMint: bigint;
  maxTotalDebitMicro: bigint;
  lazerEdIx: number;
  rfqEdIx: number;
  useRfq: number;
  receiptBump: number;
  rfqNonce: bigint;
  rfqExpiryTsS: bigint;
  rfqQuoteSpreadMicro: bigint;
}): Uint8Array {
  const out = new Uint8Array(49);
  const dv = new DataView(out.buffer);
  out[0] = 0x82;
  dv.setBigUint64(1, params.sharesToMint, true);
  dv.setBigUint64(9, params.maxTotalDebitMicro, true);
  out[17] = params.lazerEdIx;
  out[18] = params.rfqEdIx;
  out[19] = params.useRfq;
  out[20] = params.receiptBump;
  dv.setBigUint64(25, params.rfqNonce, true);
  dv.setBigInt64(33, params.rfqExpiryTsS, true);
  dv.setBigUint64(41, params.rfqQuoteSpreadMicro, true);
  return out;
}

describe("Stage 3 Dual-Program Bridge, API Endpoints, Ed25519 Maker RFQ Quoter & Fair-Genesis E2E", () => {
  test("bootstraps richDemo Stage 2/3 state with 0 drift and serves canonical REST + WS snapshots", async () => {
    runtime = startIndexerServer({ port: 0, richDemo: true });
    const baseUrl = `http://127.0.0.1:${runtime.server.port}`;

    // 1. Health & conservation === 0
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      conservationDriftMicro: string;
      vaultConservationOk: boolean;
    };
    expect(health.ok).toBe(true);
    expect(health.conservationDriftMicro).toBe("0");
    expect(health.vaultConservationOk).toBe(true);

    // 2. GET /api/tranches & GET /api/tranches/:kind
    const tranchesRes = await fetch(`${baseUrl}/api/tranches`);
    expect(tranchesRes.status).toBe(200);
    const tranchesJson = (await tranchesRes.json()) as {
      vaults: Array<{ trancheKind: number; kindName: string }>;
      tickets: unknown[];
      clusters: unknown[];
      riskLedgers: unknown[];
      tsMs: number;
    };
    expect(tranchesJson.vaults.map((v) => v.trancheKind)).toEqual([0, 1, 2, 3]);
    expect(tranchesJson.vaults.map((v) => v.kindName)).toEqual(["SITG", "mTAIL", "mLP", "mUSD-Senior"]);
    expect(tranchesJson.clusters.length).toBeGreaterThanOrEqual(1);
    expect(tranchesJson.riskLedgers.length).toBeGreaterThanOrEqual(3);
    expect(tranchesJson.tsMs).toBeGreaterThan(0);

    const seniorRes = await fetch(`${baseUrl}/api/tranches/3`);
    expect(seniorRes.status).toBe(200);
    const seniorJson = (await seniorRes.json()) as {
      vault: { trancheKind: number; kindName: string };
      tickets: unknown[];
    };
    expect(seniorJson.vault.trancheKind).toBe(3);
    expect(seniorJson.vault.kindName).toBe("mUSD-Senior");

    // 3. GET /api/structured/series & GET /api/structured/series/:id
    const seriesListRes = await fetch(`${baseUrl}/api/structured/series`);
    expect(seriesListRes.status).toBe(200);
    const seriesList = (await seriesListRes.json()) as {
      pools: Array<{ poolId: number }>;
      series: Array<{
        seriesId: string;
        templateKind: number;
        marginAccount: string;
        seriesMarginActive?: boolean;
        seriesMarginBalanceMicro?: string;
      }>;
      receipts: unknown[];
      tsMs: number;
    };
    expect(seriesList.pools.length).toBeGreaterThanOrEqual(1);
    expect(seriesList.series.length).toBe(3);
    expect(seriesList.series.map((s) => s.templateKind)).toEqual([0, 1, 2]);
    expect(seriesList.series[0]?.seriesMarginActive).toBe(true);
    expect(BigInt(seriesList.series[0]?.seriesMarginBalanceMicro ?? "0")).toBeGreaterThan(0n);

    const seriesDetailRes = await fetch(`${baseUrl}/api/structured/series/1`);
    expect(seriesDetailRes.status).toBe(200);
    const seriesDetail = (await seriesDetailRes.json()) as {
      series: { seriesId: string };
      pool: { poolId: number } | null;
      legs: unknown[];
      receipts: unknown[];
    };
    expect(seriesDetail.series.seriesId).toBe("1");
    expect(seriesDetail.pool?.poolId).toBe(0);
    expect(seriesDetail.legs.length).toBeGreaterThan(0);
    expect(seriesDetail.receipts.length).toBeGreaterThanOrEqual(1);

    // 4. GET /api/genesis/auctions across P1 (#1), P2 (#2), SETTLED (#3)
    const auctionsRes = await fetch(`${baseUrl}/api/genesis/auctions`);
    expect(auctionsRes.status).toBe(200);
    const auctionsJson = (await auctionsRes.json()) as {
      auctions: Array<{ auctionId: string; phase: number }>;
      receipts: unknown[];
      tsMs: number;
    };
    expect(auctionsJson.auctions.length).toBe(3);
    expect(auctionsJson.auctions.map((a) => a.phase)).toEqual([1, 3, 4]);

    const a2Res = await fetch(`${baseUrl}/api/genesis/auctions/2`);
    expect(a2Res.status).toBe(200);
    const a2Json = (await a2Res.json()) as {
      auction: { auctionId: string; phase: number };
      receipts: Array<{ auctionId: string }>;
    };
    expect(a2Json.auction.auctionId).toBe("2");
    expect(a2Json.auction.phase).toBe(3);
    expect(a2Json.receipts.length).toBeGreaterThanOrEqual(1);

    // 5. WebSocket snapshots for `tranches`, `structured`, `genesis`
    const wsReceived = new Map<string, unknown>();
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${runtime!.server.port}/ws`);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`WS snapshot timeout; got=${Array.from(wsReceived.keys()).join(",")}`));
      }, 4_000);
      ws.onopen = () => {
        ws.send(JSON.stringify({ op: "subscribe", topics: ["tranches", "structured", "genesis"] }));
      };
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as { type?: string; topic?: string; data?: unknown };
        if (msg.topic) {
          wsReceived.set(msg.topic, msg.data);
        }
        if (wsReceived.has("tranches") && wsReceived.has("structured") && wsReceived.has("genesis")) {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      };
      ws.onerror = (err) => {
        clearTimeout(timer);
        reject(err);
      };
    });
    expect(wsReceived.has("tranches")).toBe(true);
    expect(wsReceived.has("structured")).toBe(true);
    expect(wsReceived.has("genesis")).toBe(true);
  });

  test("executes Stage 2 Tranche Deposit -> 72h Withdraw Notice -> Execute (0x35) + CollateralExt Pledge/Unpledge (0x4B) with 0 drift", async () => {
    const rt = runtime!;
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;
    const userKp = rt.genesis.demoTraderKeypair;
    const [demoUsdcAta] = deriveUserTokenPda(userKp.publicKey, rt.genesis.usdcMint);
    const [tvPk, tvBump] = deriveTrancheVaultPda(3); // mUSD-Senior
    const [tvUsdcPk] = deriveTrancheUsdcVaultPda(3);
    const [tvMintPk] = deriveTrancheReceiptMintPda(3);
    const [tvEscPk] = deriveTrancheQueueEscrowPda(3);
    const [userRecAta] = deriveUserTokenPda(userKp.publicKey, tvMintPk);

    // 1. Deposit 2,000 USDC into mUSD-Senior (kind=3)
    const depTx = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: userKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: tvPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: demoUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tvUsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tvMintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: userRecAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeTrancheManage(0, 3, tvBump, 2_000_000_000n, 0n, 1n),
        },
      ],
      [userKp]
    );
    expect(depTx.status).toBe(200);
    expect(depTx.json.conservationDriftMicro).toBe("0");

    // 2. Pledge 500 receipt shares onto demoMarginPubkey via 0x4B sub_op=0 -> check bit-63 -> Unpledge sub_op=1
    const [cePk, ceBump] = deriveCollateralExtPda(rt.genesis.demoMarginPubkey);
    const [cvPk, cvBump] = deriveCollateralVaultPda(tvMintPk);
    const pledgeRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: userKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: cePk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tvMintPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: tvPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: userRecAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: cvPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeCollateralExtIx(0, 1, ceBump, cvBump, 500, 500_000_000n),
        },
      ],
      [userKp]
    );
    expect(pledgeRes.status).toBe(200);
    expect(pledgeRes.json.conservationDriftMicro).toBe("0");

    const ceRaw = rt.arena.readSmallIntoScratch(cePk.toBytes(), COLLATERAL_EXT_SIZE)!;
    const ceDec = decodeCollateralExt(ceRaw);
    expect(BigInt(ceDec.pledgedAmount)).toBe(500_000_000n);
    const mgnPledged = decodeMarginAccount(rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes())!);
    expect((mgnPledged.lastHealthSlot & (1n << 63n)) !== 0n).toBe(true);

    const trailingMkts = Array.from(rt.genesis.markets.values()).map((m) => ({
      pubkey: m.marketPubkey.toBase58(),
      isSigner: false,
      isWritable: false,
    }));
    const unpledgeRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: userKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: cePk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tvMintPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: tvPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: userRecAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: cvPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            ...trailingMkts,
          ],
          data: encodeCollateralExtIx(1, 1, ceBump, cvBump, 500, 500_000_000n),
        },
      ],
      [userKp]
    );
    if (unpledgeRes.status !== 200) {
      throw new Error(`0x4B unpledge failed: ${JSON.stringify(unpledgeRes.json)}`);
    }
    expect(unpledgeRes.status).toBe(200);
    expect(unpledgeRes.json.conservationDriftMicro).toBe("0");
    const mgnUnpledged = decodeMarginAccount(rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes())!);
    expect((mgnUnpledged.lastHealthSlot & (1n << 63n)) === 0n).toBe(true);

    // 3. Request 72h withdraw notice (`0x35 sub_op=1`) -> premature execute fails -> advance clock +73h -> execute succeeds
    const preVault = decodeTrancheVaultState(rt.arena.readAccount(tvPk.toBytes())!);
    const ticketId = BigInt(preVault.nextTicketId);
    const [ticketPk, ticketBump] = deriveWithdrawTicketPda(tvPk, userKp.publicKey, ticketId);

    const reqWdRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: userKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: tvPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: ticketPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: userRecAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tvEscPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeTrancheManage(1, 3, ticketBump, 500_000_000n, ticketId, 0n),
        },
      ],
      [userKp]
    );
    expect(reqWdRes.status).toBe(200);
    expect(reqWdRes.json.conservationDriftMicro).toBe("0");

    const execWdIxs: TxIxSpec[] = [
      {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
          { pubkey: userKp.publicKey.toBase58(), isSigner: true, isWritable: true },
          { pubkey: tvPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: ticketPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: tvEscPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: tvMintPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: tvUsdcPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: demoUsdcAta.toBase58(), isSigner: false, isWritable: true },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
        ],
        data: encodeTrancheManage(2, 3, tvBump, 0n, ticketId, 1n),
      },
    ];
    const prematureRes = await submitSignedTx(baseUrl, execWdIxs, [userKp]);
    expect(prematureRes.status).toBe(400);
    expect(prematureRes.json.errorCode).toBe(6038); // WithdrawNoticeNotMatured

    // Advance GlobalConfig clock +73h cleanly via 0x02 LazerSync (updates GlobalConfig.last_oracle_sync_ts_s)
    const curSlot = BigInt(rt.arena.slot());
    const futureTsS = BigInt(Math.floor(Date.now() / 1000)) + 80n * 3600n;
    rt.arena.setClock(curSlot + 5n, futureTsS);
    const m1 = rt.genesis.markets.get(1)!;
    const lazerMsg = buildLazerMessage(futureTsS * 1_000_000n, [
      { feedId: 6, priceMicroUsdc: 185_000_000n, confBps: 8 },
    ]);
    const lazerSig = signEd25519WithSeed(rt.genesis.lazerSignerKeypair.secretKey.subarray(0, 32), lazerMsg);
    const lazerEd = buildEd25519IxData(
      [rt.genesis.lazerSignerKeypair.publicKey.toBytes()],
      [lazerSig],
      lazerMsg,
      SELF_INSTRUCTION_INDEX
    );
    const syncRes = await submitSignedTx(
      baseUrl,
      [
        { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: lazerEd },
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: rt.genesis.jitoStakePool.toBase58(), isSigner: false, isWritable: false },
            { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m1.slabPubkey.toBase58(), isSigner: false, isWritable: true },
          ],
          data: Uint8Array.of(0x02, 1, 0),
        },
      ],
      [rt.genesis.adminKeypair]
    );
    if (syncRes.status !== 200) {
      throw new Error(`0x02 LazerSync failed: ${JSON.stringify(syncRes.json)}`);
    }
    expect(syncRes.status).toBe(200);

    const maturedRes = await submitSignedTx(baseUrl, execWdIxs, [userKp]);
    expect(maturedRes.status).toBe(200);
    expect(maturedRes.json.conservationDriftMicro).toBe("0");
  });

  test("quotes via POST /api/rfq/quote and atomically executes Ed25519SigVerify (0xFFFF) + 0x82 MintStructuredNote while rejecting replay & expiry", async () => {
    const rt = runtime!;
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;
    const userKp = rt.genesis.demoTraderKeypair;
    const [demoUsdcAta] = deriveUserTokenPda(userKp.publicKey, rt.genesis.usdcMint);
    const [seriesPk] = deriveStructuredSeriesPda(1n);
    const [sAuthPk] = deriveSeriesAuthPda(1n);
    const [sMintPk] = deriveSeriesReceiptMintPda(1n);
    const [sVaultPk] = deriveSeriesUsdcVaultPda(1n);
    const [sMarginPk] = deriveSeriesMarginPda(1n);
    const [sRecPk, sRecBump] = deriveNoteReceiptPda(seriesPk, userKp.publicKey);
    const [userRecAta] = deriveUserTokenPda(userKp.publicKey, sMintPk);
    const [poolPk] = deriveOpAmmPoolPda(0);

    // 1. Request Ed25519 Maker RFQ quote
    const quoteRes = await fetch(`${baseUrl}/api/rfq/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        seriesId: 1,
        side: 0,
        shares: "100000000",
        takerPubkey: userKp.publicKey.toBase58(),
      }),
    });
    expect(quoteRes.status).toBe(200);
    const quote = (await quoteRes.json()) as RfqQuoteResponseDto;
    expect(quote.seriesPubkey).toBe(seriesPk.toBase58());
    expect(quote.messageHex.length).toBe(184 * 2);
    expect(quote.signatureHex.length).toBe(64 * 2);
    expect(quote.ed25519VerifyIx.programId).toBe(ED25519_PROGRAM_ID.toBase58());
    const minSpread =
      BigInt(quote.quoteSpreadMicro) < BigInt(quote.opAmmSpreadMicro)
        ? BigInt(quote.quoteSpreadMicro)
        : BigInt(quote.opAmmSpreadMicro);
    expect(BigInt(quote.winningSpreadMicro)).toBe(minSpread);
    expect(quote.winningSource).toBe(
      BigInt(quote.quoteSpreadMicro) < BigInt(quote.opAmmSpreadMicro) ? "MAKER_RFQ" : "OP_AMM"
    );

    // 2. Submit atomic [Lazer 0xFFFF, Maker RFQ 0xFFFF, 0x82 MintStructuredNote]
    const globalCfg = decodeGlobalConfig(rt.arena.readAccount(rt.genesis.globalConfigBytes)!);
    const nowTsS = globalCfg.lastOracleSyncTsS;
    const lazerMsg = buildLazerMessage(nowTsS * 1_000_000n, [
      { feedId: 6, priceMicroUsdc: 185_000_000n, confBps: 8 },
    ]);
    const lazerSig = signEd25519WithSeed(rt.genesis.lazerSignerKeypair.secretKey.subarray(0, 32), lazerMsg);
    const lazerEd = buildEd25519IxData(
      [rt.genesis.lazerSignerKeypair.publicKey.toBytes()],
      [lazerSig],
      lazerMsg,
      SELF_INSTRUCTION_INDEX
    );
    const rfqEdBytes = new Uint8Array(Buffer.from(quote.ed25519VerifyIx.dataBase64, "base64"));

    const buildMintIxs = (
      rfqEdData: Uint8Array,
      rfqNonce: bigint,
      rfqExpiryTsS: bigint,
      rfqSpreadMicro: bigint
    ): TxIxSpec[] => [
      { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: lazerEd },
      { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: rfqEdData },
      {
        programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: userKp.publicKey.toBase58(), isSigner: true, isWritable: true },
          { pubkey: demoUsdcAta.toBase58(), isSigner: false, isWritable: true },
          { pubkey: userRecAta.toBase58(), isSigner: false, isWritable: true },
          { pubkey: sRecPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: seriesPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: sAuthPk.toBase58(), isSigner: false, isWritable: false },
          { pubkey: sMintPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: sVaultPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: poolPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: sMarginPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
          { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
          { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
          { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
          { pubkey: MERIDIAN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
        ],
        data: encodeMintStructuredNoteIx({
          sharesToMint: BigInt(quote.shares),
          maxTotalDebitMicro: BigInt(quote.shares) * 3n,
          lazerEdIx: 0,
          rfqEdIx: 1,
          useRfq: 1,
          receiptBump: sRecBump,
          rfqNonce,
          rfqExpiryTsS,
          rfqQuoteSpreadMicro: rfqSpreadMicro,
        }),
      },
    ];

    const mintRes = await submitSignedTx(
      baseUrl,
      buildMintIxs(rfqEdBytes, BigInt(quote.nonce), BigInt(quote.expiryTsS), BigInt(quote.quoteSpreadMicro)),
      [userKp]
    );
    expect(mintRes.status).toBe(200);
    expect(mintRes.json.conservationDriftMicro).toBe("0");

    const poolAfter = decodeOpAmmPoolState(rt.arena.readSmallIntoScratch(poolPk.toBytes(), OP_AMM_POOL_STATE_SIZE)!);
    expect(poolAfter.rfqReplayNonceEpoch).toBe(quote.nonce);

    // 3. Replay attack with exact same RFQ nonce MUST reject cleanly
    const replayRes = await submitSignedTx(
      baseUrl,
      buildMintIxs(rfqEdBytes, BigInt(quote.nonce), BigInt(quote.expiryTsS), BigInt(quote.quoteSpreadMicro)),
      [userKp]
    );
    expect(replayRes.status).toBe(400);
    expect(replayRes.json.ok).toBe(false);

    // 4. Expired RFQ quote MUST reject cleanly
    const quoter = new ReferenceMakerRfqQuoter(rt.genesis.adminKeypair.secretKey.subarray(0, 32));
    const expiredTsS = 1_000n;
    const expiredNonce = BigInt(quote.nonce) + 99n;
    const expiredMsg = encodeStructuredRfqQuoteMsg({
      programId: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
      seriesPubkey: seriesPk.toBytes(),
      makerPubkey: parsePubkeyBytes(quote.makerPubkey),
      takerPubkey: userKp.publicKey.toBytes(),
      side: 0,
      shares: BigInt(quote.shares),
      quoteSpreadMicro: BigInt(quote.quoteSpreadMicro),
      expiryTsS: expiredTsS,
      nonce: expiredNonce,
    });
    const expiredSig = signEd25519WithSeed(quoter.makerSecretKey, expiredMsg);
    const expiredEd = buildEd25519VerifyIxData(
      [quoter.makerPubkeyBytes],
      [expiredSig],
      expiredMsg,
      SELF_INSTRUCTION_INDEX
    );
    const expiredRes = await submitSignedTx(
      baseUrl,
      buildMintIxs(expiredEd, expiredNonce, expiredTsS, BigInt(quote.quoteSpreadMicro)),
      [userKp]
    );
    expect(expiredRes.status).toBe(400);
    expect(expiredRes.json.ok).toBe(false);
    expect(rt.arena.verifyConservation().driftMicroUsdc).toBe(0n);
  });

  test("executes full Fair-Genesis lifecycle (0x88 -> 0x89 -> 0x8B -> 0x8D -> 0x8F + 0x90) via POST /api/tx with 0 drift", async () => {
    const rt = runtime!;
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;
    const adminKp = rt.genesis.adminKeypair;
    const bidderKp = rt.genesis.demoTraderKeypair;
    const [bidderUsdcAta] = deriveUserTokenPda(bidderKp.publicKey, rt.genesis.usdcMint);
    const adminUsdcAta = rt.genesis.adminUsdcAccount;

    const auctionId = 99n;
    const launchMintKp = detKp("STAGE3_E2E_LAUNCH_MINT_99");
    const launchMintPk = launchMintKp.publicKey;
    const [adminLaunchAta] = deriveUserTokenPda(adminKp.publicKey, launchMintPk);
    const [bidderLaunchAta] = deriveUserTokenPda(bidderKp.publicKey, launchMintPk);
    rt.arena.upsertAccount(
      launchMintPk.toBytes(),
      SPL_TOKEN_PROGRAM_ID.toBytes(),
      1_000_000n,
      false,
      false,
      makeMintAccountBytes(adminKp.publicKey.toBytes(), 10_000_000_000n, 6)
    );
    rt.arena.upsertSplToken(adminLaunchAta.toBytes(), launchMintPk.toBytes(), adminKp.publicKey.toBytes(), 10_000_000_000n, true);

    const [auctPk, auctBump] = deriveFairGenesisPda(auctionId);
    const [auctAuthPk, auctAuthBump] = deriveAuctionAuthPda(auctionId);
    const [auctUsdcPk] = deriveGenesisUsdcVaultPda(auctionId);
    const [auctTokPk] = deriveGenesisTokenVaultPda(auctionId);

    // 1. 0x88 InitFairGenesisAuction
    const ix88 = new Uint8Array(105);
    const dv88 = new DataView(ix88.buffer);
    ix88[0] = 0x88;
    dv88.setBigUint64(1, auctionId, true);
    ix88[9] = 0;
    ix88[10] = auctBump;
    ix88[11] = auctAuthBump;
    dv88.setBigUint64(17, 1_000_000_000n, true);
    dv88.setBigUint64(25, 1_000_000n, true); // $1.00 floor
    dv88.setBigUint64(33, 100_000_000n, true); // $100 quorum
    dv88.setBigUint64(41, 20_000_000_000n, true);
    dv88.setBigUint64(49, 2n, true); // min_slot_delay
    dv88.setBigUint64(57, 50n, true); // vest_slots
    dv88.setBigUint64(65, 25_000_000n, true); // $25 TEE bond
    ix88.set(launchMintPk.toBytes(), 73);

    const initRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: auctPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: auctAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: auctUsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: auctTokPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: adminLaunchAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: adminUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: launchMintPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: rt.genesis.usdcMint.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
          ],
          data: ix88,
        },
      ],
      [adminKp]
    );
    if (initRes.status !== 200) {
      throw new Error(`0x88 InitFairGenesis failed: ${JSON.stringify(initRes.json)}`);
    }
    expect(initRes.status).toBe(200);
    expect(initRes.json.conservationDriftMicro).toBe("0");

    // 2. 0x89 CommitGenesisBid
    const bidSeq = 0;
    const maxPx = 2_000_000n;
    const escrowAmt = 500_000_000n;
    const salt = new Uint8Array(createHash("sha256").update("STAGE3_E2E_SALT_99").digest());
    const metaBuf = new Uint8Array(20);
    const mdv = new DataView(metaBuf.buffer);
    mdv.setUint32(0, bidSeq, true);
    mdv.setBigUint64(4, maxPx, true);
    mdv.setBigUint64(12, escrowAmt, true);
    const commitHash = new Uint8Array(
      createHash("sha256")
        .update(Buffer.from("MERIDIAN_GENESIS_BID_V1\0", "ascii"))
        .update(auctPk.toBytes())
        .update(bidderKp.publicKey.toBytes())
        .update(metaBuf)
        .update(salt)
        .digest()
    );
    const [bidPk, bidBump] = deriveGenesisBidPda(auctPk, bidderKp.publicKey, bidSeq);
    const ix89 = new Uint8Array(49);
    const dv89 = new DataView(ix89.buffer);
    ix89[0] = 0x89;
    dv89.setUint32(1, bidSeq, true);
    ix89[5] = bidBump;
    dv89.setBigUint64(9, escrowAmt, true);
    ix89.set(commitHash, 17);

    const commitRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: bidderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: bidderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: auctPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: bidPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: auctUsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: ix89,
        },
      ],
      [bidderKp]
    );
    expect(commitRes.status).toBe(200);
    expect(commitRes.json.conservationDriftMicro).toBe("0");

    // 3. 0x8B FinalizeP1VrfClose (3-of-5 TEE VRF, exact 176 B VRF payload)
    const preAuctRes = await fetch(`${baseUrl}/api/genesis/auctions/99`);
    expect(preAuctRes.status).toBe(200);
    const preAuct = ((await preAuctRes.json()) as { auction: { wMinSlot: string } }).auction;
    const vrfCloseSlot = BigInt(preAuct.wMinSlot) + 4n;
    const nowOracleTs = decodeGlobalConfig(rt.arena.readAccount(rt.genesis.globalConfigBytes)!).lastOracleSyncTsS;
    rt.arena.setClock(vrfCloseSlot + 1n, nowOracleTs);
    const auctRaw = rt.arena.readAccount(auctPk.toBytes())!;
    const sumRoot = new Uint8Array(createHash("sha256").update("STAGE3_E2E_ROOT_99").digest());
    const histBytes = new Uint8Array(128 * 8);
    new DataView(histBytes.buffer).setBigUint64(4 * 8, escrowAmt, true);
    const histogramHash = new Uint8Array(createHash("sha256").update(histBytes).digest());
    const commitChainHash = auctRaw.subarray(0x0b0, 0x0d0);
    const vrfMsg = encodeGenesisVrfPayload({
      auctionPda: auctPk.toBytes(),
      vrfCloseSlot,
      sumTreeRoot: sumRoot,
      histogramHash,
      commitChainHash,
      rootBidCount: 1n,
      rootTotalEscrowMicro: escrowAmt,
      belowFloorEscrowMicro: 0n,
    });
    const vrfSigners = rt.genesis.teeEnclaveKeypairs.slice(0, 3);
    const vrfEd = buildEd25519VerifyIxData(
      vrfSigners.map((k) => k.publicKey.toBytes()),
      vrfSigners.map((k) => signEd25519WithSeed(k.secretKey.subarray(0, 32), vrfMsg)),
      vrfMsg,
      SELF_INSTRUCTION_INDEX
    );
    const ix8b = new Uint8Array(65 + 16);
    const dv8b = new DataView(ix8b.buffer);
    ix8b[0] = 0x8b;
    ix8b.set(sumRoot, 1);
    dv8b.setBigUint64(33, escrowAmt, true);
    dv8b.setBigUint64(41, vrfCloseSlot, true);
    dv8b.setUint32(49, 1, true);
    ix8b[53] = 0;
    ix8b[54] = 1;
    ix8b[65] = 4;
    dv8b.setBigUint64(65 + 8, escrowAmt, true);

    const vrfRes = await submitSignedTx(
      baseUrl,
      [
        { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: vrfEd },
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: auctPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: ix8b,
        },
      ],
      [adminKp]
    );
    expect(vrfRes.status).toBe(200);
    expect(vrfRes.json.conservationDriftMicro).toBe("0");

    // 4. 0x8D Reveal & Clear P1 -> P2_CCA (`finalize_epoch = 1`) then P2 -> SETTLED (`finalize_epoch = 2`)
    const ix8dP1 = new Uint8Array(9 + 48);
    const dv8dP1 = new DataView(ix8dP1.buffer);
    ix8dP1[0] = 0x8d;
    dv8dP1.setUint16(1, 1, true);
    ix8dP1[3] = 1;
    dv8dP1.setUint32(9, bidSeq, true);
    dv8dP1.setBigUint64(9 + 8, maxPx, true);
    ix8dP1.set(salt, 9 + 16);

    const p1ClearRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: auctPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: auctAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: auctUsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: bidPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: bidderUsdcAta.toBase58(), isSigner: false, isWritable: true },
          ],
          data: ix8dP1,
        },
      ],
      [adminKp]
    );
    expect(p1ClearRes.status).toBe(200);
    expect(p1ClearRes.json.conservationDriftMicro).toBe("0");

    const afterP1Auct = (await (await fetch(`${baseUrl}/api/genesis/auctions/99`)).json()) as {
      auction: { phase: number; p1ClearedLots: string };
      receipts: Array<{ allocatedLots: string }>;
    };
    expect(BigInt(afterP1Auct.receipts[0]?.allocatedLots ?? "0")).toBeGreaterThan(0n);

    const ix8dSettle = new Uint8Array(9);
    ix8dSettle[0] = 0x8d;
    ix8dSettle[3] = 2;
    const settleRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: auctPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: auctAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: auctUsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: ix8dSettle,
        },
      ],
      [adminKp]
    );
    expect(settleRes.status).toBe(200);
    expect(settleRes.json.conservationDriftMicro).toBe("0");

    // 5. 0x8F ClaimVestedGenesisTokens (auto-provisions bidderLaunchAta!) + 0x90 ClaimTeeBond
    const ix8f = new Uint8Array(5);
    ix8f[0] = 0x8f;
    new DataView(ix8f.buffer).setUint32(1, bidSeq, true);
    const claimTokRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: bidderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: bidderLaunchAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: auctPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: auctAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: bidPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: auctTokPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: ix8f,
        },
      ],
      [bidderKp]
    );
    expect(claimTokRes.status).toBe(200);
    expect(claimTokRes.json.conservationDriftMicro).toBe("0");

    const claimBondRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: adminUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: auctPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: auctAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: auctUsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: Uint8Array.of(0x90),
        },
      ],
      [adminKp]
    );
    expect(claimBondRes.status).toBe(200);
    expect(claimBondRes.json.conservationDriftMicro).toBe("0");

    const finalAuctRes = await fetch(`${baseUrl}/api/genesis/auctions/99`);
    expect(finalAuctRes.status).toBe(200);
    const finalAuct = (await finalAuctRes.json()) as {
      auction: { phase: number; auctionId: string; p1ClearedLots: string };
      receipts: Array<{ allocatedLots: string; status: number }>;
    };
    expect(finalAuct.auction.phase).toBe(4); // SETTLED
    expect(BigInt(finalAuct.auction.p1ClearedLots)).toBeGreaterThan(0n);
    const bidderTokRaw = rt.arena.readAccount(bidderLaunchAta.toBytes())!;
    const claimedTokens = new DataView(bidderTokRaw.buffer, bidderTokRaw.byteOffset).getBigUint64(64, true);
    expect(claimedTokens).toBeGreaterThan(0n);
  });

  test("GET /api/lazer/attestation, POST /api/stage3/action (0x83), and maxPriceMicro in /api/genesis/auctions work with zero drift", async () => {
    const richRt = startIndexerServer({ port: 0, richDemo: true });
    try {
      const baseUrl = `http://127.0.0.1:${richRt.server.port}`;

      const genRes = await fetch(`${baseUrl}/api/genesis/auctions`);
      expect(genRes.status).toBe(200);
      const genJson = (await genRes.json()) as {
        receipts: Array<{ maxPriceMicro?: string; currentPriceMicro?: string }>;
      };
      expect(genJson.receipts.length).toBeGreaterThan(0);
      expect(genJson.receipts[0]!.maxPriceMicro).toBeDefined();
      expect(BigInt(genJson.receipts[0]!.maxPriceMicro!)).toBeGreaterThan(0n);

      const lazRes = await fetch(`${baseUrl}/api/lazer/attestation?feedId=6`);
      expect(lazRes.status).toBe(200);
      const lazJson = (await lazRes.json()) as {
        feedId: number;
        ed25519VerifyIx: { programId: string; dataBase64: string };
      };
      expect(lazJson.feedId).toBe(6);
      expect(lazJson.ed25519VerifyIx.programId).toBe(ED25519_PROGRAM_ID.toBase58());

      const preSerRes = await fetch(`${baseUrl}/api/structured/series`);
      const preSerJson = (await preSerRes.json()) as {
        series: Array<{ seriesId: string; negFundingStreak8h: number; status: number }>;
      };
      expect(preSerJson.series.find((s) => s.seriesId === "1")!.negFundingStreak8h).toBe(0);

      // `[Adv P2-2]` Rejected HTTP 400 /api/stage3/action MUST atomically roll back SysvarClock, slot, and GlobalConfig.lastOracleSyncTsS
      const readClockBytes = () => {
        const raw = richRt.arena.readAccount(SYSVAR_CLOCK_PUBKEY.toBytes());
        return raw ? new Uint8Array(raw) : null;
      };
      const readLastOracleSyncTsS = () =>
        decodeGlobalConfig(richRt.arena.readAccount(richRt.genesis.globalConfigBytes)!).lastOracleSyncTsS;

      const preRejectSlot = richRt.arena.slot();
      const preRejectClock = readClockBytes();
      const preRejectOracleTsS = readLastOracleSyncTsS();
      const badActiveRes = await fetch(`${baseUrl}/api/stage3/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "observeAutocallOrBreaker", seriesId: 1, action: 2 }),
      });
      expect(badActiveRes.status).toBe(400);
      expect(richRt.arena.slot()).toBe(preRejectSlot);
      expect(readLastOracleSyncTsS()).toBe(preRejectOracleTsS);
      expect(readClockBytes()).toEqual(preRejectClock);

      const crankRes = await fetch(`${baseUrl}/api/stage3/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "observeAutocallOrBreaker", seriesId: 1, fundingAprBps: -5500 }),
      });
      expect(crankRes.status).toBe(200);
      const crankJson = (await crankRes.json()) as {
        ok: boolean;
        conservationDriftMicro: string;
        signature: string;
      };
      expect(crankJson.ok).toBe(true);
      expect(crankJson.conservationDriftMicro).toBe("0");
      expect(crankJson.signature.length).toBeGreaterThan(20);

      const postSerRes = await fetch(`${baseUrl}/api/structured/series`);
      const postSerJson = (await postSerRes.json()) as {
        series: Array<{ seriesId: string; negFundingStreak8h: number; status: number }>;
      };
      expect(postSerJson.series.find((s) => s.seriesId === "1")!.negFundingStreak8h).toBe(1);

      // Rejected HTTP 400 after SysvarClock is populated MUST preserve exact prior SysvarClock & lastOracleSyncTsS
      const midSlot = richRt.arena.slot();
      const midClock = readClockBytes();
      const midOracleTsS = readLastOracleSyncTsS();
      expect(midClock).not.toBeNull();
      const badPopulatedRes = await fetch(`${baseUrl}/api/stage3/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "observeAutocallOrBreaker", seriesId: 1, action: 2 }),
      });
      expect(badPopulatedRes.status).toBe(400);
      expect(richRt.arena.slot()).toBe(midSlot);
      expect(readLastOracleSyncTsS()).toBe(midOracleTsS);
      expect(readClockBytes()).toEqual(midClock);

      // 2nd negative funding observation trips breaker (status !== 1); 3rd call MUST reject HTTP 400 before warping clock or 0x02
      const tripRes = await fetch(`${baseUrl}/api/stage3/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "observeAutocallOrBreaker", seriesId: 1, fundingAprBps: -5500 }),
      });
      expect(tripRes.status).toBe(200);
      const unwoundSlot = richRt.arena.slot();
      const unwoundClock = readClockBytes();
      const unwoundOracleTsS = readLastOracleSyncTsS();
      const nonActiveRes = await fetch(`${baseUrl}/api/stage3/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "observeAutocallOrBreaker", seriesId: 1, fundingAprBps: -5500 }),
      });
      expect(nonActiveRes.status).toBe(400);
      const nonActiveJson = (await nonActiveRes.json()) as { ok: boolean; errorCode?: number };
      expect(nonActiveJson.ok).toBe(false);
      expect(nonActiveJson.errorCode).toBe(7008); // StructuredError::SeriesNotActive
      expect(richRt.arena.slot()).toBe(unwoundSlot);
      expect(readLastOracleSyncTsS()).toBe(unwoundOracleTsS);
      expect(readClockBytes()).toEqual(unwoundClock);
    } finally {
      richRt.stop();
    }
  });
});
