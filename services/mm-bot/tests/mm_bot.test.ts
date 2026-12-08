import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import {
  DISC_MARGIN_ACCOUNT,
  DISC_ORDERBOOK_SLAB,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MARGIN_ACCOUNT_SIZE,
  MARKET_STATUS_ACTIVE,
  MeridianOpcode,
  ORDERBOOK_SLAB_SIZE,
  ONE_Q64,
  ORDER_FLAG_ORACLE_PEGGED,
  ORDER_FLAG_POST_ONLY,
  bpsToQ64,
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveOrderbookSlabPda,
  pubkeyPrefixU64,
  writeAlignedI128,
} from "@meridian/sdk";
import {
  DEFAULT_QUOTER_PARAMS,
  MeridianMmBot,
  clampPegOffsetI8,
  computeBinaryQuotes,
  computeCrossMarginGroupDeltaHedge,
  computePerpLadderQuotes,
  resolveMmMakerKeypair,
  startMmBot,
} from "../src/index.js";
import {
  MAX_BATCH_OPS,
  assignMarketSubaccounts,
  chunkBatchUpdateOps,
} from "../src/bot.js";

// Ensure helper import check doesn't need extra module — define tiny local hex decoder for test assertions
function parseHex(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function buildTestMarginBuffer(opts: {
  owner: Keypair["publicKey"];
  solSpotQuoteUsdcMicro?: bigint;
  outcomeMarketId: number;
  outcomeYesLots: bigint;
  outcomeNoLots: bigint;
}): Uint8Array {
  const buf = new Uint8Array(MARGIN_ACCOUNT_SIZE);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0x00, DISC_MARGIN_ACCOUNT, true);
  buf.set(opts.owner.toBytes(), 0x08);
  view.setBigInt64(0x48, 250_000_000_000n, true); // $250k USDC
  view.setBigUint64(0x50, 50_000_000_000n, true); // 50 SOL
  view.setBigUint64(0x58, 50_000_000_000n, true); // 50 JitoSOL
  buf[0x73] = 1; // activeOutcomeMask bit 0
  // OutcomePosition slot 0 at offset 0x200 (512) matching `OutcomePositionSlotData`
  const oBase = 512;
  view.setBigInt64(oBase + 0x00, opts.outcomeYesLots, true);
  view.setBigInt64(oBase + 0x08, opts.outcomeNoLots, true);
  writeAlignedI128(view, oBase + 0x10, 200n * ONE_Q64);
  view.setBigInt64(oBase + 0x40, 1_700_086_400n, true);
  view.setUint16(oBase + 0x50, opts.outcomeMarketId, true);
  buf[oBase + 0x5c] = 0; // RiskGroup 0
  buf[oBase + 0x5f] = 1; // isActive = 1
  return buf;
}

function buildTestSlabHeaderBase64(marketId: number, instrumentKind: number, baseGlobalTick: bigint): string {
  const buf = new Uint8Array(ORDERBOOK_SLAB_SIZE);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0x00, DISC_ORDERBOOK_SLAB, true);
  view.setBigInt64(0x30, baseGlobalTick, true);
  view.setUint16(0x48, marketId, true);
  buf[0x59] = instrumentKind;
  return Buffer.from(buf).toString("base64");
}

describe("Project MERIDIAN Market-Maker Bot (services/mm-bot)", () => {
  test("zero 'any', TODO, or FIXME in services/mm-bot/src", () => {
    const srcDir = join(import.meta.dir, "..", "src");
    const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) {
      const content = readFileSync(join(srcDir, file), "utf8");
      expect(content).not.toMatch(/:\s*any\b/);
      expect(content).not.toMatch(/\bas\s+any\b/);
      expect(content).not.toMatch(/<any>/);
      expect(content).not.toMatch(/\bTODO\b|\bFIXME\b/);
    }
  });

  test("Probit Avellaneda-Stoikov binary quoting: inventory skew, tail compression & NO involution", () => {
    const flat = computeBinaryQuotes({
      ammScoreZQ64: 0n,
      parametricStrikeQ64: 0n,
      tauRemSec: 86_400,
      totalDurationSec: 86_400,
      ammDynamicFeeBps: 15,
      netYesLots: 0n,
      nextClientOrderId: 1n,
    }).plan;

    const longInv = computeBinaryQuotes({
      ammScoreZQ64: 0n,
      parametricStrikeQ64: 0n,
      tauRemSec: 86_400,
      totalDurationSec: 86_400,
      ammDynamicFeeBps: 15,
      netYesLots: 1_500n,
      nextClientOrderId: 1n,
    }).plan;

    const shortInv = computeBinaryQuotes({
      ammScoreZQ64: 0n,
      parametricStrikeQ64: 0n,
      tauRemSec: 86_400,
      totalDurationSec: 86_400,
      ammDynamicFeeBps: 15,
      netYesLots: -1_500n,
      nextClientOrderId: 1n,
    }).plan;

    // Long inventory shifts reservation prob downward; short inventory shifts it upward
    expect(longInv.reservationProbBps).toBeLessThan(flat.reservationProbBps);
    expect(shortInv.reservationProbBps).toBeGreaterThan(flat.reservationProbBps);

    // Every Ask quote uses Buy NO @ (10000 - askYesBps) involution across 12 deep levels/side
    expect(flat.levels.length).toBe(12);
    expect(flat.levels.map((l) => l.bidQtyLots)).toEqual([...DEFAULT_QUOTER_PARAMS.binaryLevelSizes]);
    for (let i = 0; i < flat.levels.length; i += 1) {
      const lvl = flat.levels[i]!;
      expect(lvl.bidYesBps + lvl.syntheticNoPriceBps).toBeLessThan(10_000);
      expect(lvl.syntheticNoPriceBps).toBe(10_000 - lvl.askYesBps);
      if (i > 0) {
        expect(lvl.bidYesBps).toBeLessThan(flat.levels[i - 1]!.bidYesBps);
        expect(lvl.askYesBps).toBeGreaterThan(flat.levels[i - 1]!.askYesBps);
      }
    }
    // Tight institutional binary offsets (`10..240` bps half-spread across levels 0..11)
    expect(flat.reservationProbBps - flat.levels[0]!.bidYesBps).toBeGreaterThanOrEqual(10);
    expect(flat.reservationProbBps - flat.levels[0]!.bidYesBps).toBeLessThanOrEqual(30);
    expect(flat.reservationProbBps - flat.levels[11]!.bidYesBps).toBeGreaterThanOrEqual(180);
    expect(flat.reservationProbBps - flat.levels[11]!.bidYesBps).toBeLessThanOrEqual(260);

    const bidPosts = flat.posts.filter((p) => p.isNo === 0);
    const synNoAskPosts = flat.posts.filter((p) => p.isNo === 1);
    expect(bidPosts.length).toBe(12);
    expect(synNoAskPosts.length).toBe(12);
    for (const p of [...bidPosts, ...synNoAskPosts]) {
      expect(p.side).toBe(1);
      expect((p.flags & ORDER_FLAG_POST_ONLY) !== 0).toBe(true);
    }
    expect(synNoAskPosts[0]!.priceBps).toBe(10_000 - flat.levels[0]!.askYesBps);

    // Tail probability spread narrows naturally vs center z = 0
    const deepItm = computeBinaryQuotes({
      ammScoreZQ64: (25n * ONE_Q64) / 10n, // z = +2.5
      parametricStrikeQ64: 0n,
      tauRemSec: 86_400,
      ammDynamicFeeBps: 15,
      netYesLots: 0n,
      nextClientOrderId: 1n,
    }).plan;
    const centerSpread = flat.levels[0]!.askYesBps - flat.levels[0]!.bidYesBps;
    const tailSpread = deepItm.levels[0]!.askYesBps - deepItm.levels[0]!.bidYesBps;
    expect(tailSpread).toBeLessThan(centerSpread);

    // Non-crossing guard against external top of book
    const guarded = computeBinaryQuotes({
      ammScoreZQ64: 0n,
      parametricStrikeQ64: 0n,
      tauRemSec: 86_400,
      ammDynamicFeeBps: 15,
      netYesLots: 0n,
      externalBestBidBps: 5_200,
      externalBestAskBps: 4_800,
      nextClientOrderId: 1n,
    }).plan;
    expect(guarded.levels[0]!.bidYesBps).toBeLessThan(4_800);
    expect(guarded.levels[0]!.askYesBps).toBeGreaterThan(5_200);
  });

  test("Linear Perp ladder: BTC-PERP ring translation, OraclePegged & i8 bounds", () => {
    expect(clampPegOffsetI8(250)).toBe(127);
    expect(clampPegOffsetI8(-300)).toBe(-127);

    // BTC-PERP @ $95,000 (price_micro_usdc << 64 per oracle.rs) with baseGlobalTick = 90_000 -> physMark = 5_000
    const { plan, nextClientOrderId } = computePerpLadderQuotes({
      markPriceQ64: 95_000_000_000n << 64n,
      baseGlobalTick: 90_000n,
      netPerpLots: 0n,
      crossHedgeTargetPerpLots: 0n,
      nextClientOrderId: 500n,
    });
    expect(plan.levels.length).toBe(14);
    expect(plan.posts.length).toBe(28);
    expect(nextClientOrderId).toBe(528n);
    for (let i = 0; i < plan.levels.length; i += 1) {
      const lvl = plan.levels[i]!;
      expect(lvl.bidGlobalTick).toBeGreaterThan(92_500);
      expect(lvl.askGlobalTick).toBeLessThan(97_500);
      expect(lvl.bidPhysTick).toBe(lvl.bidGlobalTick - 90_000);
      expect(lvl.askPhysTick).toBe(lvl.askGlobalTick - 90_000);
      expect(lvl.bidPegOffsetI8).toBeGreaterThanOrEqual(-127);
      expect(lvl.askPegOffsetI8).toBeLessThanOrEqual(127);
      if (i > 0) {
        expect(lvl.bidGlobalTick).toBeLessThan(plan.levels[i - 1]!.bidGlobalTick);
        expect(lvl.askGlobalTick).toBeGreaterThan(plan.levels[i - 1]!.askGlobalTick);
      }
    }
    // Levels 0..2 (+/-19, +/-48, +/-86 <= 127) use OraclePegged; Levels 3..13 (> 127) fall back cleanly to plain PostOnly.
    // Notional cap ($120k / $95k = 1 lot max per level) keeps 14-level BTC-PERP init margin safely within Genesis MM collateral!
    for (let i = 0; i < 6; i += 1) {
      const p = plan.posts[i]!;
      expect((p.flags & ORDER_FLAG_POST_ONLY) !== 0).toBe(true);
      expect((p.flags & ORDER_FLAG_ORACLE_PEGGED) !== 0).toBe(true);
      expect(Math.abs(p.pegOrTtl)).toBeGreaterThan(0);
      expect(p.qtyLots).toBeLessThanOrEqual(2n);
    }
    for (let i = 6; i < 28; i += 1) {
      const p = plan.posts[i]!;
      expect(p.flags).toBe(ORDER_FLAG_POST_ONLY);
      expect(p.pegOrTtl).toBe(0);
      expect(p.qtyLots).toBeLessThanOrEqual(2n);
    }

    // Skew test on SOL-PERP keeps full 14-level smooth depth sizes ($185 * 160 = $29.6k <= $120k)
    const skewedDown = computePerpLadderQuotes({
      markPriceQ64: 185_000_000n << 64n,
      baseGlobalTick: 0n,
      netPerpLots: 500n,
      crossHedgeTargetPerpLots: -20n,
      nextClientOrderId: 1n,
    }).plan;
    expect(skewedDown.levels.map((l) => l.bidQtyLots)).toEqual([...DEFAULT_QUOTER_PARAMS.perpLevelSizes]);
    expect(skewedDown.skewTicks).toBeLessThan(0);
    expect(skewedDown.levels[0]!.askGlobalTick).toBeLessThanOrEqual(185);

    // Gate 2 sub-cent $0.01 SOL-PERP ticks (`tickSizeMicroUsdc = 10_000`, `baseGlobalTick = 13_504`)
    const subCentSol = computePerpLadderQuotes({
      markPriceQ64: 185_000_000n << 64n,
      baseGlobalTick: 13_504n,
      tickSizeMicroUsdc: 10_000,
      netPerpLots: 0n,
      crossHedgeTargetPerpLots: 0n,
      nextClientOrderId: 1n,
    }).plan;
    expect(subCentSol.markTick).toBe(18_500);
    expect(subCentSol.levels.length).toBe(14);
    expect(subCentSol.posts.length).toBe(28);
    expect(subCentSol.levels[0]!.bidPhysTick).toBeGreaterThan(4_900);
    expect(subCentSol.levels[0]!.askPhysTick).toBeLessThan(5_100);
    expect(subCentSol.levels.map((l) => l.bidQtyLots)).toEqual([...DEFAULT_QUOTER_PARAMS.perpLevelSizes]);
  });

  test("Cross-margin SPAN delta hedge computes exact offsetting Risk Group Perp target", () => {
    const solDelta = computeCrossMarginGroupDeltaHedge({
      riskGroupId: 0,
      currentPerpLots: 0n,
      outcomes: [
        {
          marketId: 3,
          riskGroupId: 0,
          netYesLots: 1_000n,
          ammScoreZQ64: 0n, // near the money => high phi(0) = 0.3989
          spotUsd: 200,
          tauRemSec: 86_400,
          annualVol: 0.75,
        },
        {
          marketId: 4,
          riskGroupId: 2, // non-SOL group must be excluded
          netYesLots: -2_000n,
          ammScoreZQ64: 0n,
          spotUsd: 1,
          tauRemSec: 86_400,
        },
      ],
    });
    expect(solDelta.rawOutcomeDeltaPerpEquiv).toBeGreaterThan(20);
    expect(solDelta.targetHedgePerpLots).toBeLessThan(0n);
    expect(solDelta.hedgeGapLots).toBe(solDelta.targetHedgePerpLots);

    // Opposite binary exposure (net short YES) yields positive Perp hedge target
    const shortOutcomeHedge = computeCrossMarginGroupDeltaHedge({
      riskGroupId: 0,
      currentPerpLots: 0n,
      outcomes: [
        {
          marketId: 3,
          riskGroupId: 0,
          netYesLots: -1_000n,
          ammScoreZQ64: 0n,
          spotUsd: 200,
          tauRemSec: 86_400,
        },
      ],
    });
    expect(shortOutcomeHedge.targetHedgePerpLots).toBeGreaterThan(0n);
  });

  test("Gateway E2E wiring: dispatches 0x41 BatchUpdateMarket w/ stale cancels, BTC ring translation & SPAN delta hedge take", async () => {
    const mmKp = resolveMmMakerKeypair();
    const mmMarginPda = deriveMarginAccountPda(mmKp.publicKey, 0).address;
    const mmPrefixHex = `0x${pubkeyPrefixU64(mmMarginPda).toString(16)}`;
    const externalMaker = Keypair.generate().publicKey;
    const externalMakerMargin = deriveMarginAccountPda(externalMaker, 0).address;

    const rawMarginB64 = Buffer.from(
      buildTestMarginBuffer({
        owner: mmKp.publicKey,
        outcomeMarketId: 3,
        outcomeYesLots: 1_000n, // Generates strong negative SOL-PERP delta hedge target!
        outcomeNoLots: 0n,
      })
    ).toString("base64");

    const btcSlabB64 = buildTestSlabHeaderBase64(2, INSTRUMENT_LINEAR_PERP, 90_000n);
    const solSlabB64 = buildTestSlabHeaderBase64(1, INSTRUMENT_LINEAR_PERP, 0n);
    const outcomeSlabB64 = buildTestSlabHeaderBase64(3, INSTRUMENT_BINARY_OUTCOME, 0n);

    const capturedBatches: Array<{
      marketPubkey: string;
      nCancels: number;
      nPosts: number;
      nTakes: number;
      makerMargins: string[];
      aceOrdered: boolean;
    }> = [];

    const mockServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/markets") {
          return Response.json([
            {
              marketId: 1,
              pubkey: deriveMarketStatePda(1).address.toBase58(),
              slabPubkey: deriveOrderbookSlabPda(1).address.toBase58(),
              usdcVaultPubkey: Keypair.generate().publicKey.toBase58(),
              symbol: "SOL-PERP",
              title: "SOL-PERP",
              instrumentKind: 0,
              riskGroupId: 0,
              marketStatus: MARKET_STATUS_ACTIVE,
              resolutionKind: 0,
              markPriceQ64: (195_000_000n << 64n).toString(),
              indexPriceQ64: (195_000_000n << 64n).toString(),
              parametricStrikeQ64: "0",
              expiryTsS: 0,
              ammScoreZQ64: "0",
              ammLEffQ64: "0",
              ammL0Q64: "0",
              ammDynamicFeeBps: 0,
              dEffMicroUsdc: "500000000000",
              openInterestLots: "100",
              vaultConservationOk: true,
              totalVaultUsdcMicro: "0",
            },
            {
              marketId: 2,
              pubkey: deriveMarketStatePda(2).address.toBase58(),
              slabPubkey: deriveOrderbookSlabPda(2).address.toBase58(),
              usdcVaultPubkey: Keypair.generate().publicKey.toBase58(),
              symbol: "BTC-PERP",
              title: "BTC-PERP",
              instrumentKind: 0,
              riskGroupId: 1,
              marketStatus: MARKET_STATUS_ACTIVE,
              resolutionKind: 0,
              markPriceQ64: (95_000_000_000n << 64n).toString(),
              indexPriceQ64: (95_000_000_000n << 64n).toString(),
              parametricStrikeQ64: "0",
              expiryTsS: 0,
              ammScoreZQ64: "0",
              ammLEffQ64: "0",
              ammL0Q64: "0",
              ammDynamicFeeBps: 0,
              dEffMicroUsdc: "10000000000000",
              openInterestLots: "50",
              vaultConservationOk: true,
              totalVaultUsdcMicro: "0",
            },
            {
              marketId: 3,
              pubkey: deriveMarketStatePda(3).address.toBase58(),
              slabPubkey: deriveOrderbookSlabPda(3).address.toBase58(),
              usdcVaultPubkey: Keypair.generate().publicKey.toBase58(),
              symbol: "SOL-200-24H",
              title: "SOL >= $200",
              instrumentKind: 1,
              riskGroupId: 0,
              marketStatus: MARKET_STATUS_ACTIVE,
              resolutionKind: 1,
              markPriceQ64: bpsToQ64(4_500).toString(),
              indexPriceQ64: (195_000_000n << 64n).toString(),
              parametricStrikeQ64: (200_000_000n << 64n).toString(),
              expiryTsS: 1_700_086_400,
              ammScoreZQ64: "0",
              ammLEffQ64: (25_000n * ONE_Q64).toString(),
              ammL0Q64: (25_000n * ONE_Q64).toString(),
              ammDynamicFeeBps: 12,
              dEffMicroUsdc: "100000000",
              openInterestLots: "1000",
              vaultConservationOk: true,
              totalVaultUsdcMicro: "200000000",
            },
            {
              marketId: 99,
              pubkey: deriveMarketStatePda(99).address.toBase58(),
              slabPubkey: deriveOrderbookSlabPda(99).address.toBase58(),
              usdcVaultPubkey: Keypair.generate().publicKey.toBase58(),
              symbol: "INACTIVE-MKT",
              title: "Inactive Init Market (must be skipped)",
              instrumentKind: 1,
              riskGroupId: 2,
              marketStatus: 0,
              resolutionKind: 1,
              markPriceQ64: bpsToQ64(5_000).toString(),
              indexPriceQ64: "0",
              parametricStrikeQ64: "0",
              expiryTsS: 1_700_086_400,
              ammScoreZQ64: "0",
              ammLEffQ64: "0",
              ammL0Q64: "0",
              ammDynamicFeeBps: 12,
              dEffMicroUsdc: "100000000",
              openInterestLots: "0",
              vaultConservationOk: true,
              totalVaultUsdcMicro: "0",
            },
          ]);
        }

        const bookMatch = url.pathname.match(/^\/api\/markets\/(\d+)\/book$/);
        if (bookMatch) {
          const id = Number(bookMatch[1]);
          const isBtc = id === 2;
          const isSol = id === 1;
          return Response.json({
            market: {
              marketId: id,
              pubkey: deriveMarketStatePda(id).address.toBase58(),
              slabPubkey: deriveOrderbookSlabPda(id).address.toBase58(),
              symbol: isBtc ? "BTC-PERP" : isSol ? "SOL-PERP" : "SOL-200-24H",
              instrumentKind: id === 3 ? 1 : 0,
            },
            book: {
              topic: `book:${id}`,
              type: "snapshot",
              slot: 100,
              seqNo: "1",
              marketId: id,
              instrumentKind: id === 3 ? 1 : 0,
              markPriceQ64: "0",
              indexPriceQ64: "0",
              ammScoreZQ64: "0",
              ammLEffQ64: "0",
              ammDynamicFeeBps: 12,
              dEffMicroUsdc: "100000000",
              openInterestLots: "0",
              vaultConservationOk: true,
              bids: [],
              asks: [],
              topBidMakerMargins: [mmMarginPda.toBase58(), externalMakerMargin.toBase58()],
              topAskMakerMargins: [externalMakerMargin.toBase58()],
            },
            restingOrders: isSol
              ? [
                  {
                    slotIdx: 4,
                    priceTick: 193,
                    qtyLots: "25",
                    clientOrderId: "777",
                    ownerMarginPrefix: mmPrefixHex,
                    makerMarginPubkey: mmMarginPda.toBase58(),
                    flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED,
                    isBid: true,
                    isSyntheticNo: false,
                    isOraclePegged: true,
                  },
                ]
              : [],
            rawSlabBase64: isBtc ? btcSlabB64 : isSol ? solSlabB64 : outcomeSlabB64,
          });
        }

        if (url.pathname.startsWith("/api/margin/")) {
          return Response.json({
            marginPubkey: mmMarginPda.toBase58(),
            owner: mmKp.publicKey.toBase58(),
            slot: 100,
            rawMarginBase64: rawMarginB64,
            usdcBalanceMicro: "250000000000",
            solLamports: "50000000000",
            jitosolLamports: "50000000000",
            lockedOrderUsdcMicro: "0",
            span: {
              marginPubkey: mmMarginPda.toBase58(),
              owner: mmKp.publicKey.toBase58(),
              slot: 100,
              weightedCollateralInitMicro: "250000000000",
              weightedCollateralMaintMicro: "250000000000",
              jitosolApyBps: 850,
              unrealizedPnlMicro: "0",
              totalInitReqMicro: "10000000000",
              totalMaintReqMicro: "8000000000",
              healthInitQ64: (25n * ONE_Q64).toString(),
              healthMaintQ64: (31n * ONE_Q64).toString(),
              groups: [],
            },
          });
        }

        if (url.pathname === "/api/tx" && req.method === "POST") {
          const body = (await req.json()) as {
            instructions: Array<{
              accounts: Array<{ pubkey: string }>;
              dataHex?: string;
            }>;
            signatures?: Array<{ pubkey: string; signatureHex: string }>;
            aceOrdered?: boolean;
          };
          expect((body.signatures ?? []).length).toBeGreaterThanOrEqual(1);
          expect(body.signatures![0]!.pubkey).toBe(mmKp.publicKey.toBase58());
          const ix = body.instructions[0]!;
          const bytes = parseHex(ix.dataHex!);
          expect(bytes[0]).toBe(MeridianOpcode.BatchUpdateMarket);
          capturedBatches.push({
            marketPubkey: ix.accounts[2]!.pubkey,
            nCancels: bytes[1]!,
            nPosts: bytes[2]!,
            nTakes: bytes[3]!,
            makerMargins: ix.accounts.slice(5).map((a) => a.pubkey),
            aceOrdered: Boolean(body.aceOrdered),
          });
          return Response.json({ ok: true, slot: 101, signature: "mock-sig-0x41" });
        }

        return new Response("not found", { status: 404 });
      },
    });

    try {
      const bot = new MeridianMmBot({
        mode: "gateway",
        gatewayUrl: `http://127.0.0.1:${mockServer.port}`,
        keypair: mmKp,
        enableWs: false,
        enableCrossHedgeTakes: true,
        cancelOnShutdown: true,
        silent: true,
      });

      const summary = await bot.tickOnce();
      expect(summary.marketsProcessed).toBe(4); // 3 Active + 1 Init fetched; only 3 Active quoted
      expect(summary.txSubmitted).toBe(6); // Chunked <= 16-op batches: 2 (SOL) + 2 (BTC) + 2 (SOL-200)
      expect(summary.txFailed).toBe(0);
      expect(summary.conservationOk).toBe(true);
      expect(summary.spanHealthMaintBps).toBeGreaterThan(200_000);
      expect(capturedBatches.length).toBe(6);

      // Every single 0x41 batch MUST stay strictly <= 16 ops!
      for (const b of capturedBatches) {
        expect(b.aceOrdered).toBe(true);
        expect(b.nCancels + b.nPosts + b.nTakes).toBeLessThanOrEqual(MAX_BATCH_OPS);
      }

      // Market 1 (SOL-PERP): 1 stale cancel + 28 posts + 1 short hedge take split across 2 <=16-op chunks
      const solBatches = capturedBatches.filter(
        (b) => b.marketPubkey === deriveMarketStatePda(1).address.toBase58()
      );
      expect(solBatches.length).toBe(2);
      expect(solBatches.reduce((s, b) => s + b.nCancels, 0)).toBe(1);
      expect(solBatches.reduce((s, b) => s + b.nPosts, 0)).toBe(28);
      expect(solBatches.reduce((s, b) => s + b.nTakes, 0)).toBe(1);
      expect(solBatches[0]!.nCancels).toBe(1);
      const solTakeBatch = solBatches.find((b) => b.nTakes === 1)!;
      expect(solTakeBatch.makerMargins).toEqual([
        externalMakerMargin.toBase58(),
        deriveMarketStatePda(3).address.toBase58(),
      ]);

      // Market 2 (BTC-PERP): translated 95k against 90k baseGlobalTick -> 28 posts across 2 chunks
      const btcBatches = capturedBatches.filter(
        (b) => b.marketPubkey === deriveMarketStatePda(2).address.toBase58()
      );
      expect(btcBatches.length).toBe(2);
      expect(btcBatches.reduce((s, b) => s + b.nPosts, 0)).toBe(28);
      expect(btcBatches.reduce((s, b) => s + b.nTakes, 0)).toBe(0);

      // Market 3 (SOL >= $200): 24 posts (12 YES bids + 12 Synthetic NO asks) across 2 chunks
      const binBatches = capturedBatches.filter(
        (b) => b.marketPubkey === deriveMarketStatePda(3).address.toBase58()
      );
      expect(binBatches.length).toBe(2);
      expect(binBatches.reduce((s, b) => s + b.nPosts, 0)).toBe(24);

      // Verify cancelOnShutdown flushes known open orders cleanly
      await bot.stop();
      expect(capturedBatches.length).toBe(7);
      expect(capturedBatches[6]!.nCancels).toBe(1);
      expect(capturedBatches[6]!.nPosts).toBe(0);
    } finally {
      mockServer.stop(true);
    }
  });

  test("Gateway self-bootstrap provisions via /api/faucet and emits 6-account SPL custody 0x42 deposit when MarginAccount uninitialized", async () => {
    const freshKp = Keypair.generate();
    const mockUserUsdc = Keypair.generate().publicKey.toBase58();
    const mockInsVault = Keypair.generate().publicKey.toBase58();
    let capturedDepositAccounts = 0;
    let capturedDepositOpcode = -1;
    let faucetCalls = 0;

    const bootstrapServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/markets") {
          return Response.json([]);
        }
        if (url.pathname.startsWith("/api/margin/")) {
          return new Response("not found", { status: 404 });
        }
        if (url.pathname === "/api/faucet" && req.method === "POST") {
          faucetCalls += 1;
          return Response.json({
            ok: true,
            owner: freshKp.publicKey.toBase58(),
            userUsdcAccount: mockUserUsdc,
            userJitosolAccount: Keypair.generate().publicKey.toBase58(),
            insuranceVault: mockInsVault,
            solVault: Keypair.generate().publicKey.toBase58(),
            jitosolVault: Keypair.generate().publicKey.toBase58(),
          });
        }
        if (url.pathname === "/api/tx" && req.method === "POST") {
          const body = (await req.json()) as {
            instructions: Array<{ accounts: unknown[]; dataHex?: string }>;
          };
          const ix = body.instructions[0]!;
          capturedDepositAccounts = ix.accounts.length;
          capturedDepositOpcode = parseHex(ix.dataHex!)[0]!;
          return Response.json({ ok: true, slot: 1, signature: "gw-bootstrap" });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const bot = new MeridianMmBot({
        mode: "gateway",
        gatewayUrl: `http://127.0.0.1:${bootstrapServer.port}`,
        keypair: freshKp,
        enableWs: false,
        silent: true,
      });
      await bot.tickOnce();
      expect(faucetCalls).toBeGreaterThanOrEqual(1);
      expect(capturedDepositOpcode).toBe(MeridianOpcode.DepositOrWithdrawMargin);
      expect(capturedDepositAccounts).toBe(6); // `[P1-1]` Full 6-account SPL custody instruction!
      await bot.stop();
    } finally {
      bootstrapServer.stop(true);
    }
  });

  test("Standalone loop, cross-hedge progression, RSS budget & clean stop() lifecycle", async () => {
    const handle = startMmBot({
      mode: "standalone",
      tickMs: 25,
      silent: true,
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 110));
    const midStatus = handle.getStatus();
    expect(midStatus.running).toBe(true);
    expect(midStatus.tickCount).toBeGreaterThanOrEqual(2);
    expect(midStatus.lastTick).not.toBeNull();
    expect(midStatus.lastTick!.marketsProcessed).toBe(4);
    expect(midStatus.lastTick!.groupHedges.some((h) => h.riskGroupId === 0 && h.targetHedgePerpLots < 0n)).toBe(true);
    expect(midStatus.rssMb).toBeLessThan(150);

    await handle.stop();
    const afterStop = handle.getStatus();
    expect(afterStop.running).toBe(false);

    // Ensure interval timer is truly cleared and does not leak ticks after stop()
    const frozenTicks = afterStop.tickCount;
    await new Promise<void>((resolve) => setTimeout(resolve, 65));
    expect(handle.getStatus().tickCount).toBe(frozenTicks);
  });

  test("Gate 3.8: optional ORDER_FLAG_RPI inside-spread quotes & OR-pm-AMM parametric parity", () => {
    const spotQ64 = 185_000_000n << 64n;
    const strikeQ64 = 200_000_000n << 64n;
    const tau85d = 85 * 86_400;

    // 1. Binary quotes with OR-pm-AMM parity & RPI disabled vs enabled
    const binNoRpi = computeBinaryQuotes({
      ammScoreZQ64: -((ONE_Q64 * 202n) / 1000n),
      parametricStrikeQ64: strikeQ64,
      groupSpotQ64: spotQ64,
      tauRemSec: tau85d,
      ammDynamicFeeBps: 12,
      netYesLots: 0n,
      nextClientOrderId: 500n,
      orPmAmm: { enabled: true, sigmaBps: 8_000, zOffsetQ64: 0n, comparisonOp: 0 },
      enableRpiQuotes: false,
    });
    expect(binNoRpi.plan.fairProbBps).toBeGreaterThanOrEqual(4_190);
    expect(binNoRpi.plan.fairProbBps).toBeLessThanOrEqual(4_210);
    expect(binNoRpi.plan.posts.some((p) => (p.flags & 0x80) !== 0)).toBe(false);

    const binWithRpi = computeBinaryQuotes({
      ammScoreZQ64: -((ONE_Q64 * 202n) / 1000n),
      parametricStrikeQ64: strikeQ64,
      groupSpotQ64: spotQ64,
      tauRemSec: tau85d,
      ammDynamicFeeBps: 12,
      netYesLots: 0n,
      nextClientOrderId: 600n,
      orPmAmm: { enabled: true, sigmaBps: 8_000, zOffsetQ64: 0n, comparisonOp: 0 },
      enableRpiQuotes: true,
    });
    const rpiBinPosts = binWithRpi.plan.posts.filter((p) => (p.flags & 0x80) !== 0);
    expect(rpiBinPosts.length).toBe(2);
    const l0Bin = binWithRpi.plan.levels[0]!;
    const rpiBidBin = rpiBinPosts.find((p) => p.isNo === 0)!;
    const rpiAskBin = rpiBinPosts.find((p) => p.isNo === 1)!;
    expect(rpiBidBin.priceBps).toBeGreaterThan(l0Bin.bidYesBps);
    expect(10_000 - rpiAskBin.priceBps).toBeLessThan(l0Bin.askYesBps);
    expect(rpiBidBin.priceBps).toBeLessThan(10_000 - rpiAskBin.priceBps);

    // 2. Perp ladder with optional ORDER_FLAG_RPI inside-spread quotes
    const perpWithRpi = computePerpLadderQuotes({
      markPriceQ64: 185_000_000n << 64n,
      baseGlobalTick: 13_504n,
      tickSizeMicroUsdc: 10_000,
      netPerpLots: 0n,
      crossHedgeTargetPerpLots: 0n,
      nextClientOrderId: 700n,
      enableRpiQuotes: true,
    });
    const rpiPerpPosts = perpWithRpi.plan.posts.filter((p) => (p.flags & 0x80) !== 0);
    expect(rpiPerpPosts.length).toBe(2);
    const l0Perp = perpWithRpi.plan.levels[0]!;
    const rpiBidPerp = rpiPerpPosts.find((p) => p.side === 1)!;
    const rpiAskPerp = rpiPerpPosts.find((p) => p.side === 0)!;
    expect(rpiBidPerp.priceBps).toBeGreaterThan(l0Perp.bidPhysTick);
    expect(rpiAskPerp.priceBps).toBeLessThan(l0Perp.askPhysTick);
    expect(rpiBidPerp.priceBps).toBeLessThan(rpiAskPerp.priceBps);

    // 3. OR-pm-AMM LTE (comparisonOp === 1) produces exact complement probability (~58% vs ~42%)
    const binLte = computeBinaryQuotes({
      ammScoreZQ64: (ONE_Q64 * 202n) / 1000n,
      parametricStrikeQ64: strikeQ64,
      groupSpotQ64: spotQ64,
      tauRemSec: tau85d,
      ammDynamicFeeBps: 12,
      netYesLots: 0n,
      nextClientOrderId: 800n,
      orPmAmm: { enabled: true, sigmaBps: 8_000, zOffsetQ64: 0n, comparisonOp: 1 },
      enableRpiQuotes: false,
    });
    expect(binLte.plan.fairProbBps).toBeGreaterThanOrEqual(5_780);
    expect(binLte.plan.fairProbBps).toBeLessThanOrEqual(5_820);
  });

  test("Gate 3.8 live FFI: MeridianMmBot with enableRpiQuotes=true rests ORDER_FLAG_RPI quotes on real Rust slabs at 0 drift", async () => {
    const { startIndexerServer } = await import("../../indexer-api/src/server.js");
    const indexer = startIndexerServer({ port: 0 });
    const gatewayUrl = `http://127.0.0.1:${indexer.server.port}`;

    try {
      const bot = new MeridianMmBot({
        mode: "gateway",
        gatewayUrl,
        enableWs: false,
        enableRpiQuotes: true,
        silent: true,
      });

      const summary = await bot.tickOnce();
      expect(summary.txFailed).toBe(0);
      // 4 active markets * 2+ <=16-op chunks per market
      expect(summary.txSubmitted).toBeGreaterThanOrEqual(8);
      expect(summary.conservationOk).toBe(true);

      // Verify live OrderbookSlab reports 14 deep perp levels + resting ORDER_FLAG_RPI quotes
      const mkt1Book = (await fetch(`${gatewayUrl}/api/markets/1/book`).then((r) =>
        r.json(),
      )) as {
        book: {
          rpiOrderCount?: number;
          bids: Array<{ priceTick: number }>;
          asks: Array<{ priceTick: number }>;
        };
        restingOrders: Array<{ isRpi?: boolean }>;
      };
      expect(mkt1Book.book.bids.length).toBeGreaterThanOrEqual(14);
      expect(mkt1Book.book.asks.length).toBeGreaterThanOrEqual(14);
      expect(mkt1Book.book.rpiOrderCount).toBeGreaterThan(0);
      expect(mkt1Book.restingOrders.some((o) => o.isRpi === true)).toBe(true);

      // Verify live Binary OrderbookSlab reports 12 deep binary levels + resting ORDER_FLAG_RPI quotes
      const mkt3Book = (await fetch(`${gatewayUrl}/api/markets/3/book`).then((r) =>
        r.json(),
      )) as {
        book: {
          rpiOrderCount?: number;
          bids: Array<{ priceTick: number }>;
          asks: Array<{ priceTick: number }>;
        };
        restingOrders: Array<{ isRpi?: boolean }>;
      };
      expect(mkt3Book.book.bids.length).toBeGreaterThanOrEqual(12);
      expect(mkt3Book.book.asks.length).toBeGreaterThanOrEqual(12);
      expect(mkt3Book.book.rpiOrderCount).toBeGreaterThan(0);
      expect(mkt3Book.restingOrders.some((o) => o.isRpi === true)).toBe(true);

      // Force a full cancel+repost cycle with requoteMaxAgeMs=0 to prove ZERO stale order leaks (>16 resting orders!)
      const bot2 = new MeridianMmBot({
        mode: "gateway",
        gatewayUrl,
        enableWs: false,
        enableRpiQuotes: true,
        requoteMaxAgeMs: 0,
        silent: true,
      });
      const summary2 = await bot2.tickOnce();
      expect(summary2.txFailed).toBe(0);
      const mkt1After = (await fetch(`${gatewayUrl}/api/markets/1/book`).then((r) =>
        r.json(),
      )) as { restingOrders: Array<{ isRpi?: boolean }> };
      // Exactly 14 bids + 14 asks + 2 RPI = 30 resting orders (zero leaked orders from tick 1!)
      expect(mkt1After.restingOrders.length).toBe(30);
      await bot2.stop();

      const health = (await fetch(`${gatewayUrl}/api/health`).then((r) => r.json())) as {
        vaultConservationOk: boolean;
        conservationDriftMicro: string;
      };
      expect(health.vaultConservationOk).toBe(true);
      expect(health.conservationDriftMicro).toBe("0");

      await bot.stop();
    } finally {
      indexer.stop();
    }
  });

  test("Gate 5: skips pre-graduation isolated micro-slabs (#7 R1) & excludes eqOp=5 from groupSpot", async () => {
    const quotedMarketIds: number[] = [];
    const ONE_Q64 = 1n << 64n;
    const mockMarkets = [
      {
        marketId: 1,
        symbol: "SOL-PERP",
        title: "SOL-PERP",
        marketPubkey: "11111111111111111111111111111111",
        slabPubkey: "11111111111111111111111111111111",
        vaultPubkey: "11111111111111111111111111111111",
        instrumentKind: 0,
        riskGroupId: 0,
        resolutionKind: 0,
        marketStatus: 1,
        markPriceQ64: (185_000_000n * ONE_Q64).toString(),
        indexPriceQ64: (185_000_000n * ONE_Q64).toString(),
        emaPrice300sQ64: (185_000_000n * ONE_Q64).toString(),
        ammScoreZQ64: "0",
        ammYesReserveQ64: "0",
        ammNoReserveQ64: "0",
        ammLiquidityLQ64: "0",
        dEffMicroUsdc: "100000000000",
        openInterestLots: "0",
        expiryTsS: 0,
        dcrState: 0,
        dcrProposedOutcomeBps: 0,
        dcrChallengeDeadlineTsS: 0,
        vaultConservationOk: true,
        tickSizeMicroUsdc: 10_000,
      },
      {
        marketId: 40,
        symbol: "FUND-SOL",
        title: "SOL Funding Perp",
        marketPubkey: "11111111111111111111111111111111",
        slabPubkey: "11111111111111111111111111111111",
        vaultPubkey: "11111111111111111111111111111111",
        instrumentKind: 0,
        riskGroupId: 0,
        resolutionKind: 0,
        marketStatus: 1,
        markPriceQ64: (100_000_000n * ONE_Q64).toString(),
        indexPriceQ64: "0",
        emaPrice300sQ64: (100_000_000n * ONE_Q64).toString(),
        ammScoreZQ64: "0",
        ammYesReserveQ64: "0",
        ammNoReserveQ64: "0",
        ammLiquidityLQ64: "0",
        dEffMicroUsdc: "100000000000",
        openInterestLots: "0",
        expiryTsS: 0,
        dcrState: 0,
        dcrProposedOutcomeBps: 0,
        dcrChallengeDeadlineTsS: 0,
        vaultConservationOk: true,
        tickSizeMicroUsdc: 10_000,
        equation: {
          eqOp: 5,
          opName: "FUNDING_RATE_EMA",
          formula: "PAR + EMA(SOL-PERP)",
          feedAId: 6,
          feedBId: 100,
          linkedEventMktId: 1,
          scaleExp: 0,
        },
        fundingRate: {
          parUsd: 100,
          unit100PctMicroUsdc: "100000000",
          sourceMarketId: 1,
          dGateMicroUsdc: "100000000000",
          emaQ64: "0",
          emaAprBps: 0,
          impliedAprBps: 0,
          lastTsS: 0,
          initialized: true,
          sampleCount: 1,
        },
      },
      {
        marketId: 0x8001,
        symbol: "MICRO-8001",
        title: "Isolated Micro-Slab",
        marketPubkey: "11111111111111111111111111111111",
        slabPubkey: "11111111111111111111111111111111",
        vaultPubkey: "11111111111111111111111111111111",
        instrumentKind: 0,
        riskGroupId: 2,
        resolutionKind: 0,
        marketStatus: 1,
        markPriceQ64: (10_000_000n * ONE_Q64).toString(),
        indexPriceQ64: (10_000_000n * ONE_Q64).toString(),
        emaPrice300sQ64: (10_000_000n * ONE_Q64).toString(),
        ammScoreZQ64: "0",
        ammYesReserveQ64: "0",
        ammNoReserveQ64: "0",
        ammLiquidityLQ64: "0",
        dEffMicroUsdc: "0",
        openInterestLots: "0",
        expiryTsS: 0,
        dcrState: 0,
        dcrProposedOutcomeBps: 0,
        dcrChallengeDeadlineTsS: 0,
        vaultConservationOk: true,
        tickSizeMicroUsdc: 10_000,
        microSlab: {
          isolated: true,
          graduated: false,
          windDown: false,
          bondMicroUsdc: "500000000",
          creatorFeeAccruedMicro: "0",
          cumRealFeesMicro: "0",
          isoPoolMicro: "0",
          uncoveredLossMicro: "0",
          gradCkptCount: 0,
          gradMinCkpts: 73,
          gradLastCkptTsS: 0,
          minDepthKusd: 65535,
          flags: 1,
          modeFlags: 1,
          creatorMarginKeyPrefix: "1",
          gradMinRealFeesMicro: "2500000000",
        },
      },
    ];

    const kp = Keypair.generate();
    const mmMarginPda = deriveMarginAccountPda(kp.publicKey, 0).address;
    const mockServer = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/markets") {
          return Response.json(mockMarkets);
        }
        if (url.pathname.startsWith("/api/margin/")) {
          return Response.json({
            marginPubkey: mmMarginPda.toBase58(),
            owner: kp.publicKey.toBase58(),
            slot: 100,
            usdcBalanceMicro: "250000000000",
            solLamports: "0",
            jitosolLamports: "0",
            lockedOrderUsdcMicro: "0",
            span: {
              marginPubkey: mmMarginPda.toBase58(),
              owner: kp.publicKey.toBase58(),
              slot: 100,
              weightedCollateralInitMicro: "250000000000",
              weightedCollateralMaintMicro: "250000000000",
              jitosolApyBps: 850,
              unrealizedPnlMicro: "0",
              totalInitReqMicro: "10000000000",
              totalMaintReqMicro: "8000000000",
              healthInitQ64: (25n * ONE_Q64).toString(),
              healthMaintQ64: (31n * ONE_Q64).toString(),
              groups: [],
            },
          });
        }
        if (url.pathname.startsWith("/api/markets/") && url.pathname.endsWith("/book")) {
          const m = url.pathname.match(/\/api\/markets\/(\d+)\/book/);
          if (m) quotedMarketIds.push(Number(m[1]));
          return Response.json({
            market: mockMarkets.find((x) => x.marketId === Number(m?.[1])) ?? mockMarkets[0],
            book: { bids: [], asks: [], baseGlobalTick: "0", activeOrderCount: 0 },
            restingOrders: [],
          });
        }
        if (url.pathname === "/api/tx") {
          return Response.json({ ok: true, slot: 1, signature: "g5-mm-sig" });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const bot = new MeridianMmBot({
        mode: "gateway",
        gatewayUrl: `http://127.0.0.1:${mockServer.port}`,
        enableWs: false,
        silent: true,
        keypair: kp,
      });
      const summary = await bot.tickOnce();
      // Pre-graduation isolated micro-slab #0x8001 MUST NOT be queried or quoted!
      expect(quotedMarketIds).not.toContain(0x8001);
      expect(quotedMarketIds).toContain(1);
      expect(quotedMarketIds).toContain(40);
      // Micro-slab #0x8001 MUST be absent from quoted telemetry
      expect(summary.marketTelemetry.some((m) => m.marketId === 0x8001)).toBe(false);
      await bot.stop();
    } finally {
      mockServer.stop(true);
    }
  });

  test("Chunked 0x41 batching (<= 16 ops): cancels ALL >16 stale orders before posting with zero leaks", () => {
    expect(chunkBatchUpdateOps({ cancels: [], posts: [], takes: [] })).toEqual([]);

    const cancels = Array.from({ length: 30 }, (_, idx) => ({
      orderSlotIdx: idx,
      orderId: BigInt(1000 + idx),
    }));
    const posts = Array.from({ length: 30 }, (_, idx) => ({
      side: (idx % 2) as 0 | 1,
      isNo: 0 as const,
      priceBps: 5000 + idx,
      qtyLots: 10n,
      clientId: BigInt(2000 + idx),
      flags: ORDER_FLAG_POST_ONLY,
      pegOrTtl: 0,
    }));
    const takes = [
      {
        side: 1 as const,
        isNo: 0 as const,
        limitPriceBps: 5050,
        maxLots: 5n,
        tif: 3,
      },
    ];

    const chunks = chunkBatchUpdateOps({ cancels, posts, takes });
    expect(chunks.length).toBe(4); // 16 cancels | 14 cancels + 2 posts | 16 posts | 12 posts + 1 take

    // Every single chunk strictly respects <= 16 ops
    for (const c of chunks) {
      const total = c.cancels.length + c.posts.length + c.takes.length;
      expect(total).toBeGreaterThan(0);
      expect(total).toBeLessThanOrEqual(MAX_BATCH_OPS);
    }

    // Zero leaked cancels, posts, or takes
    const flatCancels = chunks.flatMap((c) => c.cancels);
    const flatPosts = chunks.flatMap((c) => c.posts);
    const flatTakes = chunks.flatMap((c) => c.takes);
    expect(flatCancels.length).toBe(30);
    expect(flatPosts.length).toBe(30);
    expect(flatTakes.length).toBe(1);
    expect(flatCancels.map((c) => c.orderSlotIdx)).toEqual(cancels.map((c) => c.orderSlotIdx));

    // Strict phase ordering: no chunk has posts while earlier chunks still have remaining cancels
    let sawPost = false;
    let sawTake = false;
    for (const c of chunks) {
      if (sawPost) expect(c.cancels.length).toBe(0);
      if (sawTake) {
        expect(c.cancels.length).toBe(0);
        expect(c.posts.length).toBe(0);
      }
      if (c.posts.length > 0) sawPost = true;
      if (c.takes.length > 0) sawTake = true;
    }
  });

  test("MM_ENABLE_RPI=1 env enables ORDER_FLAG_RPI inside-spread quotes on both perp & binary", async () => {
    const prev = process.env.MM_ENABLE_RPI;
    process.env.MM_ENABLE_RPI = "1";
    try {
      const bot = new MeridianMmBot({ mode: "standalone", silent: true });
      expect(bot.getStatus().enableRpiQuotes).toBe(true);
      const summary = await bot.tickOnce();
      expect(summary.txFailed).toBe(0);
      // 14-level perp (28 + 2 RPI = 30 posts) and 12-level binary (24 + 2 RPI = 26 posts)
      const solTel = summary.marketTelemetry.find((m) => m.marketId === 1)!;
      const binTel = summary.marketTelemetry.find((m) => m.marketId === 3)!;
      expect(solTel.bidLevels).toBe(14);
      expect(solTel.askLevels).toBe(14);
      expect(solTel.postsSent).toBe(30);
      expect(binTel.bidLevels).toBe(12);
      expect(binTel.askLevels).toBe(12);
      expect(binTel.postsSent).toBe(26);
      await bot.stop();
    } finally {
      if (prev === undefined) {
        delete process.env.MM_ENABLE_RPI;
      } else {
        process.env.MM_ENABLE_RPI = prev;
      }
    }
  });

  test("Multi-subaccount routing (MAX_PERP_SLOTS = 4) + graceful skip when subaccount 1 is unfunded", async () => {
    const mkts = [
      { marketId: 1, instrumentKind: INSTRUMENT_LINEAR_PERP, marketStatus: MARKET_STATUS_ACTIVE },
      { marketId: 2, instrumentKind: INSTRUMENT_LINEAR_PERP, marketStatus: MARKET_STATUS_ACTIVE },
      { marketId: 3, instrumentKind: INSTRUMENT_BINARY_OUTCOME, marketStatus: MARKET_STATUS_ACTIVE },
      { marketId: 8, instrumentKind: INSTRUMENT_LINEAR_PERP, marketStatus: MARKET_STATUS_ACTIVE },
      { marketId: 9, instrumentKind: INSTRUMENT_LINEAR_PERP, marketStatus: MARKET_STATUS_ACTIVE },
      { marketId: 10, instrumentKind: INSTRUMENT_LINEAR_PERP, marketStatus: MARKET_STATUS_ACTIVE },
      { marketId: 12, instrumentKind: INSTRUMENT_LINEAR_PERP, marketStatus: MARKET_STATUS_ACTIVE },
      {
        marketId: 0x8001,
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        marketStatus: MARKET_STATUS_ACTIVE,
        microSlab: { isolated: true, graduated: false },
      },
    ];
    const map = assignMarketSubaccounts(mkts);
    expect(map.get(1)).toBe(0);
    expect(map.get(2)).toBe(0);
    expect(map.get(8)).toBe(0);
    expect(map.get(9)).toBe(0);
    expect(map.get(10)).toBe(1);
    expect(map.get(12)).toBe(1);
    expect(map.get(3)).toBe(0);
    expect(map.get(0x8001)).toBe(0x8001);

    // Verify graceful skip when subaccount 1 fails to fund (e.g., 0x42 deposit rejected)
    const kp = Keypair.generate();
    const sub0Pda = deriveMarginAccountPda(kp.publicKey, 0).address.toBase58();
    const quotedIds: number[] = [];
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/markets") {
          return Response.json(
            [1, 2, 8, 9, 10].map((id) => ({
              marketId: id,
              pubkey: deriveMarketStatePda(id).address.toBase58(),
              slabPubkey: deriveOrderbookSlabPda(id).address.toBase58(),
              usdcVaultPubkey: Keypair.generate().publicKey.toBase58(),
              symbol: `PERP-${id}`,
              title: `PERP-${id}`,
              instrumentKind: INSTRUMENT_LINEAR_PERP,
              riskGroupId: 0,
              marketStatus: MARKET_STATUS_ACTIVE,
              resolutionKind: 0,
              markPriceQ64: (185_000_000n << 64n).toString(),
              indexPriceQ64: (185_000_000n << 64n).toString(),
              parametricStrikeQ64: "0",
              expiryTsS: 0,
              ammScoreZQ64: "0",
              ammLEffQ64: "0",
              ammL0Q64: "0",
              ammDynamicFeeBps: 0,
              dEffMicroUsdc: "100000000",
              openInterestLots: "0",
              vaultConservationOk: true,
              totalVaultUsdcMicro: "0",
              tickSizeMicroUsdc: 10_000,
            }))
          );
        }
        if (url.pathname === `/api/margin/${sub0Pda}`) {
          return Response.json({
            marginPubkey: sub0Pda,
            owner: kp.publicKey.toBase58(),
            slot: 1,
            usdcBalanceMicro: "500000000000",
            solLamports: "0",
            jitosolLamports: "0",
            lockedOrderUsdcMicro: "0",
            span: {
              marginPubkey: sub0Pda,
              owner: kp.publicKey.toBase58(),
              slot: 1,
              weightedCollateralInitMicro: "500000000000",
              weightedCollateralMaintMicro: "500000000000",
              jitosolApyBps: 0,
              unrealizedPnlMicro: "0",
              totalInitReqMicro: "1000000000",
              totalMaintReqMicro: "800000000",
              healthInitQ64: (50n * ONE_Q64).toString(),
              healthMaintQ64: (60n * ONE_Q64).toString(),
              groups: [],
            },
          });
        }
        if (url.pathname.startsWith("/api/margin/")) {
          return new Response("not found", { status: 404 });
        }
        if (url.pathname === "/api/faucet") {
          return new Response("faucet disabled", { status: 403 });
        }
        const m = url.pathname.match(/^\/api\/markets\/(\d+)\/book$/);
        if (m) {
          const id = Number(m[1]);
          quotedIds.push(id);
          return Response.json({
            market: { marketId: id, instrumentKind: 0 },
            book: { bids: [], asks: [], topBidMakerMargins: [], topAskMakerMargins: [] },
            restingOrders: [],
            rawSlabBase64: buildTestSlabHeaderBase64(id, INSTRUMENT_LINEAR_PERP, 13_504n),
          });
        }
        if (url.pathname === "/api/tx") {
          return Response.json({ ok: true, slot: 2, signature: "sub-skip-ok" });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const bot = new MeridianMmBot({
        mode: "gateway",
        gatewayUrl: `http://127.0.0.1:${srv.port}`,
        keypair: kp,
        enableWs: false,
        silent: true,
      });
      const summary = await bot.tickOnce();
      expect(summary.txFailed).toBe(0);
      expect(quotedIds).toEqual([1, 2, 8, 9]);
      expect(quotedIds).not.toContain(10); // Subaccount 1 unfunded -> skipped gracefully with 0 failures!
      await bot.stop();
    } finally {
      srv.stop(true);
    }
  });

  test("Live Rust FFI E2E: >= 5 perp/equation/funding markets + 5 binaries quoted across subaccounts 0 & 1 at 14/12 levels with RPI & 0 drift", async () => {
    const { startIndexerServer } = await import("../../indexer-api/src/server.js");
    const {
      EQ_OP_FUNDING_RATE_EMA,
      EQ_OP_PROB_WEIGHTED,
      EQ_OP_RATIO,
      MeridianClient,
      RESOLUTION_NON_PARAMETRIC_DCR,
      RESOLUTION_PERPETUAL,
    } = await import("@meridian/sdk");

    const indexer = startIndexerServer({ port: 0 });
    const gatewayUrl = `http://127.0.0.1:${indexer.server.port}`;

    try {
      const client = new MeridianClient({ mode: "gateway", gatewayUrl });
      const adminKp = Keypair.fromSecretKey(indexer.genesis.adminKeypair.secretKey);
      const adminUsdcToken = new (await import("@solana/web3.js")).PublicKey(
        indexer.genesis.adminUsdcAccount.toBytes()
      );
      const insuranceVault = new (await import("@solana/web3.js")).PublicKey(
        indexer.genesis.insuranceVault.toBytes()
      );
      const nowS = BigInt(Math.floor(Date.now() / 1000));

      // Create 3-outcome Simplex binaries (#5, #6, #7) + 3 extra perps (#8 SOL-FUND-SWAP, #9 SOL/ETH, #10 SOL*P(FOMC))
      // on top of genesis (#1 SOL-PERP, #2 BTC-PERP, #3 SOL-200, #4 FOMC) => 5 perps (> MAX_PERP_SLOTS = 4) + 5 binaries!
      for (const [mId, idx, prob] of [
        [5, 0, 3_600],
        [6, 1, 4_000],
        [7, 2, 3_400],
      ] as const) {
        const sRes = await client.initMarketAndSlab(
          {
            admin: adminKp.publicKey,
            marketId: mId,
            instrumentKind: INSTRUMENT_BINARY_OUTCOME,
            riskGroupId: 255,
            resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparisonOp: 0,
            pythLazerFeedId: 0,
            baseTakerFeeBps: 5,
            baseMakerRebateBps: -1,
            ammFBaseBps: 10,
            initMarkProbOrPriceBps: prob,
            lotSizeMicroUsdc: 1_000_000n,
            expiryTsS: nowS + 30n * 86_400n,
            parametricStrikeMicroUsdc: 0n,
            ammInitialLLots: 5_000n,
            initDEffMicroUsdc: 50_000_000_000n,
            resolutionSpecHash: new Uint8Array(32).fill(mId),
            simplex: {
              simplexGroupId: 1,
              simplexNOutcomes: 3,
              simplexOutcomeIdx: idx,
              simplexAnchorMarketId: 5,
            },
            adminUsdcToken,
            insuranceVault,
          },
          { signers: [adminKp], aceOrdered: false }
        );
        expect(sRes.ok).toBe(true);
      }

      const eq8 = await client.initMarketAndSlab(
        {
          admin: adminKp.publicKey,
          marketId: 8,
          instrumentKind: INSTRUMENT_LINEAR_PERP,
          riskGroupId: 0,
          resolutionKind: RESOLUTION_PERPETUAL,
          comparisonOp: 0,
          tickSizeMicroUsdc: 10_000,
          pythLazerFeedId: 6,
          baseTakerFeeBps: 5,
          baseMakerRebateBps: -1,
          ammFBaseBps: 0,
          initMarkProbOrPriceBps: 100,
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: 0n,
          parametricStrikeMicroUsdc: 0n,
          ammInitialLLots: 0n,
          initDEffMicroUsdc: 100_000_000_000n,
          resolutionSpecHash: new Uint8Array(32).fill(0x08),
          equation: {
            feedBId: 0,
            eqOp: EQ_OP_FUNDING_RATE_EMA,
            linkedEventMktId: 1,
            scaleExp: 0,
          },
          sourceMarketId: 1,
        },
        { signers: [adminKp], aceOrdered: false }
      );
      expect(eq8.ok).toBe(true);

      const eq9 = await client.initMarketAndSlab(
        {
          admin: adminKp.publicKey,
          marketId: 9,
          instrumentKind: INSTRUMENT_LINEAR_PERP,
          riskGroupId: 0,
          resolutionKind: RESOLUTION_PERPETUAL,
          comparisonOp: 0,
          tickSizeMicroUsdc: 10_000,
          pythLazerFeedId: 6,
          baseTakerFeeBps: 4,
          baseMakerRebateBps: -1,
          ammFBaseBps: 0,
          initMarkProbOrPriceBps: 60,
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: 0n,
          parametricStrikeMicroUsdc: 0n,
          ammInitialLLots: 0n,
          initDEffMicroUsdc: 200_000_000_000n,
          resolutionSpecHash: new Uint8Array(32).fill(0x09),
          equation: {
            feedBId: 2,
            eqOp: EQ_OP_RATIO,
            linkedEventMktId: 0,
            scaleExp: 3,
          },
        },
        { signers: [adminKp], aceOrdered: false }
      );
      expect(eq9.ok).toBe(true);

      const eq10 = await client.initMarketAndSlab(
        {
          admin: adminKp.publicKey,
          marketId: 10,
          instrumentKind: INSTRUMENT_LINEAR_PERP,
          riskGroupId: 0,
          resolutionKind: RESOLUTION_PERPETUAL,
          comparisonOp: 0,
          tickSizeMicroUsdc: 10_000,
          pythLazerFeedId: 6,
          baseTakerFeeBps: 4,
          baseMakerRebateBps: -1,
          ammFBaseBps: 0,
          initMarkProbOrPriceBps: 120,
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: 0n,
          parametricStrikeMicroUsdc: 0n,
          ammInitialLLots: 0n,
          initDEffMicroUsdc: 200_000_000_000n,
          resolutionSpecHash: new Uint8Array(32).fill(0x0a),
          equation: {
            feedBId: 0,
            eqOp: EQ_OP_PROB_WEIGHTED,
            linkedEventMktId: 4,
            scaleExp: 0,
          },
          linkedEventMarketId: 4,
        },
        { signers: [adminKp], aceOrdered: false }
      );
      expect(eq10.ok).toBe(true);

      const bot = new MeridianMmBot({
        mode: "gateway",
        gatewayUrl,
        enableWs: false,
        enableRpiQuotes: true,
        requoteMaxAgeMs: 0,
        silent: true,
      });

      // Tick 1: self-bootstraps subaccount 1 via 0x42 and quotes ALL 10 active markets!
      const s1 = await bot.tickOnce();
      expect(s1.txFailed).toBe(0);
      expect(s1.conservationOk).toBe(true);
      expect(s1.marketTelemetry.length).toBeGreaterThanOrEqual(10);

      // Tick 2: forces full cancel+repost across ALL 10 markets (>16 orders/market) -> 0 failures, 0 stale leaks!
      const s2 = await bot.tickOnce();
      expect(s2.txFailed).toBe(0);
      expect(s2.conservationOk).toBe(true);

      // Check market #10 (5th perp, routed to subaccount 1!) has 14 deep levels + RPI resting cleanly
      const m10Book = (await fetch(`${gatewayUrl}/api/markets/10/book`).then((r) => r.json())) as {
        book: {
          rpiOrderCount?: number;
          bids: Array<{ priceTick: number }>;
          asks: Array<{ priceTick: number }>;
        };
        restingOrders: Array<{ isRpi?: boolean }>;
      };
      expect(m10Book.book.bids.length).toBeGreaterThanOrEqual(14);
      expect(m10Book.book.asks.length).toBeGreaterThanOrEqual(14);
      expect(m10Book.book.rpiOrderCount).toBeGreaterThan(0);
      expect(m10Book.restingOrders.length).toBe(30); // Exact 14 bids + 14 asks + 2 RPI (zero stale leak!)

      // Check Simplex binary market #5 has 12 deep levels + RPI
      const m5Book = (await fetch(`${gatewayUrl}/api/markets/5/book`).then((r) => r.json())) as {
        book: {
          rpiOrderCount?: number;
          bids: Array<{ priceTick: number }>;
          asks: Array<{ priceTick: number }>;
        };
        restingOrders: Array<{ isRpi?: boolean }>;
      };
      expect(m5Book.book.bids.length).toBeGreaterThanOrEqual(12);
      expect(m5Book.book.asks.length).toBeGreaterThanOrEqual(12);
      expect(m5Book.book.rpiOrderCount).toBeGreaterThan(0);
      expect(m5Book.restingOrders.length).toBe(26); // Exact 12 bids + 12 asks + 2 RPI

      const health = (await fetch(`${gatewayUrl}/api/health`).then((r) => r.json())) as {
        vaultConservationOk: boolean;
        conservationDriftMicro: string;
      };
      expect(health.vaultConservationOk).toBe(true);
      expect(health.conservationDriftMicro).toBe("0");

      await bot.stop();
    } finally {
      indexer.stop();
    }
  });

  test("Extreme-tail binary PostOnly guard never emits bids >= extAsk or asks <= extBid after min/maxProbBps clamping", () => {
    const lowTail = computeBinaryQuotes({
      ammScoreZQ64: -3n * ONE_Q64,
      parametricStrikeQ64: 0n,
      tauRemSec: 3_600,
      ammDynamicFeeBps: 15,
      netYesLots: 0n,
      externalBestBidBps: 50,
      externalBestAskBps: 90,
      nextClientOrderId: 1n,
      enableRpiQuotes: true,
    }).plan;
    expect(lowTail.posts.filter((p) => p.isNo === 0 && p.priceBps >= 90).length).toBe(0);
    expect(lowTail.posts.filter((p) => p.isNo === 1).length).toBeGreaterThan(0);

    const highTail = computeBinaryQuotes({
      ammScoreZQ64: 3n * ONE_Q64,
      parametricStrikeQ64: 0n,
      tauRemSec: 3_600,
      ammDynamicFeeBps: 15,
      netYesLots: 0n,
      externalBestBidBps: 9_910,
      externalBestAskBps: 9_960,
      nextClientOrderId: 1n,
      enableRpiQuotes: true,
    }).plan;
    expect(highTail.posts.filter((p) => p.isNo === 1 && 10_000 - p.priceBps <= 9_910).length).toBe(0);
    expect(highTail.posts.filter((p) => p.isNo === 0).length).toBeGreaterThan(0);
  });

  test("Rich Demo 11-market E2E: exact sub0/sub1 parity (0 orphaned genesis orders) & 0x46 AtomicPairFlow stays healthy after Simplex trade", async () => {
    const { startIndexerServer } = await import("../../indexer-api/src/server.js");
    const { ASSET_USDC, MeridianClient } = await import("@meridian/sdk");
    const { PublicKey } = await import("@solana/web3.js");

    const prevRich = process.env.MERIDIAN_RICH_DEMO;
    const prevOffline = process.env.MERIDIAN_OFFLINE;
    process.env.MERIDIAN_RICH_DEMO = "1";
    process.env.MERIDIAN_OFFLINE = "1";
    const indexer = startIndexerServer({ port: 0 });
    const gatewayUrl = `http://127.0.0.1:${indexer.server.port}`;

    try {
      const client = new MeridianClient({ mode: "gateway", gatewayUrl });
      const demoKp = Keypair.fromSecretKey(indexer.genesis.demoTraderKeypair.secretKey);
      const bot = new MeridianMmBot({
        mode: "gateway",
        gatewayUrl,
        enableWs: false,
        enableRpiQuotes: true,
        requoteMaxAgeMs: 0,
        silent: true,
      });

      const s1 = await bot.tickOnce();
      expect(s1.txFailed).toBe(0);
      expect(s1.conservationOk).toBe(true);

      const s2 = await bot.tickOnce();
      expect(s2.txFailed).toBe(0);
      expect(s2.conservationOk).toBe(true);

      // Verify exact zero-leak order counts across ALL 10 active non-micro markets (zero orphaned genesis orders!)
      for (const perpId of [1, 2, 8, 9, 10]) {
        const b = await client.getMarketBook(perpId);
        expect(b.book.bids.length).toBe(14);
        expect(b.book.asks.length).toBe(14);
        expect(b.book.rpiOrderCount).toBe(2);
        expect((b.restingOrders ?? []).length).toBe(30);
      }
      for (const binId of [3, 4, 5, 6, 7]) {
        const b = await client.getMarketBook(binId);
        expect(b.book.rpiOrderCount).toBe(2);
        expect((b.restingOrders ?? []).length).toBe(26);
      }
      // Isolated micro-slab #0x8001 is actively quoted via its dedicated isolated subaccount 0x8001 (never sub0!)
      const microBook = await client.getMarketBook(0x8001);
      expect(microBook.book.bids.length).toBe(12);
      expect(microBook.book.asks.length).toBe(12);
      expect(microBook.book.rpiOrderCount ?? 0).toBe(0);
      expect((microBook.restingOrders ?? []).length).toBe(24);
      expect(
        (microBook.restingOrders ?? []).every(
          (o) => o.makerMarginPubkey !== indexer.genesis.mmMarginPubkey.toBase58()
        )
      ).toBe(true);
      expect(
        (microBook.restingOrders ?? []).every(
          (o) => o.makerMarginPubkey === indexer.genesis.mmMicroMarginPubkey?.toBase58()
        )
      ).toBe(true);

      // Retail sweeps 500 lots on Simplex #5 (hitting sub1, NOT sub0!) -> must NOT pollute sub0's MAX_PAIR_EXTRA_MARKETS budget!
      const retailKp = Keypair.generate();
      await client.requestFaucet({
        owner: retailKp.publicKey.toBase58(),
        usdcAmountMicro: "10000000000",
      });
      await client.depositOrWithdrawMargin(
        {
          owner: retailKp.publicKey,
          subaccountId: 0,
          isDeposit: true,
          assetId: ASSET_USDC,
          amount: 5_000_000_000n,
        },
        { signers: [retailKp] }
      );
      const sweep5 = await client.executeHybridTrade(
        {
          taker: retailKp.publicKey,
          marketId: 5,
          trade: { side: 1, isNo: 0, limitPriceBps: 8_000, maxLots: 500n, tif: 1 },
        },
        { signers: [retailKp] }
      );
      expect(sweep5.ok).toBe(true);

      // Flagship 0x46 AtomicPairFlow on (#1 SOL-PERP, #3 SOL-200) MUST still succeed with extraMarkets <= 4!
      const b1 = await client.getMarketBook(1);
      const b3 = await client.getMarketBook(3);
      const makers = Array.from(
        new Set([b1.book.topAskMakerMargins[0], b3.book.topAskMakerMargins[0]].filter(Boolean))
      ).map((pk) => new PublicKey(pk!));
      const resolvedExtra = await client.resolveActiveExtraMarkets([
        client.marginPda(demoKp.publicKey, 0),
        ...makers,
      ]);
      const extraMarkets = resolvedExtra.filter(
        (pk) => !pk.equals(client.marketPda(1)) && !pk.equals(client.marketPda(3))
      );
      expect(extraMarkets.length).toBeLessThanOrEqual(4);
      const askTick1 = b1.book.asks[0]?.priceBps ?? 5_500;
      const res46 = await client.atomicPairFlow(
        {
          takerOrDelegate: demoKp.publicKey,
          marketIdA: 1,
          marketIdB: 3,
          args: {
            mode: 0,
            flags: 0,
            sideA: 1,
            isNoA: 0,
            limitPriceABps: Math.min(9_900, askTick1 + 200),
            sideB: 1,
            isNoB: 1,
            limitPriceBBps: 7_500,
            ratioA: 1,
            ratioB: 10,
            minBundles: 1n,
            maxBundles: 1n,
          },
          makerMargins: makers,
          extraMarkets,
        },
        { signers: [demoKp] }
      );
      expect(res46.ok).toBe(true);

      const health = (await fetch(`${gatewayUrl}/api/health`).then((r) => r.json())) as {
        vaultConservationOk: boolean;
        conservationDriftMicro: string;
      };
      expect(health.vaultConservationOk).toBe(true);
      expect(health.conservationDriftMicro).toBe("0");

      await bot.stop();
    } finally {
      indexer.stop();
      if (prevRich === undefined) {
        delete process.env.MERIDIAN_RICH_DEMO;
      } else {
        process.env.MERIDIAN_RICH_DEMO = prevRich;
      }
      if (prevOffline === undefined) {
        delete process.env.MERIDIAN_OFFLINE;
      } else {
        process.env.MERIDIAN_OFFLINE = prevOffline;
      }
    }
  }, 15_000);
});
