import { describe, expect, test } from "bun:test";
import { startIndexerServer } from "../src/server";
import {
  VERDICT_DEFAULT_PANEL_MODELS,
  VERDICT_PROMPT_TEMPLATE_HASH_HEX,
  buildVerdictEvidenceBundle,
  buildVerdictRequestPayload,
  verdictSha256Hex,
} from "../../../packages/sdk/src/verdict";
import {
  computeCommunityMetadataHashHex,
  type CommunityMarketMetadataV1,
} from "../src/metadata_store";
import {
  deriveGlobalConfigPda,
  deriveLpPositionPda,
  deriveMarginPda,
  deriveMarketPda,
  deriveMarketVaultPda,
  deriveSlabPda,
  MERIDIAN_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
} from "../src/pda";
import { PublicKey } from "../src/solana_lite";
import {
  INSTRUMENT_BINARY_OUTCOME,
  LP_POSITION_SIZE,
  MARKET_STATE_SIZE,
  MICRO_MIN_BOND_MICRO_USDC,
  ORDERBOOK_SLAB_SIZE,
  RESOLUTION_NON_PARAMETRIC_DCR,
} from "../src/decoders";

process.env.MERIDIAN_OFFLINE = "1";

function encodeInitCategoricalSimplexDcrIx(params: {
  marketId: number;
  anchorMarketId: number;
  nOutcomes: number;
  outcomeIdx: number;
  expiryTsS: number;
  initProbBps: number;
  ammInitialLLots: bigint;
  resolutionSpecHash: Uint8Array;
  bondMicroUsdc: bigint;
  creatorSubaccountId: number;
  mktBump: number;
  vaultBump: number;
  slabBump: number;
}): Uint8Array {
  const buf = new Uint8Array(1 + 96 + 6 + 16); // 119B exact V6.2/V7.6 Simplex + MicroSlab payload!
  const dv = new DataView(buf.buffer);
  buf[0] = 0x01; // InitMarketAndSlab
  const off = 1;
  dv.setUint16(off + 0, params.marketId, true);
  buf[off + 2] = INSTRUMENT_BINARY_OUTCOME;
  buf[off + 3] = 255; // isolated macro group
  buf[off + 4] = RESOLUTION_NON_PARAMETRIC_DCR;
  buf[off + 5] = 0; // COMPARE_GREATER_OR_EQUAL
  buf[off + 6] = params.mktBump;
  buf[off + 7] = params.vaultBump;
  buf[off + 8] = params.slabBump;
  dv.setUint32(off + 12, 0, true); // pyth_lazer_feed_id = 0
  dv.setUint16(off + 16, 10, true); // base_taker_fee_bps
  dv.setInt16(off + 18, -2, true); // base_maker_rebate_bps
  dv.setUint16(off + 20, 30, true); // amm_f_base_bps
  dv.setUint16(off + 22, params.initProbBps, true);
  dv.setBigUint64(off + 24, 1_000_000n, true); // lot_size_micro_usdc
  dv.setBigInt64(off + 32, BigInt(params.expiryTsS), true);
  dv.setBigUint64(off + 40, 0n, true); // parametric_strike_micro_usdc = 0
  dv.setBigUint64(off + 48, params.ammInitialLLots, true);
  dv.setBigUint64(off + 56, 0n, true); // init_d_eff_micro_usdc = 0
  buf.set(params.resolutionSpecHash.subarray(0, 32), off + 64);

  // SimplexMarketInitExt (6B at off + 96)
  dv.setUint16(off + 96, params.anchorMarketId, true);
  buf[off + 98] = params.nOutcomes;
  buf[off + 99] = params.outcomeIdx;
  dv.setUint16(off + 100, params.anchorMarketId, true);

  // MicroSlabInitExt (16B at off + 102)
  dv.setBigUint64(off + 102, params.bondMicroUsdc, true);
  dv.setUint16(off + 110, params.creatorSubaccountId, true);
  return buf;
}

describe("V7.6 Indexer API: Verdict Lint/Verify Endpoints & Real Rust FFI Categorical Simplex DCR", () => {
  test("POST /api/verdict/lint and /api/verdict/verify-bundle enforce Verdict rules, TOO_EARLY, and hardware attestations", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: false, metadataStorePath: null });
    try {
      const base = `http://127.0.0.1:${rt.server.port}`;

      // 1. Lint vague spec -> fails with high flags
      const badLintRes = await fetch(`${base}/api/verdict/lint`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          question: "Will team win soon?",
          rules: "Significant win per community vote",
          sources: [],
          candidates: ["Real Madrid", "real madrid"],
        }),
      });
      expect(badLintRes.status).toBe(200);
      const badLint = (await badLintRes.json()) as {
        ok: boolean;
        report: { passed: boolean; highCount: number };
        promptTemplateHashHex: string;
      };
      expect(badLint.ok).toBe(true);
      expect(badLint.report.passed).toBe(false);
      expect(badLint.report.highCount).toBeGreaterThanOrEqual(4);
      expect(badLint.promptTemplateHashHex).toBe(VERDICT_PROMPT_TEMPLATE_HASH_HEX);

      // 2. Lint clean multi-source Champions League spec -> passes with 0 flags
      const rules =
        "Resolves YES for the single club officially crowned winner of the 2026 UEFA Champions League Final according to UEFA.com and ESPN by 2026-06-05T23:59:00Z UTC. All other clubs resolve NO.";
      const goodLintRes = await fetch(`${base}/api/verdict/lint`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          question: "Who will win the 2026 UEFA Champions League Final?",
          rules,
          sources: [
            "https://www.uefa.com/uefachampionsleague/",
            "https://www.espn.com/soccer/league/_/name/uefa.champions",
          ],
          cutoffUtcIso: "2026-06-05T23:59:00Z",
          candidates: ["Real Madrid", "Arsenal", "PSG", "Other / Field"],
        }),
      });
      const goodLint = (await goodLintRes.json()) as {
        ok: boolean;
        report: { passed: boolean; score: number };
        rulesHashHex: string;
      };
      expect(goodLint.ok).toBe(true);
      expect(goodLint.report.passed).toBe(true);
      expect(goodLint.report.score).toBe(100);
      expect(goodLint.rulesHashHex).toBe(verdictSha256Hex(rules));

      // 3. Verify Verdict bundle with 3 TDX+NRAS attested models -> YES consensus
      const evidence = {
        question: "Will Real Madrid win the 2026 UEFA Champions League Final?",
        rules,
        marketEndUtcIso: "2026-06-05T23:59:00Z",
        candidates: ["Real Madrid", "Arsenal", "PSG", "Other / Field"],
        sourceSnapshots: [
          {
            url: "https://www.uefa.com/uefachampionsleague/final",
            fetchedAtIso: "2026-06-01T22:15:00Z",
            sha256Hex: verdictSha256Hex("UEFA Official: Real Madrid won 2-1"),
            text: "UEFA Official: Real Madrid won 2-1",
          },
          {
            url: "https://www.espn.com/soccer/report/final",
            fetchedAtIso: "2026-06-01T22:16:00Z",
            sha256Hex: verdictSha256Hex("ESPN: Real Madrid crowned 2026 Champions League winners"),
            text: "ESPN: Real Madrid crowned 2026 Champions League winners",
          },
        ],
      };
      const built = buildVerdictEvidenceBundle(evidence);
      const votes = VERDICT_DEFAULT_PANEL_MODELS.map((model) => ({
        model,
        requestRaw: buildVerdictRequestPayload({
          model,
          marketId: 4,
          round: 1,
          rules,
          evidenceCanonicalJson: built.canonicalJson,
        }).requestRaw,
        responseRaw: JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: JSON.stringify({
                  outcome: "YES",
                  quotes: ["UEFA Official: Real Madrid won 2-1"],
                  reasoning: "Both UEFA.com and ESPN confirm Real Madrid won.",
                  confidence: 0.99,
                }),
              },
            },
          ],
        }),
        attestation: {
          signatureValid: true,
          tdxQuoteValid: true,
          tdDebugDisabled: true,
          rtmrReplayOk: true,
          measurementAllowlisted: true,
          nrasJwtValid: true,
          nrasNonceMatched: true,
          nrasDbgstatDisabled: true,
          nrasSecbootEnabled: true,
          signerMatchesAttestation: true,
          tcbStatus: "UpToDate" as const,
        },
      }));

      const verifyRes = await fetch(`${base}/api/verdict/verify-bundle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ marketId: 4, round: 1, rules, evidence, votes }),
      });
      expect(verifyRes.status).toBe(200);
      const verified = (await verifyRes.json()) as {
        ok: boolean;
        evidenceBundleHashHex: string;
        decision: { decision: string; canSubmitDcrFastTrack: boolean; outcomeBps: number };
      };
      expect(verified.ok).toBe(true);
      expect(verified.evidenceBundleHashHex).toBe(built.evidenceBundleHashHex);
      expect(verified.decision.decision).toBe("YES");
      expect(verified.decision.canSubmitDcrFastTrack).toBe(true);
      expect(verified.decision.outcomeBps).toBe(10_000);
    } finally {
      rt.stop();
    }
  });

  test("deploys a 3-candidate Categorical Simplex DCR cluster through real Rust svm-bridge FFI, registers Verdict metadata, and verifies /api/markets/:id/dcr", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: false, metadataStorePath: null });
    try {
      const base = `http://127.0.0.1:${rt.server.port}`;
      const demoRes = await fetch(`${base}/api/demo-accounts`);
      const demo = (await demoRes.json()) as { demoTraderPubkey: string; usdcMint: string };
      const creatorPk = new PublicKey(demo.demoTraderPubkey);
      const usdcMintBytes = new PublicKey(demo.usdcMint).toBytes();
      const [globalPk] = deriveGlobalConfigPda(MERIDIAN_PROGRAM_ID);
      const [creatorMarginPk] = deriveMarginPda(creatorPk, 0, MERIDIAN_PROGRAM_ID);

      const nextRes = await fetch(`${base}/api/markets/next-id?count=3`);
      const nextJson = (await nextRes.json()) as { marketIds: number[]; simplexGroupId: number };
      expect(nextJson.marketIds).toHaveLength(3);
      const anchorId = nextJson.marketIds[0]!;
      const candidates = ["Real Madrid", "Arsenal", "Other / Field"] as const;
      const nowS = Math.floor(Date.now() / 1000);
      rt.arena.setClock(BigInt(rt.arena.slot() + 1), BigInt(nowS));
      const expiryTsS = nowS + 86_400 * 30;
      const cutoffUtcIso = new Date(expiryTsS * 1000).toISOString();
      const sources = [
        "https://www.uefa.com/uefachampionsleague/",
        "https://www.espn.com/soccer/league/_/name/uefa.champions",
      ];
      const rulesText =
        "Resolves YES for the single club officially crowned winner of the 2026 UEFA Champions League Final according to UEFA.com and ESPN by cutoff UTC. All other clubs resolve NO.";

      const metaRecords: CommunityMarketMetadataV1[] = [];

      for (let i = 0; i < candidates.length; i += 1) {
        const mId = nextJson.marketIds[i]!;
        const [mktPk, mktBump] = deriveMarketPda(mId, MERIDIAN_PROGRAM_ID);
        const [slabPk, slabBump] = deriveSlabPda(mId, MERIDIAN_PROGRAM_ID);
        const [vaultPk, vaultBump] = deriveMarketVaultPda(mId, MERIDIAN_PROGRAM_ID);
        const [lpPk] = deriveLpPositionPda(mktPk, creatorPk, MERIDIAN_PROGRAM_ID);

        // Pre-allocate zeroed PDAs in local host FFI arena (on-chain SBF allocates via SystemProgram CPI)
        const splVaultData = new Uint8Array(165);
        splVaultData.set(usdcMintBytes, 0);
        splVaultData.set(globalPk.toBytes(), 32);
        splVaultData[108] = 1; // SPL Token AccountState::Initialized
        rt.arena.upsertAccount(mktPk.toBytes(), MERIDIAN_PROGRAM_ID.toBytes(), 1_000_000_000n, false, true, new Uint8Array(MARKET_STATE_SIZE));
        rt.arena.upsertAccount(slabPk.toBytes(), MERIDIAN_PROGRAM_ID.toBytes(), 1_000_000_000n, false, true, new Uint8Array(ORDERBOOK_SLAB_SIZE));
        rt.arena.upsertAccount(vaultPk.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000_000n, false, true, splVaultData);
        rt.arena.upsertAccount(lpPk.toBytes(), MERIDIAN_PROGRAM_ID.toBytes(), 1_000_000_000n, false, true, new Uint8Array(LP_POSITION_SIZE));

        const meta: CommunityMarketMetadataV1 = {
          version: "MeridianMarketMetaV1",
          marketId: mId,
          marketPubkey: mktPk.toBase58(),
          symbol: `UCL-C${i + 1}-${anchorId}`,
          title: `Who will win the 2026 Champions League?: ${candidates[i]}`,
          question: `Will ${candidates[i]} win the 2026 UEFA Champions League?`,
          slug: `ucl-winner-${anchorId}`,
          category: "Sports",
          clusterHeading: "Who will win the 2026 Champions League?",
          outcomeLabel: candidates[i],
          resolutionSummary: rulesText,
          resolutionSpec: {
            version: "ResolutionSpecV2",
            marketId: mId,
            symbol: `UCL-C${i + 1}-${anchorId}`,
            question: `Will ${candidates[i]} win the 2026 UEFA Champions League?`,
            sourceUrl: sources[0]!,
            sources,
            selector: `Official winner === ${candidates[i]}`,
            cutoffTsS: expiryTsS,
            cutoffUtcIso,
            comparisonOp: "DCR_CATEGORICAL_SIMPLEX",
            thresholdBpsOrValue: rulesText,
            yesCriteria: `${candidates[i]} is officially crowned winner by UEFA.com and ESPN.`,
            noCriteria: "Any other club wins the final.",
            tooEarlyRule: "If the final is postponed or uncertified at cutoff, return TOO_EARLY and retry next round.",
            ambiguousRule: "If fewer than 2 independent sources agree or conflict, return AMBIGUOUS and escalate to Human Council (0x23).",
            voidCondition: "Emergency Void (0x47:7) after +7d abandoned DCR splits 1/N pro-rata.",
            quorumRule: "Verdict 3-Model TDX+NRAS Panel -> MERIDIAN 3-of-5 / 5-of-5 TEE DCR Quorum",
            rulesHashHex: verdictSha256Hex(rulesText),
            promptTemplateHashHex: VERDICT_PROMPT_TEMPLATE_HASH_HEX,
            resolverPanel: "verdict-tdx-nras-v1",
            clusterType: "categorical_simplex",
            candidateIndex: i,
            candidateCount: candidates.length,
            candidateLabel: candidates[i],
            allCandidates: [...candidates],
          },
          creatorPubkey: creatorPk.toBase58(),
          createdAtTsS: nowS,
        };
        metaRecords.push(meta);

        const specHashHex = computeCommunityMetadataHashHex(meta);
        const specHashBytes = new Uint8Array(Buffer.from(specHashHex, "hex"));
        const ixData = encodeInitCategoricalSimplexDcrIx({
          marketId: mId,
          anchorMarketId: anchorId,
          nOutcomes: candidates.length,
          outcomeIdx: i,
          expiryTsS,
          initProbBps: i === 0 ? 3334 : 3333,
          ammInitialLLots: 100n,
          resolutionSpecHash: specHashBytes,
          bondMicroUsdc: i === 0 ? MICRO_MIN_BOND_MICRO_USDC : 0n,
          creatorSubaccountId: 0,
          mktBump,
          vaultBump,
          slabBump,
        });

        const accounts = [
          { pubkey: creatorPk.toBase58(), isSigner: true, isWritable: true },
          { pubkey: globalPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: mktPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: slabPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: vaultPk.toBase58(), isSigner: false, isWritable: true },
          { pubkey: creatorMarginPk.toBase58(), isSigner: false, isWritable: true },
        ];
        if (i > 0) {
          const [anchorPk] = deriveMarketPda(anchorId, MERIDIAN_PROGRAM_ID);
          accounts.push({ pubkey: anchorPk.toBase58(), isSigner: false, isWritable: true });
        }
        accounts.push({ pubkey: lpPk.toBase58(), isSigner: false, isWritable: true });

        const txRes = await fetch(`${base}/api/tx`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            demoSignAs: "demoTrader",
            instructions: [
              {
                programId: MERIDIAN_PROGRAM_ID.toBase58(),
                accounts,
                dataHex: Buffer.from(ixData).toString("hex"),
              },
            ],
          }),
        });
        const txJson = (await txRes.json()) as { ok: boolean; errorMessage?: string; errorName?: string };
        if (!txJson.ok) {
          throw new Error(`leg ${i} tx failed: ${JSON.stringify(txJson)}`);
        }
        expect(txJson.ok).toBe(true);

        const regRes = await fetch(`${base}/api/markets/metadata`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ metadata: meta, creatorSubaccountId: 0 }),
        });
        const regJson = (await regRes.json()) as { ok: boolean; verifiedBy?: string };
        expect(regJson.ok).toBe(true);
        expect(regJson.verifiedBy).toBe("onchain_hash");
      }

      // Inspect /api/markets/:id/dcr -> must expose full Verdict protocol + Simplex cluster telemetry!
      const dcrRes = await fetch(`${base}/api/markets/${anchorId}/dcr`);
      expect(dcrRes.status).toBe(200);
      const dcr = (await dcrRes.json()) as {
        hashVerified: boolean;
        verdictProtocol: {
          resolverPanel: string;
          clusterType: string;
          sources: string[];
          allCandidates: string[];
          promptTemplateHashHex: string;
        };
        simplexCluster: {
          groupId: number;
          nOutcomes: number;
          outcomeIdx: number;
          anchorMarketId: number;
          winnerIdx: number;
          resolvedNoMask: number;
          emergencyVoid: boolean;
        };
      };
      expect(dcr.hashVerified).toBe(true);
      expect(dcr.verdictProtocol.resolverPanel).toBe("verdict-tdx-nras-v1");
      expect(dcr.verdictProtocol.clusterType).toBe("categorical_simplex");
      expect(dcr.verdictProtocol.sources).toEqual(sources);
      expect(dcr.verdictProtocol.allCandidates).toEqual([...candidates]);
      expect(dcr.verdictProtocol.promptTemplateHashHex).toBe(VERDICT_PROMPT_TEMPLATE_HASH_HEX);
      expect(dcr.simplexCluster).toEqual({
        groupId: anchorId,
        nOutcomes: 3,
        outcomeIdx: 0,
        anchorMarketId: anchorId,
        winnerIdx: 255,
        resolvedNoMask: 0,
        emergencyVoid: false,
      });

      // Verify all 3 sibling legs share the exact canonical clusterSlug (not mutated to slug-marketId)
      const mktsRes = await fetch(`${base}/api/markets`);
      const mktsJson = (await mktsRes.json()) as Array<{ marketId: number; slug?: string }>;
      for (const mId of nextJson.marketIds) {
        const found = mktsJson.find((m) => m.marketId === mId);
        expect(found?.slug).toBe(`ucl-winner-${anchorId}`);
      }

      // Adversarial HTTP 400 checks on /api/verdict/verify-bundle (never 500!)
      const badSnapRes = await fetch(`${base}/api/verdict/verify-bundle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          marketId: anchorId,
          round: 1,
          rules: rulesText,
          evidence: {
            question: "Q",
            rules: rulesText,
            marketEndUtcIso: cutoffUtcIso,
            sourceSnapshots: [null],
          },
          votes: [],
        }),
      });
      expect(badSnapRes.status).toBe(400);

      const mismatchRulesRes = await fetch(`${base}/api/verdict/verify-bundle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          marketId: anchorId,
          round: 1,
          rules: "Different rules than evidence.rules",
          evidence: {
            question: "Q",
            rules: rulesText,
            marketEndUtcIso: cutoffUtcIso,
            sourceSnapshots: [
              { url: "https://www.uefa.com/match", fetchedAtIso: cutoffUtcIso, sha256Hex: "", text: "A" },
            ],
          },
          votes: [],
        }),
      });
      expect(mismatchRulesRes.status).toBe(400);

      const forgedHashRes = await fetch(`${base}/api/verdict/verify-bundle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          marketId: anchorId,
          round: 1,
          rules: rulesText,
          evidence: {
            question: "Q",
            rules: rulesText,
            marketEndUtcIso: cutoffUtcIso,
            sourceSnapshots: [
              {
                url: "https://www.uefa.com/match",
                fetchedAtIso: cutoffUtcIso,
                sha256Hex: "0".repeat(64),
                text: "Real text",
              },
            ],
          },
          votes: [],
        }),
      });
      expect(forgedHashRes.status).toBe(400);

      // Duplicate allCandidates in metadata MUST be rejected with HTTP 400
      const dupCandRes = await fetch(`${base}/api/markets/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          metadata: {
            ...metaRecords[0]!,
            resolutionSpec: {
              ...metaRecords[0]!.resolutionSpec!,
              allCandidates: ["Real Madrid", "real  madrid"],
            },
          },
          creatorSubaccountId: 0,
        }),
      });
      expect(dupCandRes.status).toBe(400);
    } finally {
      rt.stop();
    }
  });
});
