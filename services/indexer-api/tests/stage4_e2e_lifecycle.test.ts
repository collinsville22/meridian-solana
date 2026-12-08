import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { startIndexerServer, computeGatewayTxDigest, type IndexerRuntime } from "../src/server";
import { Keypair, PublicKey } from "../src/solana_lite";
import {
  ED25519_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID_BYTES,
  MERIDIAN_STRUCTURED_PROGRAM_ID,
  MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
  PYTH_LAZER_STORAGE_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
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
import { buildEd25519IxData, buildLazerMessage, signEd25519WithSeed } from "../src/genesis";
import {
  COLLATERAL_EXT_SIZE,
  FAIR_GENESIS_AUCTION_SIZE,
  NOTE_RECEIPT_ACCOUNT_SIZE,
  STRUCTURED_NOTE_SERIES_SIZE,
  TRANCHE_VAULT_SIZE,
  WITHDRAW_TICKET_SIZE,
  decodeCollateralExt,
  decodeFairGenesisAuction,
  decodeGlobalConfig,
  decodeMarginAccount,
  decodeNoteReceiptAccount,
  decodeStructuredNoteSeries,
  decodeTrancheVaultState,
  decodeWithdrawNoticeTicket,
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
let nonceSeq = 1;

afterAll(() => {
  runtime?.stop();
  runtime = null;
});

function detKp(tag: string): Keypair {
  return Keypair.fromSeed(new Uint8Array(createHash("sha256").update(tag).digest()));
}

function makeMintBytes(mintAuth: Uint8Array, supply: bigint, decimals = 6): Uint8Array {
  const out = new Uint8Array(82);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 1, true);
  out.set(mintAuth, 4);
  dv.setBigUint64(36, supply, true);
  out[44] = decimals;
  out[45] = 1;
  return out;
}

function readSplAmount(raw: Uint8Array | null | undefined): bigint {
  if (!raw || raw.byteLength < 72) return 0n;
  return new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(64, true);
}

interface TxIxSpec {
  programId: string;
  accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
  data: Uint8Array;
}

async function submitSignedTx(
  baseUrl: string,
  ixs: TxIxSpec[],
  signers: Keypair[]
): Promise<{ status: number; json: Record<string, unknown> }> {
  const nonce = `stage4-e2e-${Date.now()}-${nonceSeq++}`;
  const reqIxs = ixs.map((ix) => ({
    programId: ix.programId,
    accounts: ix.accounts,
    dataBase64: Buffer.from(ix.data).toString("base64"),
  }));
  const digest = computeGatewayTxDigest(reqIxs, { nonce });
  const signatures = signers.map((kp) => ({
    pubkey: kp.publicKey.toBase58(),
    signatureHex: Buffer.from(signEd25519WithSeed(kp.secretKey.subarray(0, 32), digest)).toString("hex"),
  }));
  const res = await fetch(`${baseUrl}/api/tx`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ instructions: reqIxs, nonce, signatures }),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

function assertZeroDrift(rt: IndexerRuntime, json?: Record<string, unknown>): void {
  if (json && json.conservationDriftMicro !== undefined) {
    expect(json.conservationDriftMicro).toBe("0");
  }
  expect(rt.arena.verifyConservation().driftMicroUsdc).toBe(0n);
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

function encodeObserveIx(action: 0 | 1, lazerEdIx: number, fundingAprBps: bigint): Uint8Array {
  const out = new Uint8Array(17);
  const dv = new DataView(out.buffer);
  out[0] = 0x83;
  out[1] = lazerEdIx & 0xff;
  out[2] = action;
  dv.setBigInt64(9, fundingAprBps, true);
  return out;
}

function encodeExitNoticeIx(shares: bigint): Uint8Array {
  const out = new Uint8Array(9);
  out[0] = 0x84;
  new DataView(out.buffer).setBigUint64(1, shares, true);
  return out;
}

function encodeRedeemNoteIx(shares: bigint, instantExit: boolean, lazerEdIx = 0xff): Uint8Array {
  const out = new Uint8Array(17);
  const dv = new DataView(out.buffer);
  out[0] = 0x85;
  dv.setBigUint64(1, shares, true);
  out[9] = instantExit ? 1 : 0;
  out[10] = lazerEdIx & 0xff;
  return out;
}

async function advanceClockAndLazerSync(
  rt: IndexerRuntime,
  baseUrl: string,
  targetTsS: bigint,
  solMicro = 185_000_000n
): Promise<bigint> {
  const curSlot = BigInt(rt.arena.slot());
  const rawGlobal = rt.arena.readAccount(rt.genesis.globalConfigBytes);
  const gCfg = rawGlobal ? decodeGlobalConfig(rawGlobal) : null;
  const minTs = gCfg ? gCfg.lastOracleSyncTsS + 1n : targetTsS;
  const syncTsS = targetTsS > minTs ? targetTsS : minTs;

  rt.arena.setClock(curSlot + 4n, syncTsS);
  const lazerMsg = buildLazerMessage(syncTsS * 1_000_000n, [
    { feedId: 6, priceMicroUsdc: solMicro, confBps: 8 },
    { feedId: 1, priceMicroUsdc: 95_000_000_000n, confBps: 8 },
    { feedId: 2, priceMicroUsdc: 3_500_000_000n, confBps: 8 },
    { feedId: 99, priceMicroUsdc: 640_000n, confBps: 5 },
  ]);
  const lazerSig = signEd25519WithSeed(rt.genesis.lazerSignerKeypair.secretKey.subarray(0, 32), lazerMsg);
  const lazerEd = buildEd25519IxData(
    [rt.genesis.lazerSignerKeypair.publicKey.toBytes()],
    [lazerSig],
    lazerMsg,
    SELF_INSTRUCTION_INDEX
  );
  const m1 = rt.genesis.markets.get(1)!;
  const res = await submitSignedTx(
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
  if (res.status !== 200) {
    throw new Error(`0x02 LazerSync failed: ${JSON.stringify(res.json)}`);
  }
  assertZeroDrift(rt, res.json);
  return syncTsS;
}

describe("Stage 4 Integrated Dynamic E2E Lifecycle Verification", () => {
  test("executes full Clearinghouse, CollateralExt, Structured Notes (all 3 templates), Safety Vaults, Fair-Genesis, SDK, UI Client & SSR lifecycle with 0 drift", async () => {
    runtime = startIndexerServer({ port: 0, richDemo: true });
    const rt = runtime;
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;
    const adminKp = rt.genesis.adminKeypair;
    const traderKp = rt.genesis.demoTraderKeypair;
    const [traderUsdcAta] = deriveUserTokenPda(traderKp.publicKey, rt.genesis.usdcMint);
    const adminUsdcAta = rt.genesis.adminUsdcAccount;

    const sdkRoot = join(import.meta.dir, "../../../packages/sdk/src");
    type SdkPkLike = { toBase58(): string };
    type SdkIxLike = {
      programId: SdkPkLike;
      keys: ReadonlyArray<{ pubkey: SdkPkLike; isSigner: boolean; isWritable: boolean }>;
      data: Uint8Array;
    };
    const { PublicKey: SdkPublicKey } = (await import(
      Bun.resolveSync("@solana/web3.js", sdkRoot)
    )) as { PublicKey: new (val: string | Uint8Array) => SdkPkLike };
    const { MeridianClient } = (await import(join(sdkRoot, "client.ts"))) as {
      MeridianClient: new (cfg: { mode: "gateway"; gatewayUrl: string }) => {
        resolveCollateralExtAccounts: (margin: SdkPkLike) => Promise<SdkPkLike[]>;
        resolveActiveExtraMarkets: (margins: readonly SdkPkLike[]) => Promise<SdkPkLike[]>;
      };
    };
    const { buildDepositOrWithdrawMarginInstruction } = (await import(
      join(sdkRoot, "instructions.ts")
    )) as {
      buildDepositOrWithdrawMarginInstruction: (
        accounts: {
          owner: SdkPkLike;
          globalConfig: SdkPkLike;
          marginAccount: SdkPkLike;
          userTokenAccount?: SdkPkLike;
          vaultTokenAccount?: SdkPkLike;
          extraMarkets?: readonly SdkPkLike[];
          collateralExtAccounts?: readonly SdkPkLike[];
        },
        args: { isDeposit: 0 | 1; assetId: 0 | 1 | 2; amount: bigint; subaccountId?: number }
      ) => SdkIxLike;
    };

    const sdkClient = new MeridianClient({ mode: "gateway", gatewayUrl: baseUrl });
    const traderSdkPk = new SdkPublicKey(traderKp.publicKey.toBase58());
    const marginSdkPk = new SdkPublicKey(rt.genesis.demoMarginPubkey.toBase58());
    const globalSdkPk = new SdkPublicKey(rt.genesis.globalConfigPubkey.toBase58());
    const traderUsdcSdkPk = new SdkPublicKey(traderUsdcAta.toBase58());
    const insVaultSdkPk = new SdkPublicKey(rt.genesis.insuranceVault.toBase58());

    // =========================================================================
    // PHASE 1: CollateralExt (0x4B) + SDK resolveCollateralExtAccounts + 0x42 Guard + Unpledge
    // =========================================================================
    const initialResolved = await sdkClient.resolveCollateralExtAccounts(marginSdkPk);
    expect(initialResolved).toEqual([]);

    const [tv3Pk, tv3Bump] = deriveTrancheVaultPda(3);
    const [tv3UsdcPk] = deriveTrancheUsdcVaultPda(3);
    const [tv3MintPk] = deriveTrancheReceiptMintPda(3);
    const [tv3EscPk] = deriveTrancheQueueEscrowPda(3);
    const [traderTv3Ata] = deriveUserTokenPda(traderKp.publicKey, tv3MintPk);

    // Deposit 1,000 USDC into mUSD-Senior to ensure ample receipt tokens
    const dep3Res = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: tv3Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3UsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3MintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: traderTv3Ata.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeTrancheManage(0, 3, tv3Bump, 1_000_000_000n, 0n, 1n),
        },
      ],
      [traderKp]
    );
    expect(dep3Res.status).toBe(200);
    assertZeroDrift(rt, dep3Res.json);

    // Pledge 500 mUSD-Senior shares via 0x4B subOp=0
    const [cePk, ceBump] = deriveCollateralExtPda(rt.genesis.demoMarginPubkey);
    const [cvPk, cvBump] = deriveCollateralVaultPda(tv3MintPk);
    const pledgeRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: cePk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3MintPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: tv3Pk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: traderTv3Ata.toBase58(), isSigner: false, isWritable: true },
            { pubkey: cvPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeCollateralExtIx(0, 1, ceBump, cvBump, 500, 500_000_000n),
        },
      ],
      [traderKp]
    );
    expect(pledgeRes.status).toBe(200);
    assertZeroDrift(rt, pledgeRes.json);

    const ceDec = decodeCollateralExt(rt.arena.readSmallIntoScratch(cePk.toBytes(), COLLATERAL_EXT_SIZE)!);
    expect(BigInt(ceDec.pledgedAmount)).toBe(500_000_000n);
    const mgnPledged = decodeMarginAccount(rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes())!);
    expect((mgnPledged.lastHealthSlot & (1n << 63n)) !== 0n).toBe(true);

    // SDK resolveCollateralExtAccounts must return [CollateralExt, TrancheVaultState]
    const resolvedExt = await sdkClient.resolveCollateralExtAccounts(marginSdkPk);
    expect(resolvedExt.length).toBe(2);
    expect(resolvedExt[0]!.toBase58()).toBe(cePk.toBase58());
    expect(resolvedExt[1]!.toBase58()).toBe(tv3Pk.toBase58());

    // 0x42 Margin withdrawal WITHOUT CollateralExt accounts MUST fail with 6041
    const extraMarketsSdk = await sdkClient.resolveActiveExtraMarkets([marginSdkPk]);
    const wdBlockedIx = buildDepositOrWithdrawMarginInstruction(
      {
        owner: traderSdkPk,
        globalConfig: globalSdkPk,
        marginAccount: marginSdkPk,
        userTokenAccount: traderUsdcSdkPk,
        vaultTokenAccount: insVaultSdkPk,
        extraMarkets: extraMarketsSdk,
      },
      { isDeposit: 0, assetId: 0, amount: 10_000_000n, subaccountId: 0 }
    );
    const wdBlockedRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: wdBlockedIx.programId.toBase58(),
          accounts: wdBlockedIx.keys.map((k) => ({
            pubkey: k.pubkey.toBase58(),
            isSigner: k.isSigner,
            isWritable: k.isWritable,
          })),
          data: new Uint8Array(wdBlockedIx.data),
        },
      ],
      [traderKp]
    );
    expect(wdBlockedRes.status).toBe(400);
    expect(wdBlockedRes.json.errorCode).toBe(6041);

    // 0x42 Margin withdrawal WITH SDK-resolved CollateralExt accounts MUST succeed
    const wdAllowedIx = buildDepositOrWithdrawMarginInstruction(
      {
        owner: traderSdkPk,
        globalConfig: globalSdkPk,
        marginAccount: marginSdkPk,
        userTokenAccount: traderUsdcSdkPk,
        vaultTokenAccount: insVaultSdkPk,
        extraMarkets: extraMarketsSdk,
        collateralExtAccounts: resolvedExt,
      },
      { isDeposit: 0, assetId: 0, amount: 10_000_000n, subaccountId: 0 }
    );
    const wdAllowedRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: wdAllowedIx.programId.toBase58(),
          accounts: wdAllowedIx.keys.map((k) => ({
            pubkey: k.pubkey.toBase58(),
            isSigner: k.isSigner,
            isWritable: k.isWritable,
          })),
          data: new Uint8Array(wdAllowedIx.data),
        },
      ],
      [traderKp]
    );
    expect(wdAllowedRes.status).toBe(200);
    assertZeroDrift(rt, wdAllowedRes.json);

    // Unpledge (0x4B subOp=1) -> bit-63 cleared -> SDK returns []
    const unpledgeRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: cePk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3MintPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: tv3Pk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: traderTv3Ata.toBase58(), isSigner: false, isWritable: true },
            { pubkey: cvPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            ...extraMarketsSdk.map((m) => ({ pubkey: m.toBase58(), isSigner: false, isWritable: false })),
          ],
          data: encodeCollateralExtIx(1, 1, ceBump, cvBump, 500, 500_000_000n),
        },
      ],
      [traderKp]
    );
    expect(unpledgeRes.status).toBe(200);
    assertZeroDrift(rt, unpledgeRes.json);
    const mgnUnpledged = decodeMarginAccount(rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes())!);
    expect((mgnUnpledged.lastHealthSlot & (1n << 63n)) === 0n).toBe(true);
    expect(await sdkClient.resolveCollateralExtAccounts(marginSdkPk)).toEqual([]);

    // =========================================================================
    // PHASE 2: Structured Notes (`mBASIS-SOL`, `SOL Autocallable`, `SOL Covered Call`)
    // =========================================================================
    const [poolPk] = deriveOpAmmPoolPda(0);
    let currentClockTsS = await advanceClockAndLazerSync(
      rt,
      baseUrl,
      BigInt(Math.floor(Date.now() / 1000)) + 120n
    );

    const makeSeriesAddrs = (seriesId: bigint) => {
      const [seriesPk] = deriveStructuredSeriesPda(seriesId);
      const [sAuthPk] = deriveSeriesAuthPda(seriesId);
      const [sMintPk] = deriveSeriesReceiptMintPda(seriesId);
      const [sVaultPk] = deriveSeriesUsdcVaultPda(seriesId);
      const [sMarginPk] = deriveSeriesMarginPda(seriesId);
      const [sRecPk, sRecBump] = deriveNoteReceiptPda(seriesPk, traderKp.publicKey);
      const [traderRecAta] = deriveUserTokenPda(traderKp.publicKey, sMintPk);
      return { seriesPk, sAuthPk, sMintPk, sVaultPk, sMarginPk, sRecPk, sRecBump, traderRecAta };
    };

    const makeLazerIx = (tsS: bigint, solMicro = 185_000_000n): Uint8Array => {
      const msg = buildLazerMessage(tsS * 1_000_000n, [
        { feedId: 6, priceMicroUsdc: solMicro, confBps: 8 },
      ]);
      const sig = signEd25519WithSeed(rt.genesis.lazerSignerKeypair.secretKey.subarray(0, 32), msg);
      return buildEd25519IxData([rt.genesis.lazerSignerKeypair.publicKey.toBytes()], [sig], msg, SELF_INSTRUCTION_INDEX);
    };

    // --- Series 1: mBASIS-SOL (MAKER_RFQ 0xFFFF -> 0x82 Mint -> 0x84 Exit -> 0x83 Positive & Breaker Trip -> 0x85 Redeem) ---
    const s1 = makeSeriesAddrs(1n);
    const rfqRes1 = await fetch(`${baseUrl}/api/rfq/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seriesId: 1, side: 0, shares: "200000000", takerPubkey: traderKp.publicKey.toBase58() }),
    });
    expect(rfqRes1.status).toBe(200);
    const quote1 = (await rfqRes1.json()) as RfqQuoteResponseDto;
    expect(quote1.winningSource).toBe("MAKER_RFQ");

    const s1MintRes = await submitSignedTx(
      baseUrl,
      [
        { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: makeLazerIx(currentClockTsS) },
        {
          programId: ED25519_PROGRAM_ID.toBase58(),
          accounts: [],
          data: new Uint8Array(Buffer.from(quote1.ed25519VerifyIx.dataBase64, "base64")),
        },
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.traderRecAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.sRecPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.seriesPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.sAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: s1.sMintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.sVaultPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: poolPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.sMarginPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
            { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: MERIDIAN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeMintStructuredNoteIx({
            sharesToMint: BigInt(quote1.shares),
            maxTotalDebitMicro: BigInt(quote1.shares) * 3n,
            lazerEdIx: 0,
            rfqEdIx: 1,
            useRfq: 1,
            receiptBump: s1.sRecBump,
            rfqNonce: BigInt(quote1.nonce),
            rfqExpiryTsS: BigInt(quote1.expiryTsS),
            rfqQuoteSpreadMicro: BigInt(quote1.quoteSpreadMicro),
          }),
        },
      ],
      [traderKp]
    );
    expect(s1MintRes.status).toBe(200);
    assertZeroDrift(rt, s1MintRes.json);

    // 0x84 Exit notice on Series 1 (partial 50_000_000 shares)
    const s1ExitRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: s1.seriesPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: s1.sRecPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.traderRecAta.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeExitNoticeIx(50_000_000n),
        },
      ],
      [traderKp]
    );
    expect(s1ExitRes.status).toBe(200);
    assertZeroDrift(rt, s1ExitRes.json);

    // 0x83 Observe positive APR (+1140 bps) with full unwind/carry accounts `[seriesMargin, seriesVault, insVault, clearing, token, adminUsdcAta]`
    currentClockTsS = await advanceClockAndLazerSync(rt, baseUrl, currentClockTsS + 28_805n);
    const s1PosObsRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: s1.seriesPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.sAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: s1.sMarginPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.sVaultPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
            { pubkey: MERIDIAN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: adminUsdcAta.toBase58(), isSigner: false, isWritable: true },
          ],
          data: encodeObserveIx(1, 0xff, 1_140n),
        },
      ],
      [adminKp]
    );
    expect(s1PosObsRes.status).toBe(200);
    assertZeroDrift(rt, s1PosObsRes.json);

    // Two consecutive negative-APR (-5500 bps) checks -> trips 16h circuit breaker
    for (let step = 0; step < 2; step += 1) {
      currentClockTsS = await advanceClockAndLazerSync(rt, baseUrl, currentClockTsS + 28_805n);
      const negRes = await submitSignedTx(
        baseUrl,
        [
          {
            programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
            accounts: [
              { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: false },
              { pubkey: s1.seriesPk.toBase58(), isSigner: false, isWritable: true },
              { pubkey: s1.sAuthPk.toBase58(), isSigner: false, isWritable: false },
              { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
              { pubkey: s1.sMarginPk.toBase58(), isSigner: false, isWritable: true },
              { pubkey: s1.sVaultPk.toBase58(), isSigner: false, isWritable: true },
              { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
              { pubkey: MERIDIAN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
              { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            ],
            data: encodeObserveIx(1, 0xff, -5_500n),
          },
        ],
        [adminKp]
      );
      expect(negRes.status).toBe(200);
      assertZeroDrift(rt, negRes.json);
    }
    const s1AfterBreak = decodeStructuredNoteSeries(
      rt.arena.readSmallIntoScratch(s1.seriesPk.toBytes(), STRUCTURED_NOTE_SERIES_SIZE)!,
      s1.seriesPk.toBase58()
    );
    expect(s1AfterBreak.circuitBreakerTripped).toBe(true);
    expect(s1AfterBreak.status).toBe(5); // BREAKER_UNWOUND

    // 0x85 Redeem on unwound mBASIS-SOL
    const s1RedeemRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.traderRecAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.sRecPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.seriesPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.sAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: s1.sMintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.sVaultPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s1.sMarginPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
            { pubkey: MERIDIAN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeRedeemNoteIx(100_000_000n, false),
        },
      ],
      [traderKp]
    );
    expect(s1RedeemRes.status).toBe(200);
    assertZeroDrift(rt, s1RedeemRes.json);

    // --- Series 2: SOL Autocallable (`OP_AMM` route via wide RFQ quote -> min(MakerRFQ, OP-AMM) + 0x84 -> 0x83 Autocall -> 0x85 Redeem) ---
    const s2 = makeSeriesAddrs(2n);
    const rfqRes2 = await fetch(`${baseUrl}/api/rfq/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seriesId: 2, side: 0, shares: "100000000", takerPubkey: traderKp.publicKey.toBase58() }),
    });
    expect(rfqRes2.status).toBe(200);
    const quote2 = (await rfqRes2.json()) as RfqQuoteResponseDto;
    expect(BigInt(quote2.opAmmSpreadMicro)).toBeGreaterThan(0n);

    // Also prove OP_AMM beats an uncompetitive Maker RFQ quote cleanly on-chain (min(MakerRFQ, OP_AMM) = OP_AMM)
    const quoter = new ReferenceMakerRfqQuoter(adminKp.secretKey.subarray(0, 32));
    const wideQuote = quoter.quote(
      rt.arena,
      { seriesId: 2, side: 0, shares: "100000000", takerPubkey: traderKp.publicKey.toBase58() },
      { forcedSpreadMicro: BigInt(quote2.opAmmSpreadMicro) * 3n + 10_000n, nowMs: Number(currentClockTsS) * 1000 }
    );
    expect(wideQuote.winningSource).toBe("OP_AMM");

    const s2MintRes = await submitSignedTx(
      baseUrl,
      [
        { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: makeLazerIx(currentClockTsS) },
        {
          programId: ED25519_PROGRAM_ID.toBase58(),
          accounts: [],
          data: new Uint8Array(Buffer.from(wideQuote.ed25519VerifyIx.dataBase64, "base64")),
        },
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.traderRecAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sRecPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.seriesPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: s2.sMintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sVaultPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: poolPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sMarginPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
            { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: MERIDIAN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeMintStructuredNoteIx({
            sharesToMint: BigInt(wideQuote.shares),
            maxTotalDebitMicro: BigInt(wideQuote.shares) * 3n,
            lazerEdIx: 0,
            rfqEdIx: 1,
            useRfq: 1,
            receiptBump: s2.sRecBump,
            rfqNonce: BigInt(wideQuote.nonce),
            rfqExpiryTsS: BigInt(wideQuote.expiryTsS),
            rfqQuoteSpreadMicro: BigInt(wideQuote.quoteSpreadMicro),
          }),
        },
      ],
      [traderKp]
    );
    expect(s2MintRes.status).toBe(200);
    assertZeroDrift(rt, s2MintRes.json);
    const s2RecAfterMint = decodeNoteReceiptAccount(
      rt.arena.readSmallIntoScratch(s2.sRecPk.toBytes(), NOTE_RECEIPT_ACCOUNT_SIZE)!
    );
    expect(s2RecAfterMint.execSource).toBe(0); // EXEC_SOURCE_OP_AMM

    // 0x85 Instant Early Exit on active Fixed-Tenor Series 2 (`instantExit = true`, requires fresh Pyth Lazer MTM cap)
    const s2EarlyExitRes = await submitSignedTx(
      baseUrl,
      [
        { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: makeLazerIx(currentClockTsS) },
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.traderRecAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sRecPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.seriesPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: s2.sMintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sVaultPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sMarginPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
            { pubkey: MERIDIAN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeRedeemNoteIx(50_000_000n, true, 0),
        },
      ],
      [traderKp]
    );
    expect(s2EarlyExitRes.status).toBe(200);
    assertZeroDrift(rt, s2EarlyExitRes.json);

    // --- Series 3: SOL Covered Call (`POST /api/rfq/quote` -> OP-AMM 0x82 Mint -> 0x84 Exit Notice) while clock is still before s3.expiryTsS ([P0-4]) ---
    const s3 = makeSeriesAddrs(3n);
    const rfqRes3 = await fetch(`${baseUrl}/api/rfq/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seriesId: 3, side: 0, shares: "100000000", takerPubkey: traderKp.publicKey.toBase58() }),
    });
    expect(rfqRes3.status).toBe(200);
    const quote3 = (await rfqRes3.json()) as RfqQuoteResponseDto;
    expect(BigInt(quote3.winningSpreadMicro)).toBeGreaterThan(0n);

    const s3MintRes = await submitSignedTx(
      baseUrl,
      [
        { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: makeLazerIx(currentClockTsS) },
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.traderRecAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.sRecPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.seriesPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.sAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: s3.sMintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.sVaultPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: poolPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.sMarginPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
            { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: MERIDIAN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeMintStructuredNoteIx({
            sharesToMint: 100_000_000n,
            maxTotalDebitMicro: 300_000_000n,
            lazerEdIx: 0,
            rfqEdIx: 0xff,
            useRfq: 0,
            receiptBump: s3.sRecBump,
            rfqNonce: 0n,
            rfqExpiryTsS: 0n,
            rfqQuoteSpreadMicro: 0n,
          }),
        },
      ],
      [traderKp]
    );
    expect(s3MintRes.status).toBe(200);
    assertZeroDrift(rt, s3MintRes.json);

    // 0x84 Exit Notice is strictly for OPEN_ENDED_VAULT (mBASIS-SOL); Fixed-Tenor Series 3 rejects cleanly (7010 InvalidTemplateConfig)
    const s3ExitRejected = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: s3.seriesPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: s3.sRecPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.traderRecAta.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeExitNoticeIx(50_000_000n),
        },
      ],
      [traderKp]
    );
    expect(s3ExitRejected.status).toBe(400);
    expect(s3ExitRejected.json.errorCode).toBe(7010);

    // Advance clock past Series 2 `nextObsTsS`, sync Lazer above strike ($185 > 105% * $150), trigger 0x83 Autocall -> 0x85 Redeem
    const s2PreObs = decodeStructuredNoteSeries(
      rt.arena.readSmallIntoScratch(s2.seriesPk.toBytes(), STRUCTURED_NOTE_SERIES_SIZE)!,
      s2.seriesPk.toBase58()
    );
    const s2AutocallSpot = BigInt(s2PreObs.strikePriceMicro) + 10_000_000n;
    currentClockTsS = await advanceClockAndLazerSync(
      rt,
      baseUrl,
      BigInt(s2PreObs.nextObsTsS) + 60n,
      s2AutocallSpot
    );
    const s2ObsRes = await submitSignedTx(
      baseUrl,
      [
        { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: makeLazerIx(currentClockTsS, s2AutocallSpot) },
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: s2.seriesPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: s2.sMarginPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sVaultPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
            { pubkey: MERIDIAN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeObserveIx(0, 0, 0n),
        },
      ],
      [adminKp]
    );
    expect(s2ObsRes.status).toBe(200);
    assertZeroDrift(rt, s2ObsRes.json);
    const s2PostObs = decodeStructuredNoteSeries(
      rt.arena.readSmallIntoScratch(s2.seriesPk.toBytes(), STRUCTURED_NOTE_SERIES_SIZE)!,
      s2.seriesPk.toBase58()
    );
    expect(s2PostObs.status).toBe(2); // AUTOCALLED_EARLY

    const s2RedeemRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.traderRecAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sRecPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.seriesPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: s2.sMintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sVaultPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s2.sMarginPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
            { pubkey: MERIDIAN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeRedeemNoteIx(100_000_000n, false),
        },
      ],
      [traderKp]
    );
    expect(s2RedeemRes.status).toBe(200);
    assertZeroDrift(rt, s2RedeemRes.json);

    // Advance clock past Series 3 `expiryTsS`, 0x83 Observe settles Covered Call -> 0x85 Redeem
    const s3PreObs = decodeStructuredNoteSeries(
      rt.arena.readSmallIntoScratch(s3.seriesPk.toBytes(), STRUCTURED_NOTE_SERIES_SIZE)!,
      s3.seriesPk.toBase58()
    );
    const s3TargetTsS =
      BigInt(s3PreObs.expiryTsS) + 60n > currentClockTsS
        ? BigInt(s3PreObs.expiryTsS) + 60n
        : currentClockTsS + 60n;
    currentClockTsS = await advanceClockAndLazerSync(rt, baseUrl, s3TargetTsS, 160_000_000n);
    const s3ObsRes = await submitSignedTx(
      baseUrl,
      [
        { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: makeLazerIx(currentClockTsS, 160_000_000n) },
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: s3.seriesPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.sAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: s3.sMarginPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.sVaultPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
            { pubkey: MERIDIAN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeObserveIx(0, 0, 0n),
        },
      ],
      [adminKp]
    );
    expect(s3ObsRes.status).toBe(200);
    assertZeroDrift(rt, s3ObsRes.json);
    const s3PostObs = decodeStructuredNoteSeries(
      rt.arena.readSmallIntoScratch(s3.seriesPk.toBytes(), STRUCTURED_NOTE_SERIES_SIZE)!,
      s3.seriesPk.toBase58()
    );
    expect(s3PostObs.status).toBe(6); // SERIES_STATUS_SETTLED

    const s3RedeemRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.traderRecAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.sRecPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.seriesPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.sAuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: s3.sMintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.sVaultPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s3.sMarginPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
            { pubkey: MERIDIAN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeRedeemNoteIx(100_000_000n, false),
        },
      ],
      [traderKp]
    );
    expect(s3RedeemRes.status).toBe(200);
    assertZeroDrift(rt, s3RedeemRes.json);

    // =========================================================================
    // PHASE 3: Safety Vaults (`0x35`): Deposit -> Notice -> 0x02 Clock Advance -> Matured Claim + Sweep Dust (`subOp=3`)
    // =========================================================================
    const vaultBefore = decodeTrancheVaultState(
      rt.arena.readSmallIntoScratch(tv3Pk.toBytes(), TRANCHE_VAULT_SIZE)!,
      tv3Pk.toBase58()
    );
    const maturedTicketId = BigInt(vaultBefore.nextTicketId);
    const [maturedTicketPk, maturedTicketBump] = deriveWithdrawTicketPda(tv3Pk, traderKp.publicKey, maturedTicketId);

    const reqNormalRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: tv3Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: maturedTicketPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: traderTv3Ata.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3EscPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeTrancheManage(1, 3, maturedTicketBump, 250_000_000n, maturedTicketId, 0n),
        },
      ],
      [traderKp]
    );
    expect(reqNormalRes.status).toBe(200);
    assertZeroDrift(rt, reqNormalRes.json);

    // Advance GlobalConfig clock +73h via 0x02 LazerSync, then claim matured ticket (subOp=2)
    currentClockTsS = await advanceClockAndLazerSync(rt, baseUrl, currentClockTsS + 73n * 3_600n);
    const claimNormalRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: tv3Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: maturedTicketPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3EscPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3MintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3UsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeTrancheManage(2, 3, tv3Bump, 0n, maturedTicketId, 1n),
        },
      ],
      [traderKp]
    );
    expect(claimNormalRes.status).toBe(200);
    assertZeroDrift(rt, claimNormalRes.json);
    const maturedTicketAfter = decodeWithdrawNoticeTicket(
      rt.arena.readSmallIntoScratch(maturedTicketPk.toBytes(), WITHDRAW_TICKET_SIZE)!,
      maturedTicketPk.toBase58()
    );
    expect(maturedTicketAfter.status).toBe(1); // TICKET_STATUS_SETTLED

    // Direct dust withdraw (`<= DUST_SWEEP_SHARES = 1_000_000`) MUST be rejected at request time (`6029 InvalidLeverageParameters`)
    const dustTicketId = maturedTicketId + 1n;
    const [dustTicketPk, dustTicketBump] = deriveWithdrawTicketPda(tv3Pk, traderKp.publicKey, dustTicketId);
    const reqDirectDustRejected = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: tv3Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: dustTicketPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: traderTv3Ata.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3EscPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeTrancheManage(1, 3, dustTicketBump, 500_000n, dustTicketId, 0n),
        },
      ],
      [traderKp]
    );
    expect(reqDirectDustRejected.status).toBe(400);
    expect(reqDirectDustRejected.json.errorCode).toBe(6029);

    // Fund trader + deposit into mUSD-Senior dynamically so trader holds > epochCap + 500_000 shares
    // (while staying below the 25% queue-halving threshold), execute partial FIFO epoch settlement (`subOp=2`)
    // leaving ~500_000 residual dust shares, then Sweep Dust (`subOp=3`)!
    const tv3PreDust = decodeTrancheVaultState(
      rt.arena.readSmallIntoScratch(tv3Pk.toBytes(), TRANCHE_VAULT_SIZE)!,
      tv3Pk.toBase58()
    );
    const capBpsDust = BigInt(tv3PreDust.maxEpochOutflowBps);
    const preEqDust = BigInt(tv3PreDust.realizedEquityMicro);
    const depForDustMicro = (preEqDust * capBpsDust) / (10_000n - capBpsDust) + 10_000_000_000n;
    const dustFaucetRes = await fetch(`${baseUrl}/api/faucet`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ owner: traderKp.publicKey.toBase58(), usdcAmountMicro: depForDustMicro.toString() }),
    });
    expect(dustFaucetRes.status).toBe(200);
    const depForDustRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: tv3Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3UsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3MintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: traderTv3Ata.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeTrancheManage(0, 3, tv3Bump, depForDustMicro, 0n, 1n),
        },
      ],
      [traderKp]
    );
    expect(depForDustRes.status).toBe(200);
    assertZeroDrift(rt, depForDustRes.json);

    const tv3ForDust = decodeTrancheVaultState(
      rt.arena.readSmallIntoScratch(tv3Pk.toBytes(), TRANCHE_VAULT_SIZE)!,
      tv3Pk.toBase58()
    );
    const wdNavDust = BigInt(tv3ForDust.realizedEquityMicro);
    const totalSharesDust = BigInt(tv3ForDust.totalShares);
    const epochCapDust = (wdNavDust * BigInt(tv3ForDust.maxEpochOutflowBps)) / 10_000n;
    const capSharesDust = (epochCapDust * (totalSharesDust + 1_000_000n)) / (wdNavDust + 1_000_000n);
    const partialReqShares = capSharesDust + 500_000n;

    const reqDustRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: tv3Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: dustTicketPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: traderTv3Ata.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3EscPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeTrancheManage(1, 3, dustTicketBump, partialReqShares, dustTicketId, 0n),
        },
      ],
      [traderKp]
    );
    expect(reqDustRes.status).toBe(200);
    assertZeroDrift(rt, reqDustRes.json);

    // Advance past 24h notice + 6h epoch -> partial FIFO settlement leaves residual <= DUST_SWEEP_SHARES
    currentClockTsS = await advanceClockAndLazerSync(rt, baseUrl, currentClockTsS + 25n * 3_600n);
    const partialSettleRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: tv3Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: dustTicketPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3EscPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3MintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3UsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeTrancheManage(2, 3, tv3Bump, 0n, dustTicketId, 1n),
        },
      ],
      [traderKp]
    );
    expect(partialSettleRes.status).toBe(200);
    assertZeroDrift(rt, partialSettleRes.json);

    const sweepDustRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: tv3Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: dustTicketPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3EscPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3MintPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: tv3UsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: encodeTrancheManage(3, 3, tv3Bump, 0n, dustTicketId, 0n),
        },
      ],
      [traderKp]
    );
    expect(sweepDustRes.status).toBe(200);
    assertZeroDrift(rt, sweepDustRes.json);
    const dustTicketAfter = decodeWithdrawNoticeTicket(
      rt.arena.readSmallIntoScratch(dustTicketPk.toBytes(), WITHDRAW_TICKET_SIZE)!,
      dustTicketPk.toBase58()
    );
    expect(dustTicketAfter.status).toBe(2); // TICKET_STATUS_SWEPT_STALE_OR_DUST

    // =========================================================================
    // PHASE 4: Fair-Genesis (`0x88..0x90`) Full Lifecycle + Unmet-Quorum Abort (`0x8D·0xFF`)
    // =========================================================================
    const launchMintKp = detKp("STAGE4_E2E_GENESIS_MINT_401");
    const launchMintPk = launchMintKp.publicKey;
    const [adminLaunchAta] = deriveUserTokenPda(adminKp.publicKey, launchMintPk);
    const [traderLaunchAta] = deriveUserTokenPda(traderKp.publicKey, launchMintPk);
    rt.arena.upsertAccount(
      launchMintPk.toBytes(),
      SPL_TOKEN_PROGRAM_ID.toBytes(),
      1_000_000n,
      false,
      false,
      makeMintBytes(adminKp.publicKey.toBytes(), 20_000_000_000n, 6)
    );
    rt.arena.upsertSplToken(adminLaunchAta.toBytes(), launchMintPk.toBytes(), adminKp.publicKey.toBytes(), 20_000_000_000n, true);

    // 4A. Settled auction #401 (`0x88 -> 0x89 -> 0x8B -> 0x8D P1->P2 -> 0x8D P2->Settled -> 0x8F + 0x90`)
    const auct401Id = 401n;
    const [a401Pk, a401Bump] = deriveFairGenesisPda(auct401Id);
    const [a401AuthPk, a401AuthBump] = deriveAuctionAuthPda(auct401Id);
    const [a401UsdcPk] = deriveGenesisUsdcVaultPda(auct401Id);
    const [a401TokPk] = deriveGenesisTokenVaultPda(auct401Id);

    const buildInit88 = (
      auctionId: bigint,
      auctPk: PublicKey,
      auctBump: number,
      authPk: PublicKey,
      authBump: number,
      usdcVault: PublicKey,
      tokVault: PublicKey,
      quorumMicro: bigint
    ): TxIxSpec => {
      const ix = new Uint8Array(105);
      const dv = new DataView(ix.buffer);
      ix[0] = 0x88;
      dv.setBigUint64(1, auctionId, true);
      ix[9] = 0;
      ix[10] = auctBump;
      ix[11] = authBump;
      dv.setBigUint64(17, 1_000_000_000n, true);
      dv.setBigUint64(25, 1_000_000n, true);
      dv.setBigUint64(33, quorumMicro, true);
      dv.setBigUint64(41, 20_000_000_000n, true);
      dv.setBigUint64(49, 2n, true);
      dv.setBigUint64(57, 20n, true);
      dv.setBigUint64(65, 25_000_000n, true);
      ix.set(launchMintPk.toBytes(), 73);
      return {
        programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: true },
          { pubkey: auctPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: authPk.toBase58(), isSigner: false, isWritable: false },
          { pubkey: usdcVault.toBase58(), isSigner: false, isWritable: true },
          { pubkey: tokVault.toBase58(), isSigner: false, isWritable: true },
          { pubkey: adminLaunchAta.toBase58(), isSigner: false, isWritable: true },
          { pubkey: adminUsdcAta.toBase58(), isSigner: false, isWritable: true },
          { pubkey: launchMintPk.toBase58(), isSigner: false, isWritable: false },
          { pubkey: rt.genesis.usdcMint.toBase58(), isSigner: false, isWritable: false },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
        ],
        data: ix,
      };
    };

    const init401Res = await submitSignedTx(
      baseUrl,
      [buildInit88(auct401Id, a401Pk, a401Bump, a401AuthPk, a401AuthBump, a401UsdcPk, a401TokPk, 100_000_000n)],
      [adminKp]
    );
    expect(init401Res.status).toBe(200);
    assertZeroDrift(rt, init401Res.json);

    const makeCommitHash = (auctPk: PublicKey, bidder: PublicKey, bidSeq: number, maxPx: bigint, escrow: bigint, salt: Uint8Array) => {
      const meta = new Uint8Array(20);
      const mdv = new DataView(meta.buffer);
      mdv.setUint32(0, bidSeq, true);
      mdv.setBigUint64(4, maxPx, true);
      mdv.setBigUint64(12, escrow, true);
      return new Uint8Array(
        createHash("sha256")
          .update(Buffer.from("MERIDIAN_GENESIS_BID_V1\0", "ascii"))
          .update(auctPk.toBytes())
          .update(bidder.toBytes())
          .update(meta)
          .update(salt)
          .digest()
      );
    };

    const salt401 = new Uint8Array(createHash("sha256").update("STAGE4_SALT_401").digest());
    const maxPx401 = 2_000_000n;
    const escrow401 = 500_000_000n;
    const [bid401Pk, bid401Bump] = deriveGenesisBidPda(a401Pk, traderKp.publicKey, 0);
    const ix89_401 = new Uint8Array(49);
    const dv89_401 = new DataView(ix89_401.buffer);
    ix89_401[0] = 0x89;
    dv89_401.setUint32(1, 0, true);
    ix89_401[5] = bid401Bump;
    dv89_401.setBigUint64(9, escrow401, true);
    ix89_401.set(makeCommitHash(a401Pk, traderKp.publicKey, 0, maxPx401, escrow401, salt401), 17);

    const commit401Res = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a401Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: bid401Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a401UsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: ix89_401,
        },
      ],
      [traderKp]
    );
    expect(commit401Res.status).toBe(200);
    assertZeroDrift(rt, commit401Res.json);

    // 0x8B FinalizeP1VrfClose (exact 176 B VRF payload)
    const a401Raw = rt.arena.readAccount(a401Pk.toBytes())!;
    const a401PreVrf = decodeFairGenesisAuction(a401Raw, a401Pk.toBase58());
    const vrfClose401 = BigInt(a401PreVrf.wMinSlot) + 4n;
    rt.arena.setClock(vrfClose401 + 1n, currentClockTsS);
    const sumRoot401 = new Uint8Array(createHash("sha256").update("STAGE4_ROOT_401").digest());
    const histBytes401 = new Uint8Array(128 * 8);
    new DataView(histBytes401.buffer).setBigUint64(4 * 8, escrow401, true);
    const histogramHash401 = new Uint8Array(createHash("sha256").update(histBytes401).digest());
    const commitChainHash401 = a401Raw.subarray(0x0b0, 0x0d0);
    const vrfMsg401 = encodeGenesisVrfPayload({
      auctionPda: a401Pk.toBytes(),
      vrfCloseSlot: vrfClose401,
      sumTreeRoot: sumRoot401,
      histogramHash: histogramHash401,
      commitChainHash: commitChainHash401,
      rootBidCount: 1n,
      rootTotalEscrowMicro: escrow401,
      belowFloorEscrowMicro: 0n,
    });
    const teeSigners = rt.genesis.teeEnclaveKeypairs.slice(0, 3);
    const vrfEd401 = buildEd25519IxData(
      teeSigners.map((k) => k.publicKey.toBytes()),
      teeSigners.map((k) => signEd25519WithSeed(k.secretKey.subarray(0, 32), vrfMsg401)),
      vrfMsg401,
      SELF_INSTRUCTION_INDEX
    );
    const ix8b_401 = new Uint8Array(65 + 16);
    const dv8b_401 = new DataView(ix8b_401.buffer);
    ix8b_401[0] = 0x8b;
    ix8b_401.set(sumRoot401, 1);
    dv8b_401.setBigUint64(33, escrow401, true);
    dv8b_401.setBigUint64(41, vrfClose401, true);
    dv8b_401.setUint32(49, 1, true);
    ix8b_401[54] = 1;
    ix8b_401[65] = 4;
    dv8b_401.setBigUint64(73, escrow401, true);

    const vrf401Res = await submitSignedTx(
      baseUrl,
      [
        { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], data: vrfEd401 },
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: a401Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: ix8b_401,
        },
      ],
      [adminKp]
    );
    expect(vrf401Res.status).toBe(200);
    assertZeroDrift(rt, vrf401Res.json);

    // 0x8D P1->P2 then P2->Settled
    const ix8dP1 = new Uint8Array(9 + 48);
    const dv8dP1 = new DataView(ix8dP1.buffer);
    ix8dP1[0] = 0x8d;
    dv8dP1.setUint16(1, 1, true);
    ix8dP1[3] = 1;
    dv8dP1.setUint32(9, 0, true);
    dv8dP1.setBigUint64(17, maxPx401, true);
    ix8dP1.set(salt401, 25);
    const p1ClearRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: a401Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a401AuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: a401UsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: bid401Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
          ],
          data: ix8dP1,
        },
      ],
      [adminKp]
    );
    expect(p1ClearRes.status).toBe(200);
    assertZeroDrift(rt, p1ClearRes.json);

    const ix8dP2 = new Uint8Array(9);
    ix8dP2[0] = 0x8d;
    ix8dP2[3] = 2;
    const settle401Res = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: a401Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a401AuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: a401UsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: ix8dP2,
        },
      ],
      [adminKp]
    );
    expect(settle401Res.status).toBe(200);
    assertZeroDrift(rt, settle401Res.json);

    // 0x8F Claim vested + 0x90 Claim TEE bond
    const ix8f = new Uint8Array(5);
    ix8f[0] = 0x8f;
    new DataView(ix8f.buffer).setUint32(1, 0, true);
    const claimVestedRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: traderLaunchAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a401Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a401AuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: bid401Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a401TokPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: ix8f,
        },
      ],
      [traderKp]
    );
    expect(claimVestedRes.status).toBe(200);
    assertZeroDrift(rt, claimVestedRes.json);
    expect(readSplAmount(rt.arena.readAccount(traderLaunchAta.toBytes()))).toBeGreaterThan(0n);

    const claimBondRes = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: adminKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: adminUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a401Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a401AuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: a401UsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: Uint8Array.of(0x90),
        },
      ],
      [adminKp]
    );
    expect(claimBondRes.status).toBe(200);
    assertZeroDrift(rt, claimBondRes.json);

    // 4B. Unmet-quorum abort (`0x8D·0xFF`) on Auction #402
    const auct402Id = 402n;
    const [a402Pk, a402Bump] = deriveFairGenesisPda(auct402Id);
    const [a402AuthPk, a402AuthBump] = deriveAuctionAuthPda(auct402Id);
    const [a402UsdcPk] = deriveGenesisUsdcVaultPda(auct402Id);
    const [a402TokPk] = deriveGenesisTokenVaultPda(auct402Id);

    const init402Res = await submitSignedTx(
      baseUrl,
      [buildInit88(auct402Id, a402Pk, a402Bump, a402AuthPk, a402AuthBump, a402UsdcPk, a402TokPk, 10_000_000_000n)], // $10k quorum
      [adminKp]
    );
    expect(init402Res.status).toBe(200);
    assertZeroDrift(rt, init402Res.json);

    const salt402 = new Uint8Array(createHash("sha256").update("STAGE4_SALT_402").digest());
    const escrow402 = 200_000_000n; // $200 < $10k quorum
    const [bid402Pk, bid402Bump] = deriveGenesisBidPda(a402Pk, traderKp.publicKey, 0);
    const ix89_402 = new Uint8Array(49);
    const dv89_402 = new DataView(ix89_402.buffer);
    ix89_402[0] = 0x89;
    dv89_402.setUint32(1, 0, true);
    ix89_402[5] = bid402Bump;
    dv89_402.setBigUint64(9, escrow402, true);
    ix89_402.set(makeCommitHash(a402Pk, traderKp.publicKey, 0, 1_500_000n, escrow402, salt402), 17);

    const commit402Res = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a402Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: bid402Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a402UsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: SYSTEM_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: ix89_402,
        },
      ],
      [traderKp]
    );
    expect(commit402Res.status).toBe(200);
    assertZeroDrift(rt, commit402Res.json);

    // `[P1-2]`: Offline TEE must first be slashed via permissionless `0x8D:5` (`run_tee_offline_timeout`,
    // transitioning P1_OPEN -> TEE_FALLBACK_REVEAL), then unmet-quorum `0x8D:0xFF` aborts & refunds 100% escrow!
    const a402Pre = decodeFairGenesisAuction(rt.arena.readAccount(a402Pk.toBytes())!, a402Pk.toBase58());
    rt.arena.setClock(BigInt(a402Pre.wMaxSlot) + 55n, currentClockTsS);
    const ix8dTimeout = new Uint8Array(9);
    ix8dTimeout[0] = 0x8d;
    ix8dTimeout[3] = 5; // run_tee_offline_timeout
    const timeout402Res = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: a402Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a402AuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: a402UsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ],
          data: ix8dTimeout,
        },
      ],
      [traderKp]
    );
    expect(timeout402Res.status).toBe(200);
    assertZeroDrift(rt, timeout402Res.json);
    const a402Fallback = decodeFairGenesisAuction(rt.arena.readAccount(a402Pk.toBytes())!, a402Pk.toBase58());
    expect(a402Fallback.phase).toBe(6); // GENESIS_PHASE_TEE_FALLBACK_REVEAL
    expect(a402Fallback.teeSlashed).toBe(true);

    rt.arena.setClock(BigInt(a402Fallback.effectiveP2RevealEndSlot ?? a402Fallback.p2RevealEndSlot) + 5n, currentClockTsS);
    const traderUsdcPreRefund = readSplAmount(rt.arena.readAccount(traderUsdcAta.toBytes()));
    const ix8dAbort = new Uint8Array(9 + 48);
    const dv8dAbort = new DataView(ix8dAbort.buffer);
    ix8dAbort[0] = 0x8d;
    dv8dAbort.setUint16(1, 1, true);
    ix8dAbort[3] = 0xff;
    dv8dAbort.setUint32(9, 0, true);
    dv8dAbort.setBigUint64(17, 1_500_000n, true);
    ix8dAbort.set(salt402, 25);
    const abort402Res = await submitSignedTx(
      baseUrl,
      [
        {
          programId: MERIDIAN_STRUCTURED_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: traderKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: a402Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: a402AuthPk.toBase58(), isSigner: false, isWritable: false },
            { pubkey: a402UsdcPk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: bid402Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: traderUsdcAta.toBase58(), isSigner: false, isWritable: true },
          ],
          data: ix8dAbort,
        },
      ],
      [traderKp]
    );
    expect(abort402Res.status).toBe(200);
    assertZeroDrift(rt, abort402Res.json);
    const a402Post = decodeFairGenesisAuction(rt.arena.readAccount(a402Pk.toBytes())!, a402Pk.toBase58());
    expect(a402Post.phase).toBe(5); // GENESIS_PHASE_ABORTED
    expect(readSplAmount(rt.arena.readAccount(traderUsdcAta.toBytes())) - traderUsdcPreRefund).toBe(escrow402);

    // =========================================================================
    // PHASE 5: UI Client `submitStage3Action` (incl. unhydrated) + SSR `renderToStaticMarkup`
    // =========================================================================
    const terminalRoot = join(import.meta.dir, "../../../apps/terminal/src");
    const reactMod = (await import(Bun.resolveSync("react", terminalRoot))) as {
      createElement: (comp: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
    };
    const reactDomServer = (await import(Bun.resolveSync("react-dom/server", terminalRoot))) as {
      renderToStaticMarkup: (el: unknown) => string;
    };
    const wouterMod = (await import(Bun.resolveSync("wouter", terminalRoot))) as {
      Router: unknown;
    };

    const stage3ClientMod = (await import(join(terminalRoot, "engine", "stage3Client.ts"))) as {
      resetStage3OfflineStore: (owner?: string) => void;
      submitStage3Action: (
        req: Record<string, unknown>,
        opts?: { baseUrl?: string }
      ) => Promise<{ ok: boolean; source: string; driftMicro: string }>;
      getStage3TranchesSnapshot: (opts?: { baseUrl?: string }) => Promise<{
        source: string;
        vaults: unknown[];
        tickets: unknown[];
      }>;
      getStage3StructuredSnapshot: (opts?: { baseUrl?: string }) => Promise<{
        source: string;
        series: Array<{ seriesId: number; status: number; circuitBreakerTripped: boolean }>;
      }>;
      getStage3GenesisSnapshot: (opts?: { baseUrl?: string }) => Promise<{
        source: string;
        auctions: Array<{ auctionId: number; phase: number }>;
      }>;
      getStage3PledgeableAssets: (tranches: unknown, structured: unknown) => unknown[];
    };

    // Unhydrated `requestTrancheWithdraw` works directly against live gateway
    stage3ClientMod.resetStage3OfflineStore();
    const unhydratedWdRes = await stage3ClientMod.submitStage3Action(
      { kind: "requestTrancheWithdraw", trancheKind: 3, amountRaw: "10000000" },
      { baseUrl }
    );
    expect(unhydratedWdRes.ok).toBe(true);
    expect(unhydratedWdRes.source).toBe("gateway");
    expect(unhydratedWdRes.driftMicro).toBe("0");
    assertZeroDrift(rt);

    const [liveTranches, liveStructured, liveGenesis, marketsPayload] = await Promise.all([
      stage3ClientMod.getStage3TranchesSnapshot({ baseUrl }),
      stage3ClientMod.getStage3StructuredSnapshot({ baseUrl }),
      stage3ClientMod.getStage3GenesisSnapshot({ baseUrl }),
      fetch(`${baseUrl}/api/markets`).then((r) => r.json()) as Promise<unknown[] | { markets?: unknown[] }>,
    ]);
    const marketsList = Array.isArray(marketsPayload)
      ? marketsPayload
      : Array.isArray(marketsPayload.markets)
        ? marketsPayload.markets
        : [];
    expect(marketsList.length).toBeGreaterThan(0);
    expect(liveTranches.source).toBe("gateway");
    expect(liveStructured.source).toBe("gateway");
    expect(liveGenesis.source).toBe("gateway");
    expect(liveStructured.series.find((s) => s.seriesId === 1)?.circuitBreakerTripped).toBe(true);
    expect(liveGenesis.auctions.find((a) => a.auctionId === 401)?.phase).toBe(4);
    expect(liveGenesis.auctions.find((a) => a.auctionId === 402)?.phase).toBe(5);

    const [
      structuredMod,
      launchIdxMod,
      genesisArenaMod,
      earnSpaceMod,
      perpsMod,
      collateralDrawerMod,
    ] = await Promise.all([
      import(join(terminalRoot, "components", "structured", "StructuredPage.tsx")),
      import(join(terminalRoot, "components", "launch", "FairLaunchIndexPage.tsx")),
      import(join(terminalRoot, "components", "launch", "FairGenesisArena.tsx")),
      import(join(terminalRoot, "components", "spaces", "EarnSpace.tsx")),
      import(join(terminalRoot, "components", "perps", "PerpsPage.tsx")),
      import(join(terminalRoot, "components", "composer", "CollateralDrawer.tsx")),
    ]);

    const assertCleanSsr = (html: string, expectedSubstr: string) => {
      expect(html.length).toBeGreaterThan(200);
      expect(html).toContain(expectedSubstr);
      expect(html).not.toContain("NaN");
      expect(html).not.toContain("undefined");
    };

    const structuredHtml = reactDomServer.renderToStaticMarkup(
      reactMod.createElement(structuredMod.StructuredPage, {
        walletPubkeyStr: traderKp.publicKey.toBase58(),
        usdcBalanceMicro: "1000000000",
        gatewayUrl: baseUrl,
        xrayMode: true,
      })
    );
    assertCleanSsr(structuredHtml, "mBASIS-SOL");

    const launchIndexHtml = reactDomServer.renderToStaticMarkup(
      reactMod.createElement(
        wouterMod.Router,
        { ssrPath: "/launch" },
        reactMod.createElement(launchIdxMod.FairLaunchIndexPage, {
          xrayMode: true,
          ownerPubkey: traderKp.publicKey.toBase58(),
          gatewayUrl: baseUrl,
        })
      )
    );
    assertCleanSsr(launchIndexHtml, "Fair-Genesis");
    expect(launchIndexHtml).toContain("401");

    const launchArenaHtml = reactDomServer.renderToStaticMarkup(
      reactMod.createElement(
        wouterMod.Router,
        { ssrPath: "/launch/1" },
        reactMod.createElement(genesisArenaMod.FairGenesisArena, {
          auctionId: "1",
          xrayMode: true,
          ownerPubkey: traderKp.publicKey.toBase58(),
          gatewayUrl: baseUrl,
        })
      )
    );
    assertCleanSsr(launchArenaHtml, "Act 1 · Sealed Window");
    expect(launchArenaHtml).toContain("FG-401");
    expect(launchArenaHtml).toContain("Gateway Live");

    const earnHtml = reactDomServer.renderToStaticMarkup(
      reactMod.createElement(earnSpaceMod.EarnSpace, {
        markets: marketsList,
        lpPositions: [],
        vaults: [],
        submitting: false,
        xrayMode: true,
        defaultTab: "safety",
        ownerPubkey: traderKp.publicKey.toBase58(),
        gatewayUrl: baseUrl,
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
      })
    );
    assertCleanSsr(earnHtml, "16h Breaker Tripped");
    expect(earnHtml).toContain("Settled — Claimed");
    expect(earnHtml).toContain("Swept Dust / Stale");

    const activePerp = (marketsList as Array<{ instrumentKind?: number }>).find(
      (m) => m.instrumentKind === 0
    ) ?? null;
    const perpsHtml = reactDomServer.renderToStaticMarkup(
      reactMod.createElement(
        wouterMod.Router,
        { ssrPath: "/perps" },
        reactMod.createElement(perpsMod.PerpsPage, {
          activeMarket: activePerp,
          markets: marketsList,
          rawMarketBytes: null,
          rawSlabBytes: null,
          baseGlobalTick: 1_000,
          margin: null,
          ownOrders: [],
          fills: [],
          walletConnected: true,
          ownerPubkey: traderKp.publicKey.toBase58(),
          gatewayUrl: baseUrl,
          submitting: false,
          side: "BUY",
          onChangeSide: () => {},
          priceInput: "150.00",
          onChangePriceInput: () => {},
          onSubmitOrder: async () => {},
          onCancelOrder: async () => {},
          onOpenDeposit: () => {},
        })
      )
    );
    assertCleanSsr(perpsHtml, "SOL-PERP");

    const drawerHtml = reactDomServer.renderToStaticMarkup(
      reactMod.createElement(collateralDrawerMod.CollateralDrawer, {
        open: true,
        onClose: () => {},
        usdcMicro: 1_000_000_000n,
        solLamports: 1_000_000_000n,
        jitosolLamports: 0n,
        subaccountId: 0,
        submitting: false,
        xrayMode: true,
        ownerPubkey: traderKp.publicKey.toBase58(),
        gatewayUrl: baseUrl,
        stage3Assets: stage3ClientMod.getStage3PledgeableAssets(liveTranches, liveStructured),
        onSubmitCollateral: async () => {},
      })
    );
    assertCleanSsr(drawerHtml, "Stage 2 SPL Notes/Vaults (0x4B)");

    stage3ClientMod.resetStage3OfflineStore();
    assertZeroDrift(rt);
  }, 60_000);
});
