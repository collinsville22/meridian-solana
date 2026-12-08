import { describe, expect, test } from "bun:test";
import { PYTH_HERMES_FEED_IDS, PYTH_LAZER_FEED_IDS, PYTH_LAZER_MAGIC } from "../src/config";
import { deriveSeededKeypair, parseAndVerifyEd25519IxData } from "../src/crypto/ed25519";
import { encodePythLazerPayload, OracleCrankEngine } from "../src/oracle/crank";
import {
  convertHermesDecimalToMicroUsdc,
  DeterministicGbmFeed,
  parseHermesPricePayload,
  PythOracleProvider,
} from "../src/oracle/hermes";

describe("Pyth Hermes Parser, Deterministic GBM Fallback & Lazer 0xFFFF Ed25519 Crank", () => {
  test("converts Hermes v2 fixed-point decimal prices into exact BigInt micro-USDC", () => {
    const sol = convertHermesDecimalToMicroUsdc("21456789012", "12345678", -8);
    expect(sol.priceMicroUsdc).toBe(214_567_890n); // $214.567890
    expect(sol.confBps).toBe(5);

    const parsed = parseHermesPricePayload(
      {
        parsed: [
          {
            id: PYTH_HERMES_FEED_IDS.SOL_USD,
            price: {
              price: "20845000000",
              conf: "15000000",
              expo: -8,
              publish_time: 1_700_000_500,
            },
          },
          {
            id: PYTH_HERMES_FEED_IDS.BTC_USD,
            price: {
              price: "9612345000000",
              conf: "2500000000",
              expo: -8,
              publish_time: 1_700_000_500,
            },
          },
        ],
      },
      [
        {
          symbol: "SOL/USD",
          hermesId: PYTH_HERMES_FEED_IDS.SOL_USD,
          lazerFeedId: PYTH_LAZER_FEED_IDS.SOL_USD,
          riskGroupId: 0,
          initialPriceMicroUsdc: 200_000_000n,
          annualVol: 0.72,
        },
        {
          symbol: "BTC/USD",
          hermesId: PYTH_HERMES_FEED_IDS.BTC_USD,
          lazerFeedId: PYTH_LAZER_FEED_IDS.BTC_USD,
          riskGroupId: 1,
          initialPriceMicroUsdc: 95_000_000_000n,
          annualVol: 0.52,
        },
      ],
    );

    expect(parsed.length).toBe(2);
    expect(parsed[0]!.lazerFeedId).toBe(6);
    expect(parsed[0]!.priceMicroUsdc).toBe(208_450_000n);
    expect(parsed[1]!.lazerFeedId).toBe(1);
    expect(parsed[1]!.priceMicroUsdc).toBe(96_123_450_000n);
  });

  test("falls back cleanly to deterministic GBM & shock mode when Hermes is offline/unauthorized", async () => {
    const providerA = new PythOracleProvider({
      mode: "auto",
      gbmSeed: 42,
      fetchImpl: (async () =>
        new Response("unauthorized", { status: 401 })) as unknown as typeof fetch,
    });
    const providerB = new PythOracleProvider({
      mode: "gbm",
      gbmSeed: 42,
    });

    const feedsA = await providerA.fetchLatest(1_700_000_000_000, 1);
    const feedsB = await providerB.fetchLatest(1_700_000_000_000, 1);
    // Align simulated timestamp differences if needed, compare prices:
    expect(feedsA[0]!.source).toBe("gbm-fallback");
    expect(feedsA[0]!.priceMicroUsdc).toBe(feedsB[0]!.priceMicroUsdc);
    expect(feedsA[1]!.priceMicroUsdc).toBe(feedsB[1]!.priceMicroUsdc);

    // Shock mode overrides exact micro-USDC target
    const shocked = providerA.gbm.applyShockBps(PYTH_LAZER_FEED_IDS.SOL_USD, -2500);
    const feedsShocked = await providerA.fetchLatest(1_700_000_001_000, 1);
    expect(feedsShocked[0]!.source).toBe("shock");
    expect(feedsShocked[0]!.priceMicroUsdc).toBe(shocked);
  });

  test("builds 0x97a627c9 Lazer payload + real Ed25519 0xFFFF precompile + 0x02 SyncPythLazerAndJito", () => {
    const gbm = new DeterministicGbmFeed(undefined, 1337, 1_700_000_100);
    const feeds = gbm.step(1);

    const lazerKeypair = deriveSeededKeypair(0x77, 0);
    const crank = new OracleCrankEngine(lazerKeypair, 5, 400);

    const decision = crank.evaluatePushTrigger(feeds, 1_700_000_100_000);
    expect(decision.shouldPush).toBe(true);
    expect(decision.reason).toBe("initial");

    const pkg = crank.buildSignedSyncPackage(feeds, 1_700_000_050_000_000n, 1_700_000_100_000);
    expect(pkg.lazerMessage.length).toBe(14 + feeds.length * 14);
    expect(pkg.syncIxData).toEqual(new Uint8Array([0x02, feeds.length, 0x00]));

    const msgView = new DataView(pkg.lazerMessage.buffer);
    expect(msgView.getUint32(0, true)).toBe(PYTH_LAZER_MAGIC);
    expect(msgView.getBigUint64(4, true)).toBe(pkg.timestampUs);
    expect(pkg.lazerMessage[13]).toBe(feeds.length);

    const parsedEd = parseAndVerifyEd25519IxData(pkg.ed25519IxData);
    expect(parsedEd.length).toBe(1);
    expect(parsedEd[0]!.valid).toBe(true);
    expect(parsedEd[0]!.signatureInstructionIndex).toBe(0xffff);
    expect(parsedEd[0]!.publicKey).toEqual(lazerKeypair.publicKeyBytes);
    expect(parsedEd[0]!.message).toEqual(pkg.lazerMessage);

    // Encode check: rejects >500 conf_bps
    expect(() =>
      encodePythLazerPayload(1_700_000_100_000_000n, [
        { feedId: 6, priceMicroUsdc: 200_000_000n, confBps: 501 },
      ]),
    ).toThrow(/500 bps cap/);
  });
});
