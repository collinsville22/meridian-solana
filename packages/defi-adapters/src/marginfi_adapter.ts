/**
 * Marginfi v2 Bank Config & Account Health Adapter for Project MERIDIAN v2.
 *
 * Generates canonical Marginfi `BankConfig` definitions for Classic SPL
 * `mUSD-Senior`, `mLP`, `mBASIS-SOL`, and `ETN` mints across both Devnet and
 * Mainnet presets with conservative asset/liability weights (`assetWeightInit`,
 * `assetWeightMaint`, `liabilityWeightInit`, `liabilityWeightMaint`), deposit
 * limits, and Pyth/Switchboard oracle setup derived from live `NavOracleQuote`
 * + `TrancheVaultState` / `StructuredNoteSeries` snapshots.
 *
 * `computeMarginfiAccountHealth(...)` strictly fails closed (`0n` asset value)
 * on pending tranche epoch rotation (`shareEpoch !== activeMintEpoch`), active
 * anomaly cooldown, wiped equity, or settled/terminated structured note status.
 */

import { NoteTemplateKind, TrancheKind, U64_MAX } from "@meridian/sdk";
import type {
  StructuredNoteSeriesData,
  TrancheVaultStateData,
} from "@meridian/sdk";
import {
  BPS_DENOM,
  decimalScale,
  getMeridianProgramConfig,
  mulDivCeil,
  mulDivFloor,
} from "./constants.js";
import type { MeridianCluster } from "./constants.js";
import {
  computeTrancheWithdrawableNavMicro,
  formatExternalOraclePayloads,
} from "./nav_oracle.js";
import type {
  ExternalOraclePayloads,
  NavOracleQuote,
} from "./nav_oracle.js";

// ============================================================================
// CANONICAL MARGINFI V2 PROGRAM & GROUP PRESETS (MAINNET + DEVNET)
// ============================================================================

export const MARGINFI_V2_PROGRAM_ID_STR =
  "MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA";
export const MARGINFI_MAINNET_GROUP_STR =
  "4qp6Fx6tnZkY5Wropq9wUYgtFxXKwE6viZxFHg3rdAG8";
export const MARGINFI_DEVNET_GROUP_STR =
  "FCPfpHA69EbS8f9KKSreTRkXbzFPunsKuSZ5qN9Y4s32";

export type MarginfiMeridianAssetKind =
  | "mUSD-Senior"
  | "mLP"
  | "mBASIS-SOL"
  | "ETN";

export type MarginfiRiskTier = "Collateral" | "Isolated";
export type MarginfiOperationalState = "Operational" | "ReduceOnly" | "Paused";
export type MarginfiOracleSetupKind = "PythPushOracle" | "SwitchboardPull";

export interface MarginfiClusterPreset {
  readonly cluster: MeridianCluster;
  readonly marginfiProgramId: string;
  readonly defaultGroup: string;
  readonly usdcMint: string;
  readonly oracleMaxAgeSeconds: number;
}

export function getMarginfiClusterPreset(
  cluster: MeridianCluster
): MarginfiClusterPreset {
  const meridian = getMeridianProgramConfig(cluster);
  if (cluster === "devnet" || cluster === "localnet") {
    return {
      cluster,
      marginfiProgramId: MARGINFI_V2_PROGRAM_ID_STR,
      defaultGroup: MARGINFI_DEVNET_GROUP_STR,
      usdcMint: meridian.usdcMint.toBase58(),
      oracleMaxAgeSeconds: 120,
    };
  }
  return {
    cluster,
    marginfiProgramId: MARGINFI_V2_PROGRAM_ID_STR,
    defaultGroup: MARGINFI_MAINNET_GROUP_STR,
    usdcMint: meridian.usdcMint.toBase58(),
    oracleMaxAgeSeconds: 60,
  };
}

export interface MarginfiAssetWeightPreset {
  readonly assetKind: MarginfiMeridianAssetKind;
  readonly assetWeightInitBps: number;
  readonly assetWeightMaintBps: number;
  readonly liabilityWeightInitBps: number;
  readonly liabilityWeightMaintBps: number;
  readonly riskTier: MarginfiRiskTier;
  readonly mainnetDepositLimitMicro: bigint;
  readonly devnetDepositLimitMicro: bigint;
  readonly maxShareOfVaultTvlBps: number;
  readonly totalAssetValueInitLimitMicro: bigint;
}

/**
 * Conservative Marginfi bank weight presets for MERIDIAN Classic SPL receipts.
 * Every initial asset weight is strictly `<=` the Rust kernel `CollateralExt` floor.
 */
export const MARGINFI_ASSET_WEIGHT_PRESETS: Readonly<
  Record<MarginfiMeridianAssetKind, MarginfiAssetWeightPreset>
> = {
  "mUSD-Senior": {
    assetKind: "mUSD-Senior",
    assetWeightInitBps: 8_500, // 0.85
    assetWeightMaintBps: 9_000, // 0.90
    liabilityWeightInitBps: 11_500, // 1.15
    liabilityWeightMaintBps: 11_000, // 1.10
    riskTier: "Collateral",
    mainnetDepositLimitMicro: 50_000_000_000_000n, // $50M
    devnetDepositLimitMicro: 2_000_000_000_000n, // $2M
    maxShareOfVaultTvlBps: 5_000,
    totalAssetValueInitLimitMicro: 40_000_000_000_000n,
  },
  "mBASIS-SOL": {
    assetKind: "mBASIS-SOL",
    assetWeightInitBps: 8_000, // 0.80
    assetWeightMaintBps: 8_600, // 0.86
    liabilityWeightInitBps: 12_000, // 1.20
    liabilityWeightMaintBps: 11_200, // 1.12
    riskTier: "Collateral",
    mainnetDepositLimitMicro: 25_000_000_000_000n, // $25M
    devnetDepositLimitMicro: 1_000_000_000_000n, // $1M
    maxShareOfVaultTvlBps: 5_000,
    totalAssetValueInitLimitMicro: 20_000_000_000_000n,
  },
  mLP: {
    assetKind: "mLP",
    assetWeightInitBps: 6_000, // 0.60
    assetWeightMaintBps: 7_000, // 0.70
    liabilityWeightInitBps: 13_000, // 1.30
    liabilityWeightMaintBps: 12_000, // 1.20
    riskTier: "Collateral",
    mainnetDepositLimitMicro: 15_000_000_000_000n, // $15M
    devnetDepositLimitMicro: 500_000_000_000n, // $500k
    maxShareOfVaultTvlBps: 4_000,
    totalAssetValueInitLimitMicro: 12_000_000_000_000n,
  },
  ETN: {
    assetKind: "ETN",
    assetWeightInitBps: 5_500, // 0.55
    assetWeightMaintBps: 6_500, // 0.65
    liabilityWeightInitBps: 13_500, // 1.35
    liabilityWeightMaintBps: 12_500, // 1.25
    riskTier: "Isolated",
    mainnetDepositLimitMicro: 10_000_000_000_000n, // $10M
    devnetDepositLimitMicro: 250_000_000_000n, // $250k
    maxShareOfVaultTvlBps: 3_500,
    totalAssetValueInitLimitMicro: 8_000_000_000_000n,
  },
};

/** Exact pure-integer decimal formatter for basis points (e.g. `8500 -> "0.8500"`, `11500 -> "1.1500"`). */
export function formatBpsAsFixedDecimal(bps: number): string {
  const safe = Math.max(0, Math.trunc(bps));
  const whole = Math.floor(safe / 10_000);
  const frac = (safe % 10_000).toString().padStart(4, "0");
  return `${whole}.${frac}`;
}

// ============================================================================
// MARGINFI BANK CONFIG TYPES & BUILDER
// ============================================================================

export interface MarginfiOracleSetupConfig {
  readonly oracleSetup: MarginfiOracleSetupKind;
  readonly oracleKeys: readonly string[];
  readonly pythFeedIdHex: string;
  readonly oracleMaxAgeSeconds: number;
  readonly oracleMaxConfidenceIntervalBps: number;
}

export interface MarginfiBankConfig {
  readonly cluster: MeridianCluster;
  readonly marginfiProgramId: string;
  readonly group: string;
  readonly assetKind: MarginfiMeridianAssetKind;
  readonly symbol: string;
  readonly mint: string;
  readonly mintDecimals: number;
  /** Marginfi I80F48-compatible decimal string (e.g. `"0.8500"`). */
  readonly assetWeightInit: string;
  readonly assetWeightMaint: string;
  readonly liabilityWeightInit: string;
  readonly liabilityWeightMaint: string;
  /** Exact pure-integer weights in bps (`10_000` = `1.0000`). */
  readonly assetWeightInitBps: number;
  readonly assetWeightMaintBps: number;
  readonly liabilityWeightInitBps: number;
  readonly liabilityWeightMaintBps: number;
  readonly depositLimitMicro: bigint;
  /** Collateral-only receipts set `borrowLimitMicro = 0n` by default. */
  readonly borrowLimitMicro: bigint;
  readonly totalAssetValueInitLimitMicro: bigint;
  readonly operationalState: MarginfiOperationalState;
  readonly riskTier: MarginfiRiskTier;
  readonly oracle: MarginfiOracleSetupConfig;
  readonly oracleQuote: NavOracleQuote;
  readonly externalOracles: ExternalOraclePayloads;
}

export interface BuildMarginfiBankConfigParams {
  readonly cluster: MeridianCluster;
  readonly quote: NavOracleQuote;
  readonly assetKind?: MarginfiMeridianAssetKind;
  readonly group?: string;
  readonly mintDecimals?: number;
  readonly oracleSetup?: MarginfiOracleSetupKind;
  readonly oracleKeys?: readonly string[];
  readonly vault?: TrancheVaultStateData;
  readonly series?: StructuredNoteSeriesData;
  readonly depositLimitOverrideMicro?: bigint;
}

export function inferMarginfiAssetKind(
  quote: NavOracleQuote,
  vault?: TrancheVaultStateData,
  series?: StructuredNoteSeriesData
): MarginfiMeridianAssetKind {
  if (vault) {
    if (vault.trancheKind === TrancheKind.MusdSenior) return "mUSD-Senior";
    if (vault.trancheKind === TrancheKind.MLp) return "mLP";
  }
  if (series) {
    if (series.templateKind === NoteTemplateKind.MbasisSol) return "mBASIS-SOL";
    if (series.templateKind === NoteTemplateKind.Etn) return "ETN";
  }
  if (quote.trancheKind === TrancheKind.MusdSenior) return "mUSD-Senior";
  if (quote.trancheKind === TrancheKind.MLp) return "mLP";
  if (quote.templateKind === NoteTemplateKind.MbasisSol) return "mBASIS-SOL";
  if (quote.templateKind === NoteTemplateKind.Etn) return "ETN";

  if (quote.assetSymbol === "mUSD-Senior") return "mUSD-Senior";
  if (quote.assetSymbol === "mLP") return "mLP";
  if (quote.assetSymbol === "mBASIS-SOL") return "mBASIS-SOL";
  if (quote.assetSymbol === "ETN") return "ETN";

  throw new Error(
    `Unsupported Marginfi MERIDIAN asset kind for symbol=${quote.assetSymbol}`
  );
}

/**
 * Generate a canonical Marginfi v2 `BankConfig` from a live `NavOracleQuote`
 * plus optional `TrancheVaultState` / `StructuredNoteSeries` state.
 */
export function buildMarginfiBankConfig(
  params: BuildMarginfiBankConfigParams
): MarginfiBankConfig {
  const clusterPreset = getMarginfiClusterPreset(params.cluster);
  const assetKind =
    params.assetKind ??
    inferMarginfiAssetKind(params.quote, params.vault, params.series);
  const preset = MARGINFI_ASSET_WEIGHT_PRESETS[assetKind];
  const mintDecimals = params.mintDecimals ?? 6;
  const externalOracles = formatExternalOraclePayloads(params.quote);

  const epochMismatch =
    params.quote.epochRotationPending ||
    (params.vault !== undefined &&
      params.vault.shareEpoch !== params.vault.activeMintEpoch);
  const vaultWiped =
    params.vault !== undefined &&
    ((params.vault.realizedEquityMicro <= 0n && params.vault.totalShares > 0n) ||
      computeTrancheWithdrawableNavMicro(params.vault) === 0n);
  const seriesTerminated =
    params.series !== undefined &&
    (params.series.circuitBreakerTripped || params.series.status >= 2);
  const isHardFrozen =
    params.quote.isStaleOrFrozen ||
    params.quote.isWipedOrSettledZero ||
    params.quote.conservativeCollateralPriceMicro === 0n ||
    epochMismatch ||
    vaultWiped ||
    seriesTerminated;

  const stressTightenBps = params.vault?.inStressMode ? 500 : 0;

  const assetWeightInitBps = isHardFrozen
    ? 0
    : Math.max(
        0,
        Math.min(preset.assetWeightInitBps, params.quote.recommendedLtvBps) -
          stressTightenBps
      );
  const assetWeightMaintBps = isHardFrozen
    ? 0
    : Math.max(
        assetWeightInitBps,
        Math.min(
          preset.assetWeightMaintBps,
          params.quote.liquidationThresholdBps
        )
      );

  const baseDepositLimit =
    params.cluster === "mainnet-beta"
      ? preset.mainnetDepositLimitMicro
      : preset.devnetDepositLimitMicro;

  let tvlBoundedLimit = baseDepositLimit;
  if (params.vault) {
    const withdrawableTvl = computeTrancheWithdrawableNavMicro(params.vault);
    const bounded = mulDivFloor(
      withdrawableTvl,
      BigInt(preset.maxShareOfVaultTvlBps),
      BPS_DENOM
    );
    if (bounded < tvlBoundedLimit) {
      tvlBoundedLimit = bounded;
    }
    if (params.vault.inStressMode) {
      tvlBoundedLimit = mulDivFloor(tvlBoundedLimit, 5_000n, BPS_DENOM);
    }
  } else if (params.series) {
    const bounded = mulDivFloor(
      params.series.totalPrincipalUsdcMicro,
      BigInt(preset.maxShareOfVaultTvlBps),
      BPS_DENOM
    );
    if (bounded < tvlBoundedLimit) {
      tvlBoundedLimit = bounded;
    }
  }

  const depositLimitMicro = isHardFrozen
    ? 0n
    : params.depositLimitOverrideMicro !== undefined
      ? params.depositLimitOverrideMicro < tvlBoundedLimit
        ? params.depositLimitOverrideMicro
        : tvlBoundedLimit
      : tvlBoundedLimit;

  const totalAssetValueInitLimitMicro = isHardFrozen
    ? 0n
    : depositLimitMicro < preset.totalAssetValueInitLimitMicro
      ? depositLimitMicro
      : preset.totalAssetValueInitLimitMicro;

  const operationalState: MarginfiOperationalState = seriesTerminated
    ? "Paused"
    : isHardFrozen
      ? "ReduceOnly"
      : "Operational";

  const oracleSetup = params.oracleSetup ?? "PythPushOracle";
  const oracleKeys =
    params.oracleKeys && params.oracleKeys.length > 0
      ? params.oracleKeys
      : [params.quote.mint];

  return {
    cluster: params.cluster,
    marginfiProgramId: clusterPreset.marginfiProgramId,
    group: params.group ?? clusterPreset.defaultGroup,
    assetKind,
    symbol: assetKind,
    mint: params.quote.mint,
    mintDecimals,
    assetWeightInit: formatBpsAsFixedDecimal(assetWeightInitBps),
    assetWeightMaint: formatBpsAsFixedDecimal(assetWeightMaintBps),
    liabilityWeightInit: formatBpsAsFixedDecimal(preset.liabilityWeightInitBps),
    liabilityWeightMaint: formatBpsAsFixedDecimal(
      preset.liabilityWeightMaintBps
    ),
    assetWeightInitBps,
    assetWeightMaintBps,
    liabilityWeightInitBps: preset.liabilityWeightInitBps,
    liabilityWeightMaintBps: preset.liabilityWeightMaintBps,
    depositLimitMicro,
    borrowLimitMicro: 0n,
    totalAssetValueInitLimitMicro,
    operationalState,
    riskTier: preset.riskTier,
    oracle: {
      oracleSetup,
      oracleKeys,
      pythFeedIdHex: externalOracles.pyth.feedIdHex,
      oracleMaxAgeSeconds: clusterPreset.oracleMaxAgeSeconds,
      oracleMaxConfidenceIntervalBps: isHardFrozen
        ? 0
        : Math.min(500, Math.max(50, params.quote.confidenceBps * 2)),
    },
    oracleQuote: params.quote,
    externalOracles,
  };
}

/**
 * Serialize a `MarginfiBankConfig` to canonical JSON (stringifying `bigint` values cleanly).
 */
export function serializeMarginfiBankConfigJson(
  config: MarginfiBankConfig
): string {
  return JSON.stringify(
    config,
    (_key: string, value: unknown): unknown =>
      typeof value === "bigint" ? value.toString() : value,
    2
  );
}

// ============================================================================
// MARGINFI ACCOUNT HEALTH EVALUATOR (STRICT FAIL-CLOSED)
// ============================================================================

export interface MarginfiAssetBalanceInput {
  readonly amountAtomic: bigint;
  readonly decimals?: number;
  readonly quote: NavOracleQuote;
  readonly bankConfig?: MarginfiBankConfig;
  readonly vault?: TrancheVaultStateData;
  readonly series?: StructuredNoteSeriesData;
  readonly anomalyCooldownActive?: boolean;
  readonly anomalyCooldownRemS?: number;
  /** Optional signed shock in bps (e.g. `-2_500` for `-25%`). */
  readonly priceShockBps?: number;
}

export interface MarginfiLiabilityBalanceInput {
  readonly symbol: string;
  readonly liabilityValueMicro: bigint;
  /** Initial liability weight in bps (`>= 10_000`, default `10_000` for USDC). */
  readonly liabilityWeightInitBps?: number;
  /** Maintenance liability weight in bps (`>= 10_000`, default `10_000` for USDC). */
  readonly liabilityWeightMaintBps?: number;
}

export interface MarginfiAccountHealthParams {
  readonly cluster?: MeridianCluster;
  readonly assets: readonly MarginfiAssetBalanceInput[];
  readonly liabilities: readonly MarginfiLiabilityBalanceInput[];
}

export interface MarginfiAssetBalanceHealth {
  readonly mint: string;
  readonly assetSymbol: string;
  readonly failedClosed: boolean;
  readonly failClosedReasons: readonly string[];
  readonly effectivePriceMicro: bigint;
  readonly unweightedValueMicro: bigint;
  readonly weightedInitValueMicro: bigint;
  readonly weightedMaintValueMicro: bigint;
  readonly assetWeightInitBps: number;
  readonly assetWeightMaintBps: number;
}

export interface MarginfiAccountHealthResult {
  readonly totalUnweightedAssetsMicro: bigint;
  readonly weightedAssetsInitMicro: bigint;
  readonly weightedAssetsMaintMicro: bigint;
  readonly totalUnweightedLiabilitiesMicro: bigint;
  readonly weightedLiabilitiesInitMicro: bigint;
  readonly weightedLiabilitiesMaintMicro: bigint;
  /** Signed initial health (`weightedAssetsInit - weightedLiabilitiesInit`). */
  readonly initHealthMicro: bigint;
  /** Signed maintenance health (`weightedAssetsMaint - weightedLiabilitiesMaint`). */
  readonly maintHealthMicro: bigint;
  /** Maintenance health ratio in bps (`10_000n` = `1.00x`; `U64_MAX` when no debt). */
  readonly maintHealthRatioBps: bigint;
  readonly isHealthyInit: boolean;
  readonly isHealthyMaint: boolean;
  readonly isLiquidatable: boolean;
  readonly anyAssetFailedClosed: boolean;
  readonly assetDetails: readonly MarginfiAssetBalanceHealth[];
}

function applySignedShock(
  priceMicro: bigint,
  shockBps: number | undefined
): bigint {
  if (shockBps === undefined || shockBps === 0 || priceMicro <= 0n) {
    return priceMicro;
  }
  const factor = BPS_DENOM + BigInt(Math.trunc(shockBps));
  if (factor <= 0n) {
    return 0n;
  }
  return mulDivFloor(priceMicro, factor, BPS_DENOM);
}

/**
 * Compute Marginfi initial & maintenance account health using exact pure-integer bigint math.
 *
 * Strictly fails closed (`0n` asset valuation) on:
 * - Epoch-rotation mismatch (`vault.shareEpoch !== vault.activeMintEpoch` or `quote.epochRotationPending`)
 * - Active anomaly cooldown (`anomalyCooldownActive` or `anomalyCooldownRemS > 0`)
 * - Wiped tranche equity or settled/terminated/breaker-tripped structured note
 * - Stale/frozen oracle quote
 */
export function computeMarginfiAccountHealth(
  params: MarginfiAccountHealthParams
): MarginfiAccountHealthResult {
  const cluster = params.cluster ?? "mainnet-beta";
  const assetDetails: MarginfiAssetBalanceHealth[] = [];

  let totalUnweightedAssetsMicro = 0n;
  let weightedAssetsInitMicro = 0n;
  let weightedAssetsMaintMicro = 0n;
  let anyAssetFailedClosed = false;

  for (const asset of params.assets) {
    const reasons: string[] = [];

    if (
      asset.quote.epochRotationPending ||
      (asset.vault !== undefined &&
        asset.vault.shareEpoch !== asset.vault.activeMintEpoch)
    ) {
      reasons.push("EPOCH_ROTATION_PENDING");
    }
    if (
      asset.anomalyCooldownActive === true ||
      (asset.anomalyCooldownRemS !== undefined && asset.anomalyCooldownRemS > 0)
    ) {
      reasons.push("ANOMALY_COOLDOWN_ACTIVE");
    }
    if (
      asset.quote.isWipedOrSettledZero ||
      (asset.vault !== undefined &&
        ((asset.vault.realizedEquityMicro <= 0n &&
          asset.vault.totalShares > 0n) ||
          computeTrancheWithdrawableNavMicro(asset.vault) === 0n))
    ) {
      reasons.push("WIPED_OR_SETTLED");
    }
    if (
      asset.series !== undefined &&
      (asset.series.status >= 2 || asset.series.circuitBreakerTripped)
    ) {
      reasons.push("SERIES_SETTLED_OR_BREAKER");
    }
    if (
      asset.quote.isStaleOrFrozen ||
      asset.quote.conservativeCollateralPriceMicro === 0n
    ) {
      const r = asset.quote.freezeReason ?? "ORACLE_STALE_OR_FROZEN";
      if (!reasons.includes(r)) {
        reasons.push(r);
      }
    }

    const failedClosed = reasons.length > 0;
    if (failedClosed) {
      anyAssetFailedClosed = true;
    }

    const decimals = asset.decimals ?? asset.bankConfig?.mintDecimals ?? 6;
    const scale = decimalScale(decimals);

    let initWeightBps: number;
    let maintWeightBps: number;
    if (asset.bankConfig) {
      initWeightBps = asset.bankConfig.assetWeightInitBps;
      maintWeightBps = asset.bankConfig.assetWeightMaintBps;
    } else {
      const cfg = buildMarginfiBankConfig({
        cluster,
        quote: asset.quote,
        vault: asset.vault,
        series: asset.series,
        mintDecimals: decimals,
      });
      initWeightBps = cfg.assetWeightInitBps;
      maintWeightBps = cfg.assetWeightMaintBps;
    }

    initWeightBps = failedClosed
      ? 0
      : Math.min(initWeightBps, asset.quote.recommendedLtvBps);
    maintWeightBps = failedClosed
      ? 0
      : Math.min(maintWeightBps, asset.quote.liquidationThresholdBps);

    const effectivePriceMicro = failedClosed
      ? 0n
      : applySignedShock(
          asset.quote.conservativeCollateralPriceMicro,
          asset.priceShockBps
        );

    const unweightedValueMicro =
      failedClosed || asset.amountAtomic <= 0n
        ? 0n
        : mulDivFloor(asset.amountAtomic, effectivePriceMicro, scale);

    const weightedInitValueMicro = mulDivFloor(
      unweightedValueMicro,
      BigInt(initWeightBps),
      BPS_DENOM
    );
    const weightedMaintValueMicro = mulDivFloor(
      unweightedValueMicro,
      BigInt(maintWeightBps),
      BPS_DENOM
    );

    totalUnweightedAssetsMicro += unweightedValueMicro;
    weightedAssetsInitMicro += weightedInitValueMicro;
    weightedAssetsMaintMicro += weightedMaintValueMicro;

    assetDetails.push({
      mint: asset.quote.mint,
      assetSymbol: asset.quote.assetSymbol,
      failedClosed,
      failClosedReasons: reasons,
      effectivePriceMicro,
      unweightedValueMicro,
      weightedInitValueMicro,
      weightedMaintValueMicro,
      assetWeightInitBps: initWeightBps,
      assetWeightMaintBps: maintWeightBps,
    });
  }

  let totalUnweightedLiabilitiesMicro = 0n;
  let weightedLiabilitiesInitMicro = 0n;
  let weightedLiabilitiesMaintMicro = 0n;

  for (const liab of params.liabilities) {
    if (liab.liabilityValueMicro <= 0n) continue;
    const initW = Math.max(10_000, liab.liabilityWeightInitBps ?? 10_000);
    const maintW = Math.max(10_000, liab.liabilityWeightMaintBps ?? 10_000);
    totalUnweightedLiabilitiesMicro += liab.liabilityValueMicro;
    weightedLiabilitiesInitMicro += mulDivCeil(
      liab.liabilityValueMicro,
      BigInt(initW),
      BPS_DENOM
    );
    weightedLiabilitiesMaintMicro += mulDivCeil(
      liab.liabilityValueMicro,
      BigInt(maintW),
      BPS_DENOM
    );
  }

  const initHealthMicro =
    weightedAssetsInitMicro - weightedLiabilitiesInitMicro;
  const maintHealthMicro =
    weightedAssetsMaintMicro - weightedLiabilitiesMaintMicro;

  const maintHealthRatioBps =
    weightedLiabilitiesMaintMicro === 0n
      ? U64_MAX
      : mulDivFloor(
          weightedAssetsMaintMicro,
          BPS_DENOM,
          weightedLiabilitiesMaintMicro
        );

  const isLiquidatable = weightedLiabilitiesMaintMicro > weightedAssetsMaintMicro;
  const isHealthyMaint = !isLiquidatable;
  const isHealthyInit = !anyAssetFailedClosed && initHealthMicro >= 0n;

  return {
    totalUnweightedAssetsMicro,
    weightedAssetsInitMicro,
    weightedAssetsMaintMicro,
    totalUnweightedLiabilitiesMicro,
    weightedLiabilitiesInitMicro,
    weightedLiabilitiesMaintMicro,
    initHealthMicro,
    maintHealthMicro,
    maintHealthRatioBps,
    isHealthyInit,
    isHealthyMaint,
    isLiquidatable,
    anyAssetFailedClosed,
    assetDetails,
  };
}
