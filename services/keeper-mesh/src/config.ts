/**
 * Runtime configuration and canonical constants for `services/keeper-mesh`.
 */
import { PYTH_FEED_CATALOG } from "@meridian/sdk/constants";
import {
  PYTH_LAZER_MAGIC,
  SELF_INSTRUCTION_INDEX,
} from "@meridian/sdk/instructions";
import {
  ED25519_PROGRAM_ID,
  PROGRAM_ID_STR,
  PYTH_LAZER_STORAGE_ID,
  SYSVAR_INSTRUCTIONS_ID,
} from "@meridian/sdk/pda";
import { loadDevnetManifest } from "./devnet";

export const MERIDIAN_PROGRAM_ID_STR = PROGRAM_ID_STR;
export const ED25519_PROGRAM_ID_STR = ED25519_PROGRAM_ID.toBase58();
export const SYSVAR_INSTRUCTIONS_STR = SYSVAR_INSTRUCTIONS_ID.toBase58();
export const PYTH_LAZER_STORAGE_STR = PYTH_LAZER_STORAGE_ID.toBase58();
export { PYTH_LAZER_MAGIC, SELF_INSTRUCTION_INDEX };

/** Pyth Hermes v2 feed identifiers (64-hex-char IDs without 0x prefix). */
export const PYTH_HERMES_FEED_IDS = {
  SOL_USD: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  BTC_USD: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  ETH_USD: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
  NVDA_USD: "b1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593",
  AAPL_USD: "49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688",
  TSLA_USD: "16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1",
  SPY_USD: "19e09bb805456ada3979a7d1cbb4b6d63babc3a0f8e8a9509f68afa5c4c11cd5",
  QQQ_USD: "9695e2b96ea7b3859da9ed25b7a46a920a776e2fdae19a7bcfdf2b219230452d",
  COIN_USD: "fee33f2a978bf32dd6b662b65ba8083c6773b494f8401194ec1870c640860245",
  MSTR_USD: "e1e80251e5f5184f2195008382538e847fafc36f751896889dd3d1b1f6111f09",
  EUR_USD: "a995d00bb36a63cef7fd2c287dc105fc8f3d93779f062f09551b0af3e81ec30b",
  GBP_USD: "84c2dde9633d93d1bcad84e7dc41c9d56578b7ec52fabedc1f335d673df0a7c1",
  USD_CHF: "0b1e3297e69f162877b577b0d6a47a0d63b2392bc8499e6540da4187a63e28f8",
  USD_JPY: "ef2c98c804ba503c6a707e38be4dfbb16683775f195b091252bf24693042fd52",
  XAG_USD: "f2fb02c32b055c805e7238d628e5e9dadef274376114eb1f012337cabe93871e",
  XAU_USD: "765d2ba906dbc32ca17cc11f5310a89e9ee1f6420508c63861f2f8ba4ee34bb2",
  WTI_USD: "925ca92ff005ae943c158e3563f59698ce7e75c5a8c8dd43303a0a154887b3e6",
} as const;

/** Pyth Lazer internal numeric feed IDs matching `MarketState.pyth_lazer_feed_id`. */
export const PYTH_LAZER_FEED_IDS = {
  BTC_USD: 1,
  ETH_USD: 2,
  PYTH_USD: 3,
  SOL_USD: 6,
  JUP_USD: 7,
  WIF_USD: 8,
  SUI_USD: 9,
  DOGE_USD: 10,
  BONK_USD: 11,
  AVAX_USD: 12,
  LINK_USD: 13,
  ARB_USD: 14,
  HYPE_USD: 15,
  RAY_USD: 54,
  JTO_USD: 91,
  PENGU_USD: 97,
  ONDO_USD: 201,
  DRIFT_USD: 249,
  EUR_USD: 327,
  GBP_USD: 333,
  USD_CHF: 339,
  USD_JPY: 340,
  XAG_USD: 345,
  XAU_USD: 346,
  ORCA_USD: 521,
  WTI_USD: 657,
  AAPL_USD: 922,
  COIN_USD: 1042,
  MSTR_USD: 1294,
  NVDA_USD: 1314,
  QQQ_USD: 1363,
  SPY_USD: 1398,
  TSLA_USD: 1435,
} as const;

export const DEFAULT_HERMES_URL = "https://hermes.pyth.network";
export const DEFAULT_GATEWAY_URL = "http://localhost:4000";

export type OracleSourceMode = "auto" | "hermes" | "gbm" | "shock";

export interface FeedSpec {
  readonly symbol: string;
  readonly hermesId: string;
  readonly lazerFeedId: number;
  readonly riskGroupId: number;
  readonly initialPriceMicroUsdc: bigint;
  readonly annualVol: number;
  readonly gatePair?: string;
  readonly coingeckoId?: string;
}

export const ALL_FEED_SPECS: readonly FeedSpec[] = PYTH_FEED_CATALOG.map((f) => ({
  symbol: f.symbol,
  hermesId: f.hermesId,
  lazerFeedId: f.feedId,
  riskGroupId: f.riskGroupId,
  initialPriceMicroUsdc: BigInt(Math.max(1, Math.round(f.fallbackSpotUsd * 1_000_000))),
  annualVol: f.annualVol,
  gatePair: f.gatePair,
  coingeckoId: f.coingeckoId,
}));

export const FEED_SPEC_BY_LAZER_ID: ReadonlyMap<number, FeedSpec> = new Map(
  ALL_FEED_SPECS.map((s) => [s.lazerFeedId, s]),
);

export const DEFAULT_FEED_SPECS: readonly FeedSpec[] = [
  {
    symbol: "SOL/USD",
    hermesId: PYTH_HERMES_FEED_IDS.SOL_USD,
    lazerFeedId: PYTH_LAZER_FEED_IDS.SOL_USD,
    riskGroupId: 0,
    initialPriceMicroUsdc: 72_000_000n,
    annualVol: 0.72,
    gatePair: "SOL_USDT",
    coingeckoId: "solana",
  },
  {
    symbol: "BTC/USD",
    hermesId: PYTH_HERMES_FEED_IDS.BTC_USD,
    lazerFeedId: PYTH_LAZER_FEED_IDS.BTC_USD,
    riskGroupId: 1,
    initialPriceMicroUsdc: 61_500_000_000n,
    annualVol: 0.52,
    gatePair: "BTC_USDT",
    coingeckoId: "bitcoin",
  },
  {
    symbol: "ETH/USD",
    hermesId: PYTH_HERMES_FEED_IDS.ETH_USD,
    lazerFeedId: PYTH_LAZER_FEED_IDS.ETH_USD,
    riskGroupId: 2,
    initialPriceMicroUsdc: 1_715_000_000n,
    annualVol: 0.65,
    gatePair: "ETH_USDT",
    coingeckoId: "ethereum",
  },
] as const;

export type KeeperTransportMode = "gateway" | "rpc";

export type KeeperCluster = "local" | "devnet" | "mainnet";

export interface KeeperMeshConfig {
  readonly keeperMode?: KeeperTransportMode;
  readonly cluster?: KeeperCluster;
  readonly gatewayUrl: string;
  readonly solanaRpcUrl?: string;
  readonly programId?: string;
  readonly lookupTableAddress?: string;
  readonly lazerStoragePubkey?: string;
  readonly jitoRatePubkey?: string;
  readonly keeperKeypairPath?: string;
  /** Optional comma-separated 64-byte hex or base64 TEE enclave secret keys (required on Mainnet). */
  readonly teeEnclaveSecretKeysEnv?: string;
  readonly hermesUrl: string;
  readonly oracleMode: OracleSourceMode;
  readonly tickMs: number;
  readonly priceMoveThresholdBps: number;
  readonly maxOracleSlotGapMs: number;
  readonly hermesTimeoutMs: number;
  readonly gbmSeed: number;
  readonly jitoRateBps: number;
  readonly enableAutoLiquidation: boolean;
  readonly enableAutoParametricSettle: boolean;
  readonly enableAutoDcrRelay: boolean;
  /**
   * P1-7 safety gate: blind `vwap >= 5000` auto-DCR proposal is disabled by default on RPC/Mainnet.
   * Only allowed for local/devnet tests when explicitly enabled (`KEEPER_ALLOW_UNSAFE_VWAP_DCR=true`).
   */
  readonly enableAutoDcrVwapFallback?: boolean;
  readonly enableAutoSimplexArb: boolean;
  readonly keeperSeedByte: number;
  readonly lazerSignerSeedByte: number;
}

export function loadKeeperConfigFromEnv(
  overrides: Partial<KeeperMeshConfig> = {},
): KeeperMeshConfig {
  const modeEnv = process.env.KEEPER_ORACLE_MODE;
  const oracleMode: OracleSourceMode =
    modeEnv === "hermes" || modeEnv === "gbm" || modeEnv === "shock" || modeEnv === "auto"
      ? modeEnv
      : "auto";

  const keeperModeEnv = process.env.KEEPER_MODE?.trim().toLowerCase();
  const isRpcMode =
    overrides.keeperMode === "rpc" ||
    keeperModeEnv === "rpc" ||
    (overrides.keeperMode !== "gateway" &&
      keeperModeEnv !== "gateway" &&
      Boolean(overrides.solanaRpcUrl ?? process.env.SOLANA_RPC_URL));
  const manifest = isRpcMode ? loadDevnetManifest() : null;

  const defaultTickMs = isRpcMode ? 20_000 : 400;
  const parsedTick = Number(process.env.KEEPER_TICK_MS ?? String(defaultTickMs));
  const tickMs = Number.isFinite(parsedTick) && parsedTick >= 20 ? parsedTick : defaultTickMs;

  const clusterEnv = process.env.MERIDIAN_CLUSTER?.trim().toLowerCase();
  const cluster: KeeperCluster =
    clusterEnv === "mainnet" || clusterEnv === "mainnet-beta"
      ? "mainnet"
      : clusterEnv === "devnet" || isRpcMode
      ? "devnet"
      : "local";
  const allowUnsafeVwapEnv = process.env.KEEPER_ALLOW_UNSAFE_VWAP_DCR?.trim().toLowerCase();
  const enableAutoDcrRelayEnv = process.env.KEEPER_ENABLE_AUTO_DCR_RELAY?.trim().toLowerCase();

  return {
    keeperMode: isRpcMode ? "rpc" : "gateway",
    cluster,
    gatewayUrl: process.env.GATEWAY_URL ?? DEFAULT_GATEWAY_URL,
    solanaRpcUrl: isRpcMode
      ? process.env.SOLANA_RPC_URL ?? manifest?.rpcUrl ?? "https://api.devnet.solana.com"
      : process.env.SOLANA_RPC_URL,
    programId: isRpcMode
      ? process.env.MERIDIAN_PROGRAM_ID ?? manifest?.programId ?? MERIDIAN_PROGRAM_ID_STR
      : process.env.MERIDIAN_PROGRAM_ID,
    lookupTableAddress: isRpcMode
      ? process.env.MERIDIAN_ALT_ADDRESS ?? manifest?.lookupTableAddress
      : undefined,
    lazerStoragePubkey: isRpcMode ? manifest?.lazerStorage : undefined,
    jitoRatePubkey: isRpcMode ? manifest?.jitoRateAccount : undefined,
    keeperKeypairPath: process.env.DEVNET_KEEPER_KEYPAIR,
    teeEnclaveSecretKeysEnv: process.env.MERIDIAN_TEE_SECRET_KEYS,
    hermesUrl: process.env.PYTH_HERMES_URL ?? DEFAULT_HERMES_URL,
    oracleMode,
    tickMs,
    priceMoveThresholdBps: isRpcMode ? 15 : 5,
    maxOracleSlotGapMs: isRpcMode ? 18_000 : 400,
    hermesTimeoutMs: isRpcMode ? 4_000 : 1500,
    gbmSeed: 0x4d45_5249,
    jitoRateBps: 11_850,
    enableAutoLiquidation: true,
    enableAutoParametricSettle: true,
    // P1-7 safety default: blind DCR auto-relay defaults OFF unless explicitly opted-in via env/override
    enableAutoDcrRelay: enableAutoDcrRelayEnv === "true" || enableAutoDcrRelayEnv === "1",
    enableAutoDcrVwapFallback:
      cluster === "mainnet"
        ? false
        : allowUnsafeVwapEnv !== undefined
        ? allowUnsafeVwapEnv === "true" || allowUnsafeVwapEnv === "1"
        : undefined,
    enableAutoSimplexArb: true,
    keeperSeedByte: 0x51,
    lazerSignerSeedByte: 0x77,
    ...overrides,
  };
}
