import { describe, expect, test } from "bun:test";
import { parseAndVerifyEd25519IxData } from "../src/crypto/ed25519";
import {
  computeResolutionSpecHash,
  DCR_ATTESTATION_DOMAIN,
  DCR_ATTESTATION_MSG_LEN,
  deserializeDcrAttestationMessage,
  evaluateDcrCircuitBreaker,
  serializeDcrAttestationMessage,
  sha256Bytes,
  type ResolutionSpecV1,
} from "../src/dcr/attestation";
import { DcrEnclaveRelay, TeeEnclaveSignerNode } from "../src/dcr/relay";

describe("122-Byte (0x7A) DcrAttestationMessage, 3-of-5 TEE Signing & CircuitBreaker", () => {
  const marketPk = new Uint8Array(32).fill(0x55);
  const spec: ResolutionSpecV1 = {
    version: 1,
    marketSlug: "FED-NEXT-CUT25",
    sourceUrl: "https://www.federalreserve.gov/newsevents/pressreleases.htm",
    jsonPathOrSelector: "$.fomc.target_range_change_bps",
    yesPredicate: "change_bps <= -25",
    cutoffTsS: 1_700_086_400,
  };
  const specHash = computeResolutionSpecHash(spec);
  const evidenceBody = JSON.stringify({
    status: 200,
    date: "2026-11-16T19:00:00Z",
    change_bps: -25,
  });

  test("serializes & deserializes exact 122-byte (0x7A) DcrAttestationMessage byte layout", () => {
    const evidenceHash = sha256Bytes(evidenceBody);
    const ts = 1_700_090_000n;
    const msg = serializeDcrAttestationMessage({
      marketPubkey: marketPk,
      resolutionSpecHash: specHash,
      evidenceHash,
      attestationTsS: ts,
      outcomeBps: 10_000,
    });

    expect(msg.length).toBe(122);
    expect(DCR_ATTESTATION_MSG_LEN).toBe(0x7a);

    // Exact byte offsets matching `crates/meridian-core/src/payloads.rs`:
    // +0x00..+0x10: "MERIDIAN_DCR_V1\0"
    for (let i = 0; i < 16; i++) {
      expect(msg[i]).toBe(DCR_ATTESTATION_DOMAIN.charCodeAt(i));
    }
    expect(Buffer.from(msg.slice(0x10, 0x30))).toEqual(Buffer.from(marketPk));
    expect(Buffer.from(msg.slice(0x30, 0x50))).toEqual(Buffer.from(specHash));
    expect(Buffer.from(msg.slice(0x50, 0x70))).toEqual(Buffer.from(evidenceHash));

    const view = new DataView(msg.buffer);
    expect(view.getBigInt64(0x70, true)).toBe(ts);
    expect(view.getUint16(0x78, true)).toBe(10_000);

    const decoded = deserializeDcrAttestationMessage(msg);
    expect(decoded.attestationTsS).toBe(ts);
    expect(decoded.outcomeBps).toBe(10_000);
    expect(Buffer.from(decoded.evidenceHash)).toEqual(Buffer.from(evidenceHash));
  });

  test("3-of-5 TEE Enclave signing passes cryptographic Ed25519 + 0xFFFF verification", () => {
    const relay = new DcrEnclaveRelay();
    const pkg = relay.buildFastTrackProposal({
      market: {
        marketId: 4,
        marketPubkeyStr: "FOMC_MARKET",
        marketPubkeyBytes: marketPk,
        resolutionKind: 2,
        dcrState: 0,
        marketStatus: 1,
        expiryTsS: 1_700_086_400n,
        lastLazerTsUs: 1_700_090_000_000_000n,
        resolutionSpecHash: specHash,
        vwapPrice300sBps: 8_800,
        openInterestLots: 10_000n,
        oiWindowStartLots: 10_000n,
        fastTrackUnlockTsS: 0n,
        proposedOutcomeBps: 0,
      },
      outcomeBps: 10_000,
      evidenceBody,
      spec,
    });

    expect(pkg.attestationMessage.length).toBe(122);
    expect(pkg.quorumCount).toBe(3);
    expect(pkg.signerBitmask).toBe(0b00111);
    expect(pkg.escalatedToUnanimous5Of5).toBe(false);
    expect(pkg.circuitBreaker.triggerFreeze).toBe(false);
    expect(pkg.submitFastTrackIxData.length).toBe(36);
    expect(pkg.submitFastTrackIxData[0]).toBe(0x21);

    const verified = parseAndVerifyEd25519IxData(pkg.ed25519IxData);
    expect(verified.length).toBe(3);
    for (const entry of verified) {
      expect(entry.valid).toBe(true);
      expect(entry.signatureInstructionIndex).toBe(0xffff);
      expect(entry.publicKeyInstructionIndex).toBe(0xffff);
      expect(entry.messageInstructionIndex).toBe(0xffff);
      expect(entry.messageDataSize).toBe(122);
    }
  });

  test("rejects duplicate TEE signer replay [0, 0, 1] and mismatched ResolutionSpecV1", () => {
    const relay = new DcrEnclaveRelay();
    const marketSnap = {
      marketId: 4,
      marketPubkeyStr: "FOMC_MARKET",
      marketPubkeyBytes: marketPk,
      resolutionKind: 2,
      dcrState: 0,
      marketStatus: 1,
      expiryTsS: 1_700_086_400n,
      lastLazerTsUs: 1_700_090_000_000_000n,
      resolutionSpecHash: specHash,
      vwapPrice300sBps: 8_800,
      openInterestLots: 10_000n,
      oiWindowStartLots: 10_000n,
      fastTrackUnlockTsS: 0n,
      proposedOutcomeBps: 0,
    };

    expect(() =>
      relay.buildFastTrackProposal({
        market: marketSnap,
        outcomeBps: 10_000,
        evidenceBody,
        spec,
        signerIndices: [0, 0, 1],
      }),
    ).toThrow(/Duplicate TEE enclave signer/);

    const tamperedSpec: ResolutionSpecV1 = { ...spec, yesPredicate: "change_bps <= -50" };
    expect(() =>
      relay.buildFastTrackProposal({
        market: marketSnap,
        outcomeBps: 10_000,
        evidenceBody,
        spec: tamperedSpec,
      }),
    ).toThrow(/ResolutionSpecV1 SHA-256 mismatch/);
  });

  test("smart 5-of-5 quorum escalation bypasses Cond_B on >7500bps surprise outcome; Cond_A/Cond_B still catch manipulation", () => {
    const relay = new DcrEnclaveRelay();
    // Market consensus was 90% YES (9000 bps), genuine surprise resolves NO (0 bps -> 9000 bps divergence > 7500).
    // Smart escalation gathers all 5-of-5 TEE signatures -> Cond_B is false -> FastTrack allowed!
    const pkg = relay.buildFastTrackProposal({
      market: {
        marketId: 4,
        marketPubkeyStr: "FOMC_MARKET",
        marketPubkeyBytes: marketPk,
        resolutionKind: 2,
        dcrState: 0,
        marketStatus: 1,
        expiryTsS: 1_700_086_400n,
        lastLazerTsUs: 1_700_090_000_000_000n,
        resolutionSpecHash: specHash,
        vwapPrice300sBps: 9_000,
        openInterestLots: 10_000n,
        oiWindowStartLots: 10_000n,
        fastTrackUnlockTsS: 0n,
        proposedOutcomeBps: 0,
      },
      outcomeBps: 0,
      evidenceBody,
      spec,
    });

    expect(pkg.quorumCount).toBe(5);
    expect(pkg.signerBitmask).toBe(0b11111);
    expect(pkg.escalatedToUnanimous5Of5).toBe(true);
    expect(pkg.circuitBreaker.condB).toBe(false);
    expect(pkg.circuitBreaker.triggerFreeze).toBe(false);

    // Split 3-of-5 on >7500 bps divergence MUST trigger Cond_B freeze.
    const splitEval = evaluateDcrCircuitBreaker({
      proposedOutcomeBps: 0,
      vwap300sBps: 9_000,
      currentOiLots: 10_000n,
      windowStartOiLots: 10_000n,
      teeQuorumCount: 3,
    });
    expect(splitEval.condB).toBe(true);
    expect(splitEval.triggerFreeze).toBe(true);

    // >6500 bps divergence + >25% OI spike in final 300s MUST trigger Cond_A even with 5-of-5.
    const whaleAttackEval = evaluateDcrCircuitBreaker({
      proposedOutcomeBps: 0,
      vwap300sBps: 7_200,
      currentOiLots: 15_000n,
      windowStartOiLots: 10_000n,
      teeQuorumCount: 5,
    });
    expect(whaleAttackEval.condA).toBe(true);
    expect(whaleAttackEval.triggerFreeze).toBe(true);
  });

  test("enclave node produces independent verifiable Ed25519 signature", () => {
    const node = new TeeEnclaveSignerNode(2);
    const sig = node.attestOutcome({
      marketPubkeyBytes: marketPk,
      expectedSpecHash: specHash,
      spec,
      evidenceBody,
      attestationTsS: 1_700_090_123n,
      outcomeBps: 5_000,
    });
    expect(sig.message.length).toBe(122);
    expect(sig.signature.length).toBe(64);
    expect(sig.publicKey.length).toBe(32);
  });

  test("Loop D2 auto-proposes 0x21 SubmitDcrFastTrack idempotently once DCR market reaches cutoff/expiry", async () => {
    const { startIndexerServer } = await import("../../indexer-api/src/server");
    const { KeeperMeshService, loadKeeperConfigFromEnv } = await import("../src/index");
    const indexer = startIndexerServer({ port: 0 });
    try {
      const gatewayUrl = `http://127.0.0.1:${indexer.server.port}`;
      const svc = new KeeperMeshService(
        loadKeeperConfigFromEnv({
          gatewayUrl,
          oracleMode: "gbm",
          enableAutoLiquidation: false,
          enableAutoParametricSettle: false,
          enableAutoDcrRelay: true,
          enableAutoSimplexArb: false,
        }),
      );
      await svc.ensureBootstrapped();

      // Advance on-chain GlobalConfig clock past Market #4 (`FOMC-CUT25`) expiry via signed 0x02 sync
      const m4Before = (await svc.transport.fetchMarketsWithRawState()).find(
        (m) => m.state.marketId === 4,
      )!;
      const postExpirySec = m4Before.state.expiryTsS + 120n;
      const postExpiryUs = postExpirySec * 1_000_000n;
      const { encodePythLazerPayload, encodeSyncPythLazerIx } = await import("../src/oracle/crank");
      const { buildEd25519SigVerifyData, buildSingleSysvarInstructions, signEd25519 } = await import(
        "../src/crypto/ed25519"
      );
      const lazerKp = svc.transport.getBootstrappedLazerKeypair()!;
      const lazerFeeds = [
        { feedId: 6, priceMicroUsdc: 185_000_000n, confBps: 8 },
        { feedId: 99, priceMicroUsdc: 640_000n, confBps: 5 },
      ];
      const lazerMessage = encodePythLazerPayload(postExpiryUs, lazerFeeds);
      const lazerSig = signEd25519(lazerMessage, lazerKp.secretKey32);
      const ed25519IxData = buildEd25519SigVerifyData([
        { publicKey: lazerKp.publicKeyBytes, signature: lazerSig, message: lazerMessage },
      ]);
      const syncRes = await svc.transport.submitLazerSync(
        {
          timestampUs: postExpiryUs,
          feeds: lazerFeeds,
          lazerMessage,
          signature: lazerSig,
          ed25519IxData,
          sysvarInstructionsData: buildSingleSysvarInstructions(ed25519IxData),
          syncIxData: encodeSyncPythLazerIx(2, 0),
        },
        [1, 4],
        true,
      );
      expect(syncRes.ok).toBe(true);

      // Tick 1: Loop D2 detects expired unresolved DCR Market #4 -> auto-submits 0x21!
      const tick1 = await svc.tickOnce({ forceOracle: false });
      expect(tick1.errors).toEqual([]);
      expect(tick1.dcrProposedIds).toEqual([4]);
      expect(svc.getStats().dcrProposalsSent).toBe(1);

      const m4After1 = (await svc.transport.fetchMarketsWithRawState()).find(
        (m) => m.state.marketId === 4,
      )!;
      expect(m4After1.state.dcrState).toBe(1); // DCR_STATE_FAST_TRACK_PENDING

      // Tick 2: idempotent — must NOT re-propose or throw while waiting for 900s challenge window
      const tick2 = await svc.tickOnce({ forceOracle: false });
      expect(tick2.errors).toEqual([]);
      expect(tick2.dcrProposedIds).toEqual([]);
      expect(svc.getStats().dcrProposalsSent).toBe(1);
    } finally {
      indexer.stop();
    }
  });
});
