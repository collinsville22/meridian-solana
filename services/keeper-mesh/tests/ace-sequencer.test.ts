import { describe, expect, test } from "bun:test";
import {
  AceBatchSequencer,
  AceTier,
  encodeBatchUpdateMarketIx,
  getAceTier,
} from "../src/sequencer/ace-batcher";

describe("ACE Priority Tier Batch Sequencer (Tier 0 -> Tier 4)", () => {
  test("maps all 18 Meridian opcodes to exact upper-nibble ACE priority tiers", () => {
    expect(getAceTier(0x00)).toBe(AceTier.OracleSync);
    expect(getAceTier(0x01)).toBe(AceTier.OracleSync);
    expect(getAceTier(0x02)).toBe(AceTier.OracleSync);
    expect(getAceTier(0x03)).toBe(AceTier.OracleSync);

    expect(getAceTier(0x10)).toBe(AceTier.MakerCancel);
    expect(getAceTier(0x11)).toBe(AceTier.MakerCancel);
    expect(getAceTier(0x12)).toBe(AceTier.MakerCancel);

    expect(getAceTier(0x20)).toBe(AceTier.LiquidationAndDcr);
    expect(getAceTier(0x21)).toBe(AceTier.LiquidationAndDcr);
    expect(getAceTier(0x22)).toBe(AceTier.LiquidationAndDcr);
    expect(getAceTier(0x23)).toBe(AceTier.LiquidationAndDcr);

    expect(getAceTier(0x30)).toBe(AceTier.MakerPost);
    expect(getAceTier(0x31)).toBe(AceTier.MakerPost);
    expect(getAceTier(0x32)).toBe(AceTier.MakerPost);

    expect(getAceTier(0x40)).toBe(AceTier.AggressiveTaker);
    expect(getAceTier(0x41)).toBe(AceTier.AggressiveTaker);
    expect(getAceTier(0x42)).toBe(AceTier.AggressiveTaker);
    expect(getAceTier(0x43)).toBe(AceTier.AggressiveTaker);
  });

  test("proves maker cancels (0x10..0x12) strictly preempt earlier-arriving HFT takers (0x40)", async () => {
    const sequencer = new AceBatchSequencer<string>();
    const acct = (pubkey: string) => [{ pubkey, isSigner: true, isWritable: true }];

    // Simulate adversarial arrival order: HFT aggressive taker arrives FIRST, maker cancel arrives LAST!
    sequencer.enqueue({
      id: "hft-taker-1",
      opcode: 0x40,
      marketId: 1,
      ixData: new Uint8Array([0x40, 1, 0]),
      accounts: acct("taker"),
    });
    sequencer.enqueue({
      id: "maker-post-1",
      opcode: 0x30,
      marketId: 1,
      ixData: new Uint8Array([0x30, 1, 0]),
      accounts: acct("maker"),
    });
    sequencer.enqueue({
      id: "span-liq-1",
      opcode: 0x20,
      marketId: 1,
      ixData: new Uint8Array([0x20, 0, 10]),
      accounts: acct("liq"),
    });
    sequencer.enqueue({
      id: "hft-taker-2",
      opcode: 0x40,
      marketId: 1,
      ixData: new Uint8Array([0x40, 0, 0]),
      accounts: acct("taker2"),
    });
    sequencer.enqueue({
      id: "maker-cancel-1",
      opcode: 0x10,
      marketId: 1,
      ixData: new Uint8Array([0x10, 0, 0]),
      accounts: acct("maker"),
    });
    sequencer.enqueue({
      id: "oracle-sync-1",
      opcode: 0x02,
      marketId: 1,
      ixData: new Uint8Array([0x02, 2, 0]),
      accounts: acct("keeper"),
    });
    sequencer.enqueue({
      id: "maker-cancel-up-to-2",
      opcode: 0x11,
      marketId: 1,
      ixData: new Uint8Array([0x11, 1, 0]),
      accounts: acct("maker"),
    });
    sequencer.enqueue({
      id: "dcr-propose-1",
      opcode: 0x21,
      marketId: 4,
      ixData: new Uint8Array([0x21, 0, 0]),
      accounts: acct("proposer"),
    });

    const executedIds: string[] = [];
    const receipt = await sequencer.flush(async (batch) => {
      for (const item of batch) {
        executedIds.push(item.id);
      }
    });

    expect(receipt.executedCount).toBe(8);
    expect(receipt.makerCancelsStrictlyBeforeTakers).toBe(true);
    expect(receipt.orderedTiers).toEqual([
      AceTier.OracleSync,
      AceTier.MakerCancel,
      AceTier.MakerCancel,
      AceTier.LiquidationAndDcr,
      AceTier.LiquidationAndDcr,
      AceTier.MakerPost,
      AceTier.AggressiveTaker,
      AceTier.AggressiveTaker,
    ]);
    // Intra-tier FIFO preserved: maker-cancel-1 before maker-cancel-up-to-2; hft-taker-1 before hft-taker-2.
    expect(executedIds).toEqual([
      "oracle-sync-1",
      "maker-cancel-1",
      "maker-cancel-up-to-2",
      "span-liq-1",
      "dcr-propose-1",
      "maker-post-1",
      "hft-taker-1",
      "hft-taker-2",
    ]);
    expect(sequencer.size()).toBe(0);
  });

  test("packs BatchUpdateMarket (0x41) with exact Cancel -> PostOnly -> Take wire sizes", () => {
    const ix = encodeBatchUpdateMarketIx(
      [{ orderSlotIdx: 7, orderId: 1001n }],
      [
        {
          side: 1,
          isNo: 0,
          priceBps: 4500,
          qtyLots: 50n,
          clientId: 2002n,
          flags: 0x00, // Should automatically set ORDER_FLAG_POST_ONLY (0x08)
          pegOrTtl: -2,
        },
      ],
      [
        {
          side: 1,
          isNo: 0,
          limitPriceBps: 5500,
          maxLots: 25n,
          tif: 1,
        },
      ],
    );

    // 1 (opcode) + 3 (header) + 10 (1 cancel) + 22 (1 post) + 13 (1 take) = 49 bytes exact.
    expect(ix.length).toBe(49);
    const v = new DataView(ix.buffer);
    expect(ix[0]).toBe(0x41);
    expect(ix[1]).toBe(1);
    expect(ix[2]).toBe(1);
    expect(ix[3]).toBe(1);
    expect(v.getUint16(4, true)).toBe(7);
    expect(v.getBigUint64(6, true)).toBe(1001n);
    expect(v.getUint16(16, true)).toBe(4500);
    expect(v.getBigUint64(18, true)).toBe(50n);
    expect(v.getUint8(34) & 0x08).toBe(0x08);
    expect(v.getInt8(35)).toBe(-2);
    expect(v.getUint16(38, true)).toBe(5500);
    expect(v.getBigUint64(40, true)).toBe(25n);
    expect(ix[48]).toBe(1);
  });
});
