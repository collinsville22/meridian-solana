import { describe, expect, test } from "bun:test";
import { startIndexerServer } from "../src/server";
import {
  MarketSessionTracker,
  computePrintJitoYield,
  type ActivityEventDto,
  type CandleTickDto,
  type MarketSummaryExtendedDto,
} from "../src/projector";
import { ONE_Q64 } from "../src/ffi";
import { MERIDIAN_PROGRAM_ID } from "../src/pda";
import {
  EQ_OP_FUNDING_RATE_EMA,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_RATIO,
  ORDER_FLAG_POST_ONLY,
  decodeMarketState,
} from "../src/decoders";
import {
  evaluateMarginAccountSpanHealth,
  decodeGlobalConfig as sdkDecodeGlobal,
  decodeMarginAccount as sdkDecodeMargin,
  decodeMarketState as sdkDecodeMarket,
} from "../../../packages/sdk/src/codecs";
import { encodePlaceMakerOrderIx, encodeExecuteHybridTradeIx, encodeDepositOrWithdrawMarginIx } from "../../../packages/sdk/src/instructions";
import type { MarketSummaryExtendedDto as SdkMarketSummaryExtendedDto } from "../../../packages/sdk/src/api-types";

function toHex(u8: Uint8Array): string {
  return Buffer.from(u8).toString("hex");
}

function q64ToFloat(q64Str: string): number {
  return Number((BigInt(q64Str) * 10_000n) >> 64n) / 10_000;
}

describe("MERIDIAN V2 Stream A1: Data Richness, Honest Telemetry, Dynamic Strikes & Activity Stream", () => {
  test("richDemo=true offline deterministic mode: 11 live markets, 0 drift, >=12 book levels, calibrated demoTrader, normalized 0..1 binary candles, honest Jito/LP APY, funding & /api/activity", async () => {
    const prevOffline = process.env.MERIDIAN_OFFLINE;
    process.env.MERIDIAN_OFFLINE = "1";
    const rt = startIndexerServer({ port: 0, richDemo: true });
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;

      // 1. Health & conservation: all 11 live markets at exact 0 micro-USDC drift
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

      // 2. All 11 markets (#1..#10 + 0x8001 = 32769) with rich metadata, equations, micro-slab & honest telemetry
      const markets = (await (await fetch(`${baseUrl}/api/markets`)).json()) as MarketSummaryExtendedDto[];
      expect(markets.length).toBe(11);
      const ids = markets.map((m) => m.marketId).sort((a, b) => a - b);
      expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 0x8001]);

      const byId = new Map<number, MarketSummaryExtendedDto>(markets.map((m) => [m.marketId, m]));
      const m1 = byId.get(1)!;
      const m3 = byId.get(3)!;
      const m8 = byId.get(8)!;
      const m9 = byId.get(9)!;
      const m10 = byId.get(10)!;
      const m11 = byId.get(0x8001)!;

      // Linked market pointers & plain-English titles + resolutionSummary
      expect(m1.title).toBe("SOL Perpetual");
      expect(m1.linkedMarketId).toBe(3);
      expect(m3.title).toBe("Will SOL close ≥ $200?");
      expect(m3.linkedMarketId).toBe(1);
      expect(m8.linkedMarketId).toBe(1);
      expect(m8.equation?.eqOp).toBe(EQ_OP_FUNDING_RATE_EMA);
      expect(m9.equation?.eqOp).toBe(EQ_OP_RATIO);
      expect(m9.equation?.feedBId).toBe(2);
      expect(m9.title).toBe("SOL ÷ ETH × 1000");
      expect(m10.equation?.eqOp).toBe(EQ_OP_PROB_WEIGHTED);
      expect(m10.equation?.linkedEventMktId).toBe(4);
      expect(m10.linkedMarketId).toBe(4);

      // #11 (0x8001) permissionless isolated Micro-Slab (feed #9 != SOL #6, $500 bond)
      expect(m11.symbol).toBe("MEME-PERP");
      expect(m11.microSlab?.isolated).toBe(true);
      expect(m11.microSlab?.bondMicroUsdc).toBe("500000000");
      const m11Decoded = decodeMarketState(rt.arena.readAccount(rt.genesis.markets.get(0x8001)!.marketBytes)!);
      expect(m11Decoded.pythLazerFeedId).toBe(9);
      expect(m11Decoded.pythLazerFeedId).not.toBe(6);

      // Warmup populated fundingRateHourlyBps on #1 SOL-PERP immediately (non-null!)
      expect(m1.fundingRateHourlyBps).not.toBeNull();
      expect(typeof m1.fundingRateHourlyBps).toBe("number");

      // Honest JitoSOL APY (P0-1 / #150): ZERO fake 850 on static localnet fixture!
      expect(m1.printJitoYield).toBeDefined();
      expect(m1.printJitoYield!.jitosolApySource).toBe("fixture-no-accrual");
      expect(m1.printJitoYield!.jitosolApyBps).toBeNull();
      expect(m1.printJitoYield!.jitosolStakingApyBps).toBe(0);
      expect(m1.printJitoYield!.observationCount).toBeGreaterThanOrEqual(2);

      // Honest LP Fee APY on #3 (accrued from real warmup pm-AMM swaps), null on perps
      expect(m1.lpFeeApyBps).toBeNull();
      expect(m3.lpFeeApyBps).not.toBeNull();
      expect(m3.lpFeeApyBps!).toBeGreaterThan(0);

      // Every market carries sparkline, resolutionSummary, oracleConfBps, oracleSource & non-zero warmup volume
      for (const m of markets) {
        expect(m.title.length).toBeGreaterThan(3);
        expect(m.resolutionSummary && m.resolutionSummary.length > 10).toBe(true);
        expect(Array.isArray(m.sparkline)).toBe(true);
        expect(m.sparkline!.length).toBeGreaterThanOrEqual(24);
        expect(m.oracleSource).toBe("gbm-offline");
        expect(typeof m.oracleConfBps).toBe("number");
        expect(BigInt(m.sessionVolumeMicroUsdc ?? "0")).toBeGreaterThan(0n);
      }

      // 3. Deep initial order books across ALL 11 markets (>= 12 bid & >= 12 ask levels on every market!)
      for (const m of markets) {
        const bookJson = (await (await fetch(`${baseUrl}/api/markets/${m.marketId}/book?depth=50`)).json()) as {
          book: {
            bids: unknown[];
            asks: unknown[];
            rpiOrderCount?: number;
            liveSeamTsMs?: number;
            liveSeamSlot?: number;
            rpiCashbackPoolMicroUsdc?: string;
          };
          candles: CandleTickDto[];
          liveSeamTsMs?: number;
          liveSeamSlot?: number;
        };
        expect(bookJson.book.bids.length).toBeGreaterThanOrEqual(12);
        expect(bookJson.book.asks.length).toBeGreaterThanOrEqual(12);
        expect(typeof bookJson.book.liveSeamTsMs).toBe("number");
        expect(typeof bookJson.book.liveSeamSlot).toBe("number");
        expect(typeof bookJson.book.rpiCashbackPoolMicroUsdc).toBe("string");
        if (m.marketId === 1) {
          expect(bookJson.book.rpiOrderCount).toBeGreaterThanOrEqual(2);
        }

        // Candles populated with source provenance; binaries strictly normalized to 0..1!
        expect(bookJson.candles.length).toBeGreaterThanOrEqual(45);
        for (const bar of bookJson.candles) {
          expect(bar.source).toBe("simulated-offline");
          if (m.instrumentKind === 1) {
            expect(bar.open).toBeGreaterThan(0);
            expect(bar.open).toBeLessThanOrEqual(1);
            expect(bar.high).toBeGreaterThan(0);
            expect(bar.high).toBeLessThanOrEqual(1);
            expect(bar.low).toBeGreaterThan(0);
            expect(bar.low).toBeLessThanOrEqual(1);
            expect(bar.close).toBeGreaterThan(0);
            expect(bar.close).toBeLessThanOrEqual(1);
          }
        }
      }

      // 4. Calibrated hedged demoTrader: 2.0 <= healthMaint <= 8.0 AND crossMarginSaved >= $200!
      const demoOwnerB58 = rt.genesis.demoTraderKeypair.publicKey.toBase58();
      const marginResp = (await (await fetch(`${baseUrl}/api/margin/${demoOwnerB58}`)).json()) as {
        span: {
          healthMaintQ64: string;
          healthInitQ64: string;
          jitosolApyBps: number | null;
          jitosolApySource?: string;
          totalInitReqMicro: string;
          totalMaintReqMicro: string;
        };
      };
      const healthMaint = q64ToFloat(marginResp.span.healthMaintQ64);
      const healthInit = q64ToFloat(marginResp.span.healthInitQ64);
      expect(Number.isFinite(healthMaint)).toBe(true);
      expect(healthMaint).toBeGreaterThanOrEqual(2.0);
      expect(healthMaint).toBeLessThanOrEqual(8.0);
      expect(healthInit).toBeGreaterThan(1.2);
      expect(marginResp.span.jitosolApyBps).toBeNull();
      expect(marginResp.span.jitosolApySource).toBe("fixture-no-accrual");

      const globalAcc = sdkDecodeGlobal(rt.arena.readAccount(rt.genesis.globalConfigBytes)!);
      const marginAcc = sdkDecodeMargin(rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes())!);
      const sdkMarkets = Array.from(rt.genesis.markets.values()).map((meta) =>
        sdkDecodeMarket(rt.arena.readAccount(meta.marketBytes)!)
      );
      const nowS = globalAcc.lastOracleSyncTsS;
      const together = evaluateMarginAccountSpanHealth(globalAcc, marginAcc, nowS, false, sdkMarkets);
      const perpOnly = evaluateMarginAccountSpanHealth(
        globalAcc,
        { ...marginAcc, outcomePositions: [] },
        nowS,
        false,
        sdkMarkets
      );
      const noOnly = evaluateMarginAccountSpanHealth(
        globalAcc,
        { ...marginAcc, perpPositions: [] },
        nowS,
        false,
        sdkMarkets
      );
      const savedMicro =
        perpOnly.totalMarginReqMicro + noOnly.totalMarginReqMicro - together.totalMarginReqMicro;
      expect(savedMicro).toBeGreaterThanOrEqual(200_000_000n);

      // 5. Live binary 0x40 fill emits normalized 0..1 meridian-svm candle (never 0..10000!)
      const m3Meta = rt.genesis.markets.get(3)!;
      const extraMktsFor3 = Array.from(rt.genesis.markets.values())
        .filter((x) => x.marketId !== 3)
        .map((x) => ({ pubkey: x.marketPubkey.toBase58(), isSigner: false, isWritable: false }));
      const buyRes = await fetch(`${baseUrl}/api/tx`, {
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
                { pubkey: m3Meta.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m3Meta.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.mmMarginPubkey.toBase58(), isSigner: false, isWritable: true },
                ...extraMktsFor3,
              ],
              dataHex: toHex(
                encodeExecuteHybridTradeIx({
                  side: 1,
                  isNo: 0,
                  limitPriceBps: 9_000,
                  maxLots: 10n,
                  tif: 1,
                })
              ),
            },
          ],
        }),
      });
      expect(buyRes.status).toBe(200);
      const m3TradesAfter = (await (await fetch(`${baseUrl}/api/markets/3/trades`)).json()) as {
        candles: CandleTickDto[];
      };
      const lastM3Bar = m3TradesAfter.candles[m3TradesAfter.candles.length - 1];
      expect(lastM3Bar.source).toBe("meridian-svm");
      expect(lastM3Bar.close).toBeGreaterThan(0);
      expect(lastM3Bar.close).toBeLessThanOrEqual(1);

      // 6. Protocol Activity Stream: GET /api/activity & /v1/activity + ?limit=5
      const actEvents = (await (await fetch(`${baseUrl}/api/activity`)).json()) as ActivityEventDto[];
      expect(Array.isArray(actEvents)).toBe(true);
      expect(actEvents.length).toBeGreaterThanOrEqual(15);
      expect(actEvents[0].opcodeHex).toBe("0x40");
      expect(actEvents[0].actionName).toBe("ExecuteHybridTrade");
      expect(actEvents[0].signerRole).toBe("user");
      expect(actEvents[0].driftMicroUsdc).toBe("0");
      expect(actEvents[0].cuEstimate).toBeGreaterThan(0);

      const v1Limited = (await (await fetch(`${baseUrl}/v1/activity?limit=5`)).json()) as ActivityEventDto[];
      expect(v1Limited.length).toBe(5);
    } finally {
      rt.stop();
      if (prevOffline === undefined) {
        delete process.env.MERIDIAN_OFFLINE;
      } else {
        process.env.MERIDIAN_OFFLINE = prevOffline;
      }
    }
  });

  test("Dynamic Strike Derivation (P0-2) at bootSolSpotUsd=$142 derives K=$145 & Simplex [$130, $155] with calibrated health & >= $200 cross-margin savings", async () => {
    const prevOffline = process.env.MERIDIAN_OFFLINE;
    process.env.MERIDIAN_OFFLINE = "1";
    const rt = startIndexerServer({ port: 0, richDemo: true, bootSolSpotUsd: 142 });
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;
      expect(rt.genesis.dynamicSolStrikeUsd).toBe(145);
      expect(rt.genesis.simplexEdgesUsd).toEqual([130, 155]);

      const markets = (await (await fetch(`${baseUrl}/api/markets`)).json()) as MarketSummaryExtendedDto[];
      expect(markets.length).toBe(11);
      const m3 = markets.find((m) => m.marketId === 3)!;
      const m5 = markets.find((m) => m.marketId === 5)!;
      const m6 = markets.find((m) => m.marketId === 6)!;
      const m7 = markets.find((m) => m.marketId === 7)!;

      expect(m3.symbol).toBe("SOL-145-24H");
      expect(m3.title).toBe("Will SOL close ≥ $145?");
      expect(Number(BigInt(m3.parametricStrikeQ64) >> 64n)).toBe(145_000_000);
      expect(m5.symbol).toBe("SOL-LT130");
      expect(m5.title).toBe("SOL < $130");
      expect(m6.symbol).toBe("SOL-130-155");
      expect(m6.title).toBe("$130 – $155");
      expect(m7.symbol).toBe("SOL-GE155");
      expect(m7.title).toBe("SOL ≥ $155");

      // Health & Cross-margin savings still hold dynamically at $142!
      const marginResp = (await (
        await fetch(`${baseUrl}/api/margin/${rt.genesis.demoTraderKeypair.publicKey.toBase58()}`)
      ).json()) as { span: { healthMaintQ64: string } };
      const healthMaint = q64ToFloat(marginResp.span.healthMaintQ64);
      expect(healthMaint).toBeGreaterThanOrEqual(2.0);
      expect(healthMaint).toBeLessThanOrEqual(8.0);

      const globalAcc = sdkDecodeGlobal(rt.arena.readAccount(rt.genesis.globalConfigBytes)!);
      const marginAcc = sdkDecodeMargin(rt.arena.readAccount(rt.genesis.demoMarginPubkey.toBytes())!);
      const sdkMarkets = Array.from(rt.genesis.markets.values()).map((meta) =>
        sdkDecodeMarket(rt.arena.readAccount(meta.marketBytes)!)
      );
      const nowS = globalAcc.lastOracleSyncTsS;
      const together = evaluateMarginAccountSpanHealth(globalAcc, marginAcc, nowS, false, sdkMarkets);
      const perpOnly = evaluateMarginAccountSpanHealth(
        globalAcc,
        { ...marginAcc, outcomePositions: [] },
        nowS,
        false,
        sdkMarkets
      );
      const noOnly = evaluateMarginAccountSpanHealth(
        globalAcc,
        { ...marginAcc, perpPositions: [] },
        nowS,
        false,
        sdkMarkets
      );
      expect(
        perpOnly.totalMarginReqMicro + noOnly.totalMarginReqMicro - together.totalMarginReqMicro
      ).toBeGreaterThanOrEqual(200_000_000n);
      expect(rt.arena.verifyConservation().driftMicroUsdc).toBe(0n);
    } finally {
      rt.stop();
      if (prevOffline === undefined) {
        delete process.env.MERIDIAN_OFFLINE;
      } else {
        process.env.MERIDIAN_OFFLINE = prevOffline;
      }
    }
  });

  test("WS topic 'activity' delivers initial batch & broadcasts live executed instructions in real time", async () => {
    const prevOffline = process.env.MERIDIAN_OFFLINE;
    process.env.MERIDIAN_OFFLINE = "1";
    const rt = startIndexerServer({ port: 0, richDemo: true });
    const sockets: WebSocket[] = [];
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;
      const wsUrl = `ws://127.0.0.1:${rt.server.port}/ws`;
      const received: Array<{ type: string; topic?: string; data?: unknown }> = [];

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        sockets.push(ws);
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ op: "subscribe", topics: ["activity"] }));
          resolve();
        });
        ws.addEventListener("message", (evt) => {
          received.push(JSON.parse(String(evt.data)) as { type: string; topic?: string; data?: unknown });
        });
        ws.addEventListener("error", () => reject(new Error("WS failed")));
      });

      await Bun.sleep(50);
      const initActFrame = received.find((f) => f.type === "activity" && f.topic === "activity");
      expect(initActFrame).toBeDefined();
      expect(Array.isArray(initActFrame!.data)).toBe(true);
      expect((initActFrame!.data as ActivityEventDto[]).length).toBeGreaterThan(0);

      // Submit a live 0x30 PlaceMakerOrder as demoTrader -> must broadcast single ActivityEventDto on WS "activity"
      const m3 = rt.genesis.markets.get(3)!;
      const txRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          demoSignAs: "demoTrader",
          instructions: [
            {
              programId: MERIDIAN_PROGRAM_ID.toBase58(),
              accounts: [
                { pubkey: rt.genesis.demoTraderKeypair.publicKey.toBase58(), isSigner: true, isWritable: false },
                { pubkey: rt.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: false },
                { pubkey: m3.marketPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: m3.slabPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
                { pubkey: rt.genesis.markets.get(1)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
              ],
              dataHex: toHex(
                encodePlaceMakerOrderIx({
                  side: 1,
                  isNo: 0,
                  priceBps: 3_100,
                  qtyLots: 5n,
                  clientId: 888_123n,
                  flags: ORDER_FLAG_POST_ONLY,
                  pegOrTtl: 0,
                })
              ),
            },
          ],
        }),
      });
      expect(txRes.status).toBe(200);
      await Bun.sleep(50);

      const liveActFrame = received.find(
        (f) => f.type === "activity" && !Array.isArray(f.data) && (f.data as ActivityEventDto).opcodeHex === "0x30"
      );
      expect(liveActFrame).toBeDefined();
      const liveEvt = liveActFrame!.data as ActivityEventDto;
      expect(liveEvt.actionName).toBe("PlaceMakerOrder");
      expect(liveEvt.marketId).toBe(3);
      expect(liveEvt.signerRole).toBe("user");
      expect(liveEvt.driftMicroUsdc).toBe("0");
    } finally {
      for (const s of sockets) s.close();
      rt.stop();
      if (prevOffline === undefined) {
        delete process.env.MERIDIAN_OFFLINE;
      } else {
        process.env.MERIDIAN_OFFLINE = prevOffline;
      }
    }
  });

  test("Honest JitoSOL APY & LP Fee APY state machine: warming -> fixture-no-accrual -> onchain-accrual (zero fabricated 850)", () => {
    const tracker = new MarketSessionTracker();
    const rate1 = (11_850n * ONE_Q64) / 10_000n;

    // 1st observation -> warming, null APY
    const obs1 = tracker.observeJitoRate(1_700_000_000n, rate1);
    expect(obs1.jitosolApySource).toBe("warming");
    expect(obs1.jitosolApyBps).toBeNull();
    expect(obs1.observationCount).toBe(1);

    // Same timestamp does NOT increment observationCount or flip state
    const obs1Dup = tracker.observeJitoRate(1_700_000_000n, rate1);
    expect(obs1Dup.jitosolApySource).toBe("warming");
    expect(obs1Dup.observationCount).toBe(1);

    // 2nd observation with dtS > 0 and IDENTICAL rate -> fixture-no-accrual, null APY (never 850!)
    const obs2 = tracker.observeJitoRate(1_700_003_600n, rate1);
    expect(obs2.jitosolApySource).toBe("fixture-no-accrual");
    expect(obs2.jitosolApyBps).toBeNull();
    expect(obs2.observationCount).toBe(2);
    const yieldStatic = computePrintJitoYield(rate1, -1, obs2);
    expect(yieldStatic.jitosolApyBps).toBeNull();
    expect(yieldStatic.jitosolStakingApyBps).toBe(0);

    // 3rd observation with real +7.5% annualized accrual over 1 day (86_400s):
    // rate3 = rate1 * (1 + 0.075 / 365)
    const rate3 = rate1 + (rate1 * 75n) / (1_000n * 365n);
    const obs3 = tracker.observeJitoRate(1_700_003_600n + 86_400n, rate3);
    expect(obs3.jitosolApySource).toBe("onchain-accrual");
    expect(obs3.jitosolApyBps).not.toBeNull();
    expect(obs3.jitosolApyBps!).toBeGreaterThanOrEqual(745);
    expect(obs3.jitosolApyBps!).toBeLessThanOrEqual(755);
    expect(obs3.observationCount).toBe(3);

    const yieldAccrued = computePrintJitoYield(rate3, -1, obs3);
    expect(yieldAccrued.jitosolApyBps).toBe(obs3.jitosolApyBps);
    expect(yieldAccrued.jitosolStakingApyBps).toBe(obs3.jitosolApyBps!);

    // 4th observation: flat intra-epoch tick preserves onchain-accrual APY (does NOT wipe back to fixture-no-accrual!)
    const obs4Flat = tracker.observeJitoRate(1_700_003_600n + 86_400n + 60n, rate3);
    expect(obs4Flat.jitosolApySource).toBe("onchain-accrual");
    expect(obs4Flat.jitosolApyBps).toBe(obs3.jitosolApyBps);
    expect(obs4Flat.observationCount).toBe(4);

    // Honest LP Fee APY state machine
    expect(tracker.observeLpFeeIndex(3, 1_700_000_000n, 0n)).toBeNull();
    expect(tracker.observeLpFeeIndex(3, 1_700_003_600n, 0n)).toBeNull(); // delta == 0 -> still null!
    // Accrue 0.001 USDC/share over 1 day (86_400s) -> 36.5% = 3,650 bps
    const accDelta = ONE_Q64 / 1_000n;
    const lpApy = tracker.observeLpFeeIndex(3, 1_700_000_000n + 86_400n, accDelta);
    expect(lpApy).not.toBeNull();
    expect(lpApy!).toBeGreaterThanOrEqual(3_640);
    expect(lpApy!).toBeLessThanOrEqual(3_660);

    // Principal decay exclusion: pm-AMM sync_epoch_decay bleeding 32 pairs on 55,000 shares
    // with ZERO swap fees MUST report null (never 50,000 bps fake APY!)
    expect(tracker.observeLpFeeIndex(4, 1_700_000_000n, 0n, 0n, 55_000n)).toBeNull();
    const bledAccQ64 = (32n * ONE_Q64) / 55_000n;
    expect(tracker.observeLpFeeIndex(4, 1_700_002_700n, bledAccQ64, 32_000_000n, 55_000n)).toBeNull();
    // Adding real swap fee delta ON TOP of principal decay computes ONLY the swap fee APY
    const realFeePlusBled = bledAccQ64 + ONE_Q64 / 1_000n;
    const feeOnlyApy = tracker.observeLpFeeIndex(4, 1_700_000_000n + 86_400n, realFeePlusBled, 32_000_000n, 55_000n);
    expect(feeOnlyApy).not.toBeNull();
    expect(feeOnlyApy!).toBeGreaterThanOrEqual(3_640);
    expect(feeOnlyApy!).toBeLessThanOrEqual(3_660);
  });

  test("Regression hardening: extreme bootSolSpotUsd ($25 & $500), zero principal-decay LP APY on #4, OHLC invariants, isolated #0x8001 makers & 0x42 GLOBAL activity", async () => {
    const prevOffline = process.env.MERIDIAN_OFFLINE;
    process.env.MERIDIAN_OFFLINE = "1";
    try {
      // 1. Extreme low ($25) & extreme high ($500) boot spot regimes stay calibrated with 0 drift & >= 12 book levels
      for (const spot of [25, 500]) {
        const rtSpot = startIndexerServer({ port: 0, richDemo: true, bootSolSpotUsd: spot });
        try {
          const baseUrl = `http://127.0.0.1:${rtSpot.server.port}`;
          expect(rtSpot.arena.verifyConservation().driftMicroUsdc).toBe(0n);

          const markets = (await (await fetch(`${baseUrl}/api/markets`)).json()) as SdkMarketSummaryExtendedDto[];
          expect(markets.length).toBe(11);
          // #4 FOMC-CUT25 had principal decay only (zero swap fees) -> MUST be null, never 50,000 bps!
          const m4 = markets.find((m) => m.marketId === 4)!;
          expect(m4.lpFeeApyBps).toBeNull();

          const b1 = (await (await fetch(`${baseUrl}/api/markets/1/book?depth=50`)).json()) as {
            book: { bids: unknown[]; asks: unknown[]; rpiOrderCount?: number };
            candles: CandleTickDto[];
          };
          expect(b1.book.bids.length).toBeGreaterThanOrEqual(12);
          expect(b1.book.asks.length).toBeGreaterThanOrEqual(12);
          expect(b1.book.rpiOrderCount).toBeGreaterThanOrEqual(2);
          for (const c of b1.candles) {
            expect(c.low).toBeLessThanOrEqual(Math.min(c.open, c.close) + 1e-9);
            expect(c.high).toBeGreaterThanOrEqual(Math.max(c.open, c.close) - 1e-9);
          }

          const marginResp = (await (
            await fetch(`${baseUrl}/api/margin/${rtSpot.genesis.demoTraderKeypair.publicKey.toBase58()}`)
          ).json()) as { span: { healthMaintQ64: string } };
          const hm = q64ToFloat(marginResp.span.healthMaintQ64);
          expect(hm).toBeGreaterThanOrEqual(2.0);
          expect(hm).toBeLessThanOrEqual(8.0);

          const globalAcc = sdkDecodeGlobal(rtSpot.arena.readAccount(rtSpot.genesis.globalConfigBytes)!);
          const marginAcc = sdkDecodeMargin(rtSpot.arena.readAccount(rtSpot.genesis.demoMarginPubkey.toBytes())!);
          const sdkMarkets = Array.from(rtSpot.genesis.markets.values()).map((meta) =>
            sdkDecodeMarket(rtSpot.arena.readAccount(meta.marketBytes)!)
          );
          const nowS = globalAcc.lastOracleSyncTsS;
          const tog = evaluateMarginAccountSpanHealth(globalAcc, marginAcc, nowS, false, sdkMarkets);
          const pOnly = evaluateMarginAccountSpanHealth(globalAcc, { ...marginAcc, outcomePositions: [] }, nowS, false, sdkMarkets);
          const nOnly = evaluateMarginAccountSpanHealth(globalAcc, { ...marginAcc, perpPositions: [] }, nowS, false, sdkMarkets);
          expect(pOnly.totalMarginReqMicro + nOnly.totalMarginReqMicro - tog.totalMarginReqMicro).toBeGreaterThanOrEqual(
            200_000_000n
          );

          // Isolated micro-slab #0x8001 /api/makers/resolve NEVER leaks cross-margin mmSub0!
          const makers11 = (await (
            await fetch(`${baseUrl}/api/makers/resolve?marketId=32769&side=buy`)
          ).json()) as { makerMarginPubkeys: string[] };
          expect(makers11.makerMarginPubkeys.length).toBeGreaterThan(0);
          expect(makers11.makerMarginPubkeys).not.toContain(rtSpot.genesis.mmMarginPubkey.toBase58());
          expect(makers11.makerMarginPubkeys).toContain(rtSpot.genesis.mmMicroMarginPubkey!.toBase58());

          // 0x42 DepositOrWithdrawMargin with extraMarkets records GLOBAL (not SOL-PERP) in /api/activity
          if (spot === 25) {
            const demoOwner = rtSpot.genesis.demoTraderKeypair.publicKey;
            const [demoUsdcPda] = (await import("../src/pda")).deriveUserTokenPda(demoOwner, rtSpot.genesis.usdcMint);
            const { SPL_TOKEN_PROGRAM_ID } = await import("../src/pda");
            const tx42 = await fetch(`${baseUrl}/api/tx`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                demoSignAs: "demoTrader",
                instructions: [
                  {
                    programId: MERIDIAN_PROGRAM_ID.toBase58(),
                    accounts: [
                      { pubkey: demoOwner.toBase58(), isSigner: true, isWritable: false },
                      { pubkey: rtSpot.genesis.globalConfigPubkey.toBase58(), isSigner: false, isWritable: true },
                      { pubkey: rtSpot.genesis.demoMarginPubkey.toBase58(), isSigner: false, isWritable: true },
                      { pubkey: demoUsdcPda.toBase58(), isSigner: false, isWritable: true },
                      { pubkey: rtSpot.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
                      { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
                      { pubkey: rtSpot.genesis.markets.get(1)!.marketPubkey.toBase58(), isSigner: false, isWritable: false },
                    ],
                    dataHex: toHex(
                      encodeDepositOrWithdrawMarginIx({
                        isDeposit: 1,
                        assetId: 0,
                        amount: 10_000_000n,
                      })
                    ),
                  },
                ],
              }),
            });
            expect(tx42.status).toBe(200);
            const acts = (await (await fetch(`${baseUrl}/api/activity?limit=3`)).json()) as ActivityEventDto[];
            expect(acts[0].opcodeHex).toBe("0x42");
            expect(acts[0].marketId).toBe(0);
            expect(acts[0].marketSymbol).toBe("GLOBAL");
          }
        } finally {
          rtSpot.stop();
        }
      }
    } finally {
      if (prevOffline === undefined) {
        delete process.env.MERIDIAN_OFFLINE;
      } else {
        process.env.MERIDIAN_OFFLINE = prevOffline;
      }
    }
  });

  test("Pyth Benchmarks historical backfill (#134/#136): stitches >= 200 real 1m bars before liveSeamTsMs & derives OR-pm-AMM 0..1 binary + equation candles", async () => {
    const prevOffline = process.env.MERIDIAN_OFFLINE;
    delete process.env.MERIDIAN_OFFLINE;
    const mockPyth = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        const sym = u.searchParams.get("symbol") ?? "";
        const toS = Number(u.searchParams.get("to") ?? Math.floor(Date.now() / 1_000));
        const basePx = sym.includes("BTC") ? 95_000 : sym.includes("ETH") ? 3_200 : 196;
        const count = 240;
        const t: number[] = [];
        const o: number[] = [];
        const h: number[] = [];
        const l: number[] = [];
        const c: number[] = [];
        const v: number[] = [];
        let prev = basePx * 0.985;
        for (let i = 0; i < count; i++) {
          const ts = toS - (count - i) * 60;
          const next = basePx * (0.985 + (0.015 * i) / count + 0.004 * Math.sin(i * 0.25));
          t.push(ts);
          o.push(Number(prev.toFixed(4)));
          c.push(Number(next.toFixed(4)));
          h.push(Number((Math.max(prev, next) * 1.001).toFixed(4)));
          l.push(Number((Math.min(prev, next) * 0.999).toFixed(4)));
          v.push(10 + (i % 15));
          prev = next;
        }
        return new Response(JSON.stringify({ s: "ok", t, o, h, l, c, v }), {
          headers: { "content-type": "application/json" },
        });
      },
    });
    const rt = startIndexerServer({
      port: 0,
      richDemo: true,
      pythBenchmarksBaseUrl: `http://127.0.0.1:${mockPyth.port}`,
    });
    try {
      await Bun.sleep(150);
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;

      const b1 = (await (await fetch(`${baseUrl}/api/markets/1/book`)).json()) as {
        market: MarketSummaryExtendedDto;
        candles: CandleTickDto[];
        liveSeamTsMs: number;
      };
      expect(b1.candles.length).toBeGreaterThanOrEqual(200);
      expect(b1.candles[0].source).toBe("pyth-benchmarks");
      expect(b1.candles[b1.candles.length - 1].tsMs).toBeLessThan(b1.liveSeamTsMs);
      expect(b1.market.oracleSource).toBe("pyth-benchmarks");

      const b3 = (await (await fetch(`${baseUrl}/api/markets/3/book`)).json()) as {
        market: MarketSummaryExtendedDto;
        candles: CandleTickDto[];
      };
      expect(b3.candles.length).toBeGreaterThanOrEqual(200);
      expect(b3.candles[0].source).toBe("pyth-benchmarks");
      expect(b3.market.oracleSource).toBe("pyth-benchmarks");
      for (const bar of b3.candles) {
        expect(bar.open).toBeGreaterThan(0);
        expect(bar.open).toBeLessThan(1);
        expect(bar.high).toBeGreaterThanOrEqual(bar.low);
        expect(bar.close).toBeGreaterThan(0);
        expect(bar.close).toBeLessThan(1);
      }

      const b9 = (await (await fetch(`${baseUrl}/api/markets/9/book`)).json()) as {
        candles: CandleTickDto[];
      };
      expect(b9.candles.length).toBeGreaterThanOrEqual(200);
      expect(b9.candles[0].source).toBe("pyth-benchmarks");

      const b10 = (await (await fetch(`${baseUrl}/api/markets/10/book`)).json()) as {
        candles: CandleTickDto[];
      };
      expect(b10.candles.length).toBeGreaterThanOrEqual(200);
      expect(b10.candles[0].source).toBe("pyth-benchmarks");
    } finally {
      rt.stop();
      mockPyth.stop(true);
      if (prevOffline === undefined) {
        delete process.env.MERIDIAN_OFFLINE;
      } else {
        process.env.MERIDIAN_OFFLINE = prevOffline;
      }
    }
  });
});
