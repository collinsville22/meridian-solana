import { createHash } from "node:crypto";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import type {
  GatewayHealthResponse,
  GatewayMarketDto,
  GatewayTxResponse,
} from "@meridian/sdk/api-types";
import {
  MeridianClient,
  base64ToBytes,
  bytesToHex,
  type WsSubscriptionHandle,
} from "@meridian/sdk/client";
import {
  MICRO_GRAD_MIN_CKPTS,
  MICRO_GRAD_MIN_REAL_FEES_MICRO,
  decodeGlobalConfig,
  decodeMarginAccount,
  decodeMarketState,
  decodeSlabHeader,
  type GlobalConfigAccount,
  type MarginAccountData,
  type MarketStateAccount,
} from "@meridian/sdk/codecs";
import {
  MICRO_ACTION_CHECKPOINT,
  MICRO_ACTION_GRADUATE,
  MICRO_ACTION_ISO_DELEVERAGE,
  buildChallengeDcrProposalInstruction,
  buildConvertNegRiskSimplexInstruction,
  buildEd25519SigVerifyInstruction,
  buildFinalizeDcrResolutionInstruction,
  buildLiquidateCollarStopInstruction,
  buildLiquidatePartialSpanInstruction,
  buildManageMicroSlabInstruction,
  buildSettleContingentPerpInstruction,
  buildSettleParametricMarketInstruction,
  buildSubmitDcrFastTrackInstruction,
  buildSyncPythLazerAndJitoInstruction,
} from "@meridian/sdk/instructions";
import {
  DISC_MARGIN_ACCOUNT,
  DISC_MARKET_STATE,
  DISC_ORDERBOOK_SLAB,
  ED25519_PROGRAM_ID,
  MARGIN_ACCOUNT_SIZE,
  MARKET_STATE_SIZE,
  PROGRAM_ID,
  PYTH_LAZER_STORAGE_ID,
  SYSVAR_INSTRUCTIONS_ID,
  deriveGlobalConfigPda,
  deriveJitoRatePda,
  deriveLazerStoragePda,
  deriveLiquidityVaultPda,
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveMarketUsdcVaultPda,
  deriveOrderbookSlabPda,
} from "@meridian/sdk/pda";
import type { KeeperMeshConfig } from "../config";
import { loadDevnetKeeperKeypair, loadDevnetManifest } from "../devnet";
import { deriveEd25519KeypairFromSeed, type Ed25519Keypair } from "../crypto/ed25519";
import type { ResolutionSpecV1 } from "../dcr/attestation";
import type { ParametricMarketSnapshot } from "../dcr/parametric";
import {
  TeeEnclaveSignerNode,
  type DcrFastTrackPackage,
  type DcrMarketSnapshot,
} from "../dcr/relay";
import type { PartialLiquidationPlan } from "../liquidator/span-liquidator";
import type { SignedLazerPackage } from "../oracle/crank";
import type { SimplexRebalancePlan } from "../simplex/simplex-arb";
import {
  AceBatchSequencer,
  type AceFlushReceipt,
  type SequencedOperation,
} from "../sequencer/ace-batcher";

export interface DemoAccountsMetadata {
  readonly programId: string;
  readonly globalConfigPubkey: string;
  readonly backstopMlpVault: string;
  readonly juniorTailVault: string;
  readonly jitoStakePool: string;
  readonly pythLazerStorage: string;
  readonly lazerSignerPubkey: string;
  readonly teeEnclavePubkeys: readonly string[];
  readonly adminPubkey: string;
  readonly demoTraderPubkey: string;
  readonly demoMarginPubkey: string;
  readonly mmMakerPubkey: string;
  readonly mmMarginPubkey: string;
}

export interface DcrExplorerMetadata {
  readonly marketId: number;
  readonly dcrState: number;
  readonly marketStatus: number;
  readonly resolutionSpec?: ResolutionSpecV1 | null;
  readonly resolutionSpecCanonicalJson?: string | null;
  readonly expectedSpecHashHex?: string;
  readonly onChainSpecHashHex?: string;
}

export interface DecodedMarketBundle {
  readonly dto: GatewayMarketDto;
  readonly state: MarketStateAccount;
  readonly pubkey: PublicKey;
}

export interface DecodedMarginBundle {
  readonly marginPubkey: string;
  readonly data: MarginAccountData;
}

function hexSeed32ToKeypair(secretHex: string): Ed25519Keypair {
  const clean = secretHex.startsWith("0x") ? secretHex.slice(2) : secretHex;
  const raw = new Uint8Array(Buffer.from(clean, "hex"));
  if (raw.length < 32) {
    throw new Error(`Expected >= 32 bytes in hex secret key, got ${raw.length}`);
  }
  return deriveEd25519KeypairFromSeed(raw.subarray(0, 32));
}

export function deriveArenaGenesisSeed32(label: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(`MERIDIAN_GENESIS_V1:${label}`).digest());
}

export function deriveArenaGenesisSolanaKeypair(label: string): Keypair {
  return Keypair.fromSeed(deriveArenaGenesisSeed32(label));
}

/**
 * Dual-transport execution and state synchronization bridge wrapping `@meridian/sdk`'s `MeridianClient`.
 * Supports both Local SVM Gateway (`indexer-api`) and Solana Devnet RPC (`v0` ALT transactions).
 */
export class KeeperGatewayTransport {
  readonly client: MeridianClient;
  readonly config: KeeperMeshConfig;
  private keeperPubkey: PublicKey;
  private adminPubkey: PublicKey;
  private jitoStakePoolPubkey: PublicKey;
  private lazerStoragePubkey: PublicKey;
  private backstopMlpVaultPubkey: PublicKey;
  private juniorTailVaultPubkey: PublicKey;
  private liquidatorOwnerPubkey: PublicKey;
  private liquidatorMarginPubkey: PublicKey;
  private demoProposerPubkey: PublicKey;
  private demoProposerMarginPubkey: PublicKey;
  private lazerKeypair: Ed25519Keypair | null = null;
  private teeEnclaves: TeeEnclaveSignerNode[] | null = null;
  private rpcSigners: Keypair[] = [];
  private readonly trackedMarginPubkeys: Set<string> = new Set();
  private readonly dcrSpecCache: Map<number, DcrExplorerMetadata> = new Map();

  constructor(config: KeeperMeshConfig, customClient?: MeridianClient) {
    this.config = config;
    const isRpc = config.keeperMode === "rpc" || Boolean(config.solanaRpcUrl);
    const manifest = isRpc ? loadDevnetManifest() : null;
    const effectiveProgramId = config.programId
      ? new PublicKey(config.programId)
      : isRpc && manifest?.programId
        ? new PublicKey(manifest.programId)
        : PROGRAM_ID;
    const effectiveAltStr = config.lookupTableAddress ?? (isRpc ? manifest?.lookupTableAddress : undefined);
    const lookupTableAddresses = effectiveAltStr ? [new PublicKey(effectiveAltStr)] : [];

    this.client =
      customClient ??
      new MeridianClient({
        mode: isRpc ? "rpc" : "gateway",
        programId: effectiveProgramId,
        gatewayUrl: config.gatewayUrl,
        rpcUrl: config.solanaRpcUrl ?? (isRpc ? manifest?.rpcUrl ?? "https://api.devnet.solana.com" : undefined),
        lookupTableAddresses,
        requestTimeoutMs: isRpc ? 20_000 : 5_000,
      });

    const pid = this.client.programId;
    const defaultMlp = deriveLiquidityVaultPda(0, 0, pid).address;
    const defaultTail = deriveLiquidityVaultPda(1, 0, pid).address;
    this.keeperPubkey = PublicKey.default;
    this.adminPubkey = PublicKey.default;
    this.jitoStakePoolPubkey = config.jitoRatePubkey
      ? new PublicKey(config.jitoRatePubkey)
      : isRpc
        ? deriveJitoRatePda(pid).address
        : PublicKey.default;
    this.lazerStoragePubkey = config.lazerStoragePubkey
      ? new PublicKey(config.lazerStoragePubkey)
      : isRpc
        ? deriveLazerStoragePda(pid).address
        : PYTH_LAZER_STORAGE_ID;
    this.backstopMlpVaultPubkey = defaultMlp;
    this.juniorTailVaultPubkey = defaultTail;
    this.liquidatorOwnerPubkey = PublicKey.default;
    this.liquidatorMarginPubkey = PublicKey.default;
    this.demoProposerPubkey = PublicKey.default;
    this.demoProposerMarginPubkey = PublicKey.default;
  }

  setRpcSigners(signers: Keypair[]): void {
    this.rpcSigners = signers;
  }

  setKeeperAuthority(keeper: PublicKey, admin?: PublicKey): void {
    this.keeperPubkey = keeper;
    if (admin) this.adminPubkey = admin;
  }

  setLiquidatorAccount(owner: PublicKey, marginPubkey?: PublicKey): void {
    this.liquidatorOwnerPubkey = owner;
    this.liquidatorMarginPubkey = marginPubkey ?? deriveMarginAccountPda(owner, 0).address;
    this.trackedMarginPubkeys.add(this.liquidatorMarginPubkey.toBase58());
  }

  trackMarginAccount(marginOrOwnerPubkey: string): void {
    this.trackedMarginPubkeys.add(marginOrOwnerPubkey);
  }

  getTrackedMarginPubkeys(): string[] {
    return Array.from(this.trackedMarginPubkeys);
  }

  getBootstrappedLazerKeypair(): Ed25519Keypair | null {
    return this.lazerKeypair;
  }

  getBootstrappedTeeEnclaves(): TeeEnclaveSignerNode[] | null {
    return this.teeEnclaves;
  }

  getDefaultProposer(): { pubkey: PublicKey; marginPubkey: PublicKey } {
    return { pubkey: this.demoProposerPubkey, marginPubkey: this.demoProposerMarginPubkey };
  }

  getAdminPubkey(): PublicKey {
    return this.adminPubkey;
  }

  getKeeperPubkey(): PublicKey {
    return this.keeperPubkey;
  }

  getBackstopMlpVaultPubkey(): PublicKey {
    return this.backstopMlpVaultPubkey;
  }

  async fetchJson<T>(path: string): Promise<T> {
    const base = this.client.gatewayUrl;
    const res = await fetch(`${base}${path}`, { headers: { accept: "application/json" } });
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status} on ${path}: ${msg}`);
    }
    return (await res.json()) as T;
  }

  async bootstrap(): Promise<void> {
    if (this.client.mode === "rpc") {
      // Load Devnet keeper / authority keypair (DEVNET_KEEPER_KEYPAIR -> SOLANA_KEYPAIR_PATH -> WSL id.json)
      if (this.rpcSigners.length === 0) {
        const kp = loadDevnetKeeperKeypair(this.config.keeperKeypairPath);
        if (kp) {
          this.rpcSigners = [kp];
        }
      }
      const primarySigner = this.rpcSigners[0];
      if (primarySigner) {
        this.keeperPubkey = primarySigner.publicKey;
        this.liquidatorOwnerPubkey = primarySigner.publicKey;
        this.liquidatorMarginPubkey = deriveMarginAccountPda(
          primarySigner.publicKey,
          0,
          this.client.programId,
        ).address;
        this.demoProposerPubkey = primarySigner.publicKey;
        this.demoProposerMarginPubkey = this.liquidatorMarginPubkey;
        const envLazerHex = process.env.LAZER_SIGNER_SECRET_HEX;
        this.lazerKeypair = envLazerHex
          ? hexSeed32ToKeypair(envLazerHex)
          : deriveEd25519KeypairFromSeed(primarySigner.secretKey.subarray(0, 32));
      }

      const global = await this.client.fetchGlobalConfig();
      this.adminPubkey = new PublicKey(global.adminAuthorityBytes);
      if (this.keeperPubkey.equals(PublicKey.default)) {
        this.keeperPubkey = this.adminPubkey;
      }
      this.jitoStakePoolPubkey = new PublicKey(global.jitoStakePool);
      this.lazerStoragePubkey = new PublicKey(global.pythLazerStorage);
      this.backstopMlpVaultPubkey = deriveLiquidityVaultPda(0, 0, this.client.programId).address;
      this.juniorTailVaultPubkey = deriveLiquidityVaultPda(1, 0, this.client.programId).address;

      // Pre-load canonical Devnet ALT so v0+ALT transactions fit comfortably under 1,232B MTU
      await this.client.resolveLookupTables().catch(() => []);
      return;
    }

    const demo = await this.fetchJson<DemoAccountsMetadata>("/api/demo-accounts");
    this.adminPubkey = new PublicKey(demo.adminPubkey);
    this.keeperPubkey = new PublicKey(demo.adminPubkey);
    this.jitoStakePoolPubkey = new PublicKey(demo.jitoStakePool);
    this.backstopMlpVaultPubkey = new PublicKey(demo.backstopMlpVault);
    this.juniorTailVaultPubkey = new PublicKey(demo.juniorTailVault);
    this.liquidatorOwnerPubkey = new PublicKey(demo.mmMakerPubkey);
    this.liquidatorMarginPubkey = new PublicKey(demo.mmMarginPubkey);
    this.demoProposerPubkey = new PublicKey(demo.mmMakerPubkey);
    this.demoProposerMarginPubkey = new PublicKey(demo.mmMarginPubkey);

    this.trackedMarginPubkeys.add(demo.demoMarginPubkey);
    this.trackedMarginPubkeys.add(demo.mmMarginPubkey);

    // `[P0-13]`: Never consume plaintext secret keys from `/api/demo-accounts`; derive from env or local arena seed.
    const envLazerHex = process.env.LAZER_SIGNER_SECRET_HEX;
    this.lazerKeypair = envLazerHex
      ? hexSeed32ToKeypair(envLazerHex)
      : deriveEd25519KeypairFromSeed(deriveArenaGenesisSeed32("PYTH_LAZER_TRUSTED_SIGNER"));

    const envTeeHexList = process.env.TEE_ENCLAVE_SECRETS_HEX?.split(",").map((s) => s.trim()).filter(Boolean);
    if (envTeeHexList && envTeeHexList.length === 5) {
      this.teeEnclaves = envTeeHexList.map(
        (hex, idx) => new TeeEnclaveSignerNode(idx, hexSeed32ToKeypair(hex)),
      );
    } else {
      this.teeEnclaves = Array.from({ length: 5 }, (_, idx) =>
        new TeeEnclaveSignerNode(
          idx,
          deriveEd25519KeypairFromSeed(deriveArenaGenesisSeed32(`TEE_ENCLAVE_${idx}`)),
        ),
      );
    }

    // Register local arena authority signers so `/api/tx` Ed25519 signature verification (`[P0-13]`) succeeds
    const candidateSigners = [
      process.env.ADMIN_SECRET_HEX
        ? Keypair.fromSeed(hexSeed32ToKeypair(process.env.ADMIN_SECRET_HEX).secretKey32)
        : deriveArenaGenesisSolanaKeypair("ADMIN_AUTHORITY"),
      deriveArenaGenesisSolanaKeypair("MM_GENESIS_MAKER"),
      deriveArenaGenesisSolanaKeypair("DEMO_INSTITUTIONAL_TRADER"),
    ];
    if (process.env.KEEPER_SECRET_HEX) {
      const kpSeed = hexSeed32ToKeypair(process.env.KEEPER_SECRET_HEX).secretKey32;
      candidateSigners.push(Keypair.fromSeed(kpSeed));
    }
    const existingPks = new Set(this.rpcSigners.map((s) => s.publicKey.toBase58()));
    for (const kp of candidateSigners) {
      if (!existingPks.has(kp.publicKey.toBase58())) {
        this.rpcSigners.push(kp);
        existingPks.add(kp.publicKey.toBase58());
      }
    }
  }

  async fetchHealth(): Promise<GatewayHealthResponse> {
    return this.client.getHealth();
  }

  async fetchGlobalConfig(): Promise<GlobalConfigAccount> {
    if (this.client.mode === "rpc") {
      return this.client.fetchGlobalConfig();
    }
    const pda = deriveGlobalConfigPda(this.client.programId).address.toBase58();
    const res = await this.fetchJson<{ base64: string }>(`/api/accounts/${pda}`);
    return decodeGlobalConfig(base64ToBytes(res.base64));
  }

  async fetchMarketsWithRawState(): Promise<DecodedMarketBundle[]> {
    if (this.client.mode === "rpc") {
      const conn = this.client.connection;
      if (!conn) throw new Error("RPC connection not initialized");
      const rawAccounts = await conn.getProgramAccounts(this.client.programId, {
        commitment: "confirmed",
        filters: [{ dataSize: MARKET_STATE_SIZE }],
      });
      const out: DecodedMarketBundle[] = [];
      for (const item of rawAccounts) {
        const data = item.account.data;
        if (data.byteLength < MARKET_STATE_SIZE) continue;
        const disc = new DataView(data.buffer, data.byteOffset, 8).getBigUint64(0, true);
        if (disc !== DISC_MARKET_STATE) continue;
        const state = decodeMarketState(data);
        const dto: GatewayMarketDto = {
          marketId: state.marketId,
          pubkey: item.pubkey.toBase58(),
          slabPubkey: state.orderbookSlab,
          usdcVaultPubkey: state.usdcVault,
          symbol: `MKT-${state.marketId}`,
          title: `Market #${state.marketId}`,
          instrumentKind: state.instrumentKind as 0 | 1 | 2,
          riskGroupId: state.riskGroupId,
          marketStatus: state.marketStatus,
          resolutionKind: state.resolutionKind,
          markPriceQ64: state.markPriceQ64.toString(),
          indexPriceQ64: state.indexPriceQ64.toString(),
          parametricStrikeQ64: state.parametricStrikeQ64.toString(),
          expiryTsS: Number(state.expiryTsS),
          ammScoreZQ64: state.ammScoreZQ64.toString(),
          ammLEffQ64: state.ammLEffQ64.toString(),
          ammL0Q64: state.ammL0Q64.toString(),
          ammDynamicFeeBps: state.ammFBaseBps,
          dEffMicroUsdc: state.dEffMicroUsdc.toString(),
          openInterestLots: state.openInterestLots.toString(),
          vaultConservationOk: true,
          totalVaultUsdcMicro: (state.vaultMintedPairsLots * 1_000_000n + state.restingBidCollateralMicro).toString(),
          tickSizeMicroUsdc: state.tickSizeMicroUsdc,
          isCommunity: state.marketId >= 0x8000 || state.isMicroSlab,
          pythLazerFeedId: state.pythLazerFeedId,
          lastLazerTsUs: state.lastLazerTsUs.toString(),
          emergencyVoided: state.isEmergencyVoided || state.simplexEmergencyVoid,
          simplex: state.isSimplexMarket
            ? {
                groupId: state.simplexGroupId,
                nOutcomes: state.simplexNOutcomes,
                outcomeIdx: state.simplexOutcomeIdx,
                anchorMktId: state.simplexAnchorMktId,
                flags: state.simplexFlags,
                resolvedNoMask: state.simplexResolvedNoMask,
                winnerIdx: state.simplexWinnerIdx,
                netCompleteSetsLots: state.simplexNetCompleteSetsLots.toString(),
                initMask: state.simplexInitMask,
                settledSpotMicro: state.simplexSettledSpotMicro.toString(),
                emergencyVoid: state.simplexEmergencyVoid,
                upperStrikeMicroUsdc: state.upperStrikeMicroUsdc.toString(),
              }
            : undefined,
        };
        out.push({ dto, state, pubkey: item.pubkey });
      }

      // V6.2: Batch-fetch 240-byte OrderbookSlab headers for all `isMicroSlab` markets in RPC mode
      // so `dto.microSlab` is hydrated and Loop F (`0x47 CHECKPOINT`/`GRADUATE`) runs live on Devnet!
      const microIndices: number[] = [];
      const microSlabPks: PublicKey[] = [];
      for (let i = 0; i < out.length; i += 1) {
        const b = out[i]!;
        if (b.state.isMicroSlab) {
          microIndices.push(i);
          microSlabPks.push(new PublicKey(b.state.orderbookSlab));
        }
      }
      for (let off = 0; off < microSlabPks.length; off += 100) {
        const chunkPks = microSlabPks.slice(off, off + 100);
        const infos = await conn
          .getMultipleAccountsInfo(chunkPks, {
            commitment: "confirmed",
            dataSlice: { offset: 0, length: 240 },
          })
          .catch(() => []);
        for (let j = 0; j < infos.length; j += 1) {
          const info = infos[j];
          const b = out[microIndices[off + j]!]!;
          if (!info || info.data.byteLength < 240) continue;
          const disc = new DataView(info.data.buffer, info.data.byteOffset, 8).getBigUint64(0, true);
          if (disc !== DISC_ORDERBOOK_SLAB) continue;
          const hdr = decodeSlabHeader(info.data);
          b.dto.microSlab = {
            isolated: b.state.isMicroSlabIsolated,
            graduated: b.state.isMicroSlabGraduated,
            windDown: b.state.isMicroSlabWindDown,
            flags: hdr.microSlab.flags,
            modeFlags: b.state.microSlabModeFlags,
            creatorMarginKeyPrefix: `0x${hdr.microSlab.creatorMarginKeyPrefix.toString(16)}`,
            bondMicroUsdc: hdr.microSlab.bondMicroUsdc.toString(),
            creatorFeeAccruedMicro: hdr.microSlab.creatorFeeAccruedMicro.toString(),
            cumRealFeesMicro: hdr.microSlab.cumRealFeesMicro.toString(),
            isoPoolMicro: hdr.microSlab.isoPoolMicro.toString(),
            uncoveredLossMicro: hdr.microSlab.uncoveredLossMicro.toString(),
            gradLastCkptTsS: hdr.microSlab.gradLastCkptTsS,
            minDepthKusd: hdr.microSlab.minDepthKusd,
            gradCkptCount: hdr.microSlab.gradCkptCount,
            gradMinCkpts: MICRO_GRAD_MIN_CKPTS,
            gradMinRealFeesMicro: MICRO_GRAD_MIN_REAL_FEES_MICRO.toString(),
            microCreatedTsS: hdr.microSlab.microCreatedTsS,
            emergencyVoided: b.state.isEmergencyVoided || hdr.microSlab.isEmergencyVoided,
          };
          if (hdr.microSlab.isEmergencyVoided) {
            b.dto.emergencyVoided = true;
          }
        }
      }

      out.sort((a, b) => a.state.marketId - b.state.marketId);
      return out;
    }

    const dtos = await this.fetchJson<GatewayMarketDto[]>("/api/markets?raw=1");
    const out: DecodedMarketBundle[] = [];
    for (const dto of dtos) {
      if (dto.rawMarketBase64) {
        const raw = base64ToBytes(dto.rawMarketBase64);
        out.push({
          dto,
          state: decodeMarketState(raw),
          pubkey: new PublicKey(dto.pubkey),
        });
      }
    }
    return out;
  }

  async discoverMakersAcrossMarkets(marketIds: readonly number[]): Promise<void> {
    if (this.client.mode === "rpc") {
      const conn = this.client.connection;
      if (!conn) return;
      try {
        const margins = await conn.getProgramAccounts(this.client.programId, {
          commitment: "confirmed",
          dataSlice: { offset: 0, length: 8 },
          filters: [{ dataSize: MARGIN_ACCOUNT_SIZE }],
        });
        for (const m of margins) {
          const d = m.account.data;
          if (d.byteLength >= 8 && new DataView(d.buffer, d.byteOffset, 8).getBigUint64(0, true) === DISC_MARGIN_ACCOUNT) {
            this.trackedMarginPubkeys.add(m.pubkey.toBase58());
          }
        }
      } catch {
        // Non-fatal discovery skip on RPC
      }
      return;
    }
    for (const marketId of marketIds) {
      for (const side of ["buy", "sell"] as const) {
        try {
          const res = await this.fetchJson<{
            makerMarginPubkeys?: string[];
            prefixEntries?: Array<{ marginPubkey: string }>;
          }>(`/api/makers/resolve?marketId=${marketId}&side=${side}&limit=16`);
          for (const pk of res.makerMarginPubkeys ?? []) {
            this.trackedMarginPubkeys.add(pk);
          }
          for (const entry of res.prefixEntries ?? []) {
            if (entry.marginPubkey) this.trackedMarginPubkeys.add(entry.marginPubkey);
          }
        } catch {
          // Non-fatal discovery skip
        }
      }
    }
  }

  async fetchTrackedMarginAccounts(): Promise<DecodedMarginBundle[]> {
    if (this.client.mode === "rpc") {
      const conn = this.client.connection;
      if (!conn || this.trackedMarginPubkeys.size === 0) return [];
      const pks = Array.from(this.trackedMarginPubkeys).map((s) => new PublicKey(s));
      const out: DecodedMarginBundle[] = [];
      for (let off = 0; off < pks.length; off += 100) {
        const chunk = pks.slice(off, off + 100);
        const infos = await conn.getMultipleAccountsInfo(chunk, "confirmed").catch(() => []);
        for (let i = 0; i < infos.length; i++) {
          const info = infos[i];
          if (!info || info.data.byteLength < MARGIN_ACCOUNT_SIZE) continue;
          const disc = new DataView(info.data.buffer, info.data.byteOffset, 8).getBigUint64(0, true);
          if (disc !== DISC_MARGIN_ACCOUNT) continue;
          out.push({
            marginPubkey: chunk[i]!.toBase58(),
            data: decodeMarginAccount(info.data),
          });
        }
      }
      return out;
    }
    const out: DecodedMarginBundle[] = [];
    for (const pk of this.trackedMarginPubkeys) {
      try {
        const res = await this.client.getMargin(pk, { includeRaw: true });
        if (res.rawMarginBase64) {
          out.push({
            marginPubkey: res.marginPubkey,
            data: decodeMarginAccount(base64ToBytes(res.rawMarginBase64)),
          });
        }
      } catch {
        // Skip unregistered or transiently deleted margin account
      }
    }
    return out;
  }

  async fetchDcrExplorer(marketId: number): Promise<DcrExplorerMetadata | null> {
    if (this.client.mode === "rpc") return null;
    const cached = this.dcrSpecCache.get(marketId);
    try {
      const meta = await this.fetchJson<DcrExplorerMetadata>(`/api/markets/${marketId}/dcr`);
      this.dcrSpecCache.set(marketId, meta);
      return meta;
    } catch {
      return cached ?? null;
    }
  }

  async submitLazerSync(
    pkg: SignedLazerPackage,
    marketIds: readonly number[],
    includeSlabs = true,
    extraMarketIds: readonly number[] = [],
    chunkOptions?: {
      readonly buildPackageForChunk?: (chunkMarketIds: readonly number[]) => SignedLazerPackage | null;
      readonly extraMarketsForChunk?: (chunkMarketIds: readonly number[]) => readonly number[];
    },
  ): Promise<GatewayTxResponse> {
    const lazerPubkey =
      this.lazerKeypair?.publicKeyBytes ??
      (() => {
        throw new Error("Lazer signer keypair not initialized");
      })();

    const makeEdIx = (p: SignedLazerPackage) =>
      buildEd25519SigVerifyInstruction([
        {
          publicKey: lazerPubkey,
          signature: p.signature,
          message: p.lazerMessage,
        },
      ]);

    // In Solana Devnet RPC mode, dynamically chunk markets to stay strictly under 1,232B MTU & 400k CU:
    // - Core ALT markets (< 0x8000): up to 6 markets per tx
    // - Non-ALT permissionless community markets (>= 0x8000): up to 4 markets per tx (32B raw pubkeys each)
    // `[R3-P1-2]`: Pass `computeUnitLimit: 350_000` via `sendInstructions` options (avoiding duplicate
    // `SetComputeUnitLimit` instructions) and derive `ed25519IxIdx` via `this.client.ed25519PreIxIndex(...)`
    // so `syncIx` always points directly at `edIx` after any prepended ComputeBudget instructions!
    const sendOpts = {
      aceOrdered: false,
      signers: this.rpcSigners,
      computeUnitLimit: 350_000,
    };
    const ed25519IxIdx = this.client.ed25519PreIxIndex(sendOpts);
    const hasCommunityMarkets = marketIds.some((id) => id >= 0x8000);
    const maxPerChunk = hasCommunityMarkets ? 4 : 6;
    if (this.client.mode === "rpc" && marketIds.length > maxPerChunk) {
      let lastResp: GatewayTxResponse = { ok: false, slot: 0, signature: "", errorMessage: "No market chunks" };
      for (let off = 0; off < marketIds.length; ) {
        const remaining = marketIds.slice(off);
        const limit = remaining.slice(0, 6).some((id) => id >= 0x8000) ? 4 : 6;
        const chunkIds = remaining.slice(0, limit);
        off += chunkIds.length;
        const chunkPkg = chunkOptions?.buildPackageForChunk?.(chunkIds) ?? pkg;
        const rawExtras = chunkOptions?.extraMarketsForChunk
          ? chunkOptions.extraMarketsForChunk(chunkIds)
          : extraMarketIds;
        const chunkExtras = rawExtras.filter((id) => !chunkIds.includes(id));
        const edIx = makeEdIx(chunkPkg);
        const syncIx = buildSyncPythLazerAndJitoInstruction(
          {
            keeper: this.keeperPubkey,
            globalConfig: this.client.globalConfigPda(),
            sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
            lazerStorage: this.lazerStoragePubkey,
            jitoStakePool: this.jitoStakePoolPubkey,
            marketUpdates: chunkIds.map((id) => ({
              marketState: deriveMarketStatePda(id, this.client.programId).address,
              orderbookSlab: includeSlabs
                ? deriveOrderbookSlabPda(id, this.client.programId).address
                : undefined,
            })),
            extraMarkets:
              chunkExtras.length > 0
                ? chunkExtras.map((id) => deriveMarketStatePda(id, this.client.programId).address)
                : undefined,
          },
          { feedCount: chunkIds.length, ed25519IxIdx },
          this.client.programId,
        );
        lastResp = await this.client.sendInstructions([edIx, syncIx], sendOpts);
        if (!lastResp.ok) return lastResp;
      }
      return lastResp;
    }

    const edIx = makeEdIx(pkg);

    const syncIx = buildSyncPythLazerAndJitoInstruction(
      {
        keeper: this.keeperPubkey,
        globalConfig: this.client.globalConfigPda(),
        sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
        lazerStorage: this.lazerStoragePubkey,
        jitoStakePool: this.jitoStakePoolPubkey,
        marketUpdates: marketIds.map((id) => ({
          marketState: deriveMarketStatePda(id, this.client.programId).address,
          orderbookSlab: includeSlabs
            ? deriveOrderbookSlabPda(id, this.client.programId).address
            : undefined,
        })),
        extraMarkets:
          extraMarketIds.length > 0
            ? extraMarketIds.map((id) => deriveMarketStatePda(id, this.client.programId).address)
            : undefined,
      },
      { feedCount: marketIds.length, ed25519IxIdx },
      this.client.programId,
    );

    return this.client.sendInstructions([edIx, syncIx], sendOpts);
  }

  async submitSimplexRebalance(plan: SimplexRebalancePlan): Promise<GatewayTxResponse> {
    const marketStates = plan.marketIds.map(
      (id) => deriveMarketStatePda(id, this.client.programId).address,
    );
    const mktSet = new Set(marketStates.map((pk) => pk.toBase58()));
    // `[G5-P1-5]` + `[G5-P1-6]`: Resolve active `extraMarkets` on the shared Core liquidator
    // so holding a graduated micro-slab position NEVER locks out Loop E `0x45` Simplex arbs!
    const resolvedExtras = await this.client.resolveActiveExtraMarkets([
      this.liquidatorMarginPubkey,
    ]);
    const extraMarkets = resolvedExtras.filter((pk) => !mktSet.has(pk.toBase58()));
    const ix = buildConvertNegRiskSimplexInstruction(
      {
        keeper: this.liquidatorOwnerPubkey,
        globalConfig: this.client.globalConfigPda(),
        keeperMargin: this.liquidatorMarginPubkey,
        marketStates,
        extraMarkets,
      },
      {
        simplexGroupId: plan.simplexGroupId,
        nOutcomes: plan.nOutcomes,
        maxQLots: plan.qLots,
        minSurplusMicroUsdc: plan.minSurplusMicroUsdc,
      },
      this.client.programId,
    );
    return this.client.sendInstruction(ix, { aceOrdered: true, signers: this.rpcSigners });
  }

  async submitParametricSettle(
    market: ParametricMarketSnapshot,
    spotMicroUsdc: bigint,
    confBps: number,
    timestampUs: bigint,
    lazerSigner: Ed25519Keypair,
  ): Promise<GatewayTxResponse> {
    let simplexAnchorMarket =
      market.simplex?.enabled &&
      market.simplex.outcomeIdx > 0 &&
      market.simplex.anchorMarketId !== market.marketId
        ? deriveMarketStatePda(market.simplex.anchorMarketId, this.client.programId).address
        : undefined;
    // `[G3.8c-P1-1]`: Auto-detect non-anchor Simplex leg when caller didn't populate `market.simplex`!
    if (!simplexAnchorMarket && market.simplex === undefined) {
      try {
        const bundles = await this.fetchMarketsWithRawState();
        const found = bundles.find((b) => b.state.marketId === market.marketId);
        if (
          found &&
          found.state.isSimplexMarket &&
          found.state.simplexOutcomeIdx > 0 &&
          found.state.simplexAnchorMktId !== market.marketId
        ) {
          simplexAnchorMarket = deriveMarketStatePda(
            found.state.simplexAnchorMktId,
            this.client.programId,
          ).address;
        }
      } catch {
        // Fallback cleanly if market fetch unavailable
      }
    }
    return this.client.settleParametricMarket(
      {
        keeper: this.keeperPubkey,
        marketId: market.marketId,
        timestampUs,
        feed: {
          feedId: market.pythLazerFeedId,
          priceMicroUsdc: spotMicroUsdc,
          confBps,
        },
        lazerSignerSecretKey32: lazerSigner.secretKey32,
        simplexAnchorMarket,
      },
      { aceOrdered: false, signers: this.rpcSigners },
    );
  }

  /**
   * `[G5-P1-6]`: Resolve the liquidator `MarginAccount` PDA for a liquidation plan.
   * For pre-graduation isolated Micro-Slabs (`isMicroSlabIsolated`), derives a dedicated
   * per-market subaccount (`deriveMarginAccountPda(liquidatorOwner, marketId)`) so the
   * shared Core `liquidatorMarginPubkey` is NEVER polluted by pre-grad micro-slab isolation!
   */
  resolveLiquidatorMarginPubkey(
    plan: Pick<PartialLiquidationPlan, "targetMarketId" | "isMicroSlab" | "isMicroSlabIsolated">,
  ): PublicKey {
    const isMicroMarket = Boolean(plan.isMicroSlab) || plan.targetMarketId >= 0x8000;
    const isMicroIsolated =
      plan.isMicroSlabIsolated !== undefined ? plan.isMicroSlabIsolated : isMicroMarket;
    if (isMicroIsolated) {
      return deriveMarginAccountPda(
        this.liquidatorOwnerPubkey,
        plan.targetMarketId & 0xffff,
        this.client.programId,
      ).address;
    }
    return this.liquidatorMarginPubkey;
  }

  async submitPartialLiquidation(plan: PartialLiquidationPlan): Promise<GatewayTxResponse> {
    const liquidateeMargin = new PublicKey(plan.liquidateeMarginPubkey);
    const isMicroMarket = Boolean(plan.isMicroSlab) || plan.targetMarketId >= 0x8000;
    const liquidatorMargin = this.resolveLiquidatorMarginPubkey(plan);
    const resolvedExtras = await this.client.resolveActiveExtraMarkets(
      [liquidateeMargin, liquidatorMargin],
      plan.targetMarketId,
    );
    const extraSet = new Map<string, PublicKey>();
    for (const pk of resolvedExtras) {
      extraSet.set(pk.toBase58(), pk);
    }
    for (const id of plan.extraMarketIds ?? []) {
      if (id !== plan.targetMarketId) {
        const pk = deriveMarketStatePda(id, this.client.programId).address;
        extraSet.set(pk.toBase58(), pk);
      }
    }
    if (plan.action === "collar-stop" || plan.ixData[0] === 0x24) {
      const ix = buildLiquidateCollarStopInstruction(
        {
          keeper: this.liquidatorOwnerPubkey,
          globalConfig: this.client.globalConfigPda(),
          marketState: deriveMarketStatePda(plan.targetMarketId, this.client.programId).address,
          liquidateeMargin,
          keeperMargin: this.liquidatorMarginPubkey,
          juniorTailVault: this.juniorTailVaultPubkey,
          extraMarkets: Array.from(extraSet.values()),
        },
        { outcomeSlotIdx: plan.outcomeSlotIdx ?? 0, maxLots: plan.maxLots },
        this.client.programId,
      );
      return this.client.sendInstruction(ix, { aceOrdered: true, signers: this.rpcSigners });
    }
    const ix = buildLiquidatePartialSpanInstruction(
      {
        liquidator: this.liquidatorOwnerPubkey,
        globalConfig: this.client.globalConfigPda(),
        marketState: deriveMarketStatePda(plan.targetMarketId, this.client.programId).address,
        orderbookSlab: deriveOrderbookSlabPda(plan.targetMarketId, this.client.programId).address,
        liquidateeMargin,
        liquidatorMargin,
        backstopMlpVault: isMicroMarket ? undefined : this.backstopMlpVaultPubkey,
        juniorTailVault:
          !isMicroMarket && plan.needsJuniorTailVault ? this.juniorTailVaultPubkey : undefined,
        extraMarkets: Array.from(extraSet.values()),
      },
      { targetGroup: plan.targetGroup, maxLots: plan.maxLots },
      this.client.programId,
    );
    return this.client.sendInstruction(ix, { aceOrdered: true, signers: this.rpcSigners });
  }

  /**
   * Gate 5 `#7`: Submit permissionless `0x47 ManageMicroSlab` (`CHECKPOINT` = 3, `GRADUATE` = 0, etc.).
   */
  async submitManageMicroSlab(params: {
    readonly marketId: number;
    readonly action: 0 | 1 | 2 | 3 | 4 | 5 | 6;
    readonly amountMicroUsdc?: bigint;
    readonly primaryMargin?: PublicKey;
    readonly victimMargin?: PublicKey;
    readonly extraMarketIds?: readonly number[];
    readonly signerPubkey?: PublicKey;
  }): Promise<GatewayTxResponse> {
    const extraMarkets = (params.extraMarketIds ?? [])
      .filter((id) => id !== params.marketId)
      .map((id) => deriveMarketStatePda(id, this.client.programId).address);
    const ix = buildManageMicroSlabInstruction(
      {
        signer: params.signerPubkey ?? this.keeperPubkey,
        globalConfig: this.client.globalConfigPda(),
        marketState: deriveMarketStatePda(params.marketId, this.client.programId).address,
        orderbookSlab: deriveOrderbookSlabPda(params.marketId, this.client.programId).address,
        primaryMargin: params.primaryMargin,
        victimMargin: params.victimMargin,
        extraMarkets,
      },
      {
        action: params.action,
        amountMicroUsdc: params.amountMicroUsdc ?? 0n,
      },
      this.client.programId,
    );
    return this.client.sendInstruction(ix, { aceOrdered: true, signers: this.rpcSigners });
  }

  /**
   * Gate 5 `#7` (`G5-P1-6`): Permissionless `0x47 Action 5 MICRO_ACTION_ISO_DELEVERAGE`
   * (zero-fee mark-price ADL between an underwater micro-slab account and a profitable opposite-side victim).
   */
  async submitMicroSlabIsoDeleverage(params: {
    readonly marketId: number;
    readonly underwaterMargin: PublicKey;
    readonly victimMargin: PublicKey;
    readonly maxCloseLots?: bigint;
    readonly extraMarketIds?: readonly number[];
    readonly signerPubkey?: PublicKey;
  }): Promise<GatewayTxResponse> {
    return this.submitManageMicroSlab({
      marketId: params.marketId,
      action: MICRO_ACTION_ISO_DELEVERAGE,
      amountMicroUsdc: params.maxCloseLots ?? 0n,
      primaryMargin: params.underwaterMargin,
      victimMargin: params.victimMargin,
      extraMarketIds: params.extraMarketIds,
      signerPubkey: params.signerPubkey ?? this.keeperPubkey,
    });
  }

  async submitMicroSlabCheckpoint(marketId: number): Promise<GatewayTxResponse> {
    return this.submitManageMicroSlab({ marketId, action: MICRO_ACTION_CHECKPOINT });
  }

  async submitMicroSlabGraduate(marketId: number): Promise<GatewayTxResponse> {
    return this.submitManageMicroSlab({ marketId, action: MICRO_ACTION_GRADUATE });
  }

  async submitContingentPerpSettle(params: {
    readonly contingentMarketId: number;
    readonly eventMarketId: number;
    readonly targetPerpMarketId?: number;
    readonly traderMarginPubkey: string;
    readonly callerPubkey?: PublicKey;
  }): Promise<GatewayTxResponse> {
    const traderMargin = new PublicKey(params.traderMarginPubkey);
    const ix = buildSettleContingentPerpInstruction(
      {
        caller: params.callerPubkey ?? this.liquidatorOwnerPubkey,
        contingentMarketState: deriveMarketStatePda(params.contingentMarketId, this.client.programId).address,
        eventMarketState: deriveMarketStatePda(params.eventMarketId, this.client.programId).address,
        traderMargin,
        targetPerpMarketState:
          params.targetPerpMarketId !== undefined
            ? deriveMarketStatePda(params.targetPerpMarketId, this.client.programId).address
            : undefined,
        contingentOrderbookSlab: deriveOrderbookSlabPda(
          params.contingentMarketId,
          this.client.programId,
        ).address,
        globalConfig: this.client.globalConfigPda(),
      },
      { contingentMarketId: params.contingentMarketId },
      this.client.programId,
    );
    return this.client.sendInstruction(ix, { aceOrdered: true, signers: this.rpcSigners });
  }

  async submitDcrFastTrack(
    pkg: DcrFastTrackPackage,
    proposerPubkey: PublicKey = this.demoProposerPubkey,
    proposerMarginOrUsdc: PublicKey = this.demoProposerMarginPubkey,
  ): Promise<GatewayTxResponse> {
    const edIx = buildEd25519SigVerifyInstruction(
      pkg.signatures.map((s) => ({
        publicKey: s.publicKey,
        signature: s.signature,
        message: s.message,
      })),
    );
    const extraMarkets = await this.client.resolveActiveExtraMarkets(
      [proposerMarginOrUsdc],
      pkg.marketId,
    );
    const sendOpts = {
      aceOrdered: false,
      signers: this.rpcSigners,
    };
    const submitIx = buildSubmitDcrFastTrackInstruction(
      {
        proposer: proposerPubkey,
        globalConfig: this.client.globalConfigPda(),
        marketState: deriveMarketStatePda(pkg.marketId, this.client.programId).address,
        proposerMarginOrUsdc,
        marketUsdcVault: deriveMarketUsdcVaultPda(pkg.marketId, this.client.programId).address,
        sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
        extraMarkets,
      },
      {
        outcomeBps: pkg.outcomeBps,
        ed25519IxIdx: this.client.ed25519PreIxIndex(sendOpts),
        evidenceHash: pkg.evidenceHash,
      },
      this.client.programId,
    );
    return this.client.sendInstructions([edIx, submitIx], sendOpts);
  }

  async submitDcrChallenge(params: {
    readonly marketId: number;
    readonly counterOutcomeBps: 0 | 5000 | 10000;
    readonly challengerPubkey: PublicKey;
    readonly challengerMarginOrUsdc: PublicKey;
  }): Promise<GatewayTxResponse> {
    const extraMarkets = await this.client.resolveActiveExtraMarkets(
      [params.challengerMarginOrUsdc],
      params.marketId,
    );
    const ix = buildChallengeDcrProposalInstruction(
      {
        challenger: params.challengerPubkey,
        globalConfig: this.client.globalConfigPda(),
        marketState: deriveMarketStatePda(params.marketId, this.client.programId).address,
        challengerMarginOrUsdc: params.challengerMarginOrUsdc,
        marketUsdcVault: deriveMarketUsdcVaultPda(params.marketId, this.client.programId).address,
        extraMarkets,
      },
      { counterOutcomeBps: params.counterOutcomeBps },
      this.client.programId,
    );
    return this.client.sendInstruction(ix, { aceOrdered: true, signers: this.rpcSigners });
  }

  async submitDcrFinalize(params: {
    readonly marketId: number;
    readonly mode: 0 | 1 | 2;
    readonly callerPubkey?: PublicKey;
    readonly winnerMarginOrUsdc?: PublicKey;
    readonly simplexAnchorMarketId?: number;
    readonly simplexAnchorMarket?: PublicKey;
    readonly councilMerkleProof?: readonly Uint8Array[];
  }): Promise<GatewayTxResponse> {
    let simplexAnchorMarket =
      params.simplexAnchorMarket ??
      (params.simplexAnchorMarketId !== undefined &&
      params.simplexAnchorMarketId !== params.marketId
        ? deriveMarketStatePda(params.simplexAnchorMarketId, this.client.programId).address
        : undefined);
    // `[G3.8c-P1-1]`: Auto-detect non-anchor Simplex leg when caller didn't pass anchor explicitly!
    if (!simplexAnchorMarket) {
      try {
        const bundles = await this.fetchMarketsWithRawState();
        const found = bundles.find((b) => b.state.marketId === params.marketId);
        if (
          found &&
          found.state.isSimplexMarket &&
          found.state.simplexOutcomeIdx > 0 &&
          found.state.simplexAnchorMktId !== params.marketId
        ) {
          simplexAnchorMarket = deriveMarketStatePda(
            found.state.simplexAnchorMktId,
            this.client.programId,
          ).address;
        }
      } catch {
        // Fallback cleanly if market fetch unavailable
      }
    }
    const ix = buildFinalizeDcrResolutionInstruction(
      {
        caller: params.callerPubkey ?? this.adminPubkey,
        globalConfig: this.client.globalConfigPda(),
        marketState: deriveMarketStatePda(params.marketId, this.client.programId).address,
        marketUsdcVault: deriveMarketUsdcVaultPda(params.marketId, this.client.programId).address,
        winnerMarginOrUsdc: params.winnerMarginOrUsdc ?? this.demoProposerMarginPubkey,
        simplexAnchorMarket,
      },
      {
        mode: params.mode,
        ed25519IxIdx: 0xff,
        councilMerkleProof:
          params.mode !== 0 ? (params.councilMerkleProof ?? []) : undefined,
      },
      this.client.programId,
    );
    return this.client.sendInstruction(ix, { aceOrdered: true, signers: this.rpcSigners });
  }

  async flushAceSequencer(
    sequencer: AceBatchSequencer<string>,
    atomicBundle = true,
  ): Promise<{ receipt: AceFlushReceipt; responses: GatewayTxResponse[] }> {
    const responses: GatewayTxResponse[] = [];
    const receipt = await sequencer.flush(async (sortedBatch: readonly SequencedOperation<string>[]) => {
      const toTxIx = (
        programIdStr: string | undefined,
        accounts: readonly { pubkey: string; isSigner: boolean; isWritable: boolean }[],
        data: Uint8Array,
      ) =>
        new TransactionInstruction({
          programId: programIdStr ? new PublicKey(programIdStr) : this.client.programId,
          keys: accounts.map((a) => ({
            pubkey: new PublicKey(a.pubkey),
            isSigner: a.isSigner,
            isWritable: a.isWritable,
          })),
          data: Buffer.from(data),
        });

      if (atomicBundle) {
        const ixs: TransactionInstruction[] = [];
        for (const op of sortedBatch) {
          for (const pre of op.preInstructions ?? []) {
            ixs.push(toTxIx(pre.programId, pre.accounts, pre.ixData));
          }
          ixs.push(toTxIx(op.programId, op.accounts, op.ixData));
        }
        const res = await this.client.sendInstructions(ixs, {
          aceOrdered: true,
          signers: this.rpcSigners,
        });
        responses.push(res);
      } else {
        for (const op of sortedBatch) {
          const ixs: TransactionInstruction[] = [];
          for (const pre of op.preInstructions ?? []) {
            ixs.push(toTxIx(pre.programId, pre.accounts, pre.ixData));
          }
          ixs.push(toTxIx(op.programId, op.accounts, op.ixData));
          const res = await this.client.sendInstructions(ixs, {
            aceOrdered: false,
            signers: this.rpcSigners,
          });
          responses.push(res);
        }
      }
    });
    return { receipt, responses };
  }

  subscribeMarginAndOracleEvents(onMarginDiscovered: (pubkey: string) => void): WsSubscriptionHandle {
    return this.client.subscribe(["oracle:lazer", "trades:1", "trades:2", "trades:3", "trades:4"], (frame) => {
      if (frame.type === "trade" && typeof frame.data === "object" && frame.data !== null) {
        const t = frame.data as { taker?: string; maker?: string };
        if (t.taker) onMarginDiscovered(t.taker);
        if (t.maker) onMarginDiscovered(t.maker);
      }
    });
  }
}

export function buildMarketSnapshotsFromBundles(
  bundles: readonly DecodedMarketBundle[],
): {
  parametricMarkets: ParametricMarketSnapshot[];
  dcrMarkets: DcrMarketSnapshot[];
  marketIdByGroup: Map<number, number>;
  feedToMarketIds: Map<number, number[]>;
} {
  const parametricMarkets: ParametricMarketSnapshot[] = [];
  const dcrMarkets: DcrMarketSnapshot[] = [];
  const marketIdByGroup = new Map<number, number>();
  const feedToMarketIds = new Map<number, number[]>();

  for (const b of bundles) {
    const s = b.state;
    if (!marketIdByGroup.has(s.riskGroupId)) {
      marketIdByGroup.set(s.riskGroupId, s.marketId);
    }
    if (s.pythLazerFeedId > 0) {
      const list = feedToMarketIds.get(s.pythLazerFeedId) ?? [];
      list.push(s.marketId);
      feedToMarketIds.set(s.pythLazerFeedId, list);
    }
    const simplexMeta = s.isSimplexMarket
      ? {
          enabled: true,
          groupId: s.simplexGroupId,
          nOutcomes: s.simplexNOutcomes,
          outcomeIdx: s.simplexOutcomeIdx,
          anchorMarketId: s.simplexAnchorMktId,
        }
      : undefined;
    if (s.resolutionKind === 1) {
      parametricMarkets.push({
        marketId: s.marketId,
        marketPubkey: b.pubkey.toBase58(),
        resolutionKind: s.resolutionKind,
        marketStatus: s.marketStatus,
        pythLazerFeedId: s.pythLazerFeedId,
        expiryTsS: s.expiryTsS,
        lastLazerTsUs: s.lastLazerTsUs,
        parametricStrikeQ64: s.parametricStrikeQ64,
        comparisonOp: s.comparisonOp,
        upperStrikeMicroUsdc: s.isSimplexMarket ? s.upperStrikeMicroUsdc : undefined,
        simplexSettledSpotMicro: s.isSimplexMarket ? s.simplexSettledSpotMicro : undefined,
        expiryPrintFrozen: s.expiryPrintFrozen,
        simplex: simplexMeta,
      });
    } else if (s.resolutionKind === 2) {
      dcrMarkets.push({
        marketId: s.marketId,
        marketPubkeyStr: b.pubkey.toBase58(),
        marketPubkeyBytes: b.pubkey.toBytes(),
        resolutionKind: s.resolutionKind,
        dcrState: s.dcrState,
        marketStatus: s.marketStatus,
        expiryTsS: s.expiryTsS,
        lastLazerTsUs: s.lastLazerTsUs,
        resolutionSpecHash: s.resolutionSpecHash,
        vwapPrice300sBps: s.vwapPrice300sBps,
        openInterestLots: s.openInterestLots,
        oiWindowStartLots: s.oiWindowStartLots,
        fastTrackUnlockTsS: s.fastTrackUnlockTsS,
        proposedOutcomeBps: s.proposedOutcomeBps,
        simplex: simplexMeta,
      });
    }
  }

  return { parametricMarkets, dcrMarkets, marketIdByGroup, feedToMarketIds };
}

export { ED25519_PROGRAM_ID, PROGRAM_ID, bytesToHex };
