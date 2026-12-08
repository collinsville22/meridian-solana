import { describe, expect, test } from "bun:test";
import { startIndexerServer } from "../src/server";
import { decodeGlobalConfig, decodeMarginAccount, decodeMarketState } from "../src/decoders";
import { buildEd25519IxData, buildLazerMessage, signEd25519WithSeed } from "../src/genesis";
import {
  ED25519_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID,
  PYTH_LAZER_STORAGE_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  deriveMarginPda,
  deriveUserTokenPda,
} from "../src/pda";
import {
  encodeAtomicPairFlowIx,
  encodeCancelOrderIx,
  encodeDepositOrWithdrawMarginIx,
  encodeExecuteHybridTradeIx,
  encodePlaceMakerOrderIx,
} from "../../../packages/sdk/src/instructions";
import type { SimulateTxRequest, SimulateTxResponse } from "../../../packages/sdk/src/api-types";

function toHex(u8: Uint8Array): string {
  return Buffer.from(u8).toString("hex");
}

function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

describe("Phase 2 R-A3: POST /api/tx/simulate (Dedicated simArena + Immutability + Security)", () => {
  test("Test 1: Success sim (0x40 trade, 0x46 AtomicPairFlow combo, -25% SOL shock) leaves primary arena 100% bit-for-bit unchanged", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: true });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      const m1 = rt.genesis.markets.get(1)!; // SOL-PERP
      const m2 = rt.genesis.markets.get(2)!; // BTC-PERP
      const m3 = rt.genesis.markets.get(3)!; // SOL-200-24H
      const m4 = rt.genesis.markets.get(4)!; // ETH/DCR
      const m8 = rt.genesis.markets.get(8)!; // SOL-FUND-SWAP
      const demoPk = rt.genesis.demoTraderKeypair.publicKey.toBase58();
      const demoMarginPk = rt.genesis.demoMarginPubkey.toBase58();
      const mmMarginPk = rt.genesis.mmMarginPubkey.toBase58();
      const globalPk = rt.genesis.globalConfigPubkey.toBase58();
      const progId = MERIDIAN_PROGRAM_ID.toBase58();

      // Snapshot primary arena state bit-for-bit BEFORE any simulation
      const snapAccounts: Array<[string, Uint8Array, Uint8Array]> = [
        ["GlobalConfig", rt.genesis.globalConfigBytes, rt.arena.readAccount(rt.genesis.globalConfigBytes)!.slice()],
        ["demoMargin", rt.genesis.demoMarginPubkey.toBytes(), rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes())!.slice()],
        ["mmMargin", rt.genesis.mmMarginPubkey.toBytes(), rt.arena.readAccount(rt.genesis.mmMarginPubkey.toBytes())!.slice()],
        ["SOL-PERP MarketState", m1.marketBytes, rt.arena.readAccount(m1.marketBytes)!.slice()],
        ["SOL-PERP OrderbookSlab", m1.slabBytes, rt.arena.readAccount(m1.slabBytes)!.slice()],
        ["SOL-200-24H MarketState", m3.marketBytes, rt.arena.readAccount(m3.marketBytes)!.slice()],
        ["SOL-200-24H OrderbookSlab", m3.slabBytes, rt.arena.readAccount(m3.slabBytes)!.slice()],
      ];
      const preSlot = rt.arena.slot();
      const preCons = rt.arena.verifyConservation();
      expect(preCons.conservationOk).toBe(true);
      expect(preCons.driftMicroUsdc).toBe(0n);

      const assertPrimaryUnchanged = (phase: string): void => {
        expect(rt.arena.slot()).toBe(preSlot);
        const cons = rt.arena.verifyConservation();
        expect(cons.conservationOk).toBe(true);
        expect(cons.driftMicroUsdc).toBe(0n);
        for (const [label, pkBytes, expectedBytes] of snapAccounts) {
          const liveBytes = rt.arena.readAccount(pkBytes);
          expect(bytesEqual(liveBytes, expectedBytes), `${phase}: ${label} bytes mutated!`).toBe(true);
        }
      };

      // Compute valid SOL-PERP buy limit offset from live mark price & slab base tick
      const solMktDecoded = decodeMarketState(rt.arena.readAccount(m1.marketBytes)!);
      const solTickSize = BigInt(solMktDecoded.tickSizeMicroUsdc || 10_000);
      const solMarkTick = Number((solMktDecoded.markPriceQ64 >> 64n) / solTickSize);
      const solSlabRaw = rt.arena.readAccount(m1.slabBytes)!;
      const solBaseTick = Number(
        new DataView(solSlabRaw.buffer, solSlabRaw.byteOffset).getBigInt64(0x30, true)
      );
      const solBuyLimitTick = Math.max(10, Math.min(9_500, solMarkTick - solBaseTick + 200));

      const allExtraMarketsFor = (excludeIds: number[]) =>
        Array.from(rt.genesis.markets.values())
          .filter((m) => !excludeIds.includes(m.marketId))
          .map((m) => ({ pubkey: m.marketPubkey.toBase58(), isSigner: false, isWritable: false }));

      const preDemoMgn = decodeMarginAccount(
        rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes())!,
        rt.genesis.demoMarginPubkey.toBytes()
      );
      const prePerp1Lots = preDemoMgn.perpPositions.find((p) => p.marketId === 1)!.baseLots;
      const preOut3NoLots = preDemoMgn.outcomePositions.find((o) => o.marketId === 3)!.noLots;
      const preTradesResp = (await (await fetch(`${baseUrl}/api/markets/1/trades`)).json()) as {
        trades: unknown[];
      };
      const preTradeCount = preTradesResp.trades.length;

      // 1a. Simulate real 0x40 trade (demoTrader buys +15 lots SOL-PERP #1)
      const ix40Data = encodeExecuteHybridTradeIx({
        side: 1,
        isNo: 0,
        limitPriceBps: solBuyLimitTick,
        maxLots: 15n,
        tif: 1, // IOC
      });
      const req40: SimulateTxRequest = {
        demoSignAs: "demoTrader",
        marginPubkey: demoMarginPk,
        instructions: [
          {
            programId: progId,
            accounts: [
              { pubkey: demoPk, isSigner: true, isWritable: false },
              { pubkey: globalPk, isSigner: false, isWritable: true },
              { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: true },
              { pubkey: m1.slabPubkey.toBase58(), isSigner: false, isWritable: true },
              { pubkey: demoMarginPk, isSigner: false, isWritable: true },
              { pubkey: mmMarginPk, isSigner: false, isWritable: true },
              ...allExtraMarketsFor([1]),
            ],
            dataHex: toHex(ix40Data),
          },
        ],
      };

      const res40 = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req40),
      });
      expect(res40.status).toBe(200);
      const data40 = (await res40.json()) as SimulateTxResponse;
      expect(data40.ok).toBe(true);
      expect(data40.errorCode).toBe(0);
      expect(Number(data40.slot)).toBe(preSlot + 1);
      expect(data40.marginPubkey).toBe(demoMarginPk);
      expect(data40.preSpan).not.toBeNull();
      expect(data40.postSpan).not.toBeNull();
      expect(data40.postMargin).not.toBeNull();
      // Position increased by +15 lots -> init requirement must increase
      const postPerp1 = data40.postMargin?.perpPositions?.find((p) => p.marketId === 1);
      expect(postPerp1).toBeDefined();
      expect(BigInt(postPerp1!.baseLots)).toBe(prePerp1Lots + 15n);
      expect(BigInt(data40.postSpan!.totalInitReqMicro)).toBeGreaterThan(
        BigInt(data40.preSpan!.totalInitReqMicro)
      );
      expect(data40.postSpan!.healthInitQ64).not.toBe(data40.preSpan!.healthInitQ64);
      assertPrimaryUnchanged("after 0x40 simulate");

      // Verify zero trade tape pollution from simulation
      const tradesResp = (await (await fetch(`${baseUrl}/api/markets/1/trades`)).json()) as {
        trades: unknown[];
      };
      expect(tradesResp.trades.length).toBe(preTradeCount);

      // 1b. Simulate real 0x46 AtomicPairFlow combo (Leg A: Buy SOL-PERP #1 x5, Leg B: Buy NO on SOL-200-24H #3 x50)
      const ix46Data = encodeAtomicPairFlowIx({
        mode: 0, // PAIR_MODE_EXACT_FOK
        flags: 0,
        sideA: 1,
        isNoA: 0,
        limitPriceABps: solBuyLimitTick,
        sideB: 1,
        isNoB: 1,
        limitPriceBBps: 7_500,
        ratioA: 1,
        ratioB: 10,
        minBundles: 5n,
        maxBundles: 5n,
      });
      const req46: SimulateTxRequest = {
        demoSignAs: "demoTrader",
        owner: demoPk,
        subaccountId: 0,
        instructions: [
          {
            programId: progId,
            accounts: [
              { pubkey: demoPk, isSigner: true, isWritable: false },
              { pubkey: globalPk, isSigner: false, isWritable: true },
              { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: true },
              { pubkey: m1.slabPubkey.toBase58(), isSigner: false, isWritable: true },
              { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
              { pubkey: m3.slabPubkey.toBase58(), isSigner: false, isWritable: true },
              { pubkey: demoMarginPk, isSigner: false, isWritable: true },
              { pubkey: mmMarginPk, isSigner: false, isWritable: true },
              { pubkey: m2.marketPubkey.toBase58(), isSigner: false, isWritable: false },
              { pubkey: m4.marketPubkey.toBase58(), isSigner: false, isWritable: false },
              { pubkey: m8.marketPubkey.toBase58(), isSigner: false, isWritable: false },
            ],
            dataHex: toHex(ix46Data),
          },
        ],
      };

      const res46 = await fetch(`${baseUrl}/v1/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req46),
      });
      expect(res46.status).toBe(200);
      const data46 = (await res46.json()) as SimulateTxResponse;
      expect(data46.ok).toBe(true);
      expect(data46.errorCode).toBe(0);
      // Confirm clean simArena.reset() between requests: base position starts at 25 (NOT 40!), ends at 30!
      const comboPerp1 = data46.postMargin?.perpPositions?.find((p) => p.marketId === 1);
      const comboOut3 = data46.postMargin?.outcomePositions?.find((o) => o.marketId === 3);
      expect(BigInt(comboPerp1!.baseLots)).toBe(prePerp1Lots + 5n);
      expect(BigInt(comboOut3!.noLots)).toBe(preOut3NoLots + 50n);
      expect(data46.postSpan!.totalInitReqMicro).not.toBe(data46.preSpan!.totalInitReqMicro);
      assertPrimaryUnchanged("after 0x46 simulate");

      // 1c. Simulate pure spotShockBpsByGroup: { "0": -2500 } (-25% SOL spot shock)
      const reqShock: SimulateTxRequest = {
        marginPubkey: demoMarginPk,
        spotShockBpsByGroup: { "0": -2500 },
      };
      const resShock = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(reqShock),
      });
      expect(resShock.status).toBe(200);
      const dataShock = (await resShock.json()) as SimulateTxResponse;
      expect(dataShock.ok).toBe(true);
      expect(dataShock.errorCode).toBe(0);
      expect(Number(dataShock.slot)).toBe(preSlot);
      expect(dataShock.preSpan).not.toBeNull();
      expect(dataShock.postSpan).not.toBeNull();

      // Verify exact -25% patch on GlobalConfig.groupSpotPriceQ64[0] (offset 0x0d8) ONLY in simArena
      const preSpot0 = BigInt(dataShock.preSpan!.groups[0].spotPriceQ64);
      const postSpot0 = BigInt(dataShock.postSpan!.groups[0].spotPriceQ64);
      expect(postSpot0).toBe((preSpot0 * 7_500n) / 10_000n);
      // Group 1 (BTC) and Group 2 (ETH) must remain untouched
      expect(dataShock.postSpan!.groups[1].spotPriceQ64).toBe(dataShock.preSpan!.groups[1].spotPriceQ64);
      expect(dataShock.postSpan!.groups[2].spotPriceQ64).toBe(dataShock.preSpan!.groups[2].spotPriceQ64);
      // Weighted SOL + JitoSOL collateral drops and SPAN health changes
      expect(BigInt(dataShock.postSpan!.weightedCollateralMaintMicro)).toBeLessThan(
        BigInt(dataShock.preSpan!.weightedCollateralMaintMicro)
      );
      expect(dataShock.postSpan!.healthMaintQ64).not.toBe(dataShock.preSpan!.healthMaintQ64);
      assertPrimaryUnchanged("after -25% SOL shock simulate");
    } finally {
      rt.stop();
    }
  });

  test("Test 2: Failed sim (excess withdrawal / insufficient margin) returns ok=false, non-zero errorCode, and leaves primary arena unchanged", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: true });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      const m1 = rt.genesis.markets.get(1)!;
      const m2 = rt.genesis.markets.get(2)!;
      const m3 = rt.genesis.markets.get(3)!;
      const m4 = rt.genesis.markets.get(4)!;
      const demoPk = rt.genesis.demoTraderKeypair.publicKey;
      const demoMarginPk = rt.genesis.demoMarginPubkey.toBase58();
      const globalPk = rt.genesis.globalConfigPubkey.toBase58();
      const [demoUsdcAta] = deriveUserTokenPda(demoPk, rt.genesis.usdcMint);

      const preGlobal = rt.arena.readAccount(rt.genesis.globalConfigBytes)!.slice();
      const preDemoMargin = rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes())!.slice();
      const preM1 = rt.arena.readAccount(m1.marketBytes)!.slice();
      const preS1 = rt.arena.readAccount(m1.slabBytes)!.slice();
      const preSlot = rt.arena.slot();

      // Attempt to withdraw $500,000 USDC when demoTrader only has ~$100,000 USDC -> InsufficientMargin (6002)
      const failWithdrawData = encodeDepositOrWithdrawMarginIx({
        isDeposit: 0,
        assetId: 0,
        amount: 500_000_000_000n,
      });

      const failReq: SimulateTxRequest = {
        demoSignAs: "demoTrader",
        marginPubkey: demoMarginPk,
        instructions: [
          {
            programId: MERIDIAN_PROGRAM_ID.toBase58(),
            accounts: [
              { pubkey: demoPk.toBase58(), isSigner: true, isWritable: false },
              { pubkey: globalPk, isSigner: false, isWritable: true },
              { pubkey: demoMarginPk, isSigner: false, isWritable: true },
              { pubkey: demoUsdcAta.toBase58(), isSigner: false, isWritable: true },
              { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
              { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
              { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: false },
              { pubkey: m2.marketPubkey.toBase58(), isSigner: false, isWritable: false },
              { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: false },
              { pubkey: m4.marketPubkey.toBase58(), isSigner: false, isWritable: false },
            ],
            dataHex: toHex(failWithdrawData),
          },
        ],
      };

      const res = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(failReq),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SimulateTxResponse;
      expect(body.ok).toBe(false);
      expect(body.errorCode).toBeGreaterThan(0);
      expect(typeof body.errorMessage).toBe("string");
      expect(body.errorMessage!.length).toBeGreaterThan(0);
      expect(body.preSpan).not.toBeNull();
      expect(body.postSpan).toBeNull();
      expect(body.postMargin).toBeNull();

      // Primary arena must be 100% bit-for-bit untouched
      expect(rt.arena.slot()).toBe(preSlot);
      const cons = rt.arena.verifyConservation();
      expect(cons.conservationOk).toBe(true);
      expect(cons.driftMicroUsdc).toBe(0n);
      expect(bytesEqual(rt.arena.readAccount(rt.genesis.globalConfigBytes), preGlobal)).toBe(true);
      expect(bytesEqual(rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes()), preDemoMargin)).toBe(true);
      expect(bytesEqual(rt.arena.readAccount(m1.marketBytes), preM1)).toBe(true);
      expect(bytesEqual(rt.arena.readAccount(m1.slabBytes), preS1)).toBe(true);
    } finally {
      rt.stop();
    }
  });

  test("Test 3: demoSignAs security guard (0-signer 400, admin-signer 403), input validation, and RPC-mode 501", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: true });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      const progId = MERIDIAN_PROGRAM_ID.toBase58();
      const globalPk = rt.genesis.globalConfigPubkey.toBase58();
      const adminPk = rt.genesis.adminKeypair.publicKey.toBase58();
      const demoMarginPk = rt.genesis.demoMarginPubkey.toBase58();

      // 3a. demoSignAs: "demoTrader" with 0-signer instruction -> 400
      const resZeroSigner = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          marginPubkey: demoMarginPk,
          instructions: [
            {
              programId: progId,
              accounts: [{ pubkey: globalPk, isSigner: false, isWritable: false }],
              dataHex: "40",
            },
          ],
        }),
      });
      expect(resZeroSigner.status).toBe(400);
      const bodyZero = (await resZeroSigner.json()) as SimulateTxResponse;
      expect(bodyZero.ok).toBe(false);
      expect(bodyZero.errorCode).toBe(6013);

      // 3b. demoSignAs: "demoTrader" with admin signer -> 403
      const resAdminSigner = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          marginPubkey: demoMarginPk,
          instructions: [
            {
              programId: progId,
              accounts: [
                { pubkey: adminPk, isSigner: true, isWritable: false },
                { pubkey: globalPk, isSigner: false, isWritable: true },
              ],
              dataHex: "40",
            },
          ],
        }),
      });
      expect(resAdminSigner.status).toBe(403);
      const bodyAdmin = (await resAdminSigner.json()) as SimulateTxResponse;
      expect(bodyAdmin.ok).toBe(false);
      expect(bodyAdmin.errorCode).toBe(6013);

      // 3c. Unsupported demoSignAs role -> 403
      const resBadRole = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "admin",
          marginPubkey: demoMarginPk,
          instructions: [],
        }),
      });
      expect(resBadRole.status).toBe(403);

      // 3d. Invalid spotShockBpsByGroup keys / values -> 400
      const resBadGroup = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          marginPubkey: demoMarginPk,
          spotShockBpsByGroup: { "3": -500 },
        }),
      });
      expect(resBadGroup.status).toBe(400);

      const resZeroSpotShock = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          marginPubkey: demoMarginPk,
          spotShockBpsByGroup: { "0": -10000 },
        }),
      });
      expect(resZeroSpotShock.status).toBe(400);

      // 3e. Invalid subaccountId -> 400
      const resBadSub = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: rt.genesis.demoTraderKeypair.publicKey.toBase58(),
          subaccountId: -1,
        }),
      });
      expect(resBadSub.status).toBe(400);

      // 3f. RPC-only mode rejection -> 501
      const prevRpc = process.env.SOLANA_RPC_URL;
      process.env.SOLANA_RPC_URL = "https://api.devnet.solana.com";
      try {
        const resRpc = await fetch(`${baseUrl}/api/tx/simulate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ marginPubkey: demoMarginPk }),
        });
        expect(resRpc.status).toBe(501);
        const bodyRpc = (await resRpc.json()) as SimulateTxResponse;
        expect(bodyRpc.ok).toBe(false);
        expect(bodyRpc.errorMessage).toContain("simulateTransaction");
      } finally {
        if (prevRpc === undefined) {
          delete process.env.SOLANA_RPC_URL;
        } else {
          process.env.SOLANA_RPC_URL = prevRpc;
        }
      }
    } finally {
      rt.stop();
    }
  });

  test("Test 4: nowTsS clock override via meridian_arena_set_clock + combined shock & auto-inferred marginPubkey", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: true });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      const m1 = rt.genesis.markets.get(1)!;
      const m3 = rt.genesis.markets.get(3)!;
      const dm3 = decodeMarketState(rt.arena.readAccount(m3.marketBytes)!);
      const demoPk = rt.genesis.demoTraderKeypair.publicKey.toBase58();
      const demoMarginPk = rt.genesis.demoMarginPubkey.toBase58();
      const mmMarginPk = rt.genesis.mmMarginPubkey.toBase58();
      const globalPk = rt.genesis.globalConfigPubkey.toBase58();
      const preGlobal = rt.arena.readAccount(rt.genesis.globalConfigBytes)!.slice();
      const preSlot = rt.arena.slot();

      // 4a. Advance nowTsS past SOL-200-24H (#3) expiry -> binary hedge drops out of SPAN at nowTsS >= expiryTsS!
      const resBase = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ marginPubkey: demoMarginPk }),
      });
      const baseSim = (await resBase.json()) as SimulateTxResponse;
      expect(baseSim.ok).toBe(true);

      const resExpiredClock = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          marginPubkey: demoMarginPk,
          nowTsS: Number(dm3.expiryTsS) + 60,
        }),
      });
      expect(resExpiredClock.status).toBe(200);
      const expiredSim = (await resExpiredClock.json()) as SimulateTxResponse;
      expect(expiredSim.ok).toBe(true);
      // At nowTsS >= expiryTsS, the SOL-200-24H hedge is excluded from SPAN -> Group 0 requirement changes!
      expect(expiredSim.postSpan!.totalMaintReqMicro).not.toBe(baseSim.postSpan!.totalMaintReqMicro);

      // 4b. Combined spotShockBpsByGroup + 0x40 trade with auto-inferred marginPubkey (no marginPubkey/owner supplied)
      const solMktDecoded = decodeMarketState(rt.arena.readAccount(m1.marketBytes)!);
      const solTickSize = BigInt(solMktDecoded.tickSizeMicroUsdc || 10_000);
      const solMarkTick = Number((solMktDecoded.markPriceQ64 >> 64n) / solTickSize);
      const solSlabRaw = rt.arena.readAccount(m1.slabBytes)!;
      const solBaseTick = Number(
        new DataView(solSlabRaw.buffer, solSlabRaw.byteOffset).getBigInt64(0x30, true)
      );
      const solBuyLimitTick = Math.max(10, Math.min(9_500, solMarkTick - solBaseTick + 200));
      const allExtraMkts = Array.from(rt.genesis.markets.values())
        .filter((m) => m.marketId !== 1)
        .map((m) => ({ pubkey: m.marketPubkey.toBase58(), isSigner: false, isWritable: false }));

      const preDemoT4 = decodeMarginAccount(
        rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes())!,
        rt.genesis.demoMarginPubkey.toBytes()
      );
      const prePerp1T4 = preDemoT4.perpPositions.find((p) => p.marketId === 1)!.baseLots;

      const resCombined = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          spotShockBpsByGroup: { "0": -200 },
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoPk, isSigner: true, isWritable: false },
                { pubkey: globalPk, isSigner: false, isWritable: true },
                { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m1.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: demoMarginPk, isSigner: false, isWritable: true },
                { pubkey: mmMarginPk, isSigner: false, isWritable: true },
                ...allExtraMkts,
              ],
              dataHex: toHex(
                encodeExecuteHybridTradeIx({
                  side: 1,
                  isNo: 0,
                  limitPriceBps: solBuyLimitTick,
                  maxLots: 5n,
                  tif: 1,
                })
              ),
            },
          ],
        }),
      });
      expect(resCombined.status).toBe(200);
      const combSim = (await resCombined.json()) as SimulateTxResponse;
      expect(combSim.ok).toBe(true);
      expect(combSim.marginPubkey).toBe(demoMarginPk);
      expect(BigInt(combSim.postSpan!.groups[0].spotPriceQ64)).toBe(
        (BigInt(combSim.preSpan!.groups[0].spotPriceQ64) * 9_800n) / 10_000n
      );
      const combPerp1 = combSim.postMargin?.perpPositions?.find((p) => p.marketId === 1);
      expect(BigInt(combPerp1!.baseLots)).toBe(prePerp1T4 + 5n);

      // Primary arena still 100% untouched
      expect(rt.arena.slot()).toBe(preSlot);
      expect(bytesEqual(rt.arena.readAccount(rt.genesis.globalConfigBytes), preGlobal)).toBe(true);
      expect(rt.arena.verifyConservation().driftMicroUsdc).toBe(0n);
    } finally {
      rt.stop();
    }
  });

  test("Test 5: Brand-new MarginAccount creation (0x42 subaccount 1 with demoSignAs) infers sub1, preSpan=null, postSpan!=null, primary untouched", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: true });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      const demoPk = rt.genesis.demoTraderKeypair.publicKey;
      const [sub1Margin] = deriveMarginPda(demoPk, 1);
      const [demoUsdcAta] = deriveUserTokenPda(demoPk, rt.genesis.usdcMint);
      const preSlot = rt.arena.slot();
      const preGlobal = rt.arena.readAccount(rt.genesis.globalConfigBytes)!.slice();
      expect(rt.arena.hasAccount(sub1Margin.toBytes())).toBe(false);

      const ix42Data = encodeDepositOrWithdrawMarginIx({
        isDeposit: 1,
        assetId: 0,
        amount: 25_000_000_000n, // $25,000 USDC
        subaccountId: 1,
      });

      // Deliberately omit marginPubkey & owner while passing demoSignAs: "demoTrader"
      const res = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoPk.toBase58(), isSigner: true, isWritable: false },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: sub1Margin.toBase58(), isSigner: false, isWritable: true },
                { pubkey: demoUsdcAta.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
                { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
              ],
              dataHex: toHex(ix42Data),
            },
          ],
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SimulateTxResponse;
      expect(body.ok).toBe(true);
      expect(body.errorCode).toBe(0);
      expect(body.marginPubkey).toBe(sub1Margin.toBase58());
      expect(body.preSpan).toBeNull();
      expect(body.postSpan).not.toBeNull();
      expect(body.postMargin).not.toBeNull();
      expect(body.postMargin!.subaccountId).toBe(1);
      expect(BigInt(body.postMargin!.usdcBalanceMicro)).toBe(25_000_000_000n);

      // Primary arena MUST NOT contain the newly simulated subaccount 1
      expect(rt.arena.hasAccount(sub1Margin.toBytes())).toBe(false);
      expect(rt.arena.slot()).toBe(preSlot);
      expect(bytesEqual(rt.arena.readAccount(rt.genesis.globalConfigBytes), preGlobal)).toBe(true);
      expect(rt.arena.verifyConservation().driftMicroUsdc).toBe(0n);
    } finally {
      rt.stop();
    }
  });

  test("Test 6: Malformed instruction/account hardening (never 500) + 0x30/0x10 margin auto-inference", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: true });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      const m1 = rt.genesis.markets.get(1)!;
      const progId = MERIDIAN_PROGRAM_ID.toBase58();
      const globalPk = rt.genesis.globalConfigPubkey.toBase58();
      const demoPk = rt.genesis.demoTraderKeypair.publicKey.toBase58();
      const demoMarginPk = rt.genesis.demoMarginPubkey.toBase58();
      const mmPk = rt.genesis.mmMakerKeypair.publicKey.toBase58();
      const mmMarginPk = rt.genesis.mmMarginPubkey.toBase58();

      // 6a. Malformed accounts: [null] with demoSignAs MUST return 400 (never 500!)
      const resNullAcct = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [{ programId: progId, accounts: [null], dataHex: "40" }],
        }),
      });
      expect(resNullAcct.status).toBe(400);

      // 6b. Non-boolean isSigner -> 400
      const resStrSigner = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: progId,
              accounts: [{ pubkey: demoPk, isSigner: "false", isWritable: false }],
              dataHex: "40",
            },
          ],
        }),
      });
      expect(resStrSigner.status).toBe(400);

      // 6c. Unsafe integer nowTsS (exceeds MAX_SAFE_INTEGER / i64::MAX) -> 400
      const resUnsafeTs = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ marginPubkey: demoMarginPk, nowTsS: 1e20 }),
      });
      expect(resUnsafeTs.status).toBe(400);

      // 6d. Non-string marginPubkey / owner -> 400
      const resBadMgnType = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ marginPubkey: 12345 }),
      });
      expect(resBadMgnType.status).toBe(400);

      const resBadOwnerType = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ owner: { bad: true } }),
      });
      expect(resBadOwnerType.status).toBe(400);

      // 6e. > 16 instructions (e.g. 257 would wrap u8 to 1 without validation!) -> 400
      const tooManyIxs = Array.from({ length: 257 }, () => ({
        programId: progId,
        accounts: [],
        dataHex: "00",
      }));
      const resTooMany = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ instructions: tooManyIxs }),
      });
      expect(resTooMany.status).toBe(400);

      // 6f. 0x30 PlaceMakerOrder auto-infers marginPubkey at accounts[4] even without marginPubkey/owner/demoSignAs
      const solMktDecoded = decodeMarketState(rt.arena.readAccount(m1.marketBytes)!);
      const solTickSize = BigInt(solMktDecoded.tickSizeMicroUsdc || 10_000);
      const solMarkTick = Number((solMktDecoded.markPriceQ64 >> 64n) / solTickSize);
      const solSlabRaw = rt.arena.readAccount(m1.slabBytes)!;
      const solBaseTick = Number(
        new DataView(solSlabRaw.buffer, solSlabRaw.byteOffset).getBigInt64(0x30, true)
      );
      const restingBidTick = Math.max(10, Math.min(9_500, solMarkTick - solBaseTick - 150));
      const allExtraMkts = Array.from(rt.genesis.markets.values())
        .filter((m) => m.marketId !== 1)
        .map((m) => ({ pubkey: m.marketPubkey.toBase58(), isSigner: false, isWritable: false }));

      const ix30 = encodePlaceMakerOrderIx({
        side: 1,
        isNo: 0,
        priceBps: restingBidTick,
        qtyLots: 2n,
        clientId: 999_001n,
        flags: 0x08, // POST_ONLY
        pegOrTtl: 0,
      });
      const res30 = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          instructions: [
            {
              programId: progId,
              accounts: [
                { pubkey: demoPk, isSigner: true, isWritable: false },
                { pubkey: globalPk, isSigner: false, isWritable: false },
                { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m1.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: demoMarginPk, isSigner: false, isWritable: true },
                ...allExtraMkts,
              ],
              dataHex: toHex(ix30),
            },
          ],
        }),
      });
      expect(res30.status).toBe(200);
      const data30 = (await res30.json()) as SimulateTxResponse;
      expect(data30.ok).toBe(true);
      expect(data30.marginPubkey).toBe(demoMarginPk);
      expect(data30.preSpan).not.toBeNull();
      expect(data30.postSpan).not.toBeNull();

      // 6g. 0x10 CancelOrder auto-infers marginPubkey at accounts[3]
      const ix10 = encodeCancelOrderIx({ orderSlotIdx: 0, orderId: 1n });
      const res10 = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          instructions: [
            {
              programId: progId,
              accounts: [
                { pubkey: mmPk, isSigner: true, isWritable: false },
                { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m1.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: mmMarginPk, isSigner: false, isWritable: true },
              ],
              dataHex: toHex(ix10),
            },
          ],
        }),
      });
      expect(res10.status).toBe(200);
      const data10 = (await res10.json()) as SimulateTxResponse;
      expect(data10.marginPubkey).toBe(mmMarginPk);
      expect(data10.preSpan).not.toBeNull();
    } finally {
      rt.stop();
    }
  });

  test("Test 7: Shock-induced failure, BTC/ETH (Groups 1 & 2) shocks, and 0x02 Ed25519+Pyth Lazer oracle sync simulation", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: true });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      const m1 = rt.genesis.markets.get(1)!;
      const demoPk = rt.genesis.demoTraderKeypair.publicKey;
      const demoMarginPk = rt.genesis.demoMarginPubkey.toBase58();
      const globalPk = rt.genesis.globalConfigPubkey.toBase58();
      const [demoUsdcAta] = deriveUserTokenPda(demoPk, rt.genesis.usdcMint);
      const preGlobal = rt.arena.readAccount(rt.genesis.globalConfigBytes)!.slice();
      const preM1 = rt.arena.readAccount(m1.marketBytes)!.slice();
      const preSlot = rt.arena.slot();

      // 7a. Compute a USDC withdrawal that succeeds unshocked but FAILS under -95% SOL shock!
      // Withdraw 100% of free USDC so SOL + JitoSOL collateral (~$17.5k weighted) is the sole margin backing:
      // succeeds unshocked (~$17.5k > ~$129 req), fails with InsufficientMargin (6002) under -95% SOL shock (~$875 < ~$2.58k req)!
      const demoMgnDecoded = decodeMarginAccount(
        rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes())!,
        rt.genesis.demoMarginPubkey.toBytes()
      );
      const allMktsReadOnly = Array.from(rt.genesis.markets.values()).map((m) => ({
        pubkey: m.marketPubkey.toBase58(),
        isSigner: false,
        isWritable: false,
      }));
      const withdrawIx = {
        programId: MERIDIAN_PROGRAM_ID.toBase58(),
        accounts: [
          { pubkey: demoPk.toBase58(), isSigner: true, isWritable: false },
          { pubkey: globalPk, isSigner: false, isWritable: true },
          { pubkey: demoMarginPk, isSigner: false, isWritable: true },
          { pubkey: demoUsdcAta.toBase58(), isSigner: false, isWritable: true },
          { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
          { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
          ...allMktsReadOnly,
        ],
        dataHex: toHex(
          encodeDepositOrWithdrawMarginIx({
            isDeposit: 0,
            assetId: 0,
            amount: 500_000_000n,
          })
        ),
      };

      const resUnshocked = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          marginPubkey: demoMarginPk,
          instructions: [withdrawIx],
        }),
      });
      const unshocked = (await resUnshocked.json()) as SimulateTxResponse;
      expect(unshocked.ok).toBe(true);
      expect(unshocked.postSpan).not.toBeNull();

      const resShockedFail = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          marginPubkey: demoMarginPk,
          spotShockBpsByGroup: { "0": -9500 },
          instructions: [withdrawIx],
        }),
      });
      const shockedFail = (await resShockedFail.json()) as SimulateTxResponse;
      expect(shockedFail.ok).toBe(false);
      expect(shockedFail.errorCode).toBe(6002); // InsufficientMargin under -95% SOL shock!
      expect(shockedFail.preSpan).not.toBeNull();
      expect(shockedFail.postSpan).toBeNull();

      // 7b. Group "1" (BTC) -15% and Group "2" (ETH) +20% spot shocks
      const resBtcEth = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          marginPubkey: demoMarginPk,
          spotShockBpsByGroup: { "1": -1500, "2": 2000 },
        }),
      });
      expect(resBtcEth.status).toBe(200);
      const btcEth = (await resBtcEth.json()) as SimulateTxResponse;
      expect(btcEth.ok).toBe(true);
      expect(btcEth.postSpan!.groups[0].spotPriceQ64).toBe(btcEth.preSpan!.groups[0].spotPriceQ64);
      expect(BigInt(btcEth.postSpan!.groups[1].spotPriceQ64)).toBe(
        (BigInt(btcEth.preSpan!.groups[1].spotPriceQ64) * 8_500n) / 10_000n
      );
      expect(BigInt(btcEth.postSpan!.groups[2].spotPriceQ64)).toBe(
        (BigInt(btcEth.preSpan!.groups[2].spotPriceQ64) * 12_000n) / 10_000n
      );

      // 7c. Simulate real cryptographic Ed25519 + 0x02 SyncPythLazerAndJito (SOL=$210)
      const gDecoded = decodeGlobalConfig(preGlobal);
      const nextTsS = gDecoded.lastOracleSyncTsS + 10n;
      const newSolMicro = 210_000_000n;
      const lazerMsg = buildLazerMessage(nextTsS * 1_000_000n, [
        { feedId: 6, priceMicroUsdc: newSolMicro, confBps: 8 },
      ]);
      const lazerSig = signEd25519WithSeed(
        rt.genesis.lazerSignerKeypair.secretKey.subarray(0, 32),
        lazerMsg
      );
      const edIxData = buildEd25519IxData(
        [rt.genesis.lazerSignerKeypair.publicKey.toBytes()],
        [lazerSig],
        lazerMsg
      );

      const res02 = await fetch(`${baseUrl}/api/tx/simulate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          marginPubkey: demoMarginPk,
          instructions: [
            {
              programId: ED25519_PROGRAM_ID.toBase58(),
              accounts: [],
              dataHex: toHex(edIxData),
            },
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
                { pubkey: globalPk, isSigner: false, isWritable: true },
                { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
                { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
                { pubkey: rt.genesis.jitoStakePool.toBase58(), isSigner: false, isWritable: false },
                { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m1.slabPubkey.toBase58(), isSigner: false, isWritable: true },
              ],
              dataHex: toHex(Uint8Array.of(0x02, 1, 0)),
            },
          ],
        }),
      });
      expect(res02.status).toBe(200);
      const data02 = (await res02.json()) as SimulateTxResponse;
      expect(data02.ok).toBe(true);
      expect(data02.errorCode).toBe(0);
      expect(BigInt(data02.postSpan!.groups[0].spotPriceQ64) >> 64n).toBe(newSolMicro);

      // Primary arena MUST remain 100% bit-for-bit untouched
      expect(rt.arena.slot()).toBe(preSlot);
      expect(bytesEqual(rt.arena.readAccount(rt.genesis.globalConfigBytes), preGlobal)).toBe(true);
      expect(bytesEqual(rt.arena.readAccount(m1.marketBytes), preM1)).toBe(true);
      expect(rt.arena.verifyConservation().driftMicroUsdc).toBe(0n);
    } finally {
      rt.stop();
    }
  });
});
