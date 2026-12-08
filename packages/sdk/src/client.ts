import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import type {
  CommunityMarketMetadataV1,
  DefiNavFeedsResponseDto,
  GatewayDemoAccountsResponse,
  GatewayFaucetRequest,
  GatewayFaucetResponse,
  GatewayHealthResponse,
  GatewayMakerResolveResponse,
  GatewayMarginResponse,
  GatewayMarketBookResponse,
  GatewayMarketDto,
  GatewayTxInstructionDto,
  GatewayTxRequest,
  GatewayTxResponse,
  GatewayTxSignatureDto,
  GatewayTxSignerInput,
  GatewayWsFrame,
  GenesisAuctionsResponseDto,
  GenesisBidDto,
  GenesisVrfProofResponseDto,
  ImportWikimediaMediaRequest,
  ImportWikimediaMediaResponse,
  NextMarketIdResponse,
  RegisterMarketMetadataRequest,
  RegisterMarketMetadataResponse,
  RfqQuoteRequestDto,
  RfqQuoteResponseDto,
  StructuredReceiptDto,
  StructuredSeriesResponseDto,
  TranchesResponseDto,
  UploadMarketMediaResponse,
  WatcherReadinessDto,
  WikimediaMediaSearchResponse,
  WithdrawTicketDto,
  WsChannelTopic,
} from "./api-types.js";
import {
  EQ_OP_FUNDING_RATE_EMA,
  ESTIMATED_LP_POS_RENT_LAMPORTS,
  ESTIMATED_MARKET_RENT_LAMPORTS,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MICRO_MIN_BOND_MICRO_USDC,
  MICRO_MIN_MARKET_ID,
  RESOLUTION_PERPETUAL,
  SLAB_ALLOC_TX_COUNT,
  SLAB_REALLOC_STEP_BYTES,
  type CollateralExtData,
  type FairGenesisAuctionData,
  type GenesisBidReceiptData,
  type GlobalConfigAccount,
  type GovernanceTimelockAccount,
  type LiquidityVaultAccount,
  type LpPositionAccount,
  type MarginAccountData,
  type MarketStateAccount,
  type NoteReceiptAccountData,
  type OpAmmPoolStateData,
  type OptionSeriesStateData,
  type SlabL2Snapshot,
  type StructuredNoteSeriesData,
  type TrancheVaultStateData,
  type WithdrawNoticeTicketData,
  aggregateSlabL2Depth,
  decodeCollateralExt,
  decodeFairGenesisAuction,
  decodeGenesisBidReceipt,
  decodeGlobalConfig,
  decodeGovernanceTimelock,
  decodeLiquidityVault,
  decodeLpPosition,
  decodeMarginAccount,
  decodeMarketState,
  decodeMeridianErrorMessage,
  decodeNoteReceiptAccount,
  decodeOpAmmPoolState,
  decodeOptionSeriesState,
  decodeStructuredNoteSeries,
  decodeTrancheVaultState,
  decodeWithdrawNoticeTicket,
} from "./codecs.js";
import {
  type AtomicPairFlowArgs,
  type CancelOrderArgs,
  type ContingentPerpInitExt,
  type ConvertNegRiskSimplexArgs,
  type ExecuteHybridTradeArgs,
  type InitOrFundLiquidityVaultArgs,
  type ManageMicroSlabArgs,
  type MarketEquationInitExt,
  type MicroSlabInitExt,
  type PlaceMakerOrderArgs,
  type PythLazerFeedInput,
  type SimplexMarketInitExt,
  buildAtomicPairFlowInstruction,
  buildBatchUpdateMarketInstruction,
  buildCancelGenesisBidInstruction,
  buildCancelOrderInstruction,
  buildCancelUpToTickInstruction,
  buildChallengeDcrProposalInstruction,
  buildClaimTeeBondInstruction,
  buildClaimVestedGenesisTokensInstruction,
  buildCommitGenesisBidInstruction,
  buildConvertNegRiskSimplexInstruction,
  buildDepositOrWithdrawMarginInstruction,
  buildEarlySellGenesisAllocationInstruction,
  buildEd25519SigVerifyInstruction,
  buildExecuteHybridTradeInstruction,
  buildFinalizeDcrResolutionInstruction,
  buildInitMarketAndSlabInstruction,
  buildInitOrFundLiquidityVaultInstruction,
  buildLiquidateCollarStopInstruction,
  buildLiquidatePartialSpanInstruction,
  buildManageCollateralExtInstruction,
  buildManageMicroSlabInstruction,
  buildManageTrancheVaultInstruction,
  buildMintStructuredNoteInstruction,
  buildOpenTranchedCollarInstruction,
  buildPlaceMakerOrderInstruction,
  buildProvidePmAmmLiquidityInstruction,
  buildRedeemResolvedOutcomeInstruction,
  buildRedeemStructuredNoteInstruction,
  buildReduceOrderQtyInstruction,
  buildRequestNoteExitNoticeInstruction,
  buildSetBamAceConfigInstruction,
  buildSetTrancheTvlCapInstruction,
  buildSettleContingentPerpInstruction,
  buildSettleParametricMarketInstruction,
  buildSubmitDcrFastTrackInstruction,
  buildSyncPythLazerAndJitoInstruction,
  encodePythLazerMessage,
  encodeRpiVrfAttestationMessageV2,
  hashSha256,
  signEd25519,
} from "./instructions.js";
import {
  COLLATERAL_EXT_SIZE,
  COLL_EXT_SUBOP_PLEDGE,
  COLL_EXT_SUBOP_UNPLEDGE,
  DISC_MARKET_STATE,
  MARGIN_ACCOUNT_SIZE,
  MARKET_STATE_SIZE,
  NO_ED25519_IX,
  ORDERBOOK_SLAB_SIZE,
  TRANCHE_SUBOP_DEPOSIT,
  TRANCHE_SUBOP_EXECUTE_WITHDRAW,
  TRANCHE_SUBOP_REQUEST_WITHDRAW,
} from "./constants.js";
import {
  PROGRAM_ID,
  PYTH_LAZER_STORAGE_ID,
  SPL_TOKEN_PROGRAM_ID,
  STRUCTURED_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  deriveAssociatedTokenAddress,
  deriveAuctionAuthPda,
  deriveCollateralExtPda,
  deriveCollateralVaultPda,
  deriveFairGenesisPda,
  deriveGenesisBidPda,
  deriveGenesisTokenVaultPda,
  deriveGenesisUsdcVaultPda,
  deriveGlobalConfigPda,
  deriveGovernanceTimelockPda,
  deriveJitoSolVaultPda,
  deriveLiquidityVaultPda,
  deriveLpPositionPda,
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveMarketUsdcVaultPda,
  deriveNoteReceiptPda,
  deriveOpAmmPoolPda,
  deriveOptionSeriesPda,
  deriveOrderbookSlabPda,
  deriveSeriesAuthPda,
  deriveSeriesMarginPda,
  deriveSeriesReceiptMintPda,
  deriveSeriesUsdcVaultPda,
  deriveSolVaultPda,
  deriveStructuredSeriesPda,
  deriveTrancheQueueEscrowPda,
  deriveTrancheReceiptMintPda,
  deriveTrancheUsdcVaultPda,
  deriveTrancheVaultPda,
  deriveUserTokenPda,
  deriveWithdrawTicketPda,
} from "./pda.js";

// ============================================================================
// PORTABLE HEX / BASE64 CODECS (Bun + Browser Safe)
// ============================================================================

const HEX_CHARS = "0123456789abcdef";

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    out += HEX_CHARS[b >> 4]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) {
    throw new Error("Invalid hex string length");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) throw new Error("Invalid hex character");
    out[i] = byte;
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function serializeInstructionToGatewayDto(
  ix: TransactionInstruction
): GatewayTxInstructionDto {
  const dataBytes = new Uint8Array(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  return {
    programId: ix.programId.toBase58(),
    accounts: ix.keys.map((k) => ({
      pubkey: k.pubkey.toBase58(),
      isSigner: k.isSigner,
      isWritable: k.isWritable,
    })),
    dataHex: bytesToHex(dataBytes),
    dataBase64: bytesToBase64(dataBytes),
  };
}

export function hashSha256Utf8(text: string): Uint8Array {
  return hashSha256(new TextEncoder().encode(text));
}

function canonicalizeJsonValue(val: unknown): unknown {
  if (val === null || typeof val !== "object") {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(canonicalizeJsonValue);
  }
  const obj = val as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalizeJsonValue(v);
    }
  }
  return sorted;
}

/**
 * Deterministic canonical JSON encoding (sorted object keys, omitting `undefined`) for
 * `CommunityMarketMetadataV1` so browser, SDK, and `indexer-api` produce byte-identical SHA-256 hashes.
 */
export function canonicalizeCommunityMetadata(
  meta: CommunityMarketMetadataV1 | Record<string, unknown>
): string {
  return JSON.stringify(canonicalizeJsonValue(meta));
}

/** 32-byte SHA-256 digest of `canonicalizeCommunityMetadata(meta)`, committed on-chain in `MarketState.resolution_spec_hash`. */
export function computeMetadataHashBytes(
  meta: CommunityMarketMetadataV1 | Record<string, unknown>
): Uint8Array {
  return hashSha256Utf8(canonicalizeCommunityMetadata(meta));
}

/** 64-char lowercase hex SHA-256 digest of `canonicalizeCommunityMetadata(meta)`. */
export function computeMetadataHashHex(
  meta: CommunityMarketMetadataV1 | Record<string, unknown>
): string {
  return bytesToHex(computeMetadataHashBytes(meta));
}

export interface BatchTxSpec {
  readonly instructions: readonly TransactionInstruction[];
  readonly label?: string;
  readonly computeUnitLimit?: number;
  readonly priorityFeeMicroLamports?: number;
  /** Optional wave number for parallel execution of disjoint PDAs (e.g. Simplex Steps 1..12). */
  readonly wave?: number;
}

export interface BatchProgressEvent {
  readonly phase: "preflight" | "signing" | "sending" | "confirming" | "complete";
  readonly step: number;
  readonly total: number;
  readonly label?: string;
  readonly signature?: string;
}

export interface SendBatchOptions extends SendInstructionsOptions {
  /** Base CU limit decremented by step index (`400_000 - idx`) so identical realloc txs have strictly unique signatures. */
  readonly baseComputeUnitLimit?: number;
  /** Maximum transactions per `signAllTransactions` popup chunk (default: `16`). */
  readonly maxChunkSize?: number;
  /** Optional progress callback for live UI deployment steppers. */
  readonly onProgress?: (evt: BatchProgressEvent) => void;
  /** Confirm each wave/tx on RPC before submitting the next (default: `true`). */
  readonly confirmEach?: boolean;
}

export interface PermissionlessMarketLegSpec {
  readonly marketId: number;
  readonly instrumentKind: number;
  readonly riskGroupId: number;
  readonly resolutionKind: number;
  readonly comparisonOp: number;
  readonly tickSizeMicroUsdc?: number;
  readonly pythLazerFeedId: number;
  readonly baseTakerFeeBps: number;
  readonly baseMakerRebateBps: number;
  readonly ammFBaseBps: number;
  readonly initMarkProbOrPriceBps: number;
  readonly lotSizeMicroUsdc: bigint;
  readonly expiryTsS: bigint;
  readonly parametricStrikeMicroUsdc: bigint;
  readonly ammInitialLLots: bigint;
  readonly initDEffMicroUsdc?: bigint;
  readonly resolutionSpecHash: Uint8Array;
  readonly simplex?: SimplexMarketInitExt;
  readonly equation?: MarketEquationInitExt;
  readonly microSlab: MicroSlabInitExt;
  readonly linkedEventMarketId?: number;
  readonly sourceMarketId?: number;
  readonly extraMarkets?: readonly PublicKey[];
}

export interface DeployPermissionlessMarketParams {
  readonly creator: PublicKey;
  readonly creatorMargin?: PublicKey;
  readonly usdcMint?: PublicKey;
  /** Single market leg or `2..=8` ordered Simplex legs (`idx = 0..N-1`). */
  readonly legs: readonly PermissionlessMarketLegSpec[];
  /** Optional Tx 0 instructions prepended before allocation (e.g. `0x42 DepositMargin` for bond). */
  readonly preInstructions?: readonly TransactionInstruction[];
  /** Skip pre-flight wallet SOL balance check (default: `false`). */
  readonly skipSolBalanceCheck?: boolean;
}

export interface DeployPermissionlessMarketResult {
  readonly ok: boolean;
  readonly marketIds: number[];
  readonly signatures: string[];
  readonly stepsExecuted: number;
  readonly resumedFromPartial: boolean;
  readonly errorMessage?: string;
}

export interface GatewayTxDigestOptions {
  aceOrdered?: boolean;
  nonce?: string;
}

let gatewayNonceSeq = 0;

/**
 * Computes the canonical domain-separated SHA-256 digest over a `GatewayTxInstructionDto[]` array,
 * binding `aceOrdered` and `nonce` to defeat instruction reordering and replay attacks (`[P1-6]`).
 */
export function computeGatewayTxDigest(
  instructions: readonly GatewayTxInstructionDto[],
  opts?: GatewayTxDigestOptions
): Uint8Array {
  const aceFlag = opts?.aceOrdered ? "1" : "0";
  const nonce = opts?.nonce ?? "";
  const lines = [`MERIDIAN_GATEWAY_TX_V2|ace=${aceFlag}|nonce=${nonce}`];
  for (const ix of instructions) {
    const rawData = ix.dataHex
      ? hexToBytes(ix.dataHex)
      : ix.dataBase64
      ? base64ToBytes(ix.dataBase64)
      : new Uint8Array(0);
    const accts = ix.accounts
      .map((a) => `${a.pubkey}:${a.isSigner ? 1 : 0}:${a.isWritable ? 1 : 0}`)
      .join(",");
    lines.push(`${ix.programId}|${accts}|${bytesToHex(rawData)}`);
  }
  return hashSha256(new TextEncoder().encode(lines.join("\n")));
}

/**
 * Produces Ed25519 `GatewayTxSignatureDto[]` signatures over `computeGatewayTxDigest(instructions, opts)`.
 */
export function signGatewayTxInstructions(
  instructions: readonly GatewayTxInstructionDto[],
  signers: ReadonlyArray<{ publicKey: { toBase58(): string }; secretKey: Uint8Array }>,
  opts?: GatewayTxDigestOptions
): GatewayTxSignatureDto[] {
  const digest = computeGatewayTxDigest(instructions, opts);
  const seen = new Set<string>();
  const out: GatewayTxSignatureDto[] = [];
  for (const s of signers) {
    const pk = s.publicKey.toBase58();
    if (seen.has(pk)) continue;
    seen.add(pk);
    const { signature } = signEd25519(digest, s.secretKey);
    out.push({ pubkey: pk, signatureHex: bytesToHex(signature) });
  }
  return out;
}

// ============================================================================
// MERIDIAN DUAL-TRANSPORT CLIENT (Local SVM Gateway + Solana Devnet v0 ALT RPC)
// ============================================================================

export type MeridianTransportMode = "gateway" | "rpc";

export interface MeridianClientConfig {
  mode?: MeridianTransportMode;
  programId?: PublicKey;
  /** `meridian-structured` program ID override (default: canonical `STRUCTURED_PROGRAM_ID`). */
  structuredProgramId?: PublicKey;
  /** Local SVM Gateway REST base URL (default: `http://localhost:4000`) */
  gatewayUrl?: string;
  /** Local SVM Gateway WebSocket URL (derived from `gatewayUrl` + `/ws` if omitted) */
  wsUrl?: string;
  /** Solana RPC URL for Devnet/Mainnet v0 ALT execution */
  rpcUrl?: string;
  /** Optional pre-configured Solana `Connection` instance for RPC mode */
  connection?: Connection;
  /** Optional Address Lookup Table addresses cached for v0 VersionedTransactions */
  lookupTableAddresses?: PublicKey[];
  /** Optional custom fetch implementation (useful in unit tests) */
  fetchFn?: typeof fetch;
  /** Optional default timeout in ms for HTTP gateway calls (default: 5000) */
  requestTimeoutMs?: number;
}

export interface WalletMessageSigner {
  publicKey: PublicKey | { toBase58(): string };
  signMessage?: (message: Uint8Array) => Promise<Uint8Array | { signature: Uint8Array }>;
  signTransaction?: (tx: VersionedTransaction) => Promise<VersionedTransaction>;
  signAllTransactions?: (txs: VersionedTransaction[]) => Promise<VersionedTransaction[]>;
}

export type MeridianWalletSigner = WalletMessageSigner;

export interface SendInstructionsOptions {
  payer?: Keypair;
  signers?: Keypair[];
  walletSigner?: WalletMessageSigner;
  lookupTables?: AddressLookupTableAccount[];
  computeUnitLimit?: number;
  priorityFeeMicroLamports?: number;
  aceOrdered?: boolean;
  nonce?: string;
}

export interface WsSubscriptionHandle {
  unsubscribe: (topics: WsChannelTopic[]) => void;
  close: () => void;
}

export class MeridianClient {
  public readonly mode: MeridianTransportMode;
  public readonly programId: PublicKey;
  public readonly structuredProgramId: PublicKey;
  public readonly gatewayUrl: string;
  public readonly wsUrl: string;
  public readonly rpcUrl: string | null;
  public readonly connection: Connection | null;
  private readonly fetchFn: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly altAddresses: PublicKey[];
  private cachedAltAccounts: AddressLookupTableAccount[] = [];

  constructor(config: MeridianClientConfig = {}) {
    this.mode =
      config.mode ?? ((config.rpcUrl || config.connection) && !config.gatewayUrl ? "rpc" : "gateway");
    this.programId = config.programId ?? PROGRAM_ID;
    this.structuredProgramId = config.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
    this.gatewayUrl = (config.gatewayUrl ?? "http://localhost:4000").replace(/\/+$/, "");
    this.wsUrl =
      config.wsUrl ??
      `${this.gatewayUrl.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://")}/ws`;
    this.rpcUrl = config.rpcUrl ?? null;
    this.connection = config.connection ?? (this.rpcUrl ? new Connection(this.rpcUrl, "confirmed") : null);
    this.fetchFn = config.fetchFn ?? fetch;
    this.requestTimeoutMs = config.requestTimeoutMs ?? 5_000;
    this.altAddresses = config.lookupTableAddresses ?? [];
  }

  // --------------------------------------------------------------------------
  // PDA DERIVATIONS
  // --------------------------------------------------------------------------

  public globalConfigPda(): PublicKey {
    return deriveGlobalConfigPda(this.programId).address;
  }

  public marketPda(marketId: number): PublicKey {
    return deriveMarketStatePda(marketId, this.programId).address;
  }

  public marketUsdcVaultPda(marketId: number): PublicKey {
    return deriveMarketUsdcVaultPda(marketId, this.programId).address;
  }

  public slabPda(marketId: number): PublicKey {
    return deriveOrderbookSlabPda(marketId, this.programId).address;
  }

  public marginPda(owner: PublicKey, subaccountId = 0): PublicKey {
    return deriveMarginAccountPda(owner, subaccountId, this.programId).address;
  }

  public liquidityVaultPda(vaultKind: number, marketId = 0): PublicKey {
    return deriveLiquidityVaultPda(vaultKind, marketId, this.programId).address;
  }

  public lpPositionPda(vaultOrMarket: PublicKey, owner: PublicKey): PublicKey {
    return deriveLpPositionPda(vaultOrMarket, owner, this.programId).address;
  }

  public solVaultPda(): PublicKey {
    return deriveSolVaultPda(this.programId).address;
  }

  public jitoSolVaultPda(): PublicKey {
    return deriveJitoSolVaultPda(this.programId).address;
  }

  public userTokenPda(owner: PublicKey, mint: PublicKey): PublicKey {
    return deriveUserTokenPda(owner, mint, this.programId).address;
  }

  // --------------------------------------------------------------------------
  // GATEWAY REST & WEBSOCKET API (`services/indexer-api`)
  // --------------------------------------------------------------------------

  private async fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const res = await this.fetchFn(`${this.gatewayUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          ...(init?.headers ?? {}),
        },
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Gateway HTTP ${res.status} on ${path}: ${text}`);
      }
      return (await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  public async getHealth(): Promise<GatewayHealthResponse> {
    return this.fetchJson<GatewayHealthResponse>("/api/health");
  }

  public async getDemoAccounts(): Promise<GatewayDemoAccountsResponse> {
    return this.fetchJson<GatewayDemoAccountsResponse>("/api/demo-accounts");
  }

  public async getMarkets(): Promise<GatewayMarketDto[]> {
    const res = await this.fetchJson<GatewayMarketDto[] | { markets: GatewayMarketDto[] }>(
      "/api/markets"
    );
    return Array.isArray(res) ? res : res.markets;
  }

  public async getMarketBook(
    marketId: number,
    opts?: { includeRaw?: boolean }
  ): Promise<GatewayMarketBookResponse> {
    const q = opts?.includeRaw ? "?raw=1" : "";
    return this.fetchJson<GatewayMarketBookResponse>(`/api/markets/${marketId}/book${q}`);
  }

  public async getMargin(
    ownerOrPubkey: PublicKey | string,
    opts?: { includeRaw?: boolean }
  ): Promise<GatewayMarginResponse> {
    const key = typeof ownerOrPubkey === "string" ? ownerOrPubkey : ownerOrPubkey.toBase58();
    const q = opts?.includeRaw ? "?raw=1" : "";
    return this.fetchJson<GatewayMarginResponse>(`/api/margin/${key}${q}`);
  }

  public async resolveMakers(
    marketId: number,
    side: "buy" | "sell" = "buy",
    maxCount = 8
  ): Promise<PublicKey[]> {
    const res = await this.fetchJson<GatewayMakerResolveResponse>(
      `/api/makers/resolve?marketId=${marketId}&side=${side}&limit=${maxCount}`
    );
    return res.makerMarginPubkeys.map((s) => new PublicKey(s));
  }

  public async requestFaucet(req: GatewayFaucetRequest): Promise<GatewayFaucetResponse> {
    return this.fetchJson<GatewayFaucetResponse>("/api/faucet", {
      method: "POST",
      body: JSON.stringify(req),
    });
  }

  public async getNextMarketId(count = 1): Promise<NextMarketIdResponse> {
    const n = Math.max(1, Math.min(8, Math.floor(count)));
    return this.fetchJson<NextMarketIdResponse>(`/api/markets/next-id?count=${n}`);
  }

  public async registerMarketMetadata(
    req: RegisterMarketMetadataRequest
  ): Promise<RegisterMarketMetadataResponse> {
    return this.fetchJson<RegisterMarketMetadataResponse>("/api/markets/metadata", {
      method: "POST",
      body: JSON.stringify(req),
    });
  }

  public async uploadMarketMedia(
    data: Uint8Array,
    mimeType = "application/octet-stream"
  ): Promise<UploadMarketMediaResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const res = await this.fetchFn(`${this.gatewayUrl}/api/markets/media`, {
        method: "POST",
        body: new Uint8Array(data),
        signal: controller.signal,
        headers: {
          "content-type": mimeType,
        },
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Gateway HTTP ${res.status} on /api/markets/media: ${text}`);
      }
      return (await res.json()) as UploadMarketMediaResponse;
    } finally {
      clearTimeout(timer);
    }
  }

  public async searchWikimediaMedia(
    query: string,
    limit = 8
  ): Promise<WikimediaMediaSearchResponse> {
    const q = encodeURIComponent(query.trim());
    const n = Math.max(1, Math.min(12, Math.floor(limit)));
    return this.fetchJson<WikimediaMediaSearchResponse>(
      `/api/markets/media/search?q=${q}&limit=${n}`
    );
  }

  public async importWikimediaMedia(
    req: ImportWikimediaMediaRequest
  ): Promise<ImportWikimediaMediaResponse> {
    return this.fetchJson<ImportWikimediaMediaResponse>("/api/markets/media/import", {
      method: "POST",
      body: JSON.stringify(req),
    });
  }

  /**
   * Resolve all active `MarketState` PDAs for one or more `MarginAccount`s (`[P1-4]`),
   * excluding `excludeMarketId` (the primary market already passed in the instruction).
   */
  public async resolveActiveExtraMarkets(
    margins: readonly PublicKey[],
    excludeMarketId?: number
  ): Promise<PublicKey[]> {
    const activeIds = new Set<number>();
    const seenMargins = new Set<string>();
    for (const marginPk of margins) {
      const mStr = marginPk.toBase58();
      if (seenMargins.has(mStr)) continue;
      seenMargins.add(mStr);

      let decoded: MarginAccountData | null = null;
      if (this.mode === "gateway") {
        try {
          const resp = await this.getMargin(marginPk, { includeRaw: true });
          if (resp.rawMarginBase64) {
            decoded = decodeMarginAccount(base64ToBytes(resp.rawMarginBase64));
          } else {
            for (const p of resp.perpPositions ?? []) {
              if (
                BigInt(p.baseLots ?? "0") !== 0n ||
                BigInt(p.lockedBidLots ?? "0") !== 0n ||
                BigInt(p.lockedAskLots ?? "0") !== 0n
              ) {
                if (p.marketId !== excludeMarketId) {
                  activeIds.add(p.marketId);
                }
              }
            }
            for (const o of resp.outcomePositions ?? []) {
              if (
                BigInt(o.yesLots ?? "0") !== 0n ||
                BigInt(o.noLots ?? "0") !== 0n ||
                BigInt(o.lockedOrderLots ?? "0") !== 0n ||
                BigInt(o.trancheTailDebtMicro ?? "0") !== 0n ||
                BigInt(o.trancheTraderCollateralMicro ?? "0") !== 0n
              ) {
                if (o.marketId !== excludeMarketId) {
                  activeIds.add(o.marketId);
                }
              }
            }
          }
        } catch {
          decoded = null;
        }
      } else if (this.connection) {
        try {
          const info = await this.connection.getAccountInfo(marginPk, "confirmed");
          if (info) {
            decoded = decodeMarginAccount(info.data);
          }
        } catch {
          decoded = null;
        }
      }
      if (!decoded) continue;

      for (const p of decoded.perpPositions) {
        if (
          p.isActive ||
          p.isAnomalyProfitSlot ||
          p.baseLots !== 0n ||
          p.quoteEntryMicroUsdc !== 0n ||
          (p.isContingentSlot && p.realizedPnlMicro !== 0n) ||
          p.lockedBidLots !== 0n ||
          p.lockedAskLots !== 0n
        ) {
          if (p.marketId !== excludeMarketId) {
            activeIds.add(p.marketId);
          }
        }
      }
      for (const o of decoded.outcomePositions) {
        if (
          o.isActive ||
          o.yesLots !== 0n ||
          o.noLots !== 0n ||
          o.lockedOrderLots !== 0n ||
          o.trancheTailDebtMicro !== 0n ||
          o.trancheTraderCollateralMicro !== 0n
        ) {
          if (o.marketId !== excludeMarketId) {
            activeIds.add(o.marketId);
          }
        }
      }
    }

    // Gate 3.8 + Gate 3.8d `[NEW-P2-3]` + Kill-Shot #1: Auto-include linked Binary event markets
    // required by Rust `verify_complete_active_markets_with_anomaly` for `PROB_WEIGHTED` Equation Perps
    // (`eqOp === 4`) and Event-Contingent Perps (`isContingentPerp`), in BOTH `"gateway"` AND `"rpc"` modes!
    if (activeIds.size > 0 || excludeMarketId !== undefined) {
      const checkIds = new Set<number>(activeIds);
      if (excludeMarketId !== undefined) checkIds.add(excludeMarketId);
      if (this.mode === "gateway") {
        try {
          const allMarkets = await this.getMarkets();
          for (const m of allMarkets) {
            if (!checkIds.has(m.marketId)) continue;
            if (
              m.equation &&
              m.equation.eqOp === 4 &&
              m.equation.linkedEventMktId >= 0 &&
              m.equation.linkedEventMktId !== excludeMarketId
            ) {
              activeIds.add(m.equation.linkedEventMktId);
            }
            if (
              m.isContingentPerp &&
              m.contingentEventMarketId &&
              m.contingentEventMarketId > 0 &&
              m.contingentEventMarketId !== excludeMarketId
            ) {
              activeIds.add(m.contingentEventMarketId);
            }
          }
        } catch {
          // Non-fatal if /api/markets unavailable in mock/custom gateway tests
        }
      } else if (this.connection && checkIds.size > 0) {
        try {
          const candidatePdas = Array.from(checkIds)
            .sort((a, b) => a - b)
            .map((id) => this.marketPda(id));
          const infos: Array<{ data: Uint8Array } | null> = [];
          if (typeof this.connection.getMultipleAccountsInfo === "function") {
            // Respect Solana RPC 100-account batch cap per getMultipleAccountsInfo request
            for (let off = 0; off < candidatePdas.length; off += 100) {
              const chunk = candidatePdas.slice(off, off + 100);
              const chunkInfos = await this.connection.getMultipleAccountsInfo(chunk, "confirmed");
              for (const ci of chunkInfos) infos.push(ci);
            }
          } else {
            const singleInfos = await Promise.all(
              candidatePdas.map((pk) => this.connection!.getAccountInfo(pk, "confirmed"))
            );
            for (const si of singleInfos) infos.push(si);
          }
          for (const info of infos) {
            if (!info || !info.data || info.data.byteLength < MARKET_STATE_SIZE) continue;
            let decodedMkt: MarketStateAccount;
            try {
              decodedMkt = decodeMarketState(info.data);
            } catch {
              continue; // Never let a single malformed/non-market account abort remaining markets
            }
            if (decodedMkt.instrumentKind === INSTRUMENT_BINARY_OUTCOME) continue;
            if (
              decodedMkt.eqOp === 4 &&
              decodedMkt.eqLinkedEventMktId >= 0 &&
              decodedMkt.eqLinkedEventMktId !== excludeMarketId
            ) {
              activeIds.add(decodedMkt.eqLinkedEventMktId);
            }
            if (
              decodedMkt.isContingentPerp &&
              decodedMkt.contingentEventMarketId > 0 &&
              decodedMkt.contingentEventMarketId !== excludeMarketId
            ) {
              activeIds.add(decodedMkt.contingentEventMarketId);
            }
          }
        } catch {
          // Non-fatal if RPC market account lookup unavailable
        }
      }
    }

    return Array.from(activeIds)
      .sort((a, b) => a - b)
      .map((id) => this.marketPda(id));
  }

  private async fetchOptionalGatewayAccountBytes(pubkey: PublicKey): Promise<Uint8Array | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    const path = `/api/accounts/${encodeURIComponent(pubkey.toBase58())}`;
    try {
      const res = await this.fetchFn(`${this.gatewayUrl}${path}`, {
        signal: controller.signal,
        headers: { accept: "application/json" },
      });
      if (res.status === 404) {
        return null;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`Gateway HTTP ${res.status} on ${path}: ${text}`);
      }
      const parsed = (await res.json()) as { base64?: string };
      if (!parsed || typeof parsed.base64 !== "string" || parsed.base64.length === 0) {
        throw new Error(`Invalid /api/accounts response for ${pubkey.toBase58()}`);
      }
      return base64ToBytes(parsed.base64);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Auto-resolve trailing `[CollateralExt(W), sourceState(R), ...]` accounts required by
   * `0x20 LiquidatePartialSpan` and `0x42 DepositOrWithdrawMargin` withdrawals when any
   * `MarginAccount` has an active pledged receipt bit (`lastHealthSlot` bit 63).
   */
  public async resolveCollateralExtAccounts(
    margins:
      | MarginAccountData
      | PublicKey
      | readonly (MarginAccountData | PublicKey)[],
    predecodedExt?: ReadonlyMap<string, CollateralExtData>
  ): Promise<PublicKey[]> {
    const inputs = Array.isArray(margins) ? margins : [margins];
    const out: PublicKey[] = [];
    const seenExt = new Set<string>();

    for (const item of inputs) {
      let decoded: MarginAccountData | null = null;
      let marginPk: PublicKey;
      if (item instanceof PublicKey) {
        marginPk = item;
        if (this.connection) {
          try {
            const info = await this.connection.getAccountInfo(marginPk, "confirmed");
            if (info?.data) decoded = decodeMarginAccount(info.data);
          } catch {
            decoded = null;
          }
        } else if (this.mode === "gateway") {
          try {
            const resp = await this.fetchJson<GatewayMarginResponse>(
              `/api/margin/${marginPk.toBase58()}?raw=1`
            );
            if (resp.rawMarginBase64) {
              decoded = decodeMarginAccount(base64ToBytes(resp.rawMarginBase64));
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.includes("HTTP 404")) {
              throw err;
            }
            const rawMarginBytes = await this.fetchOptionalGatewayAccountBytes(marginPk);
            if (rawMarginBytes && rawMarginBytes.byteLength >= MARGIN_ACCOUNT_SIZE) {
              decoded = decodeMarginAccount(rawMarginBytes);
            }
          }
        }
      } else {
        decoded = item as MarginAccountData;
        marginPk = deriveMarginAccountPda(
          decoded.ownerBytes,
          decoded.subaccountId,
          this.programId
        ).address;
      }

      if (!decoded || !decoded.hasActiveCollateralExt) continue;
      const collExtPk = deriveCollateralExtPda(marginPk, this.programId).address;
      const extKey = collExtPk.toBase58();
      if (seenExt.has(extKey)) continue;

      let collExt: CollateralExtData | null = predecodedExt?.get(extKey) ?? null;
      if (!collExt && this.connection) {
        try {
          const info = await this.connection.getAccountInfo(collExtPk, "confirmed");
          if (info?.data && info.data.byteLength >= COLLATERAL_EXT_SIZE) {
            collExt = decodeCollateralExt(info.data);
          }
        } catch {
          collExt = null;
        }
      }
      if (!collExt && this.mode === "gateway") {
        const rawExtBytes = await this.fetchOptionalGatewayAccountBytes(collExtPk);
        if (rawExtBytes && rawExtBytes.byteLength >= COLLATERAL_EXT_SIZE) {
          collExt = decodeCollateralExt(rawExtBytes);
        }
      }
      if (!collExt || collExt.pledgedAmount === 0n) continue;
      seenExt.add(extKey);
      out.push(collExtPk, new PublicKey(collExt.sourceStateBytes));
    }

    return out;
  }

  public async submitGatewayTx(req: GatewayTxRequest): Promise<GatewayTxResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const res = await this.fetchFn(`${this.gatewayUrl}/api/tx`, {
        method: "POST",
        body: JSON.stringify(req),
        signal: controller.signal,
        headers: { "content-type": "application/json" },
      });
      const text = await res.text();
      if (text.length > 0) {
        try {
          const parsed = JSON.parse(text) as Partial<GatewayTxResponse>;
          if (typeof parsed.ok === "boolean") {
            return parsed as GatewayTxResponse;
          }
        } catch {
          // Fall through if non-JSON error payload
        }
      }
      throw new Error(`Gateway HTTP ${res.status} on /api/tx: ${text}`);
    } finally {
      clearTimeout(timer);
    }
  }

  public subscribe(
    topics: WsChannelTopic[],
    onFrame: (frame: GatewayWsFrame) => void,
    onError?: (err: Event | Error) => void
  ): WsSubscriptionHandle {
    const ws = new WebSocket(this.wsUrl);
    let closed = false;

    ws.addEventListener("open", () => {
      if (!closed && topics.length > 0) {
        ws.send(JSON.stringify({ op: "subscribe", topics }));
      }
    });

    ws.addEventListener("message", (evt) => {
      try {
        const raw = typeof evt.data === "string" ? evt.data : String(evt.data);
        const frame = JSON.parse(raw) as GatewayWsFrame;
        onFrame(frame);
      } catch (err) {
        onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.addEventListener("error", (evt) => {
      onError?.(evt);
    });

    return {
      unsubscribe: (removeTopics: WsChannelTopic[]) => {
        if (!closed && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ op: "unsubscribe", topics: removeTopics }));
        }
      },
      close: () => {
        closed = true;
        try {
          ws.close();
        } catch {
          // ignore close race
        }
      },
    };
  }

  // --------------------------------------------------------------------------
  // SOLANA DEVNET RPC ZERO-COPY ACCOUNT FETCHING & v0 ALT TRANSACTIONS
  // --------------------------------------------------------------------------

  private requireConnection(): Connection {
    if (!this.connection) {
      throw new Error("Solana RPC Connection not configured (provide rpcUrl in MeridianClientConfig)");
    }
    return this.connection;
  }

  public async fetchGlobalConfig(): Promise<GlobalConfigAccount> {
    const conn = this.requireConnection();
    const info = await conn.getAccountInfo(this.globalConfigPda(), "confirmed");
    if (!info) throw new Error("GlobalConfig account not found");
    return decodeGlobalConfig(info.data);
  }

  public async fetchMarketState(marketId: number): Promise<MarketStateAccount> {
    const conn = this.requireConnection();
    const info = await conn.getAccountInfo(this.marketPda(marketId), "confirmed");
    if (!info) throw new Error(`MarketState(${marketId}) not found`);
    return decodeMarketState(info.data);
  }

  public async fetchOrderbookSlab(
    marketId: number,
    markTickBps?: number
  ): Promise<SlabL2Snapshot> {
    const conn = this.requireConnection();
    const info = await conn.getAccountInfo(this.slabPda(marketId), "confirmed");
    if (!info) throw new Error(`OrderbookSlab(${marketId}) not found`);
    return aggregateSlabL2Depth(info.data, { markTickBps });
  }

  public async fetchMarginAccount(
    owner: PublicKey,
    subaccountId = 0
  ): Promise<MarginAccountData> {
    const conn = this.requireConnection();
    const info = await conn.getAccountInfo(this.marginPda(owner, subaccountId), "confirmed");
    if (!info) throw new Error(`MarginAccount(${owner.toBase58()}) not found`);
    return decodeMarginAccount(info.data);
  }

  public async fetchLiquidityVault(
    vaultKind: number,
    marketId = 0
  ): Promise<LiquidityVaultAccount> {
    const conn = this.requireConnection();
    const info = await conn.getAccountInfo(
      this.liquidityVaultPda(vaultKind, marketId),
      "confirmed"
    );
    if (!info) throw new Error(`LiquidityVault(${vaultKind}, ${marketId}) not found`);
    return decodeLiquidityVault(info.data);
  }

  public async fetchLpPosition(
    vaultOrMarket: PublicKey,
    owner: PublicKey
  ): Promise<LpPositionAccount> {
    const conn = this.requireConnection();
    const info = await conn.getAccountInfo(
      this.lpPositionPda(vaultOrMarket, owner),
      "confirmed"
    );
    if (!info) throw new Error("LpPosition account not found");
    return decodeLpPosition(info.data);
  }

  public async resolveLookupTables(
    addresses: readonly PublicKey[] = this.altAddresses
  ): Promise<AddressLookupTableAccount[]> {
    if (addresses.length === 0) return this.cachedAltAccounts;
    const conn = this.requireConnection();
    const loaded: AddressLookupTableAccount[] = [];
    for (const addr of addresses) {
      const res = await conn.getAddressLookupTable(addr);
      if (res.value) loaded.push(res.value);
    }
    this.cachedAltAccounts = loaded;
    return loaded;
  }

  /**
   * Compile a Solana v0 VersionedTransaction using Address Lookup Tables (ALT)
   * and optional ComputeBudget instructions.
   */
  public buildV0Transaction(params: {
    payerKey: PublicKey;
    instructions: readonly TransactionInstruction[];
    recentBlockhash: string;
    lookupTables?: readonly AddressLookupTableAccount[];
    computeUnitLimit?: number;
    priorityFeeMicroLamports?: number;
    signers?: readonly Keypair[];
  }): VersionedTransaction {
    const ixs: TransactionInstruction[] = [];
    if (params.computeUnitLimit !== undefined) {
      ixs.push(ComputeBudgetProgram.setComputeUnitLimit({ units: params.computeUnitLimit }));
    }
    if (params.priorityFeeMicroLamports !== undefined) {
      ixs.push(
        ComputeBudgetProgram.setComputeUnitPrice({
          microLamports: params.priorityFeeMicroLamports,
        })
      );
    }
    ixs.push(...params.instructions);

    const msg = new TransactionMessage({
      payerKey: params.payerKey,
      recentBlockhash: params.recentBlockhash,
      instructions: ixs,
    }).compileToV0Message([...(params.lookupTables ?? this.cachedAltAccounts)]);

    const tx = new VersionedTransaction(msg);
    if (params.signers && params.signers.length > 0) {
      tx.sign([...params.signers]);
    }
    return tx;
  }

  // --------------------------------------------------------------------------
  // UNIFIED INSTRUCTION DISPATCH (`gateway` OR `rpc` v0 ALT)
  // --------------------------------------------------------------------------

  /**
   * Computes the transaction-level instruction index of the first user instruction (`preIxs[0]`,
   * e.g. `Ed25519SigVerify`) after any `ComputeBudgetProgram` instructions prepended by
   * `sendInstructions` -> `buildV0Transaction` in RPC mode (`0` in gateway mode).
   */
  public ed25519PreIxIndex(options?: SendInstructionsOptions): number {
    if (this.mode !== "rpc") return 0;
    const cuLimitIx = options?.computeUnitLimit === 0 ? 0 : 1;
    const cuPriceIx = options?.priorityFeeMicroLamports === 0 ? 0 : 1;
    return cuLimitIx + cuPriceIx;
  }

  public async sendInstructions(
    instructions: readonly TransactionInstruction[],
    options: SendInstructionsOptions = {}
  ): Promise<GatewayTxResponse> {
    if (this.mode === "gateway") {
      const dtoIxs = instructions.map(serializeInstructionToGatewayDto);
      const signers = new Set<string>();
      for (const ix of instructions) {
        for (const k of ix.keys) {
          if (k.isSigner) signers.add(k.pubkey.toBase58());
        }
      }
      const keypairSigners: Keypair[] = [];
      if (options.payer) {
        signers.add(options.payer.publicKey.toBase58());
        keypairSigners.push(options.payer);
      }
      for (const s of options.signers ?? []) {
        signers.add(s.publicKey.toBase58());
        keypairSigners.push(s);
      }

      const aceOrdered = options.aceOrdered ?? true;
      const nonce =
        options.nonce ??
        `${Date.now().toString(36)}-${(++gatewayNonceSeq).toString(36)}-${Math.random()
          .toString(16)
          .slice(2, 10)}`;

      const sigList: GatewayTxSignatureDto[] =
        keypairSigners.length > 0
          ? signGatewayTxInstructions(dtoIxs, keypairSigners, { aceOrdered, nonce })
          : [];
      const walletSignedMap = new Map<string, string>();
      if (options.walletSigner) {
        const wPk = options.walletSigner.publicKey.toBase58();
        signers.add(wPk);
        if (!sigList.some((s) => s.pubkey === wPk)) {
          if (typeof options.walletSigner.signMessage !== "function") {
            throw new Error(
              `Wallet signer ${wPk} does not implement signMessage() required for local SVM gateway mode`
            );
          }
          const digest = computeGatewayTxDigest(dtoIxs, { aceOrdered, nonce });
          const rawSig = await options.walletSigner.signMessage(digest);
          const sigBytes = rawSig instanceof Uint8Array ? rawSig : rawSig.signature;
          const sigHex = bytesToHex(sigBytes);
          sigList.push({ pubkey: wPk, signatureHex: sigHex, signature: sigHex });
          walletSignedMap.set(wPk, sigHex);
        }
      }

      const signerPayload: GatewayTxSignerInput[] = Array.from(signers).map((pk) => {
        const wSig = walletSignedMap.get(pk);
        return wSig ? { pubkey: pk, signature: wSig } : pk;
      });

      const req: GatewayTxRequest = {
        instructions: dtoIxs,
        signers: signerPayload,
        signatures: sigList.length > 0 ? sigList : undefined,
        aceOrdered,
        nonce,
      };
      return this.submitGatewayTx(req);
    }

    const conn = this.requireConnection();
    const payer = options.payer ?? (options.walletSigner ? undefined : options.signers?.[0]);
    const walletSigner = options.walletSigner;
    if (!payer && !walletSigner) {
      throw new Error("RPC mode requires payer/signers[0] Keypair or walletSigner with signTransaction()");
    }
    const payerKey = payer
      ? payer.publicKey
      : walletSigner!.publicKey instanceof PublicKey
        ? walletSigner!.publicKey
        : new PublicKey(walletSigner!.publicKey.toBase58());

    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const luts =
      options.lookupTables ??
      (this.cachedAltAccounts.length > 0
        ? this.cachedAltAccounts
        : await this.resolveLookupTables());

    const keypairSigners: Keypair[] = [...(options.signers ?? [])];
    if (payer && !keypairSigners.some((s) => s.publicKey.equals(payer.publicKey))) {
      keypairSigners.unshift(payer);
    }
    // P0-10 fix: always attach ComputeBudget limit + priority fee in RPC mode unless explicitly 0
    const cuLimit =
      options.computeUnitLimit === 0 ? undefined : (options.computeUnitLimit ?? 400_000);
    const cuPrice =
      options.priorityFeeMicroLamports === 0
        ? undefined
        : (options.priorityFeeMicroLamports ?? 5_000);
    let tx = this.buildV0Transaction({
      payerKey,
      instructions,
      recentBlockhash: blockhash,
      lookupTables: luts,
      computeUnitLimit: cuLimit,
      priorityFeeMicroLamports: cuPrice,
      signers: keypairSigners,
    });
    if (walletSigner && typeof walletSigner.signTransaction === "function") {
      tx = await walletSigner.signTransaction(tx);
    } else if (!payer) {
      throw new Error("RPC mode walletSigner must implement signTransaction(VersionedTransaction)");
    }
    try {
      const sig = await conn.sendTransaction(tx, { skipPreflight: false });
      let confirmedSlot = 0;
      if (typeof conn.confirmTransaction === "function") {
        const confirmation = await conn.confirmTransaction(
          { signature: sig, blockhash, lastValidBlockHeight },
          "confirmed"
        );
        confirmedSlot = confirmation?.context?.slot ?? 0;
        if (confirmation?.value?.err) {
          const errStr =
            typeof confirmation.value.err === "string"
              ? confirmation.value.err
              : JSON.stringify(confirmation.value.err);
          return {
            ok: false,
            slot: confirmedSlot,
            signature: sig,
            errorMessage: decodeMeridianErrorMessage(errStr),
          };
        }
      }
      return {
        ok: true,
        slot: confirmedSlot,
        signature: sig,
      };
    } catch (err) {
      throw new Error(decodeMeridianErrorMessage(err));
    }
  }

  public async sendInstruction(
    instruction: TransactionInstruction,
    options: SendInstructionsOptions = {}
  ): Promise<GatewayTxResponse> {
    return this.sendInstructions([instruction], options);
  }

  /**
   * V6.2 Resumable Multi-Tx `v0` + ALT Batch Executor.
   *
   * Solves Solana's `10 KB`-per-tx `realloc` duplicate-signature trap: each tx in a batch gets a
   * strictly distinct `ComputeBudgetProgram.setComputeUnitLimit({ units: baseCU - stepIdx })`,
   * guaranteeing unique Ed25519 signatures under a single `recentBlockhash` and enabling
   * **1 single Phantom / Backpack `signAllTransactions` popup**!
   *
   * Supports wave pipelining (`spec.wave`: txs in the same wave submit & confirm in parallel),
   * live `onProgress` reporting, and automatic blockhash-expiry recovery for remaining steps.
   */
  public async sendVersionedTransactionBatch(
    txSpecs: readonly BatchTxSpec[],
    options: SendBatchOptions = {}
  ): Promise<{ ok: boolean; signatures: string[]; lastResponse?: GatewayTxResponse; errorMessage?: string }> {
    if (txSpecs.length === 0) {
      return { ok: true, signatures: [] };
    }
    const total = txSpecs.length;
    const signatures: string[] = [];

    if (this.mode === "gateway") {
      let lastResponse: GatewayTxResponse | undefined;
      for (let i = 0; i < txSpecs.length; i += 1) {
        const spec = txSpecs[i]!;
        options.onProgress?.({ phase: "sending", step: i + 1, total, label: spec.label });
        const resp = await this.sendInstructions(spec.instructions, options);
        lastResponse = resp;
        if (!resp.ok) {
          return {
            ok: false,
            signatures,
            lastResponse,
            errorMessage: resp.errorMessage ?? resp.errorName ?? `Batch step ${i + 1} failed`,
          };
        }
        signatures.push(resp.signature);
        options.onProgress?.({
          phase: "confirming",
          step: i + 1,
          total,
          label: spec.label,
          signature: resp.signature,
        });
      }
      options.onProgress?.({ phase: "complete", step: total, total });
      return { ok: true, signatures, lastResponse };
    }

    const conn = this.requireConnection();
    const payer = options.payer ?? (options.walletSigner ? undefined : options.signers?.[0]);
    const walletSigner = options.walletSigner;
    if (!payer && !walletSigner) {
      throw new Error(
        "RPC batch mode requires payer/signers[0] Keypair or walletSigner with signAllTransactions/signTransaction"
      );
    }
    const payerKey = payer
      ? payer.publicKey
      : walletSigner!.publicKey instanceof PublicKey
        ? walletSigner!.publicKey
        : new PublicKey(walletSigner!.publicKey.toBase58());

    const luts =
      options.lookupTables ??
      (this.cachedAltAccounts.length > 0
        ? this.cachedAltAccounts
        : await this.resolveLookupTables());
    const keypairSigners: Keypair[] = [...(options.signers ?? [])];
    if (payer && !keypairSigners.some((s) => s.publicKey.equals(payer.publicKey))) {
      keypairSigners.unshift(payer);
    }
    const baseCu = options.baseComputeUnitLimit ?? options.computeUnitLimit ?? 400_000;
    const maxChunkSize = Math.max(1, options.maxChunkSize ?? 16);
    const confirmEach = options.confirmEach ?? true;

    let cursor = 0;
    let blockhashRetries = 0;
    while (cursor < txSpecs.length) {
      const chunkEnd = Math.min(txSpecs.length, cursor + maxChunkSize);
      const chunkSpecs = txSpecs.slice(cursor, chunkEnd);
      const with429Retry = async <T>(fn: () => Promise<T>): Promise<T> => {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          try {
            return await fn();
          } catch (e) {
            const m = e instanceof Error ? e.message : String(e);
            if (!m.includes("429") && !m.toLowerCase().includes("too many requests")) throw e;
            await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
          }
        }
        return fn();
      };
      const confirmSig = async (sig: string): Promise<void> => {
        if (typeof conn.getSignatureStatuses === "function") {
          for (let poll = 0; poll < 45; poll += 1) {
            const statusResp = await with429Retry(() => conn.getSignatureStatuses([sig]));
            const st = statusResp?.value?.[0];
            if (st?.err) {
              throw new Error(`Transaction ${sig} failed on-chain: ${JSON.stringify(st.err)}`);
            }
            if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") {
              return;
            }
            await new Promise((r) => setTimeout(r, 700));
          }
        }
        await with429Retry(() =>
          conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed")
        );
      };
      const { blockhash, lastValidBlockHeight } = await with429Retry(() =>
        conn.getLatestBlockhash("confirmed")
      );

      const unsignedTxs = chunkSpecs.map((spec, localIdx) => {
        const globalIdx = cursor + localIdx;
        // Distinct CU limit per tx guarantees strictly unique wire message & signature under shared blockhash!
        const cuUnits = Math.max(50_000, (spec.computeUnitLimit ?? baseCu) - (globalIdx % 1_000));
        return this.buildV0Transaction({
          payerKey,
          instructions: spec.instructions,
          recentBlockhash: blockhash,
          lookupTables: luts,
          computeUnitLimit: cuUnits,
          priorityFeeMicroLamports: spec.priorityFeeMicroLamports ?? options.priorityFeeMicroLamports,
          signers: keypairSigners,
        });
      });

      options.onProgress?.({
        phase: "signing",
        step: cursor + 1,
        total,
        label:
          chunkSpecs.length > 1
            ? `Approve ${chunkSpecs.length} transactions in wallet`
            : chunkSpecs[0]?.label,
      });

      let signedTxs: VersionedTransaction[];
      if (walletSigner) {
        if (typeof walletSigner.signAllTransactions === "function") {
          signedTxs = await walletSigner.signAllTransactions(unsignedTxs);
        } else if (typeof walletSigner.signTransaction === "function") {
          signedTxs = [];
          for (const tx of unsignedTxs) {
            signedTxs.push(await walletSigner.signTransaction(tx));
          }
        } else if (payer) {
          signedTxs = unsignedTxs;
        } else {
          throw new Error(
            "RPC batch walletSigner must implement signAllTransactions() or signTransaction()"
          );
        }
      } else {
        signedTxs = unsignedTxs;
      }

      // Group contiguous chunk entries that share the same numeric `wave` so disjoint Simplex reallocs run in parallel!
      let localIdx = 0;
      let blockhashExpired = false;
      while (localIdx < signedTxs.length) {
        const currentWave = chunkSpecs[localIdx]?.wave;
        let waveEnd = localIdx + 1;
        if (currentWave !== undefined) {
          while (waveEnd < signedTxs.length && chunkSpecs[waveEnd]?.wave === currentWave) {
            waveEnd += 1;
          }
        }
        const waveCount = waveEnd - localIdx;
        try {
          if (waveCount === 1) {
            const globalStep = cursor + localIdx + 1;
            const spec = chunkSpecs[localIdx]!;
            options.onProgress?.({
              phase: "sending",
              step: globalStep,
              total,
              label: spec.label,
            });
            const sig = await with429Retry(() =>
              conn.sendTransaction(signedTxs[localIdx]!, {
                skipPreflight: false,
                maxRetries: 3,
              })
            );
            if (confirmEach) {
              await confirmSig(sig);
            }
            signatures.push(sig);
            options.onProgress?.({
              phase: "confirming",
              step: globalStep,
              total,
              label: spec.label,
              signature: sig,
            });
            localIdx += 1;
          } else {
            const waveResults = await Promise.all(
              Array.from({ length: waveCount }, async (_, j) => {
                const idx = localIdx + j;
                const globalStep = cursor + idx + 1;
                const spec = chunkSpecs[idx]!;
                options.onProgress?.({
                  phase: "sending",
                  step: globalStep,
                  total,
                  label: spec.label,
                });
                const sig = await conn.sendTransaction(signedTxs[idx]!, {
                  skipPreflight: false,
                  maxRetries: 3,
                });
                if (confirmEach) {
                  await conn.confirmTransaction(
                    { signature: sig, blockhash, lastValidBlockHeight },
                    "confirmed"
                  );
                }
                options.onProgress?.({
                  phase: "confirming",
                  step: globalStep,
                  total,
                  label: spec.label,
                  signature: sig,
                });
                return sig;
              })
            );
            signatures.push(...waveResults);
            localIdx = waveEnd;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isBhErr =
            msg.includes("Blockhash not found") ||
            msg.includes("block height exceeded") ||
            msg.includes("BlockheightExceeded");
          if (isBhErr && blockhashRetries < 3) {
            blockhashRetries += 1;
            cursor += localIdx;
            blockhashExpired = true;
            break;
          }
          return { ok: false, signatures, errorMessage: msg };
        }
      }
      if (!blockhashExpired) {
        cursor = chunkEnd;
      }
    }

    options.onProgress?.({ phase: "complete", step: total, total });
    return {
      ok: true,
      signatures,
      lastResponse: { ok: true, slot: 0, signature: signatures[signatures.length - 1] ?? "" },
    };
  }

  /**
   * V6.2 High-Level Permissionless Market Deployer (all 6 market types + multi-leg Simplex).
   *
   * - Inspects existing `MarketState` & `OrderbookSlab` lengths on-chain for crash-proof resumability
   *   (`remainingSteps = ceil((131_072 - curSlabLen) / 10_240)`).
   * - Verifies wallet SOL balance covers rent BEFORE Step 1 so rent is never stranded.
   * - Pipelines Steps `1..12` in parallel waves across multi-leg Simplex clusters (`disjoint PDAs`),
   *   then runs Step `13` (final initialization) strictly sequentially (`idx = 0..N-1`).
   */
  public async deployPermissionlessMarket(
    params: DeployPermissionlessMarketParams,
    options: SendBatchOptions = {}
  ): Promise<DeployPermissionlessMarketResult> {
    if (params.legs.length === 0) {
      return {
        ok: false,
        marketIds: [],
        signatures: [],
        stepsExecuted: 0,
        resumedFromPartial: false,
        errorMessage: "At least one market leg is required",
      };
    }

    const sortedLegs = [...params.legs].sort(
      (a, b) => (a.simplex?.simplexOutcomeIdx ?? 0) - (b.simplex?.simplexOutcomeIdx ?? 0)
    );
    const marketIds = sortedLegs.map((l) => l.marketId);
    options.onProgress?.({
      phase: "preflight",
      step: 0,
      total: sortedLegs.length * SLAB_ALLOC_TX_COUNT,
      label: "Checking wallet balance & on-chain state",
    });

    // Build exact 0x01 TransactionInstruction for every leg
    const builtLegs = sortedLegs.map((leg) => {
      const mktPda = deriveMarketStatePda(leg.marketId, this.programId);
      const slabPda = deriveOrderbookSlabPda(leg.marketId, this.programId);
      const vaultPda = deriveMarketUsdcVaultPda(leg.marketId, this.programId);
      const creatorMargin =
        params.creatorMargin ??
        this.marginPda(params.creator, leg.microSlab.creatorSubaccountId ?? 0);
      const creatorLpPosition =
        leg.ammInitialLLots > 0n
          ? this.lpPositionPda(mktPda.address, params.creator)
          : undefined;
      const anchorMarket =
        leg.simplex && leg.simplex.simplexOutcomeIdx > 0
          ? this.marketPda(leg.simplex.simplexAnchorMarketId)
          : undefined;
      const isFundingOp5 = leg.equation?.eqOp === EQ_OP_FUNDING_RATE_EMA;
      const srcId =
        leg.sourceMarketId ?? (isFundingOp5 ? leg.equation!.linkedEventMktId : undefined);
      const linkedEventId =
        leg.linkedEventMarketId ??
        (leg.equation && leg.equation.eqOp === 4 ? leg.equation.linkedEventMktId : undefined);
      const ix = buildInitMarketAndSlabInstruction(
        {
          admin: params.creator,
          globalConfig: this.globalConfigPda(),
          marketState: mktPda.address,
          orderbookSlab: slabPda.address,
          usdcVault: vaultPda.address,
          creatorMargin,
          creatorLpPosition,
          anchorMarket,
          linkedEventMarket:
            linkedEventId !== undefined ? this.marketPda(linkedEventId) : undefined,
          sourceMarket: srcId !== undefined ? this.marketPda(srcId) : undefined,
          sourceSlab: srcId !== undefined ? this.slabPda(srcId) : undefined,
          extraMarkets: leg.extraMarkets,
          systemProgram: SYSTEM_PROGRAM_ID,
          usdcMint: params.usdcMint,
          tokenProgram: SPL_TOKEN_PROGRAM_ID,
        },
        {
          marketId: leg.marketId,
          instrumentKind: leg.instrumentKind,
          riskGroupId: leg.riskGroupId,
          resolutionKind: leg.resolutionKind,
          comparisonOp: leg.comparisonOp,
          bump: mktPda.bump,
          vaultBump: vaultPda.bump,
          slabBump: slabPda.bump,
          tickSizeMicroUsdc: leg.tickSizeMicroUsdc,
          pythLazerFeedId: leg.pythLazerFeedId,
          baseTakerFeeBps: leg.baseTakerFeeBps,
          baseMakerRebateBps: leg.baseMakerRebateBps,
          ammFBaseBps: leg.ammFBaseBps,
          initMarkProbOrPriceBps: leg.initMarkProbOrPriceBps,
          lotSizeMicroUsdc: leg.lotSizeMicroUsdc,
          expiryTsS: leg.expiryTsS,
          parametricStrikeMicroUsdc: leg.parametricStrikeMicroUsdc,
          ammInitialLLots: leg.ammInitialLLots,
          initDEffMicroUsdc: leg.initDEffMicroUsdc ?? 0n,
          resolutionSpecHash: leg.resolutionSpecHash,
          simplex: leg.simplex,
          equation: leg.equation,
          microSlab: leg.microSlab,
        },
        this.programId
      );
      return { leg, mktPda: mktPda.address, slabPda: slabPda.address, ix };
    });

    if (this.mode === "gateway") {
      const specs: BatchTxSpec[] = [];
      if (params.preInstructions && params.preInstructions.length > 0) {
        specs.push({ instructions: params.preInstructions, label: "Deposit bond margin" });
      }
      for (const b of builtLegs) {
        specs.push({
          instructions: [b.ix],
          label: `Initialize market #${b.leg.marketId}`,
        });
      }
      const res = await this.sendVersionedTransactionBatch(specs, options);
      return {
        ok: res.ok,
        marketIds,
        signatures: res.signatures,
        stepsExecuted: res.signatures.length,
        resumedFromPartial: false,
        errorMessage: res.errorMessage,
      };
    }

    // RPC Mode: Inspect on-chain state for resumability & SOL balance pre-flight
    const conn = this.requireConnection();
    const probeKeys: PublicKey[] = [];
    for (const b of builtLegs) {
      probeKeys.push(b.mktPda, b.slabPda);
    }
    const probeInfos = await conn.getMultipleAccountsInfo(probeKeys, "confirmed");
    let resumedFromPartial = false;
    let neededRentLamports = 0n;

    const legPlans = builtLegs.map((b, i) => {
      const mInfo = probeInfos[i * 2];
      const sInfo = probeInfos[i * 2 + 1];
      const alreadyInit =
        mInfo !== null &&
        mInfo.owner.equals(this.programId) &&
        mInfo.data.byteLength === MARKET_STATE_SIZE &&
        new DataView(mInfo.data.buffer, mInfo.data.byteOffset, 8).getBigUint64(0, true) ===
          DISC_MARKET_STATE;
      if (alreadyInit) {
        return { ...b, alreadyInit: true, remainingAllocSteps: 0, needsFinalInit: false };
      }
      const curSlabLen =
        sInfo && sInfo.owner.equals(this.programId) ? sInfo.data.byteLength : 0;
      if (curSlabLen > 0) {
        resumedFromPartial = true;
      } else {
        neededRentLamports +=
          ESTIMATED_MARKET_RENT_LAMPORTS +
          (b.leg.ammInitialLLots > 0n ? ESTIMATED_LP_POS_RENT_LAMPORTS : 0n);
      }
      const remainingTotalSteps =
        curSlabLen < ORDERBOOK_SLAB_SIZE
          ? Math.ceil((ORDERBOOK_SLAB_SIZE - curSlabLen) / SLAB_REALLOC_STEP_BYTES)
          : 1;
      // Steps 1..(remainingTotalSteps - 1) are pure slab reallocs (disjoint across Simplex legs!);
      // the final step initializes MarketState + OrderbookSlab + Vault + bond + Anchor mask.
      return {
        ...b,
        alreadyInit: false,
        remainingAllocSteps: Math.max(0, remainingTotalSteps - 1),
        needsFinalInit: true,
      };
    });

    if (!params.skipSolBalanceCheck && neededRentLamports > 0n) {
      const bal = BigInt(await conn.getBalance(params.creator, "confirmed"));
      const feeBuffer = 5_000_000n; // 0.005 SOL tx fee buffer
      if (bal < neededRentLamports + feeBuffer) {
        const reqSol = (Number(neededRentLamports + feeBuffer) / 1e9).toFixed(3);
        const curSol = (Number(bal) / 1e9).toFixed(3);
        return {
          ok: false,
          marketIds,
          signatures: [],
          stepsExecuted: 0,
          resumedFromPartial,
          errorMessage: `Insufficient Devnet SOL for 128 KB orderbook rent: need ~${reqSol} SOL, wallet has ${curSol} SOL`,
        };
      }
    }

    const batchSpecs: BatchTxSpec[] = [];
    if (params.preInstructions && params.preInstructions.length > 0) {
      batchSpecs.push({
        instructions: params.preInstructions,
        label: "Deposit USDC bond into MarginAccount",
        computeUnitLimit: 250_000,
      });
    }

    // Wave-pipelined slab realloc steps (parallel across multi-leg Simplex buckets!)
    const maxAllocSteps = legPlans.reduce((m, p) => Math.max(m, p.remainingAllocSteps), 0);
    for (let waveIdx = 0; waveIdx < maxAllocSteps; waveIdx += 1) {
      for (const plan of legPlans) {
        if (waveIdx < plan.remainingAllocSteps) {
          batchSpecs.push({
            instructions: [plan.ix],
            label: `Allocating 128 KB orderbook #${plan.leg.marketId} (step ${waveIdx + 1}/${plan.remainingAllocSteps + 1})`,
            wave: legPlans.length > 1 ? waveIdx + 1 : undefined,
          });
        }
      }
    }

    // Final initialization steps run strictly sequentially (`idx = 0..N-1`) so Anchor initializes before children!
    for (const plan of legPlans) {
      if (plan.needsFinalInit) {
        batchSpecs.push({
          instructions: [plan.ix],
          label: `Finalizing market #${plan.leg.marketId} on-chain`,
        });
      }
    }

    if (batchSpecs.length === 0) {
      return {
        ok: true,
        marketIds,
        signatures: [],
        stepsExecuted: 0,
        resumedFromPartial: true,
      };
    }

    const res = await this.sendVersionedTransactionBatch(batchSpecs, options);
    return {
      ok: res.ok,
      marketIds,
      signatures: res.signatures,
      stepsExecuted: res.signatures.length,
      resumedFromPartial,
      errorMessage: res.errorMessage,
    };
  }

  // --------------------------------------------------------------------------
  // CONVENIENCE HIGH-LEVEL TRADING & KEEPER ACTIONS
  // --------------------------------------------------------------------------

  public async initOrFundLiquidityVault(
    params: {
      adminOrFunder: PublicKey;
      vaultKind: number;
      marketId?: number;
      maxSingleMarketCapBps: number;
      maxGroupCapBps: number;
      maxUtilizationBps: number;
      depositAmountMicroUsdc: bigint;
      funderUsdcToken?: PublicKey;
      insuranceVault?: PublicKey;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marketId = params.marketId ?? 0;
    const { address: vaultPda, bump } = deriveLiquidityVaultPda(
      params.vaultKind,
      marketId,
      this.programId
    );
    const args: InitOrFundLiquidityVaultArgs = {
      vaultKind: params.vaultKind,
      bump,
      marketId,
      maxSingleMarketCapBps: params.maxSingleMarketCapBps,
      maxGroupCapBps: params.maxGroupCapBps,
      maxUtilizationBps: params.maxUtilizationBps,
      depositAmountMicroUsdc: params.depositAmountMicroUsdc,
    };
    const ix = buildInitOrFundLiquidityVaultInstruction(
      {
        adminOrFunder: params.adminOrFunder,
        globalConfig: this.globalConfigPda(),
        liquidityVault: vaultPda,
        funderUsdcToken: params.funderUsdcToken,
        insuranceVault: params.insuranceVault,
        tokenProgram: SPL_TOKEN_PROGRAM_ID,
      },
      args,
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async depositOrWithdrawMargin(
    params: {
      owner: PublicKey;
      subaccountId?: number;
      isDeposit: boolean;
      assetId: 0 | 1 | 2;
      amount: bigint;
      userTokenAccount?: PublicKey;
      vaultTokenAccount?: PublicKey;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marginAccount = this.marginPda(params.owner, params.subaccountId ?? 0);
    let userTokenAccount = params.userTokenAccount;
    let vaultTokenAccount = params.vaultTokenAccount;

    // `[R3-P2-2]`: Auto-derive SOL custody accounts (`owner` + `solVaultPda()`) for `assetId === 1`
    // in both gateway and RPC modes; in `"gateway"` mode auto-provision zero-grant ATAs on
    // withdrawals when SPL custody accounts are omitted; in `"rpc"` mode throw a clear error on
    // SPL withdrawals missing explicit custody accounts.
    if (params.assetId === 1) {
      if (this.mode === "gateway" && params.isDeposit && (!userTokenAccount || !vaultTokenAccount)) {
        const faucet = await this.requestFaucet({
          owner: params.owner.toBase58(),
          solLamports: params.amount > 0n ? String(params.amount + 20_000_000n) : undefined,
        });
        userTokenAccount = userTokenAccount ?? params.owner;
        vaultTokenAccount = vaultTokenAccount ?? new PublicKey(faucet.solVault);
      } else {
        userTokenAccount = userTokenAccount ?? params.owner;
        vaultTokenAccount = vaultTokenAccount ?? this.solVaultPda();
      }
    } else if (!userTokenAccount || !vaultTokenAccount) {
      if (this.mode === "gateway") {
        const faucet = await this.requestFaucet({
          owner: params.owner.toBase58(),
          usdcAmountMicro:
            params.isDeposit && params.assetId === 0 && params.amount > 0n
              ? String(params.amount)
              : "0",
          solLamports: "0",
          jitosolAmountLamports:
            params.isDeposit && params.assetId === 2 && params.amount > 0n
              ? String(params.amount)
              : "0",
        });
        if (params.assetId === 0) {
          userTokenAccount = userTokenAccount ?? new PublicKey(faucet.userUsdcAccount);
          vaultTokenAccount = vaultTokenAccount ?? new PublicKey(faucet.insuranceVault);
        } else {
          userTokenAccount = userTokenAccount ?? new PublicKey(faucet.userJitosolAccount);
          vaultTokenAccount = vaultTokenAccount ?? new PublicKey(faucet.jitosolVault);
        }
      } else if (!params.isDeposit) {
        throw new Error(
          `[MeridianClient] RPC mode SPL withdrawal (assetId=${params.assetId}) requires explicit userTokenAccount and vaultTokenAccount custody accounts.`
        );
      }
    }

    // `[G5-P1-3]`: Auto-resolve `extraMarkets` on ALL withdrawals AND on SOL/JitoSOL deposits
    // (`assetId === 1 || assetId === 2`) so graduated micro-slab holders pass graduation proof!
    const extraMarkets =
      (!params.isDeposit || params.assetId === 1 || params.assetId === 2) &&
      userTokenAccount &&
      vaultTokenAccount
        ? params.extraMarkets ?? (await this.resolveActiveExtraMarkets([marginAccount]))
        : params.extraMarkets;
    const collateralExtAccounts = !params.isDeposit
      ? await this.resolveCollateralExtAccounts([marginAccount])
      : undefined;

    const ix = buildDepositOrWithdrawMarginInstruction(
      {
        owner: params.owner,
        globalConfig: this.globalConfigPda(),
        marginAccount,
        userTokenAccount,
        vaultTokenAccount,
        tokenProgram: SPL_TOKEN_PROGRAM_ID,
        extraMarkets,
        collateralExtAccounts,
      },
      {
        isDeposit: params.isDeposit ? 1 : 0,
        assetId: params.assetId,
        amount: params.amount,
        subaccountId: params.subaccountId,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async placeMakerOrder(
    params: {
      trader: PublicKey;
      marginOwner?: PublicKey;
      subaccountId?: number;
      marketId: number;
      order: PlaceMakerOrderArgs;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marginOwner = params.marginOwner ?? params.trader;
    const marginAccount = this.marginPda(marginOwner, params.subaccountId ?? 0);
    const extraMarkets =
      params.extraMarkets ?? (await this.resolveActiveExtraMarkets([marginAccount], params.marketId));
    const ix = buildPlaceMakerOrderInstruction(
      {
        traderOrDelegate: params.trader,
        globalConfig: this.globalConfigPda(),
        marketState: this.marketPda(params.marketId),
        orderbookSlab: this.slabPda(params.marketId),
        marginAccount,
        extraMarkets,
      },
      params.order,
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async cancelOrder(
    params: {
      trader: PublicKey;
      marginOwner?: PublicKey;
      subaccountId?: number;
      marketId: number;
      orderSlotIdx: number;
      orderId: bigint;
      globalConfig?: PublicKey;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marginOwner = params.marginOwner ?? params.trader;
    const marginAccount = this.marginPda(marginOwner, params.subaccountId ?? 0);
    const extraMarkets =
      params.extraMarkets ??
      (await this.resolveActiveExtraMarkets([marginAccount], params.marketId));
    const ix = buildCancelOrderInstruction(
      {
        traderOrDelegate: params.trader,
        marketState: this.marketPda(params.marketId),
        orderbookSlab: this.slabPda(params.marketId),
        marginAccount,
        globalConfig: params.globalConfig,
        extraMarkets,
      },
      { orderSlotIdx: params.orderSlotIdx, orderId: params.orderId },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async cancelUpToTick(
    params: {
      trader: PublicKey;
      marginOwner?: PublicKey;
      subaccountId?: number;
      marketId: number;
      isBid: 0 | 1;
      limitTickBps: number;
      maxCancels: number;
      globalConfig?: PublicKey;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marginOwner = params.marginOwner ?? params.trader;
    const marginAccount = this.marginPda(marginOwner, params.subaccountId ?? 0);
    const extraMarkets =
      params.extraMarkets ??
      (await this.resolveActiveExtraMarkets([marginAccount], params.marketId));
    const ix = buildCancelUpToTickInstruction(
      {
        traderOrDelegate: params.trader,
        marketState: this.marketPda(params.marketId),
        orderbookSlab: this.slabPda(params.marketId),
        marginAccount,
        globalConfig: params.globalConfig,
        extraMarkets,
      },
      {
        isBid: params.isBid,
        limitTickBps: params.limitTickBps,
        maxCancels: params.maxCancels,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async reduceOrderQty(
    params: {
      trader: PublicKey;
      marginOwner?: PublicKey;
      subaccountId?: number;
      marketId: number;
      orderSlotIdx: number;
      newQtyLots: bigint;
      globalConfig?: PublicKey;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marginOwner = params.marginOwner ?? params.trader;
    const marginAccount = this.marginPda(marginOwner, params.subaccountId ?? 0);
    const extraMarkets =
      params.extraMarkets ??
      (await this.resolveActiveExtraMarkets([marginAccount], params.marketId));
    const ix = buildReduceOrderQtyInstruction(
      {
        traderOrDelegate: params.trader,
        marketState: this.marketPda(params.marketId),
        orderbookSlab: this.slabPda(params.marketId),
        marginAccount,
        globalConfig: params.globalConfig,
        extraMarkets,
      },
      { orderSlotIdx: params.orderSlotIdx, newQtyLots: params.newQtyLots },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async executeHybridTrade(
    params: {
      taker: PublicKey;
      marginOwner?: PublicKey;
      subaccountId?: number;
      marketId: number;
      trade: ExecuteHybridTradeArgs;
      makerMargins?: PublicKey[];
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marginOwner = params.marginOwner ?? params.taker;
    const takerMarginPda = this.marginPda(marginOwner, params.subaccountId ?? 0);
    let makerMargins = params.makerMargins;
    if (!makerMargins && this.mode === "gateway") {
      const isCanonicalBuy = (params.trade.side === 1) !== (params.trade.isNo === 1);
      const sideLabel = isCanonicalBuy ? "buy" : "sell";
      try {
        makerMargins = (await this.resolveMakers(params.marketId, sideLabel, 12)).filter(
          (pk) => !pk.equals(takerMarginPda)
        );
      } catch {
        makerMargins = [];
      }
    }
    const extraMarkets =
      params.extraMarkets ??
      (await this.resolveActiveExtraMarkets(
        [takerMarginPda, ...(makerMargins ?? [])],
        params.marketId
      ));
    const ix = buildExecuteHybridTradeInstruction(
      {
        takerOrDelegate: params.taker,
        globalConfig: this.globalConfigPda(),
        marketState: this.marketPda(params.marketId),
        orderbookSlab: this.slabPda(params.marketId),
        takerMargin: takerMarginPda,
        makerMargins,
        extraMarkets,
      },
      params.trade,
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async batchUpdateMarket(
    params: {
      submitter: PublicKey;
      marginOwner?: PublicKey;
      subaccountId?: number;
      marketId: number;
      cancels?: readonly CancelOrderArgs[];
      posts?: readonly PlaceMakerOrderArgs[];
      takes?: readonly ExecuteHybridTradeArgs[];
      makerMargins?: readonly PublicKey[];
      extraMarkets?: readonly PublicKey[];
      sysvarInstructions?: PublicKey;
      coSigners?: readonly PublicKey[];
      vrfIxIdx?: number;
      /**
       * Optional hardened V2 TEE-VRF Ed25519 attestation config (`Invention #3A/#3B`, `[P0-7]`).
       * Automatically builds the `0x41` batch payload first, computes `sha256(batch_payload)`,
       * prepends the multi-signer `Ed25519SigVerify` instruction over `MERIDIAN_RPI_V2\0` (96 B),
       * appends all TEE pubkeys to `coSigners`, includes `SYSVAR_INSTRUCTIONS_ID`, and sets `vrfIxIdx = 0`.
       */
      vrfAttestation?: {
        /** Preferred: M-of-5 TEE enclave secret keys (`>= quorum_threshold`, each 32 B seed or 64 B keypair). */
        teeSignerSecretKeys32?: readonly Uint8Array[];
        /** Legacy single-signer convenience fallback (used when `teeSignerSecretKeys32` is omitted). */
        teeSignerSecretKey32?: Uint8Array;
        slot: bigint;
        vrfBatchSeq: bigint;
      };
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marginOwner = params.marginOwner ?? params.submitter;
    const primaryMargin = this.marginPda(marginOwner, params.subaccountId ?? 0);
    const marketState = this.marketPda(params.marketId);
    const extraMarkets =
      params.extraMarkets ??
      (await this.resolveActiveExtraMarkets(
        [primaryMargin, ...(params.makerMargins ?? [])],
        params.marketId
      ));

    const preIxs: TransactionInstruction[] = [];
    const coSigners: PublicKey[] = [...(params.coSigners ?? [])];
    const hasVrfAtt = Boolean(params.vrfAttestation);
    const vrfIxIdx = hasVrfAtt ? this.ed25519PreIxIndex(options) : params.vrfIxIdx;
    const sysvarInstructions = hasVrfAtt
      ? (params.sysvarInstructions ?? SYSVAR_INSTRUCTIONS_ID)
      : params.sysvarInstructions;

    // Build `0x41` payload first so `MERIDIAN_RPI_V2\0` binds `sha256(batch_payload)` (`ix.data.subarray(1)`).
    const draftIx = buildBatchUpdateMarketInstruction(
      {
        submitter: params.submitter,
        globalConfig: this.globalConfigPda(),
        marketState,
        orderbookSlab: this.slabPda(params.marketId),
        primaryMargin,
        makerMargins: params.makerMargins,
        extraMarkets,
        sysvarInstructions,
        coSigners,
      },
      {
        cancels: params.cancels,
        posts: params.posts,
        takes: params.takes,
        vrfIxIdx,
      },
      this.programId
    );

    let sendOptions: SendInstructionsOptions | undefined = options;
    if (params.vrfAttestation) {
      const secretKeys =
        params.vrfAttestation.teeSignerSecretKeys32 &&
        params.vrfAttestation.teeSignerSecretKeys32.length > 0
          ? params.vrfAttestation.teeSignerSecretKeys32
          : params.vrfAttestation.teeSignerSecretKey32
            ? [params.vrfAttestation.teeSignerSecretKey32]
            : [];
      if (secretKeys.length === 0) {
        throw new Error("vrfAttestation requires at least one TEE signer secret key");
      }
      // `[NEW-P1-1]`: Rust `process_batch_update_market` hashes `payload[..base_len]`
      // = `ix.data.subarray(1, ix.data.byteLength - 1)` (excluding BOTH opcode `0x41` AND trailing `vrfIxIdx`).
      const batchPayload = new Uint8Array(
        draftIx.data.buffer,
        draftIx.data.byteOffset + 1,
        Math.max(0, draftIx.data.byteLength - 2)
      );
      const msg = encodeRpiVrfAttestationMessageV2({
        marketPubkey: marketState,
        slot: params.vrfAttestation.slot,
        vrfBatchSeq: params.vrfAttestation.vrfBatchSeq,
        batchPayload,
      });
      const edEntries: Array<{ publicKey: Uint8Array; signature: Uint8Array; message: Uint8Array }> =
        [];
      for (let i = 0; i < secretKeys.length; i += 1) {
        const sk = secretKeys[i]!;
        const signed = signEd25519(msg, sk);
        edEntries.push({ publicKey: signed.publicKey, signature: signed.signature, message: msg });
        // Only `secretKeys[0]` (`first_pk`) is required as a top-level tx co-signer by Rust `0x41`;
        // attach its `Keypair` to `sendOptions.signers` and do NOT add unsigned `secretKeys[1..]` to `coSigners`.
        if (i === 0) {
          const primaryTeeKp =
            sk.length === 64 ? Keypair.fromSecretKey(sk) : Keypair.fromSeed(sk);
          const primaryTeePk = primaryTeeKp.publicKey;
          if (!primaryTeePk.equals(params.submitter) && !coSigners.some((k) => k.equals(primaryTeePk))) {
            coSigners.push(primaryTeePk);
          }
          const existingSigners = options?.signers ?? [];
          const hasKp =
            (options?.payer && options.payer.publicKey.equals(primaryTeePk)) ||
            existingSigners.some((s) => s.publicKey.equals(primaryTeePk));
          sendOptions = hasKp
            ? options
            : { ...(options ?? {}), signers: [...existingSigners, primaryTeeKp] };
        }
      }
      preIxs.push(buildEd25519SigVerifyInstruction(edEntries));
    }

    const ix =
      preIxs.length > 0
        ? buildBatchUpdateMarketInstruction(
            {
              submitter: params.submitter,
              globalConfig: this.globalConfigPda(),
              marketState,
              orderbookSlab: this.slabPda(params.marketId),
              primaryMargin,
              makerMargins: params.makerMargins,
              extraMarkets,
              sysvarInstructions,
              coSigners,
            },
            {
              cancels: params.cancels,
              posts: params.posts,
              takes: params.takes,
              vrfIxIdx,
            },
            this.programId
          )
        : draftIx;
    return preIxs.length > 0
      ? this.sendInstructions([...preIxs, ix], sendOptions)
      : this.sendInstruction(ix, sendOptions);
  }

  public async providePmAmmLiquidity(
    params: {
      lpOwner: PublicKey;
      subaccountId?: number;
      marketId: number;
      isDeposit: boolean;
      shareAmount: bigint;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marketPda = this.marketPda(params.marketId);
    const marginAccount = this.marginPda(params.lpOwner, params.subaccountId ?? 0);
    const extraMarkets = params.isDeposit
      ? params.extraMarkets ?? (await this.resolveActiveExtraMarkets([marginAccount], params.marketId))
      : params.extraMarkets;
    const ix = buildProvidePmAmmLiquidityInstruction(
      {
        lpOwner: params.lpOwner,
        marketState: marketPda,
        marginAccount,
        lpPosition: this.lpPositionPda(marketPda, params.lpOwner),
        globalConfig: this.globalConfigPda(),
        extraMarkets,
      },
      { isDeposit: params.isDeposit ? 1 : 0, shareAmount: params.shareAmount },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async openTranchedCollar(
    params: {
      trader: PublicKey;
      marginOwner?: PublicKey;
      subaccountId?: number;
      marketId: number;
      lots: bigint;
      floorBps: number;
      limitPriceBps: number;
      juniorTailVault?: PublicKey;
      makerMargins?: PublicKey[];
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marginOwner = params.marginOwner ?? params.trader;
    const traderMarginPda = this.marginPda(marginOwner, params.subaccountId ?? 0);
    let makerMargins = params.makerMargins;
    if (!makerMargins && this.mode === "gateway") {
      try {
        makerMargins = (await this.resolveMakers(params.marketId, "buy", 12)).filter(
          (pk) => !pk.equals(traderMarginPda)
        );
      } catch {
        makerMargins = [];
      }
    }
    const extraMarkets =
      params.extraMarkets ??
      (await this.resolveActiveExtraMarkets(
        [traderMarginPda, ...(makerMargins ?? [])],
        params.marketId
      ));
    const ix = buildOpenTranchedCollarInstruction(
      {
        trader: params.trader,
        globalConfig: this.globalConfigPda(),
        marketState: this.marketPda(params.marketId),
        orderbookSlab: this.slabPda(params.marketId),
        traderMargin: traderMarginPda,
        juniorTailVault: params.juniorTailVault ?? this.liquidityVaultPda(1, 0),
        makerMargins,
        extraMarkets,
      },
      {
        lots: params.lots,
        floorBps: params.floorBps,
        limitPriceBps: params.limitPriceBps,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async liquidatePartialSpan(
    params: {
      liquidator: PublicKey;
      liquidateeMargin: PublicKey;
      liquidatorMargin?: PublicKey;
      subaccountId?: number;
      marketId: number;
      targetGroup: number;
      maxLots: bigint;
      /** Set `true` for Gate 5 `#7` Micro-Slab `0x20` layout (omits `backstopMlpVault`, trailing markets start at `[6]`). */
      isMicroSlab?: boolean;
      backstopMlpVault?: PublicKey;
      juniorTailVault?: PublicKey;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const liquidatorMargin =
      params.liquidatorMargin ?? this.marginPda(params.liquidator, params.subaccountId ?? 0);
    const extraMarkets =
      params.extraMarkets ??
      (await this.resolveActiveExtraMarkets(
        [params.liquidateeMargin, liquidatorMargin],
        params.marketId
      ));
    const collateralExtAccounts = await this.resolveCollateralExtAccounts([
      params.liquidateeMargin,
      liquidatorMargin,
    ]);
    const omitMlp = params.isMicroSlab ?? params.marketId >= MICRO_MIN_MARKET_ID;
    const ix = buildLiquidatePartialSpanInstruction(
      {
        liquidator: params.liquidator,
        globalConfig: this.globalConfigPda(),
        marketState: this.marketPda(params.marketId),
        orderbookSlab: this.slabPda(params.marketId),
        liquidateeMargin: params.liquidateeMargin,
        liquidatorMargin,
        backstopMlpVault: omitMlp
          ? undefined
          : params.backstopMlpVault ?? this.liquidityVaultPda(0, 0),
        juniorTailVault: omitMlp ? undefined : params.juniorTailVault,
        extraMarkets,
        collateralExtAccounts,
      },
      { targetGroup: params.targetGroup, maxLots: params.maxLots },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async syncPythLazerAndJito(
    params: {
      keeper: PublicKey;
      jitoStakePool: PublicKey;
      lazerStorage?: PublicKey;
      timestampUs: bigint;
      feeds: readonly PythLazerFeedInput[];
      lazerSignerSecretKey32: Uint8Array;
      marketIds: readonly number[];
      includeSlabs?: boolean;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const msg = encodePythLazerMessage({
      timestampUs: params.timestampUs,
      feeds: params.feeds,
    });
    const signed = signEd25519(msg, params.lazerSignerSecretKey32);
    const edIx = buildEd25519SigVerifyInstruction([
      { publicKey: signed.publicKey, signature: signed.signature, message: msg },
    ]);
    const ed25519IxIdx = this.ed25519PreIxIndex(options);
    const syncIx = buildSyncPythLazerAndJitoInstruction(
      {
        keeper: params.keeper,
        globalConfig: this.globalConfigPda(),
        sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
        lazerStorage: params.lazerStorage ?? PYTH_LAZER_STORAGE_ID,
        jitoStakePool: params.jitoStakePool,
        marketUpdates: params.marketIds.map((id) => ({
          marketState: this.marketPda(id),
          orderbookSlab: (params.includeSlabs ?? true) ? this.slabPda(id) : undefined,
        })),
        extraMarkets: params.extraMarkets,
      },
      { feedCount: params.marketIds.length, ed25519IxIdx },
      this.programId
    );
    return this.sendInstructions([edIx, syncIx], options);
  }

  public async settleParametricMarket(
    params: {
      keeper: PublicKey;
      marketId: number;
      lazerStorage?: PublicKey;
      timestampUs: bigint;
      feed: PythLazerFeedInput;
      lazerSignerSecretKey32: Uint8Array;
      simplexAnchorMarket?: PublicKey;
      simplexAnchorMarketId?: number;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const msg = encodePythLazerMessage({
      timestampUs: params.timestampUs,
      feeds: [params.feed],
    });
    const signed = signEd25519(msg, params.lazerSignerSecretKey32);
    const edIx = buildEd25519SigVerifyInstruction([
      { publicKey: signed.publicKey, signature: signed.signature, message: msg },
    ]);
    const simplexAnchorMarket =
      params.simplexAnchorMarket ??
      (params.simplexAnchorMarketId !== undefined &&
      params.simplexAnchorMarketId !== params.marketId
        ? this.marketPda(params.simplexAnchorMarketId)
        : undefined);
    const ed25519IxIdx = this.ed25519PreIxIndex(options);
    const settleIx = buildSettleParametricMarketInstruction(
      {
        keeper: params.keeper,
        globalConfig: this.globalConfigPda(),
        marketState: this.marketPda(params.marketId),
        sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
        lazerStorage: params.lazerStorage ?? PYTH_LAZER_STORAGE_ID,
        simplexAnchorMarket,
      },
      { ed25519IxIdx },
      this.programId
    );
    return this.sendInstructions([edIx, settleIx], options);
  }

  public async submitDcrFastTrack(
    params: {
      proposer: PublicKey;
      marketId: number;
      proposerMarginOrUsdc?: PublicKey;
      outcomeBps: 0 | 5000 | 10000;
      evidenceHash: Uint8Array;
      ed25519Entries: ReadonlyArray<{
        publicKey: Uint8Array;
        signature: Uint8Array;
        message: Uint8Array;
      }>;
      tokenProgram?: PublicKey;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const edIx = buildEd25519SigVerifyInstruction(params.ed25519Entries);
    const proposerMarginOrUsdc =
      params.proposerMarginOrUsdc ?? this.marginPda(params.proposer, 0);
    const extraMarkets = params.tokenProgram
      ? params.extraMarkets
      : params.extraMarkets ??
        (await this.resolveActiveExtraMarkets([proposerMarginOrUsdc], params.marketId));
    const ed25519IxIdx = this.ed25519PreIxIndex(options);
    const submitIx = buildSubmitDcrFastTrackInstruction(
      {
        proposer: params.proposer,
        globalConfig: this.globalConfigPda(),
        marketState: this.marketPda(params.marketId),
        proposerMarginOrUsdc,
        marketUsdcVault: this.marketUsdcVaultPda(params.marketId),
        sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
        tokenProgram: params.tokenProgram,
        extraMarkets,
      },
      {
        outcomeBps: params.outcomeBps,
        ed25519IxIdx,
        evidenceHash: params.evidenceHash,
      },
      this.programId
    );
    return this.sendInstructions([edIx, submitIx], options);
  }

  public async challengeDcrProposal(
    params: {
      challenger: PublicKey;
      marketId: number;
      challengerMarginOrUsdc?: PublicKey;
      counterOutcomeBps: 0 | 5000 | 10000;
      tokenProgram?: PublicKey;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const challengerMarginOrUsdc =
      params.challengerMarginOrUsdc ?? this.marginPda(params.challenger, 0);
    const extraMarkets = params.tokenProgram
      ? params.extraMarkets
      : params.extraMarkets ??
        (await this.resolveActiveExtraMarkets([challengerMarginOrUsdc], params.marketId));
    const ix = buildChallengeDcrProposalInstruction(
      {
        challenger: params.challenger,
        globalConfig: this.globalConfigPda(),
        marketState: this.marketPda(params.marketId),
        challengerMarginOrUsdc,
        marketUsdcVault: this.marketUsdcVaultPda(params.marketId),
        tokenProgram: params.tokenProgram,
        extraMarkets,
      },
      { counterOutcomeBps: params.counterOutcomeBps },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async finalizeDcrResolution(
    params: {
      caller: PublicKey;
      marketId: number;
      winnerMarginOrUsdc: PublicKey;
      mode: number;
      ed25519IxIdx?: number;
      councilMerkleProof?: readonly Uint8Array[];
      insuranceVault?: PublicKey;
      tokenProgram?: PublicKey;
      simplexAnchorMarket?: PublicKey;
      simplexAnchorMarketId?: number;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const simplexAnchorMarket =
      params.simplexAnchorMarket ??
      (params.simplexAnchorMarketId !== undefined &&
      params.simplexAnchorMarketId !== params.marketId
        ? this.marketPda(params.simplexAnchorMarketId)
        : undefined);
    const ix = buildFinalizeDcrResolutionInstruction(
      {
        caller: params.caller,
        globalConfig: this.globalConfigPda(),
        marketState: this.marketPda(params.marketId),
        marketUsdcVault: this.marketUsdcVaultPda(params.marketId),
        winnerMarginOrUsdc: params.winnerMarginOrUsdc,
        insuranceVault: params.insuranceVault,
        sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
        tokenProgram: params.tokenProgram,
        simplexAnchorMarket,
      },
      {
        mode: params.mode,
        ed25519IxIdx: params.ed25519IxIdx ?? 0xff,
        councilMerkleProof: params.councilMerkleProof,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async redeemResolvedOutcome(
    params: {
      owner: PublicKey;
      subaccountId?: number;
      marketId: number;
      juniorTailVault?: PublicKey;
      includeJuniorTailVault?: boolean;
      globalConfig?: PublicKey;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const ix = buildRedeemResolvedOutcomeInstruction(
      {
        owner: params.owner,
        marketState: this.marketPda(params.marketId),
        marginAccount: this.marginPda(params.owner, params.subaccountId ?? 0),
        juniorTailVault:
          (params.includeJuniorTailVault ?? true)
            ? params.juniorTailVault ?? this.liquidityVaultPda(1, 0)
            : undefined,
        globalConfig: params.globalConfig ?? this.globalConfigPda(),
      },
      { marketId: params.marketId },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  /** Opcode 0x24: Permissionless Tranched Collar Diffusion Stop-Liquidation (`Kill-Shot #4`) */
  public async liquidateCollarStop(
    params: {
      keeper: PublicKey;
      keeperSubaccountId?: number;
      liquidateeMargin: PublicKey;
      marketId: number;
      outcomeSlotIdx: number;
      maxLots: bigint;
      juniorTailVault?: PublicKey;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const keeperMargin = this.marginPda(params.keeper, params.keeperSubaccountId ?? 0);
    const extraMarkets =
      params.extraMarkets ??
      (await this.resolveActiveExtraMarkets(
        [params.liquidateeMargin, keeperMargin],
        params.marketId
      ));
    const ix = buildLiquidateCollarStopInstruction(
      {
        keeper: params.keeper,
        globalConfig: this.globalConfigPda(),
        marketState: this.marketPda(params.marketId),
        liquidateeMargin: params.liquidateeMargin,
        keeperMargin,
        juniorTailVault: params.juniorTailVault ?? this.liquidityVaultPda(1, 0),
        extraMarkets,
      },
      {
        outcomeSlotIdx: params.outcomeSlotIdx,
        maxLots: params.maxLots,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  /** Opcode 0x44: Permissionless Event-Contingent Perpetual Settlement (`Kill-Shot #1`) */
  public async settleContingentPerp(
    params: {
      caller: PublicKey;
      contingentMarketId: number;
      eventMarketId: number;
      traderMargin: PublicKey;
      targetPerpMarketId?: number;
      includeContingentSlab?: boolean;
      globalConfig?: PublicKey;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const ix = buildSettleContingentPerpInstruction(
      {
        caller: params.caller,
        contingentMarketState: this.marketPda(params.contingentMarketId),
        eventMarketState: this.marketPda(params.eventMarketId),
        traderMargin: params.traderMargin,
        targetPerpMarketState:
          params.targetPerpMarketId !== undefined
            ? this.marketPda(params.targetPerpMarketId)
            : undefined,
        contingentOrderbookSlab: params.includeContingentSlab
          ? this.slabPda(params.contingentMarketId)
          : undefined,
        globalConfig: params.globalConfig ?? this.globalConfigPda(),
      },
      { contingentMarketId: params.contingentMarketId },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  /**
   * Kill-Shot #4: Atomic 2-leg Multi-Strike Range / Volatility Strip (`YES_{K1} + NO_{K2}`)
   * executed in a single atomic transaction with Fréchet-Simplex cross-margin netting!
   */
  public async executeRangeStrip(
    params: {
      taker: PublicKey;
      marginOwner?: PublicKey;
      subaccountId?: number;
      lowStrikeMarketId: number;
      highStrikeMarketId: number;
      lots: bigint;
      lowYesLimitBps: number;
      highNoLimitBps: number;
      tif?: number;
      lowMakerMargins?: readonly PublicKey[];
      highMakerMargins?: readonly PublicKey[];
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    if (params.lowStrikeMarketId === params.highStrikeMarketId) {
      throw new Error("Range strip requires two distinct strike markets (lowStrikeMarketId !== highStrikeMarketId)");
    }
    const marginOwner = params.marginOwner ?? params.taker;
    const takerMargin = this.marginPda(marginOwner, params.subaccountId ?? 0);
    const tif = params.tif ?? 1; // TIF_IMMEDIATE_OR_CANCEL
    const lowMarketPda = this.marketPda(params.lowStrikeMarketId);
    const highMarketPda = this.marketPda(params.highStrikeMarketId);

    let lowMakers: PublicKey[];
    if (params.lowMakerMargins) {
      lowMakers = params.lowMakerMargins.filter((pk) => !pk.equals(takerMargin));
    } else if (this.mode === "gateway") {
      try {
        lowMakers = (await this.resolveMakers(params.lowStrikeMarketId, "buy", 12)).filter(
          (pk) => !pk.equals(takerMargin)
        );
      } catch {
        lowMakers = [];
      }
    } else {
      lowMakers = [];
    }

    let highMakers: PublicKey[];
    if (params.highMakerMargins) {
      highMakers = params.highMakerMargins.filter((pk) => !pk.equals(takerMargin));
    } else if (this.mode === "gateway") {
      try {
        highMakers = (await this.resolveMakers(params.highStrikeMarketId, "sell", 12)).filter(
          (pk) => !pk.equals(takerMargin)
        );
      } catch {
        highMakers = [];
      }
    } else {
      highMakers = [];
    }

    const dedupeExtras = (list: readonly PublicKey[], exclude: PublicKey): PublicKey[] => {
      const seen = new Set<string>([exclude.toBase58()]);
      const out: PublicKey[] = [];
      for (const pk of list) {
        const b58 = pk.toBase58();
        if (!seen.has(b58)) {
          seen.add(b58);
          out.push(pk);
        }
      }
      return out;
    };

    const lowBaseExtras =
      params.extraMarkets ??
      (await this.resolveActiveExtraMarkets([takerMargin, ...lowMakers], params.lowStrikeMarketId));
    const highBaseExtras =
      params.extraMarkets ??
      (await this.resolveActiveExtraMarkets([takerMargin, ...highMakers], params.highStrikeMarketId));
    const lowExtras = dedupeExtras([...lowBaseExtras, highMarketPda], lowMarketPda);
    const highExtras = dedupeExtras([...highBaseExtras, lowMarketPda], highMarketPda);

    const leg1 = buildExecuteHybridTradeInstruction(
      {
        takerOrDelegate: params.taker,
        globalConfig: this.globalConfigPda(),
        marketState: lowMarketPda,
        orderbookSlab: this.slabPda(params.lowStrikeMarketId),
        takerMargin,
        makerMargins: lowMakers,
        extraMarkets: lowExtras,
      },
      {
        side: 1, // Buy YES_{K1}
        isNo: 0,
        limitPriceBps: params.lowYesLimitBps,
        maxLots: params.lots,
        tif,
      },
      this.programId
    );
    const leg2 = buildExecuteHybridTradeInstruction(
      {
        takerOrDelegate: params.taker,
        globalConfig: this.globalConfigPda(),
        marketState: highMarketPda,
        orderbookSlab: this.slabPda(params.highStrikeMarketId),
        takerMargin,
        makerMargins: highMakers,
        extraMarkets: highExtras,
      },
      {
        side: 1, // Buy NO_{K2}
        isNo: 1,
        limitPriceBps: params.highNoLimitBps,
        maxLots: params.lots,
        tif,
      },
      this.programId
    );
    return this.sendInstructions([leg1, leg2], options);
  }

  /**
   * Opcode 0x01: Create a new MarketState + OrderbookSlab (supports standard, Contingent Perp `102 B`,
   * Simplex-pm-AMM `103 B`, Rational Market Equation `105 B` incl. `eqOp === 5`, Contingent + Equation `110 B`,
   * and Permissionless `$500`-Bond Isolated Micro-Slab `113 B`).
   */
  public async initMarketAndSlab(
    params: {
      admin: PublicKey;
      marketId: number;
      instrumentKind: number;
      riskGroupId: number;
      resolutionKind: number;
      comparisonOp: number;
      tickSizeMicroUsdc?: number;
      pythLazerFeedId: number;
      baseTakerFeeBps: number;
      baseMakerRebateBps: number;
      ammFBaseBps: number;
      initMarkProbOrPriceBps: number;
      lotSizeMicroUsdc: bigint;
      expiryTsS: bigint;
      parametricStrikeMicroUsdc: bigint;
      ammInitialLLots: bigint;
      initDEffMicroUsdc: bigint;
      resolutionSpecHash: Uint8Array;
      contingent?: ContingentPerpInitExt;
      simplex?: SimplexMarketInitExt;
      equation?: MarketEquationInitExt;
      microSlab?: MicroSlabInitExt;
      pythPullPriceAccount?: PublicKey;
      linkedEventMarketId?: number;
      sourceMarketId?: number;
      creatorMargin?: PublicKey;
      creatorLpPosition?: PublicKey;
      anchorMarket?: PublicKey;
      extraMarkets?: readonly PublicKey[];
      adminUsdcToken?: PublicKey;
      insuranceVault?: PublicKey;
      systemProgram?: PublicKey;
      usdcMint?: PublicKey;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marketPda = deriveMarketStatePda(params.marketId, this.programId);
    const slabPda = deriveOrderbookSlabPda(params.marketId, this.programId);
    const vaultPda = deriveMarketUsdcVaultPda(params.marketId, this.programId);
    const linkedEventMarket =
      params.linkedEventMarketId !== undefined
        ? this.marketPda(params.linkedEventMarketId)
        : undefined;
    const isFundingOp5 = params.equation?.eqOp === EQ_OP_FUNDING_RATE_EMA;
    const srcId =
      params.sourceMarketId ?? (isFundingOp5 ? params.equation!.linkedEventMktId : undefined);
    const sourceMarket = srcId !== undefined ? this.marketPda(srcId) : undefined;
    const sourceSlab = srcId !== undefined ? this.slabPda(srcId) : undefined;
    const creatorMargin =
      params.creatorMargin ??
      (params.microSlab
        ? this.marginPda(params.admin, params.microSlab.creatorSubaccountId ?? 0)
        : undefined);
    const creatorLpPosition =
      params.creatorLpPosition ??
      (params.microSlab && params.ammInitialLLots > 0n
        ? this.lpPositionPda(marketPda.address, params.admin)
        : undefined);
    const anchorMarket =
      params.anchorMarket ??
      (params.microSlab && params.simplex && params.simplex.simplexOutcomeIdx > 0
        ? this.marketPda(params.simplex.simplexAnchorMarketId)
        : undefined);
    const ix = buildInitMarketAndSlabInstruction(
      {
        admin: params.admin,
        globalConfig: this.globalConfigPda(),
        marketState: marketPda.address,
        orderbookSlab: slabPda.address,
        usdcVault: vaultPda.address,
        pythPullPriceAccount: params.pythPullPriceAccount,
        linkedEventMarket,
        sourceMarket,
        sourceSlab,
        creatorMargin,
        creatorLpPosition,
        anchorMarket,
        extraMarkets: params.extraMarkets,
        adminUsdcToken: params.adminUsdcToken,
        insuranceVault: params.insuranceVault,
        systemProgram: params.systemProgram,
        usdcMint: params.usdcMint,
        tokenProgram: SPL_TOKEN_PROGRAM_ID,
      },
      {
        marketId: params.marketId,
        instrumentKind: params.instrumentKind,
        riskGroupId: params.riskGroupId,
        resolutionKind: params.resolutionKind,
        comparisonOp: params.comparisonOp,
        bump: marketPda.bump,
        vaultBump: vaultPda.bump,
        slabBump: slabPda.bump,
        tickSizeMicroUsdc: params.tickSizeMicroUsdc,
        pythLazerFeedId: params.pythLazerFeedId,
        baseTakerFeeBps: params.baseTakerFeeBps,
        baseMakerRebateBps: params.baseMakerRebateBps,
        ammFBaseBps: params.ammFBaseBps,
        initMarkProbOrPriceBps: params.initMarkProbOrPriceBps,
        lotSizeMicroUsdc: params.lotSizeMicroUsdc,
        expiryTsS: params.expiryTsS,
        parametricStrikeMicroUsdc: params.parametricStrikeMicroUsdc,
        ammInitialLLots: params.ammInitialLLots,
        initDEffMicroUsdc: params.initDEffMicroUsdc,
        resolutionSpecHash: params.resolutionSpecHash,
        contingent: params.contingent,
        simplex: params.simplex,
        equation: params.equation,
        microSlab: params.microSlab,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  /**
   * Opcode 0x45: `ConvertNegRiskSimplex` (`Invention #2` — Atomic Complete-Set Simplex-pm-AMM Arb Rebalancer).
   */
  public async convertNegRiskSimplex(
    params: {
      keeper: PublicKey;
      keeperSubaccountId?: number;
      keeperMargin?: PublicKey;
      simplexGroupId: number;
      marketIds: readonly number[];
      maxQLots?: bigint;
      minSurplusMicroUsdc?: bigint;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const keeperMargin =
      params.keeperMargin ?? this.marginPda(params.keeper, params.keeperSubaccountId ?? 0);
    const marketStates = params.marketIds.map((id) => this.marketPda(id));
    const mktSet = new Set(marketStates.map((pk) => pk.toBase58()));
    const extraMarkets =
      params.extraMarkets ??
      (await this.resolveActiveExtraMarkets([keeperMargin])).filter(
        (pk) => !mktSet.has(pk.toBase58())
      );
    const args: ConvertNegRiskSimplexArgs = {
      simplexGroupId: params.simplexGroupId,
      nOutcomes: params.marketIds.length,
      maxQLots: params.maxQLots ?? 0n,
      minSurplusMicroUsdc: params.minSurplusMicroUsdc ?? 0n,
    };
    const ix = buildConvertNegRiskSimplexInstruction(
      {
        keeper: params.keeper,
        globalConfig: this.globalConfigPda(),
        keeperMargin,
        marketStates,
        extraMarkets,
      },
      args,
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  /**
   * Opcode 0x46: `AtomicPairFlow` (`Gate 5 Invention #6A`, `43 B` wire = `1 + 42 B`).
   * Executes atomic 2-leg combo (`EXACT_FOK`, `PROPORTIONAL_FLOW`, or `BILATERAL_FLOW_CROSS`)
   * across two distinct markets `(marketIdA, marketIdB)` with zero leg risk!
   */
  public async atomicPairFlow(
    params: {
      takerOrDelegate: PublicKey;
      marginOwner?: PublicKey;
      subaccountId?: number;
      takerMargin?: PublicKey;
      marketIdA: number;
      marketIdB: number;
      makerMargins?: readonly PublicKey[];
      extraMarkets?: readonly PublicKey[];
      counterpartySigner?: PublicKey;
      args: AtomicPairFlowArgs;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const takerMargin =
      params.takerMargin ??
      this.marginPda(params.marginOwner ?? params.takerOrDelegate, params.subaccountId ?? 0);
    const marketA = this.marketPda(params.marketIdA);
    const marketB = this.marketPda(params.marketIdB);
    const makerMargins = (params.makerMargins ?? []).filter((pk) => !pk.equals(takerMargin));
    let extraMarkets = params.extraMarkets;
    if (!extraMarkets) {
      const resolved = await this.resolveActiveExtraMarkets([takerMargin, ...makerMargins]);
      extraMarkets = resolved.filter((pk) => !pk.equals(marketA) && !pk.equals(marketB));
    }
    const ix = buildAtomicPairFlowInstruction(
      {
        takerOrDelegate: params.takerOrDelegate,
        globalConfig: this.globalConfigPda(),
        marketA,
        slabA: this.slabPda(params.marketIdA),
        marketB,
        slabB: this.slabPda(params.marketIdB),
        takerMargin,
        makerMargins,
        extraMarkets,
        counterpartySigner: params.counterpartySigner,
      },
      params.args,
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  /**
   * Opcode 0x47: `ManageMicroSlab` (`Gate 5 #7` + V6.2, `17 B` wire = `1 + 16 B`, Actions `0..=8`).
   */
  public async manageMicroSlab(
    params: {
      signer: PublicKey;
      marketId: number;
      action: ManageMicroSlabArgs["action"];
      amountMicroUsdc?: bigint;
      primaryMargin?: PublicKey;
      victimMargin?: PublicKey;
      sourceSlab?: PublicKey;
      sourceMarketId?: number;
      anchorMarket?: PublicKey;
      anchorMarketId?: number;
      linkedEventMarket?: PublicKey;
      linkedEventMarketId?: number;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const extraMarkets =
      params.extraMarkets ??
      (params.primaryMargin && (params.action === 5 || params.action === 6)
        ? await this.resolveActiveExtraMarkets([params.primaryMargin], params.marketId)
        : undefined);
    const sourceSlab =
      params.sourceSlab ??
      (params.sourceMarketId !== undefined ? this.slabPda(params.sourceMarketId) : undefined);
    const anchorMarket =
      params.anchorMarket ??
      (params.anchorMarketId !== undefined && params.anchorMarketId !== params.marketId
        ? this.marketPda(params.anchorMarketId)
        : undefined);
    const linkedEventMarket =
      params.linkedEventMarket ??
      (params.linkedEventMarketId !== undefined
        ? this.marketPda(params.linkedEventMarketId)
        : undefined);
    const ix = buildManageMicroSlabInstruction(
      {
        signer: params.signer,
        globalConfig: this.globalConfigPda(),
        marketState: this.marketPda(params.marketId),
        orderbookSlab: this.slabPda(params.marketId),
        primaryMargin: params.primaryMargin,
        victimMargin: params.victimMargin,
        sourceSlab,
        anchorMarket,
        linkedEventMarket,
        extraMarkets,
      },
      {
        action: params.action,
        amountMicroUsdc: params.amountMicroUsdc ?? 0n,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  /**
   * Gate 5 Invention #7: Permissionless `$500`-Bond Isolated Micro-Slab Creation (`0x01`, `113 B` wire).
   */
  public async createMicroSlabMarket(
    params: {
      creator: PublicKey;
      creatorSubaccountId?: number;
      creatorMargin?: PublicKey;
      /** Must be `>= 0x8000` (`MICRO_MIN_MARKET_ID`) */
      marketId: number;
      pythLazerFeedId: number;
      /** Must be in `5..=100` bps */
      baseTakerFeeBps?: number;
      /** Must be `<= 0` and `|rebate| <= floor(takerFee / 2)` */
      baseMakerRebateBps?: number;
      initMarkPriceUsd: number;
      tickSizeMicroUsdc?: number;
      lotSizeMicroUsdc?: bigint;
      /** Must be `>= 500_000_000n` ($500 USDC) */
      bondMicroUsdc?: bigint;
      resolutionSpecHash?: Uint8Array;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const subId = params.creatorSubaccountId ?? 0;
    const creatorMargin = params.creatorMargin ?? this.marginPda(params.creator, subId);
    const extraMarkets =
      params.extraMarkets ?? (await this.resolveActiveExtraMarkets([creatorMargin], params.marketId));
    return this.initMarketAndSlab(
      {
        admin: params.creator,
        marketId: params.marketId,
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        riskGroupId: 2,
        resolutionKind: RESOLUTION_PERPETUAL,
        comparisonOp: 0,
        tickSizeMicroUsdc: params.tickSizeMicroUsdc ?? 10_000,
        pythLazerFeedId: params.pythLazerFeedId,
        baseTakerFeeBps: params.baseTakerFeeBps ?? 10,
        baseMakerRebateBps: params.baseMakerRebateBps ?? -2,
        ammFBaseBps: 10,
        initMarkProbOrPriceBps: Math.max(1, Math.round(params.initMarkPriceUsd)),
        lotSizeMicroUsdc: params.lotSizeMicroUsdc ?? 1_000_000n,
        expiryTsS: 0n,
        parametricStrikeMicroUsdc: 0n,
        ammInitialLLots: 0n,
        initDEffMicroUsdc: 0n,
        resolutionSpecHash: params.resolutionSpecHash ?? new Uint8Array(32),
        microSlab: {
          bondMicroUsdc: params.bondMicroUsdc ?? MICRO_MIN_BOND_MICRO_USDC,
          creatorSubaccountId: subId,
        },
        creatorMargin,
        extraMarkets,
      },
      options
    );
  }

  /**
   * Gate 5 Invention #6B: Manipulation-Proof `Boros-Native` Funding-Rate Perpetual Creation
   * (`0x01`, `105 B` wire with `eqOp === 5`, `[5]` `sourceMarket [R]`, `[6]` `sourceSlab [W]`).
   */
  public async createFundingRatePerp(
    params: {
      admin: PublicKey;
      marketId: number;
      sourceMarketId: number;
      pythLazerFeedId: number;
      riskGroupId?: number;
      /** Par USD (`10..=10_000`, default `100` -> `$100` par) */
      parUsd?: number;
      /** Power-of-10 unit scale in `-2..=2` (`0` -> `$100` per `100%` APR, `-1` -> `$10`) */
      scaleExp?: number;
      tickSizeMicroUsdc?: number;
      baseTakerFeeBps?: number;
      baseMakerRebateBps?: number;
      initDEffMicroUsdc?: bigint;
      lotSizeMicroUsdc?: bigint;
      resolutionSpecHash?: Uint8Array;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const parUsd = params.parUsd ?? 100;
    const scaleExp = params.scaleExp ?? 0;
    return this.initMarketAndSlab(
      {
        admin: params.admin,
        marketId: params.marketId,
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        riskGroupId: params.riskGroupId ?? 0,
        resolutionKind: RESOLUTION_PERPETUAL,
        comparisonOp: 0,
        tickSizeMicroUsdc: params.tickSizeMicroUsdc ?? 10_000,
        pythLazerFeedId: params.pythLazerFeedId,
        baseTakerFeeBps: params.baseTakerFeeBps ?? 5,
        baseMakerRebateBps: params.baseMakerRebateBps ?? -1,
        ammFBaseBps: 10,
        initMarkProbOrPriceBps: parUsd,
        lotSizeMicroUsdc: params.lotSizeMicroUsdc ?? 1_000_000n,
        expiryTsS: 0n,
        parametricStrikeMicroUsdc: 0n,
        ammInitialLLots: 0n,
        initDEffMicroUsdc: params.initDEffMicroUsdc ?? 25_000_000_000n,
        resolutionSpecHash: params.resolutionSpecHash ?? new Uint8Array(32),
        equation: {
          feedBId: parUsd,
          eqOp: EQ_OP_FUNDING_RATE_EMA,
          linkedEventMktId: params.sourceMarketId,
          scaleExp,
        },
        sourceMarketId: params.sourceMarketId,
      },
      options
    );
  }

  // ==========================================================================
  // STAGE 2 & MERIDIAN-STRUCTURED REST API, RPC DECODERS & TX BUILDERS
  // ==========================================================================

  public trancheVaultPda(trancheKind: number): PublicKey {
    return deriveTrancheVaultPda(trancheKind, this.programId).address;
  }

  public structuredSeriesPda(seriesId: bigint | number): PublicKey {
    return deriveStructuredSeriesPda(seriesId, this.structuredProgramId).address;
  }

  public fairGenesisPda(auctionId: bigint | number): PublicKey {
    return deriveFairGenesisPda(auctionId, this.structuredProgramId).address;
  }

  public async getTranches(): Promise<TranchesResponseDto> {
    return this.fetchJson<TranchesResponseDto>("/api/tranches");
  }

  public async getDefiNavFeeds(): Promise<DefiNavFeedsResponseDto> {
    return this.fetchJson<DefiNavFeedsResponseDto>("/api/defi/nav-feeds");
  }

  public async getWatcherStatus(): Promise<WatcherReadinessDto> {
    return this.fetchJson<WatcherReadinessDto>("/api/watcher/status");
  }

  public async fetchGovernanceTimelock(): Promise<GovernanceTimelockAccount | null> {
    if (!this.connection) throw new Error("RPC connection required for fetchGovernanceTimelock");
    const pk = deriveGovernanceTimelockPda(this.programId).address;
    const info = await this.connection.getAccountInfo(pk, "confirmed");
    return info?.data ? decodeGovernanceTimelock(info.data) : null;
  }

  public async setBamAceConfig(
    params: {
      admin: PublicKey;
      tierFlags: number;
      makerRebateBoostBps: number;
      minTipLamportsK: number;
      includeSystemProgram?: boolean;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const timelock = deriveGovernanceTimelockPda(this.programId);
    const ix = buildSetBamAceConfigInstruction(
      {
        admin: params.admin,
        globalConfig: this.globalConfigPda(),
        governanceTimelock: timelock.address,
        systemProgram: params.includeSystemProgram ? SYSTEM_PROGRAM_ID : undefined,
      },
      {
        tierFlags: params.tierFlags,
        makerRebateBoostBps: params.makerRebateBoostBps,
        minTipLamportsK: params.minTipLamportsK,
        timelockBump: timelock.bump,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async setTrancheTvlCap(
    params: {
      adminAuthority: PublicKey;
      trancheKind: number;
      depositTvlCapMicro: bigint;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const vault = deriveTrancheVaultPda(params.trancheKind, this.programId);
    const ix = buildSetTrancheTvlCapInstruction(
      {
        globalConfig: this.globalConfigPda(),
        adminAuthority: params.adminAuthority,
        trancheVault: vault.address,
      },
      {
        trancheKind: params.trancheKind,
        depositTvlCapMicro: params.depositTvlCapMicro,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async getWithdrawTickets(owner: PublicKey | string): Promise<{ tickets: WithdrawTicketDto[] }> {
    const ownerB58 = typeof owner === "string" ? owner : owner.toBase58();
    return this.fetchJson<{ tickets: WithdrawTicketDto[] }>(
      `/api/tranches/tickets/${encodeURIComponent(ownerB58)}`
    );
  }

  public async getStructuredSeries(): Promise<StructuredSeriesResponseDto> {
    return this.fetchJson<StructuredSeriesResponseDto>("/api/structured/series");
  }

  public async getStructuredReceipts(
    owner: PublicKey | string
  ): Promise<{ receipts: StructuredReceiptDto[] }> {
    const ownerB58 = typeof owner === "string" ? owner : owner.toBase58();
    return this.fetchJson<{ receipts: StructuredReceiptDto[] }>(
      `/api/structured/receipts/${encodeURIComponent(ownerB58)}`
    );
  }

  public async requestRfqQuote(req: RfqQuoteRequestDto): Promise<RfqQuoteResponseDto> {
    return this.fetchJson<RfqQuoteResponseDto>("/api/rfq/quote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
  }

  public async getGenesisAuctions(): Promise<GenesisAuctionsResponseDto> {
    return this.fetchJson<GenesisAuctionsResponseDto>("/api/genesis/auctions");
  }

  public async getGenesisBids(
    auctionId: bigint | number | string,
    owner: PublicKey | string
  ): Promise<{ bids: GenesisBidDto[] }> {
    const ownerB58 = typeof owner === "string" ? owner : owner.toBase58();
    return this.fetchJson<{ bids: GenesisBidDto[] }>(
      `/api/genesis/bids/${encodeURIComponent(String(auctionId))}/${encodeURIComponent(ownerB58)}`
    );
  }

  public async getGenesisVrfProof(
    auctionId: bigint | number | string,
    owner: PublicKey | string
  ): Promise<GenesisVrfProofResponseDto> {
    const ownerB58 = typeof owner === "string" ? owner : owner.toBase58();
    return this.fetchJson<GenesisVrfProofResponseDto>(
      `/api/genesis/proofs/${encodeURIComponent(String(auctionId))}/${encodeURIComponent(ownerB58)}`
    );
  }

  public async fetchOptionSeries(seriesId: bigint | number): Promise<OptionSeriesStateData | null> {
    if (!this.connection) throw new Error("RPC connection required for fetchOptionSeries");
    const pk = deriveOptionSeriesPda(seriesId, this.programId).address;
    const info = await this.connection.getAccountInfo(pk, "confirmed");
    return info?.data ? decodeOptionSeriesState(info.data) : null;
  }

  public async fetchTrancheVault(trancheKind: number): Promise<TrancheVaultStateData | null> {
    if (!this.connection) throw new Error("RPC connection required for fetchTrancheVault");
    const pk = deriveTrancheVaultPda(trancheKind, this.programId).address;
    const info = await this.connection.getAccountInfo(pk, "confirmed");
    return info?.data ? decodeTrancheVaultState(info.data) : null;
  }

  public async fetchWithdrawTicket(
    trancheKind: number,
    owner: PublicKey,
    ticketId: bigint | number
  ): Promise<WithdrawNoticeTicketData | null> {
    if (!this.connection) throw new Error("RPC connection required for fetchWithdrawTicket");
    const vaultPk = deriveTrancheVaultPda(trancheKind, this.programId).address;
    const pk = deriveWithdrawTicketPda(vaultPk, owner, ticketId, this.programId).address;
    const info = await this.connection.getAccountInfo(pk, "confirmed");
    return info?.data ? decodeWithdrawNoticeTicket(info.data) : null;
  }

  public async fetchCollateralExt(marginAccount: PublicKey): Promise<CollateralExtData | null> {
    if (!this.connection) throw new Error("RPC connection required for fetchCollateralExt");
    const pk = deriveCollateralExtPda(marginAccount, this.programId).address;
    const info = await this.connection.getAccountInfo(pk, "confirmed");
    return info?.data ? decodeCollateralExt(info.data) : null;
  }

  public async fetchStructuredSeries(
    seriesId: bigint | number
  ): Promise<StructuredNoteSeriesData | null> {
    if (!this.connection) throw new Error("RPC connection required for fetchStructuredSeries");
    const pk = deriveStructuredSeriesPda(seriesId, this.structuredProgramId).address;
    const info = await this.connection.getAccountInfo(pk, "confirmed");
    return info?.data ? decodeStructuredNoteSeries(info.data) : null;
  }

  public async fetchNoteReceipt(
    seriesId: bigint | number,
    owner: PublicKey
  ): Promise<NoteReceiptAccountData | null> {
    if (!this.connection) throw new Error("RPC connection required for fetchNoteReceipt");
    const seriesPk = deriveStructuredSeriesPda(seriesId, this.structuredProgramId).address;
    const pk = deriveNoteReceiptPda(seriesPk, owner, this.structuredProgramId).address;
    const info = await this.connection.getAccountInfo(pk, "confirmed");
    return info?.data ? decodeNoteReceiptAccount(info.data) : null;
  }

  public async fetchOpAmmPool(poolId = 0): Promise<OpAmmPoolStateData | null> {
    if (!this.connection) throw new Error("RPC connection required for fetchOpAmmPool");
    const pk = deriveOpAmmPoolPda(poolId, this.structuredProgramId).address;
    const info = await this.connection.getAccountInfo(pk, "confirmed");
    return info?.data ? decodeOpAmmPoolState(info.data) : null;
  }

  public async fetchFairGenesisAuction(
    auctionId: bigint | number
  ): Promise<FairGenesisAuctionData | null> {
    if (!this.connection) throw new Error("RPC connection required for fetchFairGenesisAuction");
    const pk = deriveFairGenesisPda(auctionId, this.structuredProgramId).address;
    const info = await this.connection.getAccountInfo(pk, "confirmed");
    return info?.data ? decodeFairGenesisAuction(info.data) : null;
  }

  public async fetchGenesisBidReceipt(
    auctionId: bigint | number,
    bidder: PublicKey,
    bidSeq: number
  ): Promise<GenesisBidReceiptData | null> {
    if (!this.connection) throw new Error("RPC connection required for fetchGenesisBidReceipt");
    const auctionPk = deriveFairGenesisPda(auctionId, this.structuredProgramId).address;
    const pk = deriveGenesisBidPda(auctionPk, bidder, bidSeq, this.structuredProgramId).address;
    const info = await this.connection.getAccountInfo(pk, "confirmed");
    return info?.data ? decodeGenesisBidReceipt(info.data) : null;
  }

  public async depositToTranche(
    params: {
      user: PublicKey;
      trancheKind: number;
      amountMicro: bigint;
      minSharesOut?: bigint;
      shareEpoch?: bigint;
      userUsdcAta: PublicKey;
      userReceiptAta: PublicKey;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const shareEpoch = params.shareEpoch ?? 0n;
    const vault = deriveTrancheVaultPda(params.trancheKind, this.programId);
    const ix = buildManageTrancheVaultInstruction(
      {
        globalConfig: this.globalConfigPda(),
        caller: params.user,
        trancheVault: vault.address,
        subAccounts: [
          params.userUsdcAta,
          deriveTrancheUsdcVaultPda(params.trancheKind, this.programId).address,
          deriveTrancheReceiptMintPda(params.trancheKind, this.programId, shareEpoch).address,
          params.userReceiptAta,
        ],
        readonlyAccounts: [SPL_TOKEN_PROGRAM_ID],
      },
      {
        subOp: TRANCHE_SUBOP_DEPOSIT,
        trancheKind: params.trancheKind,
        bump: vault.bump,
        amountOrShares: params.amountMicro,
        minSharesOrAssetsOut: params.minSharesOut ?? 0n,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async requestTrancheWithdraw(
    params: {
      user: PublicKey;
      trancheKind: number;
      shares: bigint;
      ticketId: bigint;
      shareEpoch?: bigint;
      userReceiptAta: PublicKey;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const shareEpoch = params.shareEpoch ?? 0n;
    const vault = deriveTrancheVaultPda(params.trancheKind, this.programId);
    const ticket = deriveWithdrawTicketPda(
      vault.address,
      params.user,
      params.ticketId,
      this.programId
    );
    const escrow = deriveTrancheQueueEscrowPda(
      params.trancheKind,
      this.programId,
      shareEpoch
    ).address;
    const ix = buildManageTrancheVaultInstruction(
      {
        globalConfig: this.globalConfigPda(),
        caller: params.user,
        callerWritable: true,
        trancheVault: vault.address,
        subAccounts: [ticket.address, params.userReceiptAta, escrow],
        readonlyAccounts: [SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID],
      },
      {
        subOp: TRANCHE_SUBOP_REQUEST_WITHDRAW,
        trancheKind: params.trancheKind,
        bump: ticket.bump,
        amountOrShares: params.shares,
        ticketId: params.ticketId,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async settleTrancheWithdraw(
    params: {
      caller: PublicKey;
      owner: PublicKey;
      trancheKind: number;
      ticketId: bigint;
      ownerUsdcAta: PublicKey;
      minAssetsOut?: bigint;
      shareEpoch?: bigint;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const shareEpoch = params.shareEpoch ?? 0n;
    const vault = deriveTrancheVaultPda(params.trancheKind, this.programId);
    const ticket = deriveWithdrawTicketPda(
      vault.address,
      params.owner,
      params.ticketId,
      this.programId
    );
    const ix = buildManageTrancheVaultInstruction(
      {
        globalConfig: this.globalConfigPda(),
        caller: params.caller,
        trancheVault: vault.address,
        subAccounts: [
          ticket.address,
          deriveTrancheQueueEscrowPda(params.trancheKind, this.programId, shareEpoch).address,
          deriveTrancheReceiptMintPda(params.trancheKind, this.programId, shareEpoch).address,
          deriveTrancheUsdcVaultPda(params.trancheKind, this.programId).address,
          params.ownerUsdcAta,
        ],
        readonlyAccounts: [SPL_TOKEN_PROGRAM_ID],
      },
      {
        subOp: TRANCHE_SUBOP_EXECUTE_WITHDRAW,
        trancheKind: params.trancheKind,
        amountOrShares: 0n,
        ticketId: params.ticketId,
        minSharesOrAssetsOut: params.minAssetsOut ?? 0n,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async pledgeCollateralExt(
    params: {
      signer: PublicKey;
      marginOwner?: PublicKey;
      subaccountId?: number;
      sourceKind: number;
      receiptMint: PublicKey;
      sourceState: PublicKey;
      userReceiptAta: PublicKey;
      amount: bigint;
      haircutBpsHint?: number;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marginAccount = this.marginPda(
      params.marginOwner ?? params.signer,
      params.subaccountId ?? 0
    );
    const collExt = deriveCollateralExtPda(marginAccount, this.programId);
    const collVault = deriveCollateralVaultPda(params.receiptMint, this.programId);
    const ix = buildManageCollateralExtInstruction(
      {
        globalConfig: this.globalConfigPda(),
        signer: params.signer,
        marginAccount,
        collateralExt: collExt.address,
        receiptMint: params.receiptMint,
        sourceState: params.sourceState,
        userOrDestReceiptAta: params.userReceiptAta,
        vaultReceiptAta: collVault.address,
        tokenProgram: SPL_TOKEN_PROGRAM_ID,
        systemProgram: SYSTEM_PROGRAM_ID,
      },
      {
        subOp: COLL_EXT_SUBOP_PLEDGE,
        sourceKind: params.sourceKind,
        bump: collExt.bump,
        vaultBump: collVault.bump,
        haircutBpsHint: params.haircutBpsHint,
        amount: params.amount,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async unpledgeCollateralExt(
    params: {
      signer: PublicKey;
      marginOwner?: PublicKey;
      subaccountId?: number;
      sourceKind: number;
      receiptMint: PublicKey;
      sourceState: PublicKey;
      userReceiptAta: PublicKey;
      amount: bigint;
      extraMarkets?: readonly PublicKey[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const marginAccount = this.marginPda(
      params.marginOwner ?? params.signer,
      params.subaccountId ?? 0
    );
    const collExt = deriveCollateralExtPda(marginAccount, this.programId);
    const collVault = deriveCollateralVaultPda(params.receiptMint, this.programId);
    const ix = buildManageCollateralExtInstruction(
      {
        globalConfig: this.globalConfigPda(),
        signer: params.signer,
        marginAccount,
        collateralExt: collExt.address,
        receiptMint: params.receiptMint,
        sourceState: params.sourceState,
        userOrDestReceiptAta: params.userReceiptAta,
        vaultReceiptAta: collVault.address,
        tokenProgram: SPL_TOKEN_PROGRAM_ID,
        extraMarkets: params.extraMarkets,
      },
      {
        subOp: COLL_EXT_SUBOP_UNPLEDGE,
        sourceKind: params.sourceKind,
        amount: params.amount,
      },
      this.programId
    );
    return this.sendInstruction(ix, options);
  }

  public async mintStructuredNote(
    params: {
      user: PublicKey;
      seriesId: bigint | number;
      poolId?: number;
      sharesToMint: bigint;
      maxTotalDebitMicro: bigint;
      userUsdcAta: PublicKey;
      userReceiptAta?: PublicKey;
      insuranceVault: PublicKey;
      lazerEd25519Ix?: number;
      rfqEd25519Ix?: number;
      useRfq?: boolean;
      rfqNonce?: bigint;
      rfqExpiryTsS?: bigint;
      rfqQuoteSpreadMicro?: bigint;
      preInstructions?: readonly TransactionInstruction[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const seriesPda = deriveStructuredSeriesPda(params.seriesId, this.structuredProgramId).address;
    const seriesAuthPda = deriveSeriesAuthPda(params.seriesId, this.structuredProgramId).address;
    const receiptMint = deriveSeriesReceiptMintPda(params.seriesId, this.structuredProgramId).address;
    const seriesUsdcVault = deriveSeriesUsdcVaultPda(params.seriesId, this.structuredProgramId).address;
    const seriesMarginPda = deriveSeriesMarginPda(
      params.seriesId,
      this.structuredProgramId,
      this.programId
    ).address;
    const noteReceipt = deriveNoteReceiptPda(seriesPda, params.user, this.structuredProgramId);
    const userReceiptAta =
      params.userReceiptAta ?? deriveAssociatedTokenAddress(params.user, receiptMint).address;
    const ix = buildMintStructuredNoteInstruction(
      {
        user: params.user,
        userUsdcAta: params.userUsdcAta,
        userReceiptAta,
        noteReceiptPda: noteReceipt.address,
        seriesPda,
        seriesAuthPda,
        receiptMint,
        seriesUsdcVault,
        opAmmPool: deriveOpAmmPoolPda(params.poolId ?? 0, this.structuredProgramId).address,
        seriesMarginPda,
        globalConfig: this.globalConfigPda(),
        insuranceVault: params.insuranceVault,
        lazerStorage: PYTH_LAZER_STORAGE_ID,
        sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
        clearingProgram: this.programId,
      },
      {
        sharesToMint: params.sharesToMint,
        maxTotalDebitMicro: params.maxTotalDebitMicro,
        lazerEd25519Ix: params.lazerEd25519Ix ?? NO_ED25519_IX,
        rfqEd25519Ix: params.rfqEd25519Ix ?? NO_ED25519_IX,
        useRfq: params.useRfq,
        receiptBump: noteReceipt.bump,
        rfqNonce: params.rfqNonce,
        rfqExpiryTsS: params.rfqExpiryTsS,
        rfqQuoteSpreadMicro: params.rfqQuoteSpreadMicro,
      },
      this.structuredProgramId
    );
    return this.sendInstructions([...(params.preInstructions ?? []), ix], options);
  }

  public async requestNoteExitNotice(
    params: {
      owner: PublicKey;
      seriesId: bigint | number;
      shares: bigint;
      userReceiptAta?: PublicKey;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const seriesPda = deriveStructuredSeriesPda(params.seriesId, this.structuredProgramId).address;
    const receiptMint = deriveSeriesReceiptMintPda(params.seriesId, this.structuredProgramId).address;
    const noteReceiptPda = deriveNoteReceiptPda(seriesPda, params.owner, this.structuredProgramId).address;
    const userReceiptAta =
      params.userReceiptAta ?? deriveAssociatedTokenAddress(params.owner, receiptMint).address;
    const ix = buildRequestNoteExitNoticeInstruction(
      { owner: params.owner, seriesPda, noteReceiptPda, userReceiptAta },
      params.shares,
      this.structuredProgramId
    );
    return this.sendInstruction(ix, options);
  }

  public async redeemStructuredNote(
    params: {
      user: PublicKey;
      seriesId: bigint | number;
      shares: bigint;
      instantExit?: boolean;
      lazerEd25519Ix?: number;
      userUsdcAta: PublicKey;
      userReceiptAta?: PublicKey;
      insuranceVault: PublicKey;
      lazerStorage?: PublicKey;
      sysvarInstructions?: PublicKey;
      /** Optional `OpAmmPoolState` PDA (or `poolId`) to release live TVL cap headroom upon redemption. */
      opAmmPool?: PublicKey;
      poolId?: number;
      preInstructions?: readonly TransactionInstruction[];
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const seriesPda = deriveStructuredSeriesPda(params.seriesId, this.structuredProgramId).address;
    const seriesAuthPda = deriveSeriesAuthPda(params.seriesId, this.structuredProgramId).address;
    const receiptMint = deriveSeriesReceiptMintPda(params.seriesId, this.structuredProgramId).address;
    const seriesUsdcVault = deriveSeriesUsdcVaultPda(params.seriesId, this.structuredProgramId).address;
    const seriesMarginPda = deriveSeriesMarginPda(
      params.seriesId,
      this.structuredProgramId,
      this.programId
    ).address;
    const noteReceiptPda = deriveNoteReceiptPda(seriesPda, params.user, this.structuredProgramId).address;
    const userReceiptAta =
      params.userReceiptAta ?? deriveAssociatedTokenAddress(params.user, receiptMint).address;
    const hasLazerIx =
      params.lazerEd25519Ix !== undefined && params.lazerEd25519Ix !== NO_ED25519_IX;
    const opAmmPool =
      params.opAmmPool ??
      (params.poolId !== undefined
        ? deriveOpAmmPoolPda(params.poolId, this.structuredProgramId).address
        : undefined);
    const ix = buildRedeemStructuredNoteInstruction(
      {
        user: params.user,
        userUsdcAta: params.userUsdcAta,
        userReceiptAta,
        noteReceiptPda,
        seriesPda,
        seriesAuthPda,
        receiptMint,
        seriesUsdcVault,
        seriesMarginPda,
        globalConfig: this.globalConfigPda(),
        insuranceVault: params.insuranceVault,
        clearingProgram: this.programId,
        lazerStorage: params.lazerStorage ?? (hasLazerIx ? PYTH_LAZER_STORAGE_ID : undefined),
        sysvarInstructions:
          params.sysvarInstructions ?? (hasLazerIx ? SYSVAR_INSTRUCTIONS_ID : undefined),
        opAmmPool,
      },
      {
        shares: params.shares,
        instantExit: params.instantExit,
        lazerEd25519Ix: params.lazerEd25519Ix ?? NO_ED25519_IX,
      },
      this.structuredProgramId
    );
    return this.sendInstructions([...(params.preInstructions ?? []), ix], options);
  }

  public async commitGenesisBid(
    params: {
      bidder: PublicKey;
      auctionId: bigint | number;
      bidSeq: number;
      escrowUsdcMicro: bigint;
      bidCommit: Uint8Array;
      bidderUsdcAta: PublicKey;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const auctionPda = deriveFairGenesisPda(params.auctionId, this.structuredProgramId).address;
    const bidReceipt = deriveGenesisBidPda(
      auctionPda,
      params.bidder,
      params.bidSeq,
      this.structuredProgramId
    );
    const ix = buildCommitGenesisBidInstruction(
      {
        bidder: params.bidder,
        bidderUsdcAta: params.bidderUsdcAta,
        auctionPda,
        bidReceiptPda: bidReceipt.address,
        usdcVault: deriveGenesisUsdcVaultPda(params.auctionId, this.structuredProgramId).address,
      },
      {
        bidSeq: params.bidSeq,
        receiptBump: bidReceipt.bump,
        escrowUsdcMicro: params.escrowUsdcMicro,
        bidCommit: params.bidCommit,
      },
      this.structuredProgramId
    );
    return this.sendInstruction(ix, options);
  }

  public async cancelGenesisBid(
    params: {
      bidder: PublicKey;
      auctionId: bigint | number;
      bidSeq: number;
      bidderUsdcAta: PublicKey;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const auctionPda = deriveFairGenesisPda(params.auctionId, this.structuredProgramId).address;
    const ix = buildCancelGenesisBidInstruction(
      {
        bidder: params.bidder,
        bidderUsdcAta: params.bidderUsdcAta,
        auctionPda,
        auctionAuthPda: deriveAuctionAuthPda(params.auctionId, this.structuredProgramId).address,
        bidReceiptPda: deriveGenesisBidPda(
          auctionPda,
          params.bidder,
          params.bidSeq,
          this.structuredProgramId
        ).address,
        usdcVault: deriveGenesisUsdcVaultPda(params.auctionId, this.structuredProgramId).address,
      },
      params.bidSeq,
      this.structuredProgramId
    );
    return this.sendInstruction(ix, options);
  }

  public async earlySellGenesisAllocation(
    params: {
      bidder: PublicKey;
      auctionId: bigint | number;
      bidSeq: number;
      lotsToSell: bigint;
      minUsdcOutMicro?: bigint;
      bidderUsdcAta: PublicKey;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const auctionPda = deriveFairGenesisPda(params.auctionId, this.structuredProgramId).address;
    const ix = buildEarlySellGenesisAllocationInstruction(
      {
        bidder: params.bidder,
        bidderUsdcAta: params.bidderUsdcAta,
        auctionPda,
        auctionAuthPda: deriveAuctionAuthPda(params.auctionId, this.structuredProgramId).address,
        bidReceiptPda: deriveGenesisBidPda(
          auctionPda,
          params.bidder,
          params.bidSeq,
          this.structuredProgramId
        ).address,
        usdcVault: deriveGenesisUsdcVaultPda(params.auctionId, this.structuredProgramId).address,
      },
      {
        bidSeq: params.bidSeq,
        lotsToSell: params.lotsToSell,
        minUsdcOutMicro: params.minUsdcOutMicro,
      },
      this.structuredProgramId
    );
    return this.sendInstruction(ix, options);
  }

  public async claimVestedGenesisTokens(
    params: {
      bidder: PublicKey;
      auctionId: bigint | number;
      bidSeq: number;
      bidderTokenAta: PublicKey;
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const auctionPda = deriveFairGenesisPda(params.auctionId, this.structuredProgramId).address;
    const ix = buildClaimVestedGenesisTokensInstruction(
      {
        bidder: params.bidder,
        bidderTokenAta: params.bidderTokenAta,
        auctionPda,
        auctionAuthPda: deriveAuctionAuthPda(params.auctionId, this.structuredProgramId).address,
        bidReceiptPda: deriveGenesisBidPda(
          auctionPda,
          params.bidder,
          params.bidSeq,
          this.structuredProgramId
        ).address,
        tokenVault: deriveGenesisTokenVaultPda(params.auctionId, this.structuredProgramId).address,
      },
      params.bidSeq,
      this.structuredProgramId
    );
    return this.sendInstruction(ix, options);
  }

  public async claimTeeBond(
    params: {
      creator: PublicKey;
      auctionId: bigint | number;
      creatorUsdcAta: PublicKey;
      tokenReclaimAccounts?: {
        tokenVault?: PublicKey;
        creatorTokenAta: PublicKey;
      };
      protocolTreasuryAccounts?: {
        globalConfig?: PublicKey;
        insuranceVault: PublicKey;
      };
    },
    options?: SendInstructionsOptions
  ): Promise<GatewayTxResponse> {
    const ix = buildClaimTeeBondInstruction(
      {
        creator: params.creator,
        creatorUsdcAta: params.creatorUsdcAta,
        auctionPda: deriveFairGenesisPda(params.auctionId, this.structuredProgramId).address,
        auctionAuthPda: deriveAuctionAuthPda(params.auctionId, this.structuredProgramId).address,
        usdcVault: deriveGenesisUsdcVaultPda(params.auctionId, this.structuredProgramId).address,
        tokenReclaimAccounts: params.tokenReclaimAccounts
          ? {
              tokenVault:
                params.tokenReclaimAccounts.tokenVault ??
                deriveGenesisTokenVaultPda(params.auctionId, this.structuredProgramId).address,
              creatorTokenAta: params.tokenReclaimAccounts.creatorTokenAta,
            }
          : undefined,
        protocolTreasuryAccounts: params.protocolTreasuryAccounts
          ? {
              globalConfig:
                params.protocolTreasuryAccounts.globalConfig ?? this.globalConfigPda(),
              insuranceVault: params.protocolTreasuryAccounts.insuranceVault,
            }
          : undefined,
      },
      this.structuredProgramId
    );
    return this.sendInstruction(ix, options);
  }
}
