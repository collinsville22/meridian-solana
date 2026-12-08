import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "../src/solana_lite";
import { startIndexerServer, computeGatewayTxDigest } from "../src/server";
import {
  computeCoreFundingHourlyBps,
  computePremiumBps,
  computeSessionChangeBps,
  MarketSessionTracker,
} from "../src/projector";
import {
  ED25519_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID,
  PYTH_LAZER_STORAGE_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  deriveMarginPda,
  deriveMarketPda,
  deriveMarketVaultPda,
  deriveSlabPda,
  deriveUserTokenPda,
  deriveLpPositionPda,
} from "../src/pda";
import {
  buildEd25519IxData,
  buildLazerMessage,
  signEd25519WithSeed,
} from "../src/genesis";
import {
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  ORDER_FLAG_POST_ONLY,
  decodeMarketState,
} from "../src/decoders";
import {
  evaluateMarginAccountSpanHealth,
  decodeGlobalConfig as sdkDecodeGlobal,
  decodeMarginAccount as sdkDecodeMargin,
  decodeMarketState as sdkDecodeMarket,
} from "../../../packages/sdk/src/codecs";

function toHex(u8: Uint8Array): string {
  return Buffer.from(u8).toString("hex");
}

function encodeDepositIx(isDeposit: boolean, assetId: number, amount: bigint, subaccountId?: number): Uint8Array {
  const out = new Uint8Array(subaccountId !== undefined ? 13 : 11);
  const v = new DataView(out.buffer);
  out[0] = 0x42;
  out[1] = isDeposit ? 1 : 0;
  out[2] = assetId;
  v.setBigUint64(3, amount, true);
  if (subaccountId !== undefined) {
    v.setUint16(11, subaccountId, true);
  }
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

function encodeProvidePmAmmLpIx(isDeposit: boolean, shareAmount: bigint): Uint8Array {
  const out = new Uint8Array(10);
  out[0] = 0x31;
  out[1] = isDeposit ? 1 : 0;
  new DataView(out.buffer).setBigUint64(2, shareAmount, true);
  return out;
}

describe("Phase 1 L9 Backend & API Wiring Deltas", () => {
  test("zero 'any' types across packages/sdk/src and services/indexer-api/src", () => {
    const dirs = [
      join(import.meta.dir, "../../../packages/sdk/src"),
      join(import.meta.dir, "../src"),
    ];
    const anyRegex = /(:\s*any\b|\bas\s+any\b|<any>)/;
    const offenders: string[] = [];
    for (const dir of dirs) {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".ts")) continue;
        const full = join(dir, name);
        const src = readFileSync(full, "utf8");
        const lines = src.split(/\r?\n/);
        lines.forEach((line, idx) => {
          const codeOnly = line.replace(/\/\/.*$/, "");
          if (anyRegex.test(codeOnly)) {
            offenders.push(`${name}:${idx + 1}: ${line.trim()}`);
          }
        });
      }
    }
    expect(offenders).toEqual([]);
  });

  test("computeCoreFundingHourlyBps exact meridian-core parity, sub-bp precision, null guards & never decoding source slab EMA", () => {
    // 1. Exact fixture from `crates/meridian-core/src/lib.rs:4053`:
    //    cum_funding_long_q64 jumps +$3.00/lot (`3_000_000 << 64`) over 3600s at mark=$200, lotSize=1.0 -> exact 150 bps/hr
    const libRsBps = computeCoreFundingHourlyBps(
      1_000_000n << 64n,
      1_700_000_000n,
      4_000_000n << 64n,
      1_700_003_600n,
      200_000_000n,
      1_000_000n
    );
    expect(libRsBps).toBe(150);

    // 2. Exact fixture from `crates/meridian-core/src/oracle.rs:1416`:
    //    basis_micro = +1_850_000 (+100 bps on $185 SOL) -> 8h funding rate = 100 bps / 8h = 12.5 bps/hr
    const basisMicro = 1_850_000n;
    const ratePerLotSecQ64 = (basisMicro << 64n) / 28_800n;
    const delta1h = ratePerLotSecQ64 * 3_600n;
    const oracle1hBps = computeCoreFundingHourlyBps(
      0n,
      1_700_000_000n,
      delta1h,
      1_700_003_600n,
      185_000_000n,
      1_000_000n
    );
    expect(oracle1hBps).toBe(12.5);

    // 3. Same rate observed over a 60s interval still yields 12.5 bps/hr
    const delta60s = ratePerLotSecQ64 * 60n;
    const oracle60sBps = computeCoreFundingHourlyBps(
      100n << 64n,
      1_700_000_000n,
      (100n << 64n) + delta60s,
      1_700_000_060n,
      185_000_000n,
      1_000_000n
    );
    expect(oracle60sBps).toBe(12.5);

    // 4. Sub-bp precision (0.125 bps/hr = 10.95% APR) & negative funding (-12.5 bps/hr)
    const subBpBasis = 18_500n; // +1 bp basis on $185 -> 0.125 bps/hr
    const subBpDelta = ((subBpBasis << 64n) / 28_800n) * 3_600n;
    expect(
      computeCoreFundingHourlyBps(0n, 1000n, subBpDelta, 4600n, 185_000_000n, 1_000_000n)
    ).toBe(0.125);
    expect(
      computeCoreFundingHourlyBps(0n, 1000n, -delta1h, 4600n, 185_000_000n, 1_000_000n)
    ).toBe(-12.5);

    // 5. Boundary & null guards
    expect(computeCoreFundingHourlyBps(0n, 1000n, delta1h, 1000n, 185_000_000n, 1_000_000n)).toBeNull();
    expect(computeCoreFundingHourlyBps(0n, 2000n, delta1h, 1000n, 185_000_000n, 1_000_000n)).toBeNull();
    expect(computeCoreFundingHourlyBps(0n, 1000n, delta1h, 4600n, 0n, 1_000_000n)).toBeNull();
    expect(computeCoreFundingHourlyBps(0n, 1000n, delta1h, 4600n, 185_000_000n, 0n)).toBeNull();

    // 6. computePremiumBps & computeSessionChangeBps
    expect(
      computePremiumBps({
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        isFundingRateEmaEquation: false,
        isProbWeightedEquation: false,
        markPriceQ64: 185_185_000n << 64n,
        indexPriceQ64: 185_000_000n << 64n,
      })
    ).toBe(10);
    expect(
      computePremiumBps({
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        isFundingRateEmaEquation: true,
        isProbWeightedEquation: false,
        markPriceQ64: 100_000_000n << 64n,
        indexPriceQ64: 200_000_000_000n << 64n, // d_gate, NOT index spot!
      })
    ).toBe(0);
    expect(
      computePremiumBps({
        instrumentKind: INSTRUMENT_BINARY_OUTCOME,
        isFundingRateEmaEquation: false,
        isProbWeightedEquation: false,
        markPriceQ64: (4200n << 64n) / 10_000n,
        indexPriceQ64: 185_000_000n << 64n,
      })
    ).toBe(0);

    expect(computeSessionChangeBps(0n, 185_000_000n)).toBeNull();
    expect(computeSessionChangeBps(185_000_000n, 185_000_000n)).toBeNull();
    expect(computeSessionChangeBps(185_000_000n, 186_850_000n)).toBe(100);
    expect(computeSessionChangeBps(185_000_000n, 183_150_000n)).toBe(-100);

    // 7. MarketSessionTracker single observation returns null until dtS > 0
    const rt = startIndexerServer({ port: 0 });
    try {
      const m1 = rt.genesis.markets.get(1)!;
      const dm1 = decodeMarketState(rt.arena.readAccount(m1.marketBytes)!);
      const tracker = new MarketSessionTracker();
      const first = tracker.observeMarket(rt.arena, dm1, 1_700_000_000_000);
      expect(first.fundingRateHourlyBps).toBeNull();
      expect(first.sessionChangeBps).toBeNull();
      expect(first.sessionOpenMarkMicro).toBe("185000000");
      expect(first.sessionStartTsMs).toBe(1_700_000_000_000);
      // Repeated observation at same ts still returns null
      const secondSameTs = tracker.observeMarket(rt.arena, dm1, 1_700_000_001_000);
      expect(secondSameTs.fundingRateHourlyBps).toBeNull();
    } finally {
      rt.stop();
    }
  });

  test("Delta #2, #4, #5 & Vaults: /api/margin?subaccountId, /api/margins, /api/orders, /api/lp & full 32-market vaults", async () => {
    const rt = startIndexerServer({ port: 0 });
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;
      const demoOwner = rt.genesis.demoTraderKeypair.publicKey;
      const mmOwner = rt.genesis.mmMakerKeypair.publicKey;

      // 1. Vaults exposes all 32 marketExposureMicroUsdc slots (not truncated at 8!)
      const vaults = (await (await fetch(`${baseUrl}/api/vaults`)).json()) as Array<{
        name: string;
        marketExposureMicroUsdc: string[];
      }>;
      expect(vaults.length).toBe(2);
      expect(vaults[0].marketExposureMicroUsdc.length).toBe(32);
      expect(vaults[1].marketExposureMicroUsdc.length).toBe(32);

      // 2. GET /api/margin/:owner?subaccountId=0 vs invalid vs missing subaccountId=2
      const sub0Res = await fetch(`${baseUrl}/api/margin/${demoOwner.toBase58()}?subaccountId=0`);
      expect(sub0Res.status).toBe(200);
      const sub0 = (await sub0Res.json()) as { subaccountId: number; marginPubkey: string; usdcBalanceMicro: string };
      expect(sub0.subaccountId).toBe(0);
      expect(sub0.marginPubkey).toBe(rt.genesis.demoMarginPubkey.toBase58());

      const badSubRes = await fetch(`${baseUrl}/api/margin/${demoOwner.toBase58()}?subaccountId=-1`);
      expect(badSubRes.status).toBe(400);
      const badSubRes2 = await fetch(`${baseUrl}/api/margin/${demoOwner.toBase58()}?subaccountId=70000`);
      expect(badSubRes2.status).toBe(400);
      const missingSubRes = await fetch(`${baseUrl}/api/margin/${demoOwner.toBase58()}?subaccountId=2`);
      expect(missingSubRes.status).toBe(404);

      // 3. Create subaccountId=2 for demoTrader via 0x42 Deposit (using demoSignAs!)
      const [demoSub2Pda] = deriveMarginPda(demoOwner, 2);
      const [demoUsdcAta] = deriveUserTokenPda(demoOwner, rt.genesis.usdcMint);
      const depSub2Res = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwner.toBase58(), isSigner: true, isWritable: false },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: demoSub2Pda.toBase58(), isSigner: false, isWritable: true },
                { pubkey: demoUsdcAta.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
                { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
              ],
              dataHex: toHex(encodeDepositIx(true, 0, 15_000_000_000n, 2)),
            },
          ],
        }),
      });
      expect(depSub2Res.status).toBe(200);
      const depSub2Json = (await depSub2Res.json()) as { ok: boolean; conservationDriftMicro: string };
      expect(depSub2Json.ok).toBe(true);
      expect(depSub2Json.conservationDriftMicro).toBe("0");

      // Query subaccount 2 directly
      const sub2Res = await fetch(`${baseUrl}/api/margin/${demoOwner.toBase58()}?subaccountId=2`);
      expect(sub2Res.status).toBe(200);
      const sub2 = (await sub2Res.json()) as { subaccountId: number; marginPubkey: string; usdcBalanceMicro: string };
      expect(sub2.subaccountId).toBe(2);
      expect(sub2.marginPubkey).toBe(demoSub2Pda.toBase58());
      expect(sub2.usdcBalanceMicro).toBe("15000000000");

      // GET /api/margins/:owner lists BOTH subaccount 0 and subaccount 2 sorted ascending
      const marginsList = (await (await fetch(`${baseUrl}/api/margins/${demoOwner.toBase58()}`)).json()) as {
        owner: string;
        subaccounts: Array<{ subaccountId: number; marginPubkey: string; usdcBalanceMicro: string }>;
      };
      expect(marginsList.owner).toBe(demoOwner.toBase58());
      expect(marginsList.subaccounts.map((s) => s.subaccountId)).toEqual([0, 2]);
      expect(marginsList.subaccounts[1].usdcBalanceMicro).toBe("15000000000");

      // Fresh wallet returns empty subaccounts array (200 OK)
      const freshWallet = Keypair.generate().publicKey.toBase58();
      const emptyMargins = (await (await fetch(`${baseUrl}/api/margins/${freshWallet}`)).json()) as {
        owner: string;
        subaccounts: unknown[];
      };
      expect(emptyMargins.subaccounts).toEqual([]);

      // 4. GET /api/orders/:owner — check MM orders & multi-subaccount demoTrader resting orders
      const mmOrdersRes = await fetch(`${baseUrl}/api/orders/${mmOwner.toBase58()}`);
      expect(mmOrdersRes.status).toBe(200);
      const mmOrders = (await mmOrdersRes.json()) as {
        owner: string;
        orders: Array<{
          subaccountId: number;
          marketId: number;
          ticker: string;
          orderId: string;
          side: "buy" | "sell";
          tickIdx: number;
          priceMicroUsdc: string;
          qtyLots: string;
          flags: number;
        }>;
      };
      expect(mmOrders.orders.length).toBeGreaterThanOrEqual(10);
      expect(new Set(mmOrders.orders.map((o) => o.marketId)).size).toBe(4);

      // Place resting orders for demoTrader on sub0 (Mkt #3) and sub2 (Mkt #1)
      const m1 = rt.genesis.markets.get(1)!;
      const m3 = rt.genesis.markets.get(3)!;
      const m1SlabRaw = rt.arena.readAccount(m1.slabBytes)!;
      const m1BaseTick = Number(new DataView(m1SlabRaw.buffer, m1SlabRaw.byteOffset).getBigInt64(0x30, true));
      const m1BidOffset = Math.max(1, 18_500 - m1BaseTick - 250); // $182.50 post-only bid

      const placeOrdersRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwner.toBase58(), isSigner: true, isWritable: false },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
                { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m3.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
              ],
              dataHex: toHex(
                encodePlaceMakerIx({
                  side: 1,
                  isNo: 0,
                  priceBps: 3_900,
                  qtyLots: 75n,
                  clientId: 77701n,
                  flags: ORDER_FLAG_POST_ONLY,
                  pegOrTtl: 0,
                })
              ),
            },
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwner.toBase58(), isSigner: true, isWritable: false },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
                { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m1.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: demoSub2Pda.toBase58(), isSigner: false, isWritable: true },
              ],
              dataHex: toHex(
                encodePlaceMakerIx({
                  side: 1,
                  isNo: 0,
                  priceBps: m1BidOffset,
                  qtyLots: 10n,
                  clientId: 77702n,
                  flags: ORDER_FLAG_POST_ONLY,
                  pegOrTtl: 0,
                })
              ),
            },
          ],
        }),
      });
      expect(placeOrdersRes.status).toBe(200);
      expect(((await placeOrdersRes.json()) as { ok: boolean }).ok).toBe(true);

      const demoOrders = (await (await fetch(`${baseUrl}/api/orders/${demoOwner.toBase58()}`)).json()) as {
        owner: string;
        orders: Array<{
          subaccountId: number;
          marketId: number;
          ticker: string;
          orderId: string;
          side: "buy" | "sell";
          tickIdx: number;
          priceMicroUsdc: string;
          qtyLots: string;
        }>;
      };
      expect(demoOrders.orders.length).toBe(2);
      const ordM3 = demoOrders.orders.find((o) => o.orderId === "77701");
      const ordM1 = demoOrders.orders.find((o) => o.orderId === "77702");
      expect(ordM3).toBeDefined();
      expect(ordM3!.subaccountId).toBe(0);
      expect(ordM3!.marketId).toBe(3);
      expect(ordM3!.ticker).toBe("SOL-200-24H");
      expect(ordM3!.side).toBe("buy");
      expect(ordM3!.tickIdx).toBe(3_900);
      expect(ordM3!.priceMicroUsdc).toBe("390000");
      expect(ordM3!.qtyLots).toBe("75");

      expect(ordM1).toBeDefined();
      expect(ordM1!.subaccountId).toBe(2);
      expect(ordM1!.marketId).toBe(1);
      expect(ordM1!.ticker).toBe("SOL-PERP");
      expect(ordM1!.side).toBe("buy");
      expect(ordM1!.priceMicroUsdc).toBe("182500000");
      expect(ordM1!.qtyLots).toBe("10");

      // 5. GET /api/lp/:owner — check MM Maker LP positions (#3 & #4) + demoTrader new LP deposit on #3
      const mmLp = (await (await fetch(`${baseUrl}/api/lp/${mmOwner.toBase58()}`)).json()) as {
        owner: string;
        positions: Array<{
          marketId: number;
          ticker: string;
          ammShares: string;
          shareOfPoolBps: number;
        }>;
      };
      expect(mmLp.positions.length).toBe(2);
      expect(mmLp.positions.map((p) => p.marketId).sort((a, b) => a - b)).toEqual([3, 4]);
      expect(mmLp.positions[0].ammShares).toBe("5000");
      expect(mmLp.positions[0].shareOfPoolBps).toBeGreaterThan(0);

      const demoLpBefore = (await (await fetch(`${baseUrl}/api/lp/${demoOwner.toBase58()}`)).json()) as {
        positions: unknown[];
      };
      expect(demoLpBefore.positions).toEqual([]);

      const [demoLpM3] = deriveLpPositionPda(m3.marketPubkey, demoOwner);
      const lpDepRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwner.toBase58(), isSigner: true, isWritable: false },
                { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: demoLpM3.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: false },
                { pubkey: rt.genesis.markets.get(2)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
                { pubkey: rt.genesis.markets.get(4)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
              ],
              dataHex: toHex(encodeProvidePmAmmLpIx(true, 1_000n)),
            },
          ],
        }),
      });
      expect(lpDepRes.status).toBe(200);
      expect(((await lpDepRes.json()) as { ok: boolean }).ok).toBe(true);

      const demoLpAfter = (await (await fetch(`${baseUrl}/api/lp/${demoOwner.toBase58()}`)).json()) as {
        positions: Array<{ lpPubkey: string; marketId: number; ammShares: string; ticker: string }>;
      };
      expect(demoLpAfter.positions.length).toBe(1);
      expect(demoLpAfter.positions[0].lpPubkey).toBe(demoLpM3.toBase58());
      expect(demoLpAfter.positions[0].marketId).toBe(3);
      expect(demoLpAfter.positions[0].ticker).toBe("SOL-200-24H");
      expect(demoLpAfter.positions[0].ammShares).toBe("1000");
    } finally {
      rt.stop();
    }
  });

  test("P0-7: POST /api/tx demoSignAs security gates (forbids non-demo signers, unknown roles, replay, and RPC mode)", async () => {
    const rt = startIndexerServer({ port: 0 });
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;
      const m3 = rt.genesis.markets.get(3)!;
      const demoOwner = rt.genesis.demoTraderKeypair.publicKey.toBase58();

      // 1. Valid demoSignAs='demoTrader' with explicit nonce succeeds once, then replay returns 409
      const validPayload = {
        demoSignAs: "demoTrader",
        nonce: "p07-fixed-nonce-1",
        instructions: [
          {
            programId: MERIDIAN_PROGRAM_ID.toBase58(),
            accounts: [
              { pubkey: demoOwner, isSigner: true, isWritable: false },
              { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
              { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
              { pubkey: m3.slabPubkey.toBase58(), isSigner: false, isWritable: true },
              { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
            ],
            dataHex: toHex(
              encodePlaceMakerIx({
                side: 1,
                isNo: 0,
                priceBps: 3_800,
                qtyLots: 10n,
                clientId: 88801n,
                flags: ORDER_FLAG_POST_ONLY,
                pegOrTtl: 0,
              })
            ),
          },
        ],
      };
      const r1 = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validPayload),
      });
      expect(r1.status).toBe(200);
      expect(((await r1.json()) as { ok: boolean }).ok).toBe(true);

      const rReplay = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validPayload),
      });
      expect(rReplay.status).toBe(409);

      // 2. Rejects admin signer escalation with 403
      const rAdmin = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: true },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
              ],
              dataHex: "02",
            },
          ],
        }),
      });
      expect(rAdmin.status).toBe(403);

      // 3. Rejects mmMaker signer escalation with 403
      const rMm = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: rt.genesis.mmMakerKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
              ],
              dataHex: "30",
            },
          ],
        }),
      });
      expect(rMm.status).toBe(403);

      // 4. Rejects unsupported role (e.g. "admin" / "keeper") with 403
      const rBadRole = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "admin",
          instructions: validPayload.instructions,
        }),
      });
      expect(rBadRole.status).toBe(403);

      // 5. Rejects when SOLANA_RPC_URL is set with 403
      const prevRpc = process.env.SOLANA_RPC_URL;
      process.env.SOLANA_RPC_URL = "https://api.devnet.solana.com";
      try {
        const rRpc = await fetch(`${baseUrl}/api/tx`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            demoSignAs: "demoTrader",
            nonce: "p07-rpc-blocked",
            instructions: validPayload.instructions,
          }),
        });
        expect(rRpc.status).toBe(403);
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

  test("Rich Demo Genesis (richDemo=true): 0 drift, hedged SPAN together < separately, live 3-outcome Simplex + 0x45 arb & #6B SOL-FUND-SWAP", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: true });
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;

      // 1. Exact 0 drift & all 11 V2 active markets (#1..#10 + 0x8001)
      const health = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
        ok: boolean;
        activeMarkets: number;
        conservationDriftMicro: string;
        vaultConservationOk: boolean;
        pmAmmSolvencyOk: boolean;
        slabIntegrityOk: boolean;
      };
      expect(health.ok).toBe(true);
      expect(health.activeMarkets).toBe(11);
      expect(health.conservationDriftMicro).toBe("0");
      expect(health.vaultConservationOk).toBe(true);
      expect(health.pmAmmSolvencyOk).toBe(true);
      expect(health.slabIntegrityOk).toBe(true);

      // 2. Verify demoTrader has hedged Long SOL-PERP (#1) + Long NO dynamic SOL Binary (#3) AND Margin together < separately!
      const marginJson = (await (
        await fetch(`${baseUrl}/api/margin/${rt.genesis.demoTraderKeypair.publicKey.toBase58()}?raw=1`)
      ).json()) as {
        subaccountId: number;
        perpPositions: Array<{ marketId: number; baseLots: string }>;
        outcomePositions: Array<{ marketId: number; yesLots: string; noLots: string }>;
        span: { totalInitReqMicro: string; totalMaintReqMicro: string };
      };
      expect(marginJson.subaccountId).toBe(0);
      const solPerpPos = marginJson.perpPositions.find((p) => p.marketId === 1);
      const solBinPos = marginJson.outcomePositions.find((o) => o.marketId === 3);
      expect(solPerpPos).toBeDefined();
      expect(BigInt(solPerpPos!.baseLots)).toBeGreaterThan(0n);
      expect(solBinPos).toBeDefined();
      expect(BigInt(solBinPos!.noLots)).toBeGreaterThan(0n);

      // Prove Margin together < separately (>= $200 saved) via exact SDK SPAN evaluator mirroring Rust kernel!
      const globalAcc = sdkDecodeGlobal(rt.arena.readAccount(rt.genesis.globalConfigBytes)!);
      const marginAcc = sdkDecodeMargin(rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes())!);
      const sdkMarkets = Array.from(rt.genesis.markets.values()).map((m) =>
        sdkDecodeMarket(rt.arena.readAccount(m.marketBytes)!)
      );
      const nowS = globalAcc.lastOracleSyncTsS;
      const combinedSpan = evaluateMarginAccountSpanHealth(globalAcc, marginAcc, nowS, false, sdkMarkets);
      const perpOnlySpan = evaluateMarginAccountSpanHealth(
        globalAcc,
        { ...marginAcc, outcomePositions: [] },
        nowS,
        false,
        sdkMarkets
      );
      const noOnlySpan = evaluateMarginAccountSpanHealth(
        globalAcc,
        { ...marginAcc, perpPositions: [] },
        nowS,
        false,
        sdkMarkets
      );
      expect(perpOnlySpan.totalMarginReqMicro).toBeGreaterThan(0n);
      expect(noOnlySpan.totalMarginReqMicro).toBeGreaterThan(0n);
      expect(combinedSpan.totalMarginReqMicro).toBeLessThan(
        perpOnlySpan.totalMarginReqMicro + noOnlySpan.totalMarginReqMicro
      );
      expect(
        perpOnlySpan.totalMarginReqMicro + noOnlySpan.totalMarginReqMicro - combinedSpan.totalMarginReqMicro
      ).toBeGreaterThanOrEqual(200_000_000n);

      // 3. Verify 3-outcome Simplex cluster (#5, #6, #7) + live 0x45 rebalance at 0 drift!
      const markets = (await (await fetch(`${baseUrl}/api/markets`)).json()) as Array<{
        marketId: number;
        symbol: string;
        markPriceQ64: string;
        simplex?: { groupId: number; nOutcomes: number; outcomeIdx: number; anchorMktId: number; netCompleteSetsLots: string };
        fundingRate?: { sourceMarketId: number; parUsd: number; initialized: boolean; sampleCount: number };
        fundingRateHourlyBps: number | null;
        premiumBps: number;
        sessionOpenMarkMicro: string;
        sessionChangeBps: number | null;
        sessionStartTsMs: number;
      }>;
      expect(markets.length).toBe(11);
      const simplexMkts = markets.filter((m) => m.marketId >= 5 && m.marketId <= 7);
      expect(simplexMkts.length).toBe(3);
      let probSumBps = 0;
      for (const sm of simplexMkts) {
        expect(sm.simplex?.groupId).toBe(1);
        expect(sm.simplex?.nOutcomes).toBe(3);
        expect(sm.simplex?.anchorMktId).toBe(5);
        probSumBps += Number((BigInt(sm.markPriceQ64) * 10_000n) >> 64n);
      }
      expect(probSumBps).toBeGreaterThan(10_500);

      // Execute live 0x45 ConvertNegRiskSimplex via demoSignAs='demoTrader' to prove touchable rebalance!
      const convIx = new Uint8Array(20);
      const cv = new DataView(convIx.buffer);
      convIx[0] = 0x45;
      cv.setUint16(1, 1, true); // groupId = 1
      convIx[3] = 3; // nOutcomes = 3
      cv.setBigUint64(4, 1_500n, true);
      cv.setBigUint64(12, 1n, true);
      const convRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: rt.genesis.demoTraderKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.markets.get(5)!.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.markets.get(6)!.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.markets.get(7)!.marketPubkey.toBase58(), isSigner: false, isWritable: true },
              ],
              dataHex: toHex(convIx),
            },
          ],
        }),
      });
      expect(convRes.status).toBe(200);
      const convJson = (await convRes.json()) as { ok: boolean; conservationDriftMicro: string };
      expect(convJson.ok).toBe(true);
      expect(convJson.conservationDriftMicro).toBe("0");

      // 4. Verify #6B SOL-FUND-SWAP (#8) is initialized AND source #1 SOL-PERP NEVER decodes slab EMA!
      const m1Dto = markets.find((m) => m.marketId === 1)!;
      const m8Dto = markets.find((m) => m.marketId === 8)!;
      expect(m1Dto.fundingRate).toBeUndefined(); // Critical Binding Note #2: NEVER decode source slab [12] as EMA!
      expect(m8Dto.symbol).toBe("SOL-FUND-SWAP");
      expect(m8Dto.fundingRate).toBeDefined();
      expect(m8Dto.fundingRate!.sourceMarketId).toBe(1);
      expect(m8Dto.fundingRate!.parUsd).toBe(100);
      expect(m8Dto.fundingRate!.initialized).toBe(true);
      expect(m8Dto.fundingRate!.sampleCount).toBeGreaterThanOrEqual(1);
      expect(m8Dto.premiumBps).toBe(0);

      // 5. Push a live 0x02 oracle sync on #1 SOL-PERP (+1.00% move $196 -> $197.96 & +60s clock) -> verifies
      //    honest live fundingRateHourlyBps & sessionChangeBps transition from null to real values!
      const dm1Pre = decodeMarketState(rt.arena.readAccount(rt.genesis.markets.get(1)!.marketBytes)!);
      const nextTsS = dm1Pre.lastFundingTsS + 60n;
      const lazerMsg = buildLazerMessage(nextTsS * 1_000_000n, [
        { feedId: 6, priceMicroUsdc: 197_960_000n, confBps: 8 },
      ]);
      const lazerSig = signEd25519WithSeed(rt.genesis.lazerSignerKeypair.secretKey.subarray(0, 32), lazerMsg);
      const edIxData = buildEd25519IxData([rt.genesis.lazerSignerKeypair.publicKey.toBytes()], [lazerSig], lazerMsg);
      const syncIxs = [
        {
          programId: ED25519_PROGRAM_ID.toBase58(),
          accounts: [],
          dataHex: toHex(edIxData),
        },
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: PYTH_LAZER_STORAGE_ID.toBase58(), isSigner: false, isWritable: false },
            { pubkey: rt.genesis.jitoStakePool.toBase58(), isSigner: false, isWritable: false },
            { pubkey: rt.genesis.markets.get(1)!.marketPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.markets.get(1)!.slabPubkey.toBase58(), isSigner: false, isWritable: true },
          ],
          dataHex: toHex(Uint8Array.of(0x02, 1, 0)),
        },
      ];
      const syncDigest = computeGatewayTxDigest(syncIxs, { aceOrdered: false, nonce: "rich-sync-1" });
      const adminSig = signEd25519WithSeed(rt.genesis.adminKeypair.secretKey.subarray(0, 32), syncDigest);
      const syncRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          instructions: syncIxs,
          nonce: "rich-sync-1",
          signatures: [{ pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), signatureHex: toHex(adminSig) }],
        }),
      });
      expect(syncRes.status).toBe(200);
      expect(((await syncRes.json()) as { ok: boolean }).ok).toBe(true);

      const marketsAfterSync = (await (await fetch(`${baseUrl}/api/markets`)).json()) as Array<{
        marketId: number;
        fundingRateHourlyBps: number | null;
        sessionChangeBps: number | null;
        sessionOpenMarkMicro: string;
      }>;
      const m1After = marketsAfterSync.find((m) => m.marketId === 1)!;
      expect(m1After.sessionOpenMarkMicro).toBe("196000000");
      expect(m1After.sessionChangeBps).toBe(100); // +1.00% ($196 -> $197.96)
      expect(m1After.fundingRateHourlyBps).not.toBeNull();
    } finally {
      rt.stop();
    }
  });

  test("WS enriched book:<id>, WS markets broadcast on 0x01, <= 4 Hz diff-gated WS margin:<pk> & clean timer teardown", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: true });
    const sockets: WebSocket[] = [];
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;
      const wsUrl = `ws://127.0.0.1:${rt.server.port}/ws`;
      const demoMarginB58 = rt.genesis.demoMarginPubkey.toBase58();
      const demoOwnerB58 = rt.genesis.demoTraderKeypair.publicKey.toBase58();

      const frames: Array<{ type: string; topic?: string; slot?: number; data?: Record<string, unknown> }> = [];
      await new Promise<void>((resolve, reject) => {
        const client = new WebSocket(wsUrl);
        sockets.push(client);
        client.addEventListener("open", () => {
          client.send(
            JSON.stringify({
              op: "subscribe",
              topics: ["book:8", "book:5", "markets", `margin:${demoMarginB58}`],
            })
          );
          resolve();
        });
        client.addEventListener("message", (evt) => {
          frames.push(JSON.parse(String(evt.data)) as { type: string; topic?: string; slot?: number; data?: Record<string, unknown> });
        });
        client.addEventListener("error", () => reject(new Error("WS failed")));
      });

      await Bun.sleep(60);

      // 1. Enriched WS book:8 (Funding Swap) & book:5 (Simplex) carry live Super-Weapon DTOs
      const book8 = frames.find((f) => f.type === "book" && f.topic === "book:8");
      expect(book8).toBeDefined();
      expect(book8!.data?.fundingRate).toBeDefined();
      expect(book8!.data?.printJitoYield).toBeDefined();
      expect(book8!.data?.anomalyCooldown).toBeDefined();
      expect(book8!.data?.sessionStartTsMs).toBeNumber();

      const book5 = frames.find((f) => f.type === "book" && f.topic === "book:5");
      expect(book5).toBeDefined();
      expect(book5!.data?.simplex).toBeDefined();
      expect(book5!.data?.orPmAmm).toBeDefined();

      // 2. Initial WS margin frame carries BOTH legacy top-level span fields AND enriched WsMarginPayload fields!
      const initMargin = frames.find((f) => f.type === "margin" && f.topic === `margin:${demoMarginB58}`);
      expect(initMargin).toBeDefined();
      expect(initMargin!.data?.subaccountId).toBe(0);
      expect(initMargin!.data?.balances).toBeDefined();
      expect(Array.isArray(initMargin!.data?.perpPositions)).toBe(true);
      expect(Array.isArray(initMargin!.data?.outcomePositions)).toBe(true);
      expect(initMargin!.data?.span).toBeDefined();
      expect(typeof initMargin!.data?.healthInitQ64).toBe("string"); // backward compatibility!

      // 3. Initial markets snapshot + live WS `markets` broadcast on 0x01 InitMarketAndSlab!
      const initMarketsFrame = frames.find((f) => f.type === "markets");
      expect(initMarketsFrame).toBeDefined();
      expect((initMarketsFrame!.data as unknown as unknown[]).length).toBe(11);

      const preMarketFramesCount = frames.filter((f) => f.type === "markets").length;
      const newMktId = 12;
      const [m9Pk, m9Bump] = deriveMarketPda(newMktId);
      const [s9Pk, s9Bump] = deriveSlabPda(newMktId);
      const [v9Pk, v9Bump] = deriveMarketVaultPda(newMktId);
      const ix01 = new Uint8Array(97);
      const v01 = new DataView(ix01.buffer);
      ix01[0] = 0x01;
      v01.setUint16(1, newMktId, true);
      ix01[3] = 0; // LinearPerp
      ix01[4] = 2; // Group 2
      ix01[5] = 0; // Perpetual
      ix01[7] = m9Bump;
      ix01[8] = v9Bump;
      ix01[9] = s9Bump;
      v01.setUint32(13, 2, true); // ETH feed
      v01.setUint16(17, 4, true);
      v01.setInt16(19, -1, true);
      v01.setUint16(23, 3_200, true);
      v01.setBigUint64(25, 1_000_000n, true);
      v01.setBigUint64(57, 100_000_000_000n, true);

      const m9Ixs = [
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: true },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m9Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: s9Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: v9Pk.toBase58(), isSigner: false, isWritable: true },
          ],
          dataHex: toHex(ix01),
        },
      ];
      const m9Digest = computeGatewayTxDigest(m9Ixs, { aceOrdered: false, nonce: "ws-mkt-9" });
      const m9Sig = signEd25519WithSeed(rt.genesis.adminKeypair.secretKey.subarray(0, 32), m9Digest);
      const m9Res = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          instructions: m9Ixs,
          nonce: "ws-mkt-9",
          signatures: [{ pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), signatureHex: toHex(m9Sig) }],
        }),
      });
      expect(m9Res.status).toBe(200);
      await Bun.sleep(40);
      const postMarketFrames = frames.filter((f) => f.type === "markets");
      expect(postMarketFrames.length).toBeGreaterThan(preMarketFramesCount);
      const latestMarketsList = postMarketFrames[postMarketFrames.length - 1].data as unknown as Array<{ marketId: number }>;
      expect(latestMarketsList.some((m) => m.marketId === 12)).toBe(true);

      // 4. <= 4 Hz diff-gated WS margin:<pk> throttle: burst 5 rapid mutations within ~30ms!
      const m3 = rt.genesis.markets.get(3)!;
      const preBurstMarginCount = frames.filter((f) => f.type === "margin").length;
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${baseUrl}/api/tx`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            demoSignAs: "demoTrader",
            instructions: [
              {
                programId: MERIDIAN_PROGRAM_ID.toBase58(),
                accounts: [
                  { pubkey: demoOwnerB58, isSigner: true, isWritable: false },
                  { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
                  { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                  { pubkey: m3.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                  { pubkey: demoMarginB58, isSigner: false, isWritable: true },
                  { pubkey: rt.genesis.markets.get(1)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
                ],
                dataHex: toHex(
                  encodePlaceMakerIx({
                    side: 1,
                    isNo: 0,
                    priceBps: 3_500 + i * 10,
                    qtyLots: 5n,
                    clientId: BigInt(99000 + i),
                    flags: ORDER_FLAG_POST_ONLY,
                    pegOrTtl: 0,
                  })
                ),
              },
            ],
          }),
        });
        expect(res.status).toBe(200);
      }

      // Immediately after 5 rapid txs (<250ms), at most 1 leading-edge margin frame should have fired!
      await Bun.sleep(40);
      const duringBurstCount = frames.filter((f) => f.type === "margin").length - preBurstMarginCount;
      expect(duringBurstCount).toBe(1);

      // After >=260ms, trailing-edge coalesced frame arrives with openOrderCount === 5!
      await Bun.sleep(270);
      const afterBurstFrames = frames.filter((f) => f.type === "margin").slice(preBurstMarginCount);
      expect(afterBurstFrames.length).toBe(2);
      expect(afterBurstFrames[afterBurstFrames.length - 1].data?.openOrderCount).toBe(5);

      // 5. Trigger one more mutation to arm a trailing-edge timer, then immediately call rt.stop()
      //    and verify clean teardown without any unhandled exception!
      await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwnerB58, isSigner: true, isWritable: false },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
                { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m3.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: demoMarginB58, isSigner: false, isWritable: true },
                { pubkey: rt.genesis.markets.get(1)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
              ],
              dataHex: toHex(
                encodePlaceMakerIx({
                  side: 1,
                  isNo: 0,
                  priceBps: 3_600,
                  qtyLots: 5n,
                  clientId: 99099n,
                  flags: ORDER_FLAG_POST_ONLY,
                  pegOrTtl: 0,
                })
              ),
            },
          ],
        }),
      });
    } finally {
      for (const s of sockets) s.close();
      rt.stop();
      // Give enough time for any leaked 250ms timer to have fired if teardown failed
      await Bun.sleep(20);
    }
  });

  test("Edge cases: /v1 aliases, invalid pubkey 400s, WS diff-gate drops identical state, WS margin:<owner> & MERIDIAN_RICH_DEMO=1 env", async () => {
    const prevRich = process.env.MERIDIAN_RICH_DEMO;
    process.env.MERIDIAN_RICH_DEMO = "1";
    const rt = startIndexerServer({ port: 0 });
    const sockets: WebSocket[] = [];
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;
      const wsUrl = `ws://127.0.0.1:${rt.server.port}/ws`;
      const demoOwnerB58 = rt.genesis.demoTraderKeypair.publicKey.toBase58();
      const mmOwnerB58 = rt.genesis.mmMakerKeypair.publicKey.toBase58();

      // 1. MERIDIAN_RICH_DEMO=1 booted all 11 markets automatically at 0 drift
      const health = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
        activeMarkets: number;
        conservationDriftMicro: string;
      };
      expect(health.activeMarkets).toBe(11);
      expect(health.conservationDriftMicro).toBe("0");

      // 2. /v1/* aliases work identically to /api/*
      const v1Margins = await fetch(`${baseUrl}/v1/margins/${demoOwnerB58}`);
      expect(v1Margins.status).toBe(200);
      expect(((await v1Margins.json()) as { subaccounts: unknown[] }).subaccounts.length).toBe(1);

      const v1Orders = await fetch(`${baseUrl}/v1/orders/${mmOwnerB58}`);
      expect(v1Orders.status).toBe(200);
      expect(((await v1Orders.json()) as { orders: unknown[] }).orders.length).toBeGreaterThan(0);

      const v1Lp = await fetch(`${baseUrl}/v1/lp/${mmOwnerB58}`);
      expect(v1Lp.status).toBe(200);
      expect(((await v1Lp.json()) as { positions: unknown[] }).positions.length).toBe(2);

      // 3. Invalid pubkey returns clean 400 (never 500) on all new endpoints
      expect((await fetch(`${baseUrl}/api/margins/not_a_valid_pubkey!!!`)).status).toBe(400);
      expect((await fetch(`${baseUrl}/api/orders/not_a_valid_pubkey!!!`)).status).toBe(400);
      expect((await fetch(`${baseUrl}/api/lp/not_a_valid_pubkey!!!`)).status).toBe(400);

      // 4. WS margin:<ownerWallet> receives live updates AND diff-gate drops identical-state frames!
      const ownerFrames: Array<{ type: string; topic?: string; data?: Record<string, unknown> }> = [];
      await new Promise<void>((resolve, reject) => {
        const client = new WebSocket(wsUrl);
        sockets.push(client);
        client.addEventListener("open", () => {
          client.send(JSON.stringify({ op: "subscribe", topics: [`margin:${demoOwnerB58}`] }));
          resolve();
        });
        client.addEventListener("message", (evt) => {
          ownerFrames.push(JSON.parse(String(evt.data)) as { type: string; topic?: string; data?: Record<string, unknown> });
        });
        client.addEventListener("error", () => reject(new Error("WS failed")));
      });
      await Bun.sleep(40);
      const initOwnerMarginCount = ownerFrames.filter((f) => f.type === "margin").length;
      expect(initOwnerMarginCount).toBe(1);

      // Trigger one real mutation on demoMargin (openOrderCount 0 -> 1) -> delivered to margin:<ownerWallet>!
      const m3 = rt.genesis.markets.get(3)!;
      const placeRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwnerB58, isSigner: true, isWritable: false },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
                { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m3.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.markets.get(1)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
              ],
              dataHex: toHex(
                encodePlaceMakerIx({
                  side: 1,
                  isNo: 0,
                  priceBps: 3_400,
                  qtyLots: 5n,
                  clientId: 55501n,
                  flags: ORDER_FLAG_POST_ONLY,
                  pegOrTtl: 0,
                })
              ),
            },
          ],
        }),
      });
      expect(placeRes.status).toBe(200);
      await Bun.sleep(40);
      const afterRealMutationCount = ownerFrames.filter((f) => f.type === "margin").length;
      expect(afterRealMutationCount).toBe(2);

      // Wait >260ms so throttle window resets, then submit a 0-fill IOC 0x40 order (touches demoMargin,
      // advances slot, but leaves margin balances/positions/SPAN 100% identical!) -> diff-gate MUST drop!
      await Bun.sleep(270);
      const iocNoop = new Uint8Array(14);
      const iv = new DataView(iocNoop.buffer);
      iocNoop[0] = 0x40;
      iocNoop[1] = 1; // Buy YES
      iocNoop[2] = 0;
      iv.setUint16(3, 100, true); // 1% limit (far below 42% ask/pm-AMM -> 0 fill!)
      iv.setBigUint64(5, 5n, true);
      iocNoop[13] = 1; // IOC
      const noopRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwnerB58, isSigner: true, isWritable: false },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m3.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.markets.get(1)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
              ],
              dataHex: toHex(iocNoop),
            },
          ],
        }),
      });
      expect(noopRes.status).toBe(200);
      await Bun.sleep(60);
      expect(ownerFrames.filter((f) => f.type === "margin").length).toBe(afterRealMutationCount);
    } finally {
      for (const s of sockets) s.close();
      rt.stop();
      if (prevRich === undefined) {
        delete process.env.MERIDIAN_RICH_DEMO;
      } else {
        process.env.MERIDIAN_RICH_DEMO = prevRich;
      }
    }
  });

  test("Hardening regressions: strict ?subaccountId, demoSignAs mixed/0 signers, faucet env RPC gate, live LP fee payout parity & WS margin push on 0x02", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: true });
    const sockets: WebSocket[] = [];
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;
      const wsUrl = `ws://127.0.0.1:${rt.server.port}/ws`;
      const demoOwner = rt.genesis.demoTraderKeypair.publicKey;
      const demoOwnerB58 = demoOwner.toBase58();
      const demoMarginB58 = rt.genesis.demoMarginPubkey.toBase58();
      const m1 = rt.genesis.markets.get(1)!;
      const m2 = rt.genesis.markets.get(2)!;
      const m3 = rt.genesis.markets.get(3)!;
      const m4 = rt.genesis.markets.get(4)!;

      // 1. Strict ?subaccountId= validation rejects empty, whitespace, hex, and scientific notation
      expect((await fetch(`${baseUrl}/api/margin/${demoOwnerB58}?subaccountId=`)).status).toBe(400);
      expect((await fetch(`${baseUrl}/api/margin/${demoOwnerB58}?subaccountId=%20`)).status).toBe(400);
      expect((await fetch(`${baseUrl}/api/margin/${demoOwnerB58}?subaccountId=0x2`)).status).toBe(400);
      expect((await fetch(`${baseUrl}/api/margin/${demoOwnerB58}?subaccountId=1e1`)).status).toBe(400);

      // 2. demoSignAs rejects mixed signers ([demoTrader, admin]) with 403 and 0-signer payloads with 400
      const mixedRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwnerB58, isSigner: true, isWritable: false },
                { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: true },
              ],
              dataHex: "30",
            },
          ],
        }),
      });
      expect(mixedRes.status).toBe(403);

      const zeroSignerRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [{ pubkey: demoOwnerB58, isSigner: false, isWritable: false }],
              dataHex: "30",
            },
          ],
        }),
      });
      expect(zeroSignerRes.status).toBe(400);

      // 3. POST /api/faucet is disabled with 403 when SOLANA_RPC_URL is set via env var
      const prevRpc = process.env.SOLANA_RPC_URL;
      process.env.SOLANA_RPC_URL = "https://api.devnet.solana.com";
      try {
        const faucetBlocked = await fetch(`${baseUrl}/api/faucet`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ owner: Keypair.generate().publicKey.toBase58() }),
        });
        expect(faucetBlocked.status).toBe(403);
      } finally {
        if (prevRpc === undefined) {
          delete process.env.SOLANA_RPC_URL;
        } else {
          process.env.SOLANA_RPC_URL = prevRpc;
        }
      }

      // 4. Live pm-AMM LP swap fee accrual -> GET /api/lp/:owner pendingUsdcMicro matches real 0x31 payout bit-for-bit!
      const [demoLpM3] = deriveLpPositionPda(m3.marketPubkey, demoOwner);
      const lpExtraMkts = Array.from(rt.genesis.markets.values())
        .filter((x) => x.marketId !== 3)
        .map((x) => ({ pubkey: x.marketPubkey.toBase58(), isSigner: false, isWritable: false }));

      // Deposit 2,000 LP shares for demoTrader on Market #3
      const lpDepRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwnerB58, isSigner: true, isWritable: false },
                { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: demoMarginB58, isSigner: false, isWritable: true },
                { pubkey: demoLpM3.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
                ...lpExtraMkts,
              ],
              dataHex: toHex(encodeProvidePmAmmLpIx(true, 2_000n)),
            },
          ],
        }),
      });
      expect(lpDepRes.status).toBe(200);
      expect(((await lpDepRes.json()) as { ok: boolean }).ok).toBe(true);

      // Execute a large 0x40 YES buy sweep on Market #3 that crosses through resting asks into pm-AMM (accruing 80% LP swap fees!)
      const swapIx = new Uint8Array(14);
      const swv = new DataView(swapIx.buffer);
      swapIx[0] = 0x40;
      swapIx[1] = 1; // Buy YES
      swapIx[2] = 0;
      swv.setUint16(3, 8_500, true); // aggressive limit to guarantee pm-AMM swap fill
      swv.setBigUint64(5, 800n, true);
      swapIx[13] = 1; // IOC
      const swapRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwnerB58, isSigner: true, isWritable: false },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m3.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: demoMarginB58, isSigner: false, isWritable: true },
                { pubkey: rt.genesis.mmMarginPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: false },
                { pubkey: m2.marketPubkey.toBase58(), isSigner: false, isWritable: false },
                { pubkey: m4.marketPubkey.toBase58(), isSigner: false, isWritable: false },
              ],
              dataHex: toHex(swapIx),
            },
          ],
        }),
      });
      expect(swapRes.status).toBe(200);
      expect(((await swapRes.json()) as { ok: boolean }).ok).toBe(true);

      const lpMid = (await (await fetch(`${baseUrl}/api/lp/${demoOwnerB58}`)).json()) as {
        positions: Array<{ marketId: number; ammShares: string; pendingUsdcMicro: string }>;
      };
      expect(lpMid.positions.length).toBe(1);
      const expectedPendingUsdc = BigInt(lpMid.positions[0].pendingUsdcMicro);
      expect(expectedPendingUsdc).toBeGreaterThan(0n);

      const marginBeforeWd = (await (await fetch(`${baseUrl}/api/margin/${demoOwnerB58}`)).json()) as {
        usdcBalanceMicro: string;
      };
      const usdcBeforeWd = BigInt(marginBeforeWd.usdcBalanceMicro);

      // Withdraw 100% of demoTrader's 2,000 LP shares via real Rust 0x31
      const lpWdRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwnerB58, isSigner: true, isWritable: false },
                { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: demoMarginB58, isSigner: false, isWritable: true },
                { pubkey: demoLpM3.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
                ...lpExtraMkts,
              ],
              dataHex: toHex(encodeProvidePmAmmLpIx(false, 2_000n)),
            },
          ],
        }),
      });
      expect(lpWdRes.status).toBe(200);
      const lpWdJson = (await lpWdRes.json()) as { ok: boolean; conservationDriftMicro: string };
      expect(lpWdJson.ok).toBe(true);
      expect(lpWdJson.conservationDriftMicro).toBe("0");

      const marginAfterWd = (await (await fetch(`${baseUrl}/api/margin/${demoOwnerB58}`)).json()) as {
        usdcBalanceMicro: string;
      };
      const actualUsdcDelta = BigInt(marginAfterWd.usdcBalanceMicro) - usdcBeforeWd;
      // Exact bit-for-bit match between GET /api/lp/:owner pendingUsdcMicro and real Rust 0x31 payout!
      expect(actualUsdcDelta).toBe(expectedPendingUsdc);

      // After full withdrawal (ammShares === 0, pending === 0), GET /api/lp/:owner cleanly omits the empty slot
      const lpAfterExit = (await (await fetch(`${baseUrl}/api/lp/${demoOwnerB58}`)).json()) as {
        positions: unknown[];
      };
      expect(lpAfterExit.positions).toEqual([]);

      // 5. WS margin:<pk>: immediate post-subscribe no-op tx is dropped by seeded diff-gate,
      //    AND live 0x02 oracle price move pushes updated unrealizedPnlMicro to subscribed margin client!
      const marginFrames: Array<{ type: string; topic?: string; data?: Record<string, unknown> }> = [];
      await new Promise<void>((resolve, reject) => {
        const client = new WebSocket(wsUrl);
        sockets.push(client);
        client.addEventListener("open", () => {
          client.send(JSON.stringify({ op: "subscribe", topics: [`margin:${demoMarginB58}`] }));
          resolve();
        });
        client.addEventListener("message", (evt) => {
          marginFrames.push(
            JSON.parse(String(evt.data)) as { type: string; topic?: string; data?: Record<string, unknown> }
          );
        });
        client.addEventListener("error", () => reject(new Error("WS failed")));
      });
      await Bun.sleep(40);
      const initFrames = marginFrames.filter((f) => f.type === "margin");
      expect(initFrames.length).toBe(1);
      const initialUpnl = BigInt(String(initFrames[0].data?.unrealizedPnlMicro ?? "0"));

      // Immediate no-op 0-fill IOC right after subscribe MUST be dropped by seeded lastSentHashByMargin!
      const iocNoop = new Uint8Array(14);
      const iv = new DataView(iocNoop.buffer);
      iocNoop[0] = 0x40;
      iocNoop[1] = 1;
      iocNoop[2] = 0;
      iv.setUint16(3, 100, true);
      iv.setBigUint64(5, 5n, true);
      iocNoop[13] = 1;
      const noopRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwnerB58, isSigner: true, isWritable: false },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m3.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: demoMarginB58, isSigner: false, isWritable: true },
                { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: false },
              ],
              dataHex: toHex(iocNoop),
            },
          ],
        }),
      });
      expect(noopRes.status).toBe(200);
      await Bun.sleep(40);
      expect(marginFrames.filter((f) => f.type === "margin").length).toBe(1);

      // Now execute real 0x02 oracle crank moving SOL $196 -> $200 (+$4/SOL on +25 SOL-PERP = +$100 uPnL!)
      const dm1Pre = decodeMarketState(rt.arena.readAccount(m1.marketBytes)!);
      const nextTsS = dm1Pre.lastFundingTsS + 30n;
      const lazerMsg = buildLazerMessage(nextTsS * 1_000_000n, [
        { feedId: 6, priceMicroUsdc: 200_000_000n, confBps: 8 },
      ]);
      const lazerSig = signEd25519WithSeed(rt.genesis.lazerSignerKeypair.secretKey.subarray(0, 32), lazerMsg);
      const edIxData = buildEd25519IxData([rt.genesis.lazerSignerKeypair.publicKey.toBytes()], [lazerSig], lazerMsg);
      const syncIxs = [
        {
          programId: ED25519_PROGRAM_ID.toBase58(),
          accounts: [],
          dataHex: toHex(edIxData),
        },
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
          dataHex: toHex(Uint8Array.of(0x02, 1, 0)),
        },
      ];
      const syncDigest = computeGatewayTxDigest(syncIxs, { aceOrdered: false, nonce: "ws-oracle-margin-push" });
      const adminSig = signEd25519WithSeed(rt.genesis.adminKeypair.secretKey.subarray(0, 32), syncDigest);
      const syncRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          instructions: syncIxs,
          nonce: "ws-oracle-margin-push",
          signatures: [{ pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), signatureHex: toHex(adminSig) }],
        }),
      });
      expect(syncRes.status).toBe(200);
      expect(((await syncRes.json()) as { ok: boolean }).ok).toBe(true);
      // Wait past the <= 4 Hz (250ms) trailing-edge throttle window from the earlier 0x31 LP exit
      await Bun.sleep(270);

      const postOracleFrames = marginFrames.filter((f) => f.type === "margin");
      expect(postOracleFrames.length).toBe(2);
      const updatedUpnl = BigInt(String(postOracleFrames[1].data?.unrealizedPnlMicro ?? "0"));
      expect(updatedUpnl).toBeGreaterThan(initialUpnl);
    } finally {
      for (const s of sockets) s.close();
      rt.stop();
    }
  });

  test("V4.5 Wiring: pegOrTtl on /api/orders & /book, computeUnits on POST /api/tx, isRpi on TradeFillDto & no 0x04 phantom label", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: true });
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;
      const mmOwner = rt.genesis.mmMakerKeypair.publicKey.toBase58();
      const demoOwner = rt.genesis.demoTraderKeypair.publicKey.toBase58();

      // 1. P0-1: /api/orders/:owner preserves exact signed i8 pegOrTtl on OraclePegged orders
      const mmOrdersJson = (await (await fetch(`${baseUrl}/api/orders/${mmOwner}`)).json()) as {
        orders: Array<{
          marketId: number;
          side: "buy" | "sell";
          isOraclePegged: boolean;
          pegOrTtl?: number;
        }>;
      };
      const peggedBids = mmOrdersJson.orders.filter(
        (o) => o.marketId === 1 && o.isOraclePegged && o.side === "buy"
      );
      const peggedAsks = mmOrdersJson.orders.filter(
        (o) => o.marketId === 1 && o.isOraclePegged && o.side === "sell"
      );
      expect(peggedBids.length).toBeGreaterThan(0);
      expect(peggedAsks.length).toBeGreaterThan(0);
      expect(peggedBids.some((o) => typeof o.pegOrTtl === "number" && o.pegOrTtl < 0)).toBe(true);
      expect(peggedAsks.some((o) => typeof o.pegOrTtl === "number" && o.pegOrTtl > 0)).toBe(true);

      // /api/markets/1/book also exposes pegOrTtl on restingOrders
      const b1 = (await (await fetch(`${baseUrl}/api/markets/1/book`)).json()) as {
        restingOrders: Array<{ isOraclePegged: boolean; isRpi?: boolean; pegOrTtl?: number }>;
      };
      expect(b1.restingOrders.some((o) => o.isOraclePegged && typeof o.pegOrTtl === "number" && o.pegOrTtl !== 0)).toBe(true);

      // 2. P2 computeUnits & P0-9 isRpi=false on normal 0x40 trade
      const m1 = rt.genesis.markets.get(1)!;
      const m1SlabRaw = rt.arena.readAccount(m1.slabBytes)!;
      const baseTick1 = Number(new DataView(m1SlabRaw.buffer, m1SlabRaw.byteOffset).getBigInt64(0x30, true));
      const dm1 = decodeMarketState(rt.arena.readAccount(m1.marketBytes)!);
      const markTick1 = Math.max(1, Number((dm1.markPriceQ64 >> 64n) / BigInt(dm1.tickSizeMicroUsdc || 10_000)));
      const limitPhys = Math.min(9_900, markTick1 - baseTick1 + 100);
      const extraMkts = Array.from(rt.genesis.markets.values())
        .filter((x) => x.marketId !== 1)
        .map((x) => ({ pubkey: x.marketPubkey.toBase58(), isSigner: false, isWritable: false }));

      const { encodeExecuteHybridTradeIx, encodeBatchUpdateMarketIx, encodeRpiVrfAttestationMessage } = await import(
        "../../../packages/sdk/src/instructions"
      );
      const normalTxRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: demoOwner, isSigner: true, isWritable: false },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m1.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.mmMarginPubkey.toBase58(), isSigner: false, isWritable: true },
                ...extraMkts,
              ],
              dataHex: toHex(
                encodeExecuteHybridTradeIx({
                  side: 1,
                  isNo: 0,
                  limitPriceBps: limitPhys,
                  maxLots: 1n,
                  tif: 1,
                })
              ),
            },
          ],
        }),
      });
      expect(normalTxRes.status).toBe(200);
      const normalTxJson = (await normalTxRes.json()) as { ok: boolean; computeUnits?: number };
      expect(normalTxJson.ok).toBe(true);
      expect(typeof normalTxJson.computeUnits).toBe("number");
      expect(normalTxJson.computeUnits!).toBeGreaterThan(0);

      const tradesAfterNormal = (await (await fetch(`${baseUrl}/api/markets/1/trades`)).json()) as {
        trades: Array<{ isRpi?: boolean }>;
      };
      expect(tradesAfterNormal.trades[0]!.isRpi).toBe(false);

      // 3. P0-9 / P0-7: 0x41 BatchUpdateMarket with Hardened V2 3-of-5 TEE-VRF matching resting ORDER_FLAG_RPI ask sets isRpi=true
      const { encodeRpiVrfAttestationMessageV2 } = await import(
        "../../../packages/sdk/src/instructions"
      );
      const m1SlabPreVrf = rt.arena.readAccount(m1.slabBytes)!;
      const vrfSeqPre = new DataView(m1SlabPreVrf.buffer, m1SlabPreVrf.byteOffset).getBigUint64(0x80, true);
      const batchIxBytes = encodeBatchUpdateMarketIx({
        cancels: [],
        posts: [],
        takes: [
          {
            side: 1,
            isNo: 0,
            limitPriceBps: limitPhys,
            maxLots: 2n,
            tif: 1,
          },
        ],
        vrfIxIdx: 0,
      });
      const batchPayload = batchIxBytes.subarray(1, batchIxBytes.length - 1);
      const vrfMsg = encodeRpiVrfAttestationMessageV2({
        marketPubkey: m1.marketPubkey.toBytes(),
        slot: 0n,
        vrfBatchSeq: vrfSeqPre,
        batchPayload,
      });
      const teeQuorum = rt.genesis.teeEnclaveKeypairs.slice(0, 3);
      const vrfPubkeys = teeQuorum.map((kp) => kp.publicKey.toBytes());
      const vrfSigs = teeQuorum.map((kp) => signEd25519WithSeed(kp.secretKey.subarray(0, 32), vrfMsg));
      const edVrfData = buildEd25519IxData(vrfPubkeys, vrfSigs, vrfMsg);
      const rpiIxs = [
        {
          programId: ED25519_PROGRAM_ID.toBase58(),
          accounts: [],
          dataHex: toHex(edVrfData),
        },
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: demoOwner, isSigner: true, isWritable: false },
            { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m1.marketPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: m1.slabPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: rt.genesis.mmMarginPubkey.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
            ...teeQuorum.map((kp) => ({
              pubkey: kp.publicKey.toBase58(),
              isSigner: true,
              isWritable: false,
            })),
            ...extraMkts,
          ],
          dataHex: toHex(batchIxBytes),
        },
      ];
      const rpiDigest = computeGatewayTxDigest(rpiIxs, { aceOrdered: false, nonce: "v45-rpi-fill-1" });
      const demoSig = signEd25519WithSeed(rt.genesis.demoTraderKeypair.secretKey.subarray(0, 32), rpiDigest);
      const rpiTxRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          instructions: rpiIxs,
          nonce: "v45-rpi-fill-1",
          signatures: [
            { pubkey: demoOwner, signatureHex: toHex(demoSig) },
            ...teeQuorum.map((kp) => ({
              pubkey: kp.publicKey.toBase58(),
              signatureHex: toHex(signEd25519WithSeed(kp.secretKey.subarray(0, 32), rpiDigest)),
            })),
          ],
        }),
      });
      expect(rpiTxRes.status).toBe(200);
      const rpiTxJson = (await rpiTxRes.json()) as { ok: boolean; computeUnits?: number };
      expect(rpiTxJson.ok).toBe(true);
      expect(rpiTxJson.computeUnits!).toBeGreaterThan(40_000);

      const tradesAfterRpi = (await (await fetch(`${baseUrl}/api/markets/1/trades`)).json()) as {
        trades: Array<{ isRpi?: boolean }>;
      };
      expect(tradesAfterRpi.trades[0]!.isRpi).toBe(true);
    } finally {
      rt.stop();
    }
  });
});
