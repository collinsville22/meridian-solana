import { PublicKey } from "@solana/web3.js";
import { base58 } from "@scure/base";

export const PROGRAM_ID_STR = "Merd1anPerpPred1ct1onCLoB111111111111111111";
export const PROGRAM_ID_DISPLAY_STR = "Merd1anPerpPred1ct1onCLoB111111111111111111";
export const MERIDIAN_STRUCTURED_PROGRAM_ID = "MerdStruc1111111111111111111111111111111111";
export const MERIDIAN_STRUCTURED_PROGRAM_ID_STR = MERIDIAN_STRUCTURED_PROGRAM_ID;
export const DEVNET_CLEARING_PROGRAM_ID_STR = "6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG";
export const DEVNET_STRUCTURED_PROGRAM_ID_STR = "6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq";
export const SPL_TOKEN_PROGRAM_ID_STR = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SPL_TOKEN_PROGRAM_ID = /*#__PURE__*/ new PublicKey(SPL_TOKEN_PROGRAM_ID_STR);
export const ASSOCIATED_TOKEN_PROGRAM_ID_STR = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

// Account byte footprints (1-to-1 with `crates/meridian-core/src/lib.rs`)
export const GLOBAL_CONFIG_SIZE = 512;
export const MARKET_STATE_SIZE = 1_024;
export const ORDERBOOK_SLAB_SIZE = 131_072; // 128 KB exact
export const MARGIN_ACCOUNT_SIZE = 1_280;
export const LIQUIDITY_VAULT_SIZE = 512;
export const LP_POSITION_SIZE = 128;
export const HYPER_SIMPLEX_MARKET_SIZE = 4_096; // 4 KB exact (2..64 outcomes, 1-tx)
export const HYPER_SIMPLEX_POSITION_SIZE = 1_152; // per-event user position PDA
export const COMPACT_SLAB_SIZE = 9_264; // 1c grid (1..=99), 256 orders, 1-tx
export const GOVERNANCE_TIMELOCK_SIZE = 256; // 24h timelocked GlobalConfig governance

export const PYTH_LAZER_PROGRAM_ID_STR = "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt";
export const PYTH_LAZER_OFFICIAL_MAGIC = 0x93c7_d375;

// Little-Endian u64 discriminators at offset 0x000
export const DISC_GLOBAL_CONFIG = 0x0147_4643_4452_454dn; // "MERDCFG\x01"
export const DISC_MARKET_STATE = 0x0154_4b4d_4452_454dn; // "MERDMKT\x01"
export const DISC_ORDERBOOK_SLAB = 0x0142_4c53_4452_454dn; // "MERDSLB\x01"
export const DISC_MARGIN_ACCOUNT = 0x0147_524d_4452_454dn; // "MERDMRG\x01"
export const DISC_LIQUIDITY_VAULT = 0x0154_4c56_4452_454dn; // "MERDVLT\x01"
export const DISC_LP_POSITION = 0x0150_504c_4452_454dn; // "MERDLPP\x01"
export const DISC_HYPER_SIMPLEX_MARKET = 0x0150_5948_4452_454dn; // "MERDHYP\x01"
export const DISC_HYPER_SIMPLEX_POSITION = 0x0153_5048_4452_454dn; // "MERDHPS\x01"
export const DISC_COMPACT_SLAB = 0x0142_5343_4452_454dn; // "MERDCSB\x01"
export const DISC_GOVERNANCE_TIMELOCK = 0x0156_4f47_4452_454dn; // "MERDGOV\x01"

export const ACCOUNT_DISCRIMINATOR_ASCII = {
  GlobalConfig: "MERDCFG\x01",
  MarketState: "MERDMKT\x01",
  OrderbookSlab: "MERDSLB\x01",
  MarginAccount: "MERDMRG\x01",
  LiquidityVault: "MERDVLT\x01",
  LpPosition: "MERDLPP\x01",
  HyperSimplexMarket: "MERDHYP\x01",
  HyperSimplexPosition: "MERDHPS\x01",
  CompactBinarySlab: "MERDCSB\x01",
  GovernanceTimelock: "MERDGOV\x01",
} as const;

// Governance actions (`0x04 UpdateGlobalConfig`)
export const GOV_ACTION_PROPOSE_TEE_SIGNER = 0;
export const GOV_ACTION_PROPOSE_COUNCIL_ROOT = 1;
export const GOV_ACTION_PROPOSE_ADMIN_TRANSFER = 2;
export const GOV_ACTION_EXECUTE_TIMELOCK = 3;
export const GOV_ACTION_CANCEL_TIMELOCK = 4;
export const GOV_ACTION_ACCEPT_ADMIN = 5;
export const GOV_ACTION_TOGGLE_PAUSE = 6;
export const GOV_ACTION_SWEEP_PROTOCOL_FEES = 7;
export const GOV_ACTION_ENABLE_DOLLAR_SCALE = 8;
export const GOV_ACTION_PROPOSE_TEE_QUORUM = 9;
export const GOV_ACTION_SET_BAM_ACE_CONFIG = 10;

// Hyper-Simplex resolution actions (`0x08 ResolveOrEliminateHyperSimplex`)
export const HYPER_RESOLVE_PYTH_RANGE = 0;
export const HYPER_RESOLVE_DCR_PROPOSE = 1;
export const HYPER_RESOLVE_DCR_CHALLENGE = 2;
export const HYPER_RESOLVE_DCR_FINALIZE = 3;
export const HYPER_RESOLVE_ELIMINATE_OUTCOME = 4;
export const HYPER_RESOLVE_EMERGENCY_VOID = 5;

// Rent reclamation targets (`0x09 CloseAccountRent`)
export const CLOSE_TARGET_MARKET_AND_SLAB = 0;
export const CLOSE_TARGET_COMPACT_SLAB = 1;
export const CLOSE_TARGET_LP_POSITION = 2;
export const CLOSE_TARGET_MARGIN_ACCOUNT = 3;
export const CLOSE_TARGET_HYPER_MARKET = 4;
export const CLOSE_TARGET_HYPER_POSITION = 5;
export const CLOSE_TARGET_OPTION_SERIES = 6;
export const CLOSE_TARGET_WITHDRAW_TICKET = 7;
export const CLOSE_TARGET_COLLATERAL_EXT = 8;

export const GLOBAL_FLAG_FLOAT_DOLLAR_SCALE = 1 << 7; // 0x80 => $4.295B borrow/float scale
export const BAM_FLAG_ENABLED = 1 << 0;
export const BAM_FLAG_PRIORITY_REBATE = 1 << 1;
export const BAM_FLAG_REQUIRE_TIP_FLOOR = 1 << 2;
export const BAM_VALID_FLAGS_MASK =
  BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE | BAM_FLAG_REQUIRE_TIP_FLOOR;
export const BAM_ACE_MAX_MAKER_REBATE_BOOST_BPS = 10;
export const GLOBAL_FLAG_BAM_ENABLED = 1 << 3;
export const GLOBAL_FLAG_BAM_PRIORITY_REBATE = 1 << 4;
export const GLOBAL_FLAG_BAM_REQUIRE_TIP_FLOOR = 1 << 5;
export const GLOBAL_BAM_FLAGS_MASK =
  GLOBAL_FLAG_BAM_ENABLED |
  GLOBAL_FLAG_BAM_PRIORITY_REBATE |
  GLOBAL_FLAG_BAM_REQUIRE_TIP_FLOOR;
export const ESTIMATED_HYPER_MARKET_RENT_LAMPORTS = 29_400_000n; // ~0.0294 SOL (4 KB)
export const ESTIMATED_HYPER_POS_RENT_LAMPORTS = 8_900_000n; // ~0.0089 SOL (1,152 B)
export const ESTIMATED_COMPACT_BINARY_RENT_LAMPORTS = 75_000_000n; // ~0.075 SOL (1 KB + 9,264 B)

export function bytesToBase58(bytes: Uint8Array): string {
  return base58.encode(bytes);
}

export function base58ToBytes(str: string): Uint8Array {
  return base58.decode(str);
}

// ============================================================================
// V6.2 UNIVERSAL PERMISSIONLESS MARKETS CONSTANTS & VERIFIED PYTH FEED CATALOG
// ============================================================================

export const COMPARE_GREATER_OR_EQUAL = 0;
export const COMPARE_LESS_OR_EQUAL = 1;
export const COMPARE_IN_RANGE = 2;
export const COMPARE_STRICTLY_LESS = 3;

export const SIMPLEX_FLAG_EMERGENCY_VOID = 1 << 2; // 0x04
export const MICRO_FLAG_EMERGENCY_VOIDED = 1 << 5; // 0x20

export const MICRO_MIN_BOND_BINARY_MICRO_USDC = 100_000_000n; // $100 USDC
export const MICRO_MIN_BOND_SIMPLEX_MICRO_USDC = 250_000_000n; // $250 USDC (anchor leg)
export const MICRO_MIN_BOND_MICRO_USDC = 500_000_000n; // $500 USDC (Perp / Formula / Funding / DCR)
export const MICRO_MAX_STRIKE_MICRO_USDC = 1_000_000_000_000_000n; // $1B (< 1<<62)
export const MICRO_FUNDING_VOLUNTARY_LOCK_S = 86_400; // 24h lock on Type 5 voluntary wind-down
export const MICRO_EMERGENCY_VOID_PYTH_GRACE_S = 48 * 3_600; // 48h dead-feed grace
export const MICRO_EMERGENCY_VOID_DCR_GRACE_S = 7 * 86_400; // 7d abandoned-DCR grace

export const MICRO_ACTION_EMERGENCY_VOID = 7;
export const MICRO_ACTION_RELEASE_FUNDING_CHILD = 8;

export const SLAB_REALLOC_STEP_BYTES = 10_240;
export const SLAB_ALLOC_TX_COUNT = Math.ceil(ORDERBOOK_SLAB_SIZE / SLAB_REALLOC_STEP_BYTES); // 13
export const ESTIMATED_MARKET_RENT_LAMPORTS = 925_000_000n; // ~0.925 SOL (128KB slab + 1KB mkt + 165B vault)
export const ESTIMATED_LP_POS_RENT_LAMPORTS = 1_800_000n; // ~0.0018 SOL (128B LpPosition PDA)

export interface PythFeedCatalogEntry {
  readonly feedId: number;
  readonly baseAsset: string;
  readonly symbol: string;
  readonly label: string;
  readonly hermesId: string;
  readonly benchmarksSymbol: string;
  /** Real-time CEX spot ticker pair on Gate.io (`SOL_USDT`, `BTC_USDT`, etc.) */
  readonly gatePair: string;
  /** CoinGecko asset ID (`solana`, `bitcoin`, etc.) for multi-source live spot fallback */
  readonly coingeckoId: string;
  readonly riskGroupId: number;
  readonly defaultTickSizeMicroUsdc: number;
  readonly fallbackSpotUsd: number;
  readonly annualVol: number;
  /** Asset class for UI grouping & non-crypto feed routing (defaults to "crypto"). */
  readonly assetClass?: "crypto" | "equity" | "fx" | "commodity";
  /** True for Core SOL collateral feed (#6), which cannot be reused for isolated Linear Perps. */
  readonly isCoreCollateralFeed?: boolean;
}

/**
 * Single source of truth for verified live feeds across SDK, Indexer, Keeper, MM-Bot, and Terminal.
 * Combines Pyth Hermes v2 IDs, Pyth Benchmarks symbols, Gate.io live spot pairs, and CoinGecko IDs.
 */
export const PYTH_FEED_CATALOG: readonly PythFeedCatalogEntry[] = [
  {
    feedId: 1,
    baseAsset: "BTC",
    symbol: "BTC/USD",
    label: "Bitcoin (BTC / USD)",
    hermesId: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
    benchmarksSymbol: "Crypto.BTC/USD",
    gatePair: "BTC_USDT",
    coingeckoId: "bitcoin",
    riskGroupId: 1,
    defaultTickSizeMicroUsdc: 1_000_000,
    fallbackSpotUsd: 61_500,
    annualVol: 0.52,
  },
  {
    feedId: 2,
    baseAsset: "ETH",
    symbol: "ETH/USD",
    label: "Ethereum (ETH / USD)",
    hermesId: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
    benchmarksSymbol: "Crypto.ETH/USD",
    gatePair: "ETH_USDT",
    coingeckoId: "ethereum",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 1_715,
    annualVol: 0.65,
  },
  {
    feedId: 6,
    baseAsset: "SOL",
    symbol: "SOL/USD",
    label: "Solana (SOL / USD)",
    hermesId: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    benchmarksSymbol: "Crypto.SOL/USD",
    gatePair: "SOL_USDT",
    coingeckoId: "solana",
    riskGroupId: 0,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 72,
    annualVol: 0.72,
    isCoreCollateralFeed: true,
  },
  {
    feedId: 7,
    baseAsset: "JUP",
    symbol: "JUP/USD",
    label: "Jupiter (JUP / USD)",
    hermesId: "0a0408d619e9380abad35060f9192039ed5042fa6f82301d0e48bb52be830996",
    benchmarksSymbol: "Crypto.JUP/USD",
    gatePair: "JUP_USDT",
    coingeckoId: "jupiter-exchange-solana",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 1_000,
    fallbackSpotUsd: 0.24,
    annualVol: 0.95,
  },
  {
    feedId: 8,
    baseAsset: "WIF",
    symbol: "WIF/USD",
    label: "dogwifhat (WIF / USD)",
    hermesId: "4ca4beeca86f0d164160323817a4e42b10010a724c2217c6ee41b54cd4cc61fc",
    benchmarksSymbol: "Crypto.WIF/USD",
    gatePair: "WIF_USDT",
    coingeckoId: "dogwifcoin",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 1_000,
    fallbackSpotUsd: 0.13,
    annualVol: 1.15,
  },
  {
    feedId: 9,
    baseAsset: "SUI",
    symbol: "SUI/USD",
    label: "Sui (SUI / USD)",
    hermesId: "23d7315113f5b1d3ba7a83604c44b94d79f4fd69af77f804fc7f920a6dc65744",
    benchmarksSymbol: "Crypto.SUI/USD",
    gatePair: "SUI_USDT",
    coingeckoId: "sui",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 0.68,
    annualVol: 0.9,
  },
  {
    feedId: 10,
    baseAsset: "DOGE",
    symbol: "DOGE/USD",
    label: "Dogecoin (DOGE / USD)",
    hermesId: "dcef50dd0a4cd2dcc17e45df1676dcb336a11a61c69df7a0299b0150c672d25c",
    benchmarksSymbol: "Crypto.DOGE/USD",
    gatePair: "DOGE_USDT",
    coingeckoId: "dogecoin",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 100,
    fallbackSpotUsd: 0.057,
    annualVol: 0.95,
  },
  {
    feedId: 11,
    baseAsset: "BONK",
    symbol: "BONK/USD",
    label: "Bonk (BONK / USD)",
    hermesId: "72b021217ca3fe68922a19aaf990109cb9d84e9ad004b4d2025ad6f529314419",
    benchmarksSymbol: "Crypto.BONK/USD",
    gatePair: "BONK_USDT",
    coingeckoId: "bonk",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 1,
    fallbackSpotUsd: 0.0000022,
    annualVol: 1.2,
  },
  {
    feedId: 12,
    baseAsset: "AVAX",
    symbol: "AVAX/USD",
    label: "Avalanche (AVAX / USD)",
    hermesId: "93da3352f9f1d105fdfe4971cfa80e9dd777bfc5d0f683ebb6e1294b92137bb7",
    benchmarksSymbol: "Crypto.AVAX/USD",
    gatePair: "AVAX_USDT",
    coingeckoId: "avalanche-2",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 6.82,
    annualVol: 0.85,
  },
  {
    feedId: 13,
    baseAsset: "LINK",
    symbol: "LINK/USD",
    label: "Chainlink (LINK / USD)",
    hermesId: "8ac0c70fff57e9aefdf5edf44b51d62c2d433653cbb2cf5cc06bb115af04d221",
    benchmarksSymbol: "Crypto.LINK/USD",
    gatePair: "LINK_USDT",
    coingeckoId: "chainlink",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 9.09,
    annualVol: 0.8,
  },
  {
    feedId: 14,
    baseAsset: "ARB",
    symbol: "ARB/USD",
    label: "Arbitrum (ARB / USD)",
    hermesId: "3fa4252848f9f0a1480be62745a4629d9eb1322aebab8a791e344b3b9c1adcf5",
    benchmarksSymbol: "Crypto.ARB/USD",
    gatePair: "ARB_USDT",
    coingeckoId: "arbitrum",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 1_000,
    fallbackSpotUsd: 0.11,
    annualVol: 0.88,
  },
  {
    feedId: 15,
    baseAsset: "HYPE",
    symbol: "HYPE/USD",
    label: "Hyperliquid (HYPE / USD)",
    hermesId: "4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b",
    benchmarksSymbol: "Crypto.HYPE/USD",
    gatePair: "HYPE_USDT",
    coingeckoId: "hyperliquid",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 64,
    annualVol: 1.05,
    assetClass: "crypto",
  },
  // Verified Solana Ecosystem Pyth Lazer Feeds (history.pyth-lazer.dourolabs.app/history/v1/symbols)
  {
    feedId: 3,
    baseAsset: "PYTH",
    symbol: "PYTH/USD",
    label: "Pyth Network (PYTH / USD)",
    hermesId: "0bbf28e9a841a1cc788f6a361b17ca072d0ea3098a1e5df1c3922d06719579ff",
    benchmarksSymbol: "Crypto.PYTH/USD",
    gatePair: "PYTH_USDT",
    coingeckoId: "pyth-network",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 100,
    fallbackSpotUsd: 0.16,
    annualVol: 0.95,
    assetClass: "crypto",
  },
  {
    feedId: 54,
    baseAsset: "RAY",
    symbol: "RAY/USD",
    label: "Raydium (RAY / USD)",
    hermesId: "91568baa8beb53db23eb3fb7f22c6e8bd303d103919e19733f2bb642d3e7987a",
    benchmarksSymbol: "Crypto.RAY/USD",
    gatePair: "RAY_USDT",
    coingeckoId: "raydium",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 1_000,
    fallbackSpotUsd: 2.14,
    annualVol: 1.0,
    assetClass: "crypto",
  },
  {
    feedId: 91,
    baseAsset: "JTO",
    symbol: "JTO/USD",
    label: "Jito (JTO / USD)",
    hermesId: "b43660a5f790c69354b0729a5ef9d50d68f1df92107540210b9cccba1f947cc2",
    benchmarksSymbol: "Crypto.JTO/USD",
    gatePair: "JTO_USDT",
    coingeckoId: "jito-governance-token",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 1_000,
    fallbackSpotUsd: 1.84,
    annualVol: 0.92,
    assetClass: "crypto",
  },
  {
    feedId: 97,
    baseAsset: "PENGU",
    symbol: "PENGU/USD",
    label: "Pudgy Penguins (PENGU / USD)",
    hermesId: "bed3097008b9b5e3c93bec20be79cb43986b85a996475589351a21e67bae9b61",
    benchmarksSymbol: "Crypto.PENGU/USD",
    gatePair: "PENGU_USDT",
    coingeckoId: "pudgy-penguins",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 10,
    fallbackSpotUsd: 0.014,
    annualVol: 1.25,
    assetClass: "crypto",
  },
  {
    feedId: 201,
    baseAsset: "ONDO",
    symbol: "ONDO/USD",
    label: "Ondo Finance (ONDO / USD)",
    hermesId: "d40472610abe56d36d065a0cf889fc8f1dd9f3b7f2a478231a5fc6df07ea5ce3",
    benchmarksSymbol: "Crypto.ONDO/USD",
    gatePair: "ONDO_USDT",
    coingeckoId: "ondo-finance",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 1_000,
    fallbackSpotUsd: 0.92,
    annualVol: 0.85,
    assetClass: "crypto",
  },
  {
    feedId: 249,
    baseAsset: "DRIFT",
    symbol: "DRIFT/USD",
    label: "Drift Protocol (DRIFT / USD)",
    hermesId: "5c1690b27bb02446db17cdda13ccc2c1d609ad6d2ef5bf4983a85ea8b6f19d07",
    benchmarksSymbol: "Crypto.DRIFT/USD",
    gatePair: "DRIFT_USDT",
    coingeckoId: "drift-protocol",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 1_000,
    fallbackSpotUsd: 0.64,
    annualVol: 1.05,
    assetClass: "crypto",
  },
  {
    feedId: 521,
    baseAsset: "ORCA",
    symbol: "ORCA/USD",
    label: "Orca (ORCA / USD)",
    hermesId: "37505261e557e251290b8c8899453064e8d760ed5c65a779726f2490980da74c",
    benchmarksSymbol: "Crypto.ORCA/USD",
    gatePair: "ORCA_USDT",
    coingeckoId: "orca",
    riskGroupId: 2,
    defaultTickSizeMicroUsdc: 1_000,
    fallbackSpotUsd: 2.35,
    annualVol: 0.95,
    assetClass: "crypto",
  },
  // Verified US Equity Pyth Lazer Feeds (Regular Session USD)
  {
    feedId: 922,
    baseAsset: "AAPL",
    symbol: "AAPL/USD",
    label: "Apple Inc. (AAPL / USD)",
    hermesId: "49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688",
    benchmarksSymbol: "Equity.US.AAPL/USD",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 3,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 226.5,
    annualVol: 0.28,
    assetClass: "equity",
  },
  {
    feedId: 1042,
    baseAsset: "COIN",
    symbol: "COIN/USD",
    label: "Coinbase Global (COIN / USD)",
    hermesId: "fee33f2a978bf32dd6b662b65ba8083c6773b494f8401194ec1870c640860245",
    benchmarksSymbol: "Equity.US.COIN/USD",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 3,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 248.0,
    annualVol: 0.68,
    assetClass: "equity",
  },
  {
    feedId: 1294,
    baseAsset: "MSTR",
    symbol: "MSTR/USD",
    label: "MicroStrategy (MSTR / USD)",
    hermesId: "e1e80251e5f5184f2195008382538e847fafc36f751896889dd3d1b1f6111f09",
    benchmarksSymbol: "Equity.US.MSTR/USD",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 3,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 332.0,
    annualVol: 0.78,
    assetClass: "equity",
  },
  {
    feedId: 1314,
    baseAsset: "NVDA",
    symbol: "NVDA/USD",
    label: "NVIDIA Corp. (NVDA / USD)",
    hermesId: "b1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593",
    benchmarksSymbol: "Equity.US.NVDA/USD",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 3,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 138.4,
    annualVol: 0.52,
    assetClass: "equity",
  },
  {
    feedId: 1363,
    baseAsset: "QQQ",
    symbol: "QQQ/USD",
    label: "Invesco QQQ Trust (QQQ / USD)",
    hermesId: "9695e2b96ea7b3859da9ed25b7a46a920a776e2fdae19a7bcfdf2b219230452d",
    benchmarksSymbol: "Equity.US.QQQ/USD",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 3,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 512.0,
    annualVol: 0.22,
    assetClass: "equity",
  },
  {
    feedId: 1398,
    baseAsset: "SPY",
    symbol: "SPY/USD",
    label: "S&P 500 ETF (SPY / USD)",
    hermesId: "19e09bb805456ada3979a7d1cbb4b6d63babc3a0f8e8a9509f68afa5c4c11cd5",
    benchmarksSymbol: "Equity.US.SPY/USD",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 3,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 594.0,
    annualVol: 0.17,
    assetClass: "equity",
  },
  {
    feedId: 1435,
    baseAsset: "TSLA",
    symbol: "TSLA/USD",
    label: "Tesla Inc. (TSLA / USD)",
    hermesId: "16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1",
    benchmarksSymbol: "Equity.US.TSLA/USD",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 3,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 264.2,
    annualVol: 0.62,
    assetClass: "equity",
  },
  // Verified Forex (FX) Pyth Lazer Feeds
  {
    feedId: 327,
    baseAsset: "EURUSD",
    symbol: "EUR/USD",
    label: "Euro / US Dollar (EUR / USD)",
    hermesId: "a995d00bb36a63cef7fd2c287dc105fc8f3d93779f062f09551b0af3e81ec30b",
    benchmarksSymbol: "FX.EUR/USD",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 4,
    defaultTickSizeMicroUsdc: 100,
    fallbackSpotUsd: 1.084,
    annualVol: 0.08,
    assetClass: "fx",
  },
  {
    feedId: 333,
    baseAsset: "GBPUSD",
    symbol: "GBP/USD",
    label: "British Pound / USD (GBP / USD)",
    hermesId: "84c2dde9633d93d1bcad84e7dc41c9d56578b7ec52fabedc1f335d673df0a7c1",
    benchmarksSymbol: "FX.GBP/USD",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 4,
    defaultTickSizeMicroUsdc: 100,
    fallbackSpotUsd: 1.292,
    annualVol: 0.09,
    assetClass: "fx",
  },
  {
    feedId: 339,
    baseAsset: "USDCHF",
    symbol: "USD/CHF",
    label: "US Dollar / Swiss Franc (USD / CHF)",
    hermesId: "0b1e3297e69f162877b577b0d6a47a0d63b2392bc8499e6540da4187a63e28f8",
    benchmarksSymbol: "FX.USD/CHF",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 4,
    defaultTickSizeMicroUsdc: 100,
    fallbackSpotUsd: 0.884,
    annualVol: 0.08,
    assetClass: "fx",
  },
  {
    feedId: 340,
    baseAsset: "USDJPY",
    symbol: "USD/JPY",
    label: "US Dollar / Japanese Yen (USD / JPY)",
    hermesId: "ef2c98c804ba503c6a707e38be4dfbb16683775f195b091252bf24693042fd52",
    benchmarksSymbol: "FX.USD/JPY",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 4,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 151.4,
    annualVol: 0.11,
    assetClass: "fx",
  },
  // Verified Commodities & Precious Metals Pyth Lazer Feeds
  {
    feedId: 345,
    baseAsset: "XAG",
    symbol: "XAG/USD",
    label: "Silver Spot (XAG / USD)",
    hermesId: "f2fb02c32b055c805e7238d628e5e9dadef274376114eb1f012337cabe93871e",
    benchmarksSymbol: "Metal.XAG/USD",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 5,
    defaultTickSizeMicroUsdc: 1_000,
    fallbackSpotUsd: 33.2,
    annualVol: 0.28,
    assetClass: "commodity",
  },
  {
    feedId: 346,
    baseAsset: "XAU",
    symbol: "XAU/USD",
    label: "Gold Spot (XAU / USD)",
    hermesId: "765d2ba906dbc32ca17cc11f5310a89e9ee1f6420508c63861f2f8ba4ee34bb2",
    benchmarksSymbol: "Metal.XAU/USD",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 5,
    defaultTickSizeMicroUsdc: 100_000,
    fallbackSpotUsd: 2945.0,
    annualVol: 0.16,
    assetClass: "commodity",
  },
  {
    feedId: 657,
    baseAsset: "WTI",
    symbol: "WTI/USD",
    label: "WTI Crude Oil Spot (WTI / USD)",
    hermesId: "925ca92ff005ae943c158e3563f59698ce7e75c5a8c8dd43303a0a154887b3e6",
    benchmarksSymbol: "Commodities.USOILSPOT",
    gatePair: "",
    coingeckoId: "",
    riskGroupId: 5,
    defaultTickSizeMicroUsdc: 10_000,
    fallbackSpotUsd: 71.4,
    annualVol: 0.34,
    assetClass: "commodity",
  },
] as const;

export const PYTH_FEED_BY_ID: ReadonlyMap<number, PythFeedCatalogEntry> = new Map(
  PYTH_FEED_CATALOG.map((entry) => [entry.feedId, entry])
);

export function getPythFeedById(feedId: number): PythFeedCatalogEntry | undefined {
  return PYTH_FEED_BY_ID.get(feedId);
}

export function formatPythFeedLabel(feedId: number): string {
  const entry = PYTH_FEED_BY_ID.get(feedId);
  return entry ? entry.baseAsset : `FEED#${feedId}`;
}

// ============================================================================
// STAGE 2 CLEARINGHOUSE & MERIDIAN-STRUCTURED CONSTANTS
// ============================================================================

export const MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES = /*#__PURE__*/ base58.decode(
  MERIDIAN_STRUCTURED_PROGRAM_ID
);

// MarginAccount.lastHealthSlot packed pledge bitmask
export const MARGIN_ACTIVE_PLEDGE_BIT = 1n << 63n;
export const MARGIN_PLEDGE_VALUE_MASK = (1n << 63n) - 1n;

// Ed25519 / RFQ / Fair-Genesis domain prefixes & sentinels
export const NO_ED25519_IX = 0xff;
export const SELF_INSTRUCTION_INDEX = 0xffff;
export const RFQ_DOMAIN_PREFIX = "MERIDIAN_RFQ_V1\0";
export const GENESIS_VRF_DOMAIN_PREFIX = "MERIDIAN_FGVRF1\0";
export const GENESIS_BID_DOMAIN = "MERIDIAN_GENESIS_BID_V1\0";
export const SUM_LEAF_DOMAIN = "MERIDIAN_SUM_LEAF_V1\0";
export const SUM_NODE_DOMAIN = "MERIDIAN_SUM_NODE_V1\0";

export const STRUCTURED_LEG_DESC_SIZE = 32;
export const STRUCTURED_RFQ_QUOTE_MSG_SIZE = 184;
export const GENESIS_VRF_PAYLOAD_SIZE = 176;
export const GENESIS_NUM_BUCKETS = 128;
export const GENESIS_MAX_EPOCHS = 20;
export const GENESIS_BUCKET_STEP_BPS = 250;
export const GENESIS_MIN_PARTICIPANTS_DEFAULT = 25;
export const GENESIS_TEE_BOND_LAMPORTS = 500_000_000n;

// Stage 2 Clearinghouse account sizes (1-to-1 with `crates/meridian-core/src/lib.rs`)
export const OPTION_SERIES_SIZE = 1_024;
export const COLLATERAL_EXT_SIZE = 128;
export const MARKET_RISK_LEDGER_SIZE = 128;
export const CORRELATION_CLUSTER_SIZE = 128;
export const TRANCHE_VAULT_SIZE = 1_024;
export const WITHDRAW_TICKET_SIZE = 128;

// meridian-structured account sizes (1-to-1 with `crates/meridian-structured-core/src/lib.rs`)
export const STRUCTURED_NOTE_SERIES_SIZE = 512;
export const NOTE_RECEIPT_ACCOUNT_SIZE = 256;
export const OP_AMM_POOL_STATE_SIZE = 512;
export const FAIR_GENESIS_AUCTION_SIZE = 8_192;
export const GENESIS_BID_RECEIPT_SIZE = 128;
export const SERIES_POOL_BINDING_SIZE = 32;

// Stage 2 Clearinghouse u64 LE discriminators
export const DISC_OPTION_SERIES = 0x0154_504f_4452_454dn; // "MERDOPT\x01"
export const DISC_COLLATERAL_EXT = 0x0158_4c43_4452_454dn; // "MERDCLX\x01"
export const DISC_MARKET_RISK_LEDGER = 0x014c_524d_4452_454dn; // "MERDMRL\x01"
export const DISC_CORRELATION_CLUSTER = 0x0152_4c43_4452_454dn; // "MERDCLR\x01"
export const DISC_TRANCHE_VAULT = 0x0156_5254_4452_454dn; // "MERDTRV\x01"
export const DISC_WITHDRAW_TICKET = 0x0154_4457_4452_454dn; // "MERDWDT\x01"

// meridian-structured u64 LE discriminators
export const DISC_STRUCTURED_NOTE_SERIES = 0x0153_4e53_4452_454dn; // "MERDSNS\x01"
export const DISC_NOTE_RECEIPT_ACCOUNT = 0x0143_524e_4452_454dn; // "MERDNRC\x01"
export const DISC_OP_AMM_POOL_STATE = 0x014d_4150_4452_454dn; // "MERDPAM\x01"
export const DISC_FAIR_GENESIS_AUCTION = 0x0141_4746_4452_454dn; // "MERDFGA\x01"
export const DISC_GENESIS_BID_RECEIPT = 0x0152_4247_4452_454dn; // "MERDGBR\x01"
export const DISC_SERIES_POOL_BINDING = 0x0142_5053_4452_454dn; // "MERDSPB\x01"

export const STAGE2_AND_STRUCTURED_DISCRIMINATOR_ASCII = {
  OptionSeriesState: "MERDOPT\x01",
  CollateralExt: "MERDCLX\x01",
  MarketRiskLedger: "MERDMRL\x01",
  CorrelationClusterState: "MERDCLR\x01",
  TrancheVaultState: "MERDTRV\x01",
  WithdrawNoticeTicket: "MERDWDT\x01",
  StructuredNoteSeries: "MERDSNS\x01",
  NoteReceiptAccount: "MERDNRC\x01",
  OpAmmPoolState: "MERDPAM\x01",
  FairGenesisAuction: "MERDFGA\x01",
  GenesisBidReceipt: "MERDGBR\x01",
  SeriesPoolBinding: "MERDSPB\x01",
} as const;

// 21 New PDA seed prefix strings (10 Stage 2 Clearinghouse + 11 meridian-structured)
export const SEED_STR_OPTION_SERIES = "meridian_opt_series";
export const SEED_STR_COLLATERAL_EXT = "meridian_coll_ext";
export const SEED_STR_COLLATERAL_VAULT = "meridian_coll_vault";
export const SEED_STR_MARKET_RISK_LEDGER = "meridian_risk_ledger";
export const SEED_STR_CORRELATION_CLUSTER = "meridian_corr_cluster";
export const SEED_STR_TRANCHE_VAULT = "meridian_tranche_vlt";
export const SEED_STR_TRANCHE_USDC_VAULT = "meridian_tranche_usdc";
export const SEED_STR_TRANCHE_RECEIPT_MINT = "meridian_tranche_mint";
export const SEED_STR_TRANCHE_QUEUE_ESCROW = "meridian_tranche_q_esc";
export const SEED_STR_WITHDRAW_TICKET = "meridian_wd_ticket";

export const SEED_STR_STRUCTURED_SERIES = "meridian_note_series";
export const SEED_STR_SERIES_AUTH = "meridian_series_auth";
export const SEED_STR_NOTE_RECEIPT = "meridian_note_receipt";
export const SEED_STR_OP_AMM_POOL = "meridian_op_amm_pool";
export const SEED_STR_FAIR_GENESIS = "meridian_fair_genesis";
export const SEED_STR_AUCTION_AUTH = "meridian_auction_auth";
export const SEED_STR_GENESIS_BID = "meridian_genesis_bid";
export const SEED_STR_SERIES_RECEIPT_MINT = "meridian_series_receipt_mint";
export const SEED_STR_SERIES_USDC_VAULT = "meridian_series_usdc_vault";
export const SEED_STR_GENESIS_USDC_VAULT = "meridian_genesis_usdc_vault";
export const SEED_STR_GENESIS_TOKEN_VAULT = "meridian_genesis_token_vault";
export const SEED_SERIES_POOL = "meridian_series_pool";

// Stage 2 Clearinghouse Opcodes
export const Stage2Opcode = {
  InitOptionSeries: 0x0a,
  InitTrancheVault: 0x0b,
  InitRiskLedgerOrCluster: 0x0c,
  MarkOrExpireOptionSeries: 0x15,
  ExecuteSafetyWaterfall: 0x25,
  ManageTrancheVault: 0x35,
  ManageCollateralExt: 0x4b,
  TradeOrSettleOptionSeries: 0x4c,
} as const;
export type Stage2Opcode = (typeof Stage2Opcode)[keyof typeof Stage2Opcode];

// meridian-structured Opcodes (0x87 is intentionally unmapped!)
export const StructuredOpcode = {
  InitOpAmmPool: 0x80,
  CreateStructuredSeries: 0x81,
  MintStructuredNote: 0x82,
  ObserveAutocallOrBreaker: 0x83,
  RequestNoteExitNotice: 0x84,
  RedeemStructuredNote: 0x85,
  UpdateOpAmmPool: 0x86,
  InitFairGenesisAuction: 0x88,
  CommitGenesisBid: 0x89,
  CancelGenesisBid: 0x8a,
  FinalizeP1VrfClose: 0x8b,
  ChallengeTeeSettlement: 0x8c,
  RevealAndClearGenesisBatch: 0x8d,
  EarlySellGenesisAllocation: 0x8e,
  ClaimVestedGenesisTokens: 0x8f,
  ClaimTeeBond: 0x90,
} as const;
export type StructuredOpcode = (typeof StructuredOpcode)[keyof typeof StructuredOpcode];

// Tranche kinds (`TrancheVaultState.trancheKind`)
export const TrancheKind = {
  Sitg: 0,
  MTail: 1,
  MLp: 2,
  MusdSenior: 3,
} as const;
export type TrancheKind = (typeof TrancheKind)[keyof typeof TrancheKind];

// Structured note template kinds (`StructuredNoteSeries.templateKind`, 1-to-1 with `TEMPLATE_*` 0..=13)
export const NoteTemplateKind = {
  MbasisSol: 0,
  SolAutocallable: 1,
  SolCoveredCall: 2,
  BasisTrade: 3,
  ReverseConvertible: 4,
  Ppn: 5,
  Dci: 6,
  SharkFin: 7,
  LeveragedBooster: 8,
  Cln: 9,
  Etn: 10,
  RangeAccrual: 11,
  FixedYield: 12,
  DeltaNeutralYield: 13,
} as const;
export type NoteTemplateKind = (typeof NoteTemplateKind)[keyof typeof NoteTemplateKind];

// Fair-Genesis auction phases (`FairGenesisAuction.phase`)
export const GenesisPhase = {
  Init: 0,
  P1Open: 1,
  P1Challenge: 2,
  P2Cca: 3,
  Settled: 4,
  Aborted: 5,
  TeeFallbackReveal: 6,
} as const;
export type GenesisPhase = (typeof GenesisPhase)[keyof typeof GenesisPhase];

// Collateral extension source kinds (`CollateralExt.sourceKind`)
export const CollateralSourceKind = {
  None: 0,
  TrancheVaultSpl: 1,
  StructuredSeriesSpl: 2,
} as const;
export type CollateralSourceKind =
  (typeof CollateralSourceKind)[keyof typeof CollateralSourceKind];

// Fair-Genesis epoch finalization flags (`RevealAndClearGenesisBatchArgs.finalizeEpoch`)
export const FinalizeEpoch = {
  Partial: 0,
  P1ToP2: 1,
  P2ToSettled: 2,
  StepP2Epoch: 3,
  RevealOnly: 4,
  TeeOfflineSlash: 5,
  DisposeUnrevealedSettled: 0xfe,
  AbortUnmetGenesis: 0xff,
} as const;
export type FinalizeEpoch = (typeof FinalizeEpoch)[keyof typeof FinalizeEpoch];

// Stage 2 Option / Ticket / Risk enums & flags (1-to-1 with `crates/meridian-core/src/stage2_state.rs` & `stage2_payloads.rs`)
export const OPTION_STATUS_INIT = 0;
export const OPTION_STATUS_ACTIVE = 1;
export const OPTION_STATUS_EXPIRED_MARKED = 2;
export const OPTION_STATUS_SETTLED = 3;

export const OPTION_STYLE_VANILLA = 0;
export const OPTION_STYLE_DIGITAL = 1;
export const OPTION_STYLE_BARRIER_DI_PUT = 2;

export const OPTION_FLAG_CPI_ENABLED = 1 << 0;
export const OPTION_FLAG_SETTLE_FROZEN = 1 << 1;

export const COLLATERAL_FLAG_ACTIVE_PLEDGE = 1 << 0;
export const COLLATERAL_FLAG_SEIZE_IN_PROGRESS = 1 << 1;

export const TICKET_STATUS_QUEUED = 0;
export const TICKET_STATUS_SETTLED = 1;
export const TICKET_STATUS_CANCELLED = 2;

export const MARKET_TIER_PERMISSIONLESS_UNGRADUATED = 0;
export const MARKET_TIER_GRADUATED_CAP = 1;
export const MARKET_TIER_BLUE_CHIP = 2;

export const RISK_SUBOP_INIT_LEDGER = 0;
export const RISK_SUBOP_INIT_CLUSTER = 1;
export const RISK_SUBOP_SYNC_GRADUATION = 2;

export const OPTION_MARK_SURFACE = 0;
export const OPTION_MARK_UPDATE_SVI = 1;
export const OPTION_MARK_EXPIRE_AND_FREEZE = 2;

export const WATERFALL_SUBOP_ABSORB_BAD_DEBT = 0;
export const WATERFALL_SUBOP_ROUTE_YIELD = 1;
export const WATERFALL_SUBOP_SETTLE_SENIOR_BASIS = 2;
export const WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY = 3;

export const TRANCHE_SUBOP_DEPOSIT = 0;
export const TRANCHE_SUBOP_REQUEST_WITHDRAW = 1;
export const TRANCHE_SUBOP_EXECUTE_WITHDRAW = 2;
export const TRANCHE_SUBOP_PRUNE_STALE_OR_DUST = 3;
export const TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI = 4;
export const TRANCHE_SUBOP_UPDATE_GATE_AND_IV = 5;
export const TRANCHE_SUBOP_ROTATE_EPOCH_MINT = 6;
export const TRANCHE_ADMIN_SET_TVL_CAP = 3;

export const TRANCHE_FLAG_SENIOR_TBILL_MODE = 1 << 0;
export const TRANCHE_DUST_SWEEP_SHARES = 1_000_000n;

export const COLL_EXT_SUBOP_PLEDGE = 0;
export const COLL_EXT_SUBOP_UNPLEDGE = 1;
export const COLL_EXT_SUBOP_REFRESH_VALUATION = 2;
export const COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION = 3;

export const OPTION_TRADE_SUBOP_OPEN_CPI = 0;
export const OPTION_TRADE_SUBOP_CLOSE_CPI = 1;
export const OPTION_TRADE_SUBOP_SETTLE_SERIES = 2;

// meridian-structured additional enums (1-to-1 with `crates/meridian-structured-core/src/state.rs`)
export const SERIES_TYPE_FIXED = 0;
export const SERIES_TYPE_OPEN_ENDED_VAULT = 1;

export const SERIES_STATUS_INIT = 0;
export const SERIES_STATUS_ACTIVE = 1;
export const SERIES_STATUS_AUTOCALLED_EARLY = 2;
export const SERIES_STATUS_KNOCKED_IN = 3;
export const SERIES_STATUS_MATURED_PAR = 4;
export const SERIES_STATUS_BREAKER_UNWOUND = 5;
export const SERIES_STATUS_SETTLED = 6;
export const SERIES_STATUS_KNOCKED_OUT = 7;
export const SERIES_STATUS_CREDIT_DEFAULT = 8;
export const SERIES_STATUS_EMERGENCY_VOID = 9;

export const LEG_KIND_SPOT = 0;
export const LEG_KIND_PERP = 1;
export const LEG_KIND_OPTION = 2;
export const LEG_KIND_DIGITAL_SIMPLEX = 3;
export const LEG_KIND_FIXED_YIELD = 4;

export const LEG_FLAG_IS_PUT = 1 << 0;
export const LEG_FLAG_IS_ABOVE_DIG = 1 << 1;
export const LEG_FLAG_EXTINGUISHED = 1 << 2;
export const LEG_FLAG_IS_JITOSOL = 1 << 3;
export const LEG_FLAG_IS_BARRIER_DI = 1 << 4;
export const LEG_FLAG_IS_KNOCK_OUT = 1 << 5;
export const LEG_FLAG_IS_DCR_CREDIT = 1 << 6;
export const LEG_FLAG_IS_EQUATION_OR_FUND_SWAP = 1 << 7;

export const EXEC_SOURCE_OP_AMM = 0;
export const EXEC_SOURCE_MAKER_RFQ = 1;

export const RECEIPT_FLAG_PLEDGED = 1 << 0;
export const RECEIPT_FLAG_NOTICE_PENDING = 1 << 1;
export const RECEIPT_FLAG_FULLY_REDEEMED = 1 << 2;

export const RECEIPT_POOL_FLAG_BOUND = 1 << 0;
export const RECEIPT_POOL_FLAG_CAP_TRACKED = 1 << 1;

export const SERIES_EARLY_EXIT_FEE_BPS_MASK = 0x3fff;
export const SERIES_FEE_FLAG_CAP_TRACKED = 1 << 14;
export const SERIES_FEE_FLAG_POOL_BOUND = 1 << 15;

export const BID_STATUS_COMMITTED = 0;
export const BID_STATUS_REVEALED = 1;
export const BID_STATUS_CUSTODY_LOCKED = 2;
export const BID_STATUS_EARLY_EXITED_POL = 3;
export const BID_STATUS_CLAIMED = 4;
export const BID_STATUS_CANCELLED = 5;
export const BID_STATUS_REFUNDED = 6;

export const BID_PHASE_NONE = 0;
export const BID_PHASE_1 = 1;
export const BID_PHASE_2 = 2;
export const BID_PHASE_ROLLED_P2 = 3;

export const GENESIS_TARGET_SPOT = 0;
export const GENESIS_TARGET_PERP = 1;
export const GENESIS_TARGET_PREDICTION = 2;
export const GENESIS_TARGET_STRUCTURED_NOTE = 3;

export const OP_AMM_MODE_DP_QUOTING = 0;
export const OP_AMM_MODE_ORACLE_FALLBACK = 1;
export const OP_AMM_MODE_HALTED = 2;

export const STRUCTURED_MINT_FLAG_NONE = 0;
export const STRUCTURED_MINT_FLAG_ALLOW_PARTIAL = 1 << 0;
export const STRUCTURED_MINT_FLAG_CROSS_TRANCHE = 1 << 1;
