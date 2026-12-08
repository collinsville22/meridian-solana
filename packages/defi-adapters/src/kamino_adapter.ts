/**
 * Kamino Lend Reserve Config & Collateral Health Adapter for Project MERIDIAN v2.
 *
 * Generates canonical Kamino Lend `ReserveConfig` structures/JSON for Classic SPL
 * MERIDIAN receipt tokens (`mUSD-Senior`, `mLP`, `mBASIS-SOL`, `ETN`) across both
 * Devnet and Mainnet presets, deriving conservative LTVs, liquidation thresholds,
 * liquidation bonuses, borrow weights, deposit caps, and oracle bindings from live
 * `NavOracleQuote` + `TrancheVaultState` / `StructuredNoteSeries` snapshots.
 *
 * Fail-closed collateral health evaluation guarantees `$0` collateral valuation
 * whenever a tranche has pending epoch rotation (`shareEpoch !== activeMintEpoch`),
 * active anomaly cooldown, zero/wiped equity, circuit-breaker trip, or stale oracle.
 */

import { NoteTemplateKind, TrancheKind, U64_MAX } from "@meridian/sdk";
import type {
  StructuredNoteSeriesData,
  TrancheVaultStateData,
} from "@meridian/sdk";
import {
  BPS_DENOM,
  PAR_NAV_MICRO,
  decimalScale,
  getMeridianProgramConfig,
  mulDivCeil,
  mulDivFloor,
  saturatingSubBigInt,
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
// CANONICAL KAMINO LEND PROGRAM & MARKET PRESETS (MAINNET + DEVNET)
// ============================================================================

export const KAMINO_LEND_PROGRAM_ID_STR =
  "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD";
export const KAMINO_MAINNET_MARKET_STR =
  "7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF";
export const KAMINO_DEVNET_MARKET_STR =
  "DxXdAyU3kCjnyggvHmY5nAwg5cRbbmdyX3npfDMjjMek";

export type KaminoMeridianAssetKind =
  | "mUSD-Senior"
  | "mLP"
  | "mBASIS-SOL"
  | "ETN";

export type KaminoReserveStatus = "Active" | "Obsolete" | "Hidden";

export interface KaminoClusterPreset {
  readonly cluster: MeridianCluster;
  readonly kaminoProgramId: string;
  readonly defaultLendingMarket: string;
  readonly usdcMint: string;
  readonly maxAgePriceSeconds: number;
  readonly maxAgeTwapSeconds: number;
}

export function getKaminoClusterPreset(
  cluster: MeridianCluster
): KaminoClusterPreset {
  const meridian = getMeridianProgramConfig(cluster);
  if (cluster === "devnet" || cluster === "localnet") {
    return {
      cluster,
      kaminoProgramId: KAMINO_LEND_PROGRAM_ID_STR,
      defaultLendingMarket: KAMINO_DEVNET_MARKET_STR,
      usdcMint: meridian.usdcMint.toBase58(),
      maxAgePriceSeconds: 120,
      maxAgeTwapSeconds: 300,
    };
  }
  return {
    cluster,
    kaminoProgramId: KAMINO_LEND_PROGRAM_ID_STR,
    defaultLendingMarket: KAMINO_MAINNET_MARKET_STR,
    usdcMint: meridian.usdcMint.toBase58(),
    maxAgePriceSeconds: 60,
    maxAgeTwapSeconds: 180,
  };
}

export interface KaminoAssetRiskPreset {
  readonly assetKind: KaminoMeridianAssetKind;
  readonly ltvBps: number;
  readonly liquidationThresholdBps: number;
  readonly minLiquidationBonusBps: number;
  readonly maxLiquidationBonusBps: number;
  readonly badDebtLiquidationBonusBps: number;
  readonly borrowWeightBps: number;
  readonly maxTwapDivergenceBps: number;
  readonly mainnetDepositCapMicro: bigint;
  readonly devnetDepositCapMicro: bigint;
  readonly withdrawalCapWindowSeconds: number;
  readonly withdrawalCapRatioBps: number;
  readonly elevationGroups: readonly number[];
  readonly maxShareOfVaultTvlBps: number;
}

/**
 * Conservative Kamino Lend collateral presets for MERIDIAN Classic SPL receipts.
 * Every preset LTV is strictly `<=` the Rust kernel `CollateralExt` floor (`90%` Senior/Notes, `65%` mLP):
 * - `mUSD-Senior`: `85%` LTV (`8_500` bps)
 * - `mBASIS-SOL`: `80%` LTV (`8_000` bps)
 * - `mLP`: `60%` LTV (`6_000` bps)
 * - `ETN`: `55%` LTV (`5_500` bps)
 */
export const KAMINO_ASSET_RISK_PRESETS: Readonly<
  Record<KaminoMeridianAssetKind, KaminoAssetRiskPreset>
> = {
  "mUSD-Senior": {
    assetKind: "mUSD-Senior",
    ltvBps: 8_500,
    liquidationThresholdBps: 9_000,
    minLiquidationBonusBps: 300,
    maxLiquidationBonusBps: 500,
    badDebtLiquidationBonusBps: 100,
    borrowWeightBps: 10_000,
    maxTwapDivergenceBps: 200,
    mainnetDepositCapMicro: 50_000_000_000_000n, // $50M
    devnetDepositCapMicro: 2_000_000_000_000n, // $2M
    withdrawalCapWindowSeconds: 86_400,
    withdrawalCapRatioBps: 2_500, // 25% per 24h
    elevationGroups: [1],
    maxShareOfVaultTvlBps: 5_000, // <= 50% of tranche TVL
  },
  "mBASIS-SOL": {
    assetKind: "mBASIS-SOL",
    ltvBps: 8_000,
    liquidationThresholdBps: 8_600,
    minLiquidationBonusBps: 400,
    maxLiquidationBonusBps: 650,
    badDebtLiquidationBonusBps: 100,
    borrowWeightBps: 10_500,
    maxTwapDivergenceBps: 300,
    mainnetDepositCapMicro: 25_000_000_000_000n, // $25M
    devnetDepositCapMicro: 1_000_000_000_000n, // $1M
    withdrawalCapWindowSeconds: 86_400,
    withdrawalCapRatioBps: 2_000, // 20% per 24h
    elevationGroups: [1],
    maxShareOfVaultTvlBps: 5_000,
  },
  mLP: {
    assetKind: "mLP",
    ltvBps: 6_000,
    liquidationThresholdBps: 7_000,
    minLiquidationBonusBps: 500,
    maxLiquidationBonusBps: 800,
    badDebtLiquidationBonusBps: 100,
    borrowWeightBps: 11_500,
    maxTwapDivergenceBps: 500,
    mainnetDepositCapMicro: 15_000_000_000_000n, // $15M
    devnetDepositCapMicro: 500_000_000_000n, // $500k
    withdrawalCapWindowSeconds: 86_400,
    withdrawalCapRatioBps: 1_500, // 15% per 24h
    elevationGroups: [],
    maxShareOfVaultTvlBps: 4_000, // <= 40% of mLP TVL
  },
  ETN: {
    assetKind: "ETN",
    ltvBps: 5_500,
    liquidationThresholdBps: 6_500,
    minLiquidationBonusBps: 600,
    maxLiquidationBonusBps: 1_000,
    badDebtLiquidationBonusBps: 100,
    borrowWeightBps: 12_500,
    maxTwapDivergenceBps: 750,
    mainnetDepositCapMicro: 10_000_000_000_000n, // $10M
    devnetDepositCapMicro: 250_000_000_000n, // $250k
    withdrawalCapWindowSeconds: 86_400,
    withdrawalCapRatioBps: 1_500,
    elevationGroups: [],
    maxShareOfVaultTvlBps: 3_500,
  },
};

// ============================================================================
// KAMINO RESERVE CONFIG TYPES & BUILDER
// ============================================================================

export interface KaminoPriceHeuristic {
  readonly lowerMicro: bigint;
  readonly upperMicro: bigint;
  readonly exp: -6;
}

export interface KaminoOracleBinding {
  readonly pythFeedIdHex: string;
  readonly pythPriceAccount: string;
  readonly switchboardPriceAggregator: string;
  readonly maxTwapDivergenceBps: number;
  readonly maxAgePriceSeconds: number;
  readonly maxAgeTwapSeconds: number;
  readonly heuristic: KaminoPriceHeuristic;
}

export interface KaminoReserveConfig {
  readonly cluster: MeridianCluster;
  readonly kaminoProgramId: string;
  readonly lendingMarket: string;
  readonly assetKind: KaminoMeridianAssetKind;
  readonly tokenName: string;
  readonly mint: string;
  readonly decimals: number;
  readonly status: KaminoReserveStatus;
  /** Whole-percentage LTV (`0..=100`, matching Kamino on-chain `loan_to_value_pct`). */
  readonly loanToValuePct: number;
  /** Exact bps LTV (`0..=10_000`). */
  readonly loanToValueBps: number;
  /** Whole-percentage liquidation threshold (`0..=100`). */
  readonly liquidationThresholdPct: number;
  /** Exact bps liquidation threshold (`0..=10_000`). */
  readonly liquidationThresholdBps: number;
  readonly minLiquidationBonusBps: number;
  readonly maxLiquidationBonusBps: number;
  readonly badDebtLiquidationBonusBps: number;
  /** Kamino borrow factor percentage (`>= 100`, e.g. `100` = 1.00x, `115` = 1.15x). */
  readonly borrowFactorPct: number;
  /** Exact borrow weight in bps (`>= 10_000`). */
  readonly borrowWeightBps: number;
  readonly depositLimitMicro: bigint;
  /** MERIDIAN receipt reserves are collateral-only (`0n` borrow limit by default). */
  readonly borrowLimitMicro: bigint;
  readonly depositWithdrawalCap: {
    readonly configCapacityMicro: bigint;
    readonly configIntervalLengthSeconds: number;
  };
  readonly elevationGroups: readonly number[];
  readonly disableUsageAsCollOutsideEmode: boolean;
  readonly oracle: KaminoOracleBinding;
  readonly oracleQuote: NavOracleQuote;
  readonly externalOracles: ExternalOraclePayloads;
}

export interface BuildKaminoReserveConfigParams {
  readonly cluster: MeridianCluster;
  readonly quote: NavOracleQuote;
  readonly assetKind?: KaminoMeridianAssetKind;
  readonly lendingMarket?: string;
  readonly decimals?: number;
  readonly pythPriceAccount?: string;
  readonly switchboardPriceAggregator?: string;
  readonly vault?: TrancheVaultStateData;
  readonly series?: StructuredNoteSeriesData;
  /** Optional explicit deposit cap override in micro-USDC. */
  readonly depositLimitOverrideMicro?: bigint;
  /** Optional explicit LTV cap override in bps (still strictly capped by preset + quote floor). */
  readonly ltvBpsOverride?: number;
}

export function inferKaminoAssetKind(
  quote: NavOracleQuote,
  vault?: TrancheVaultStateData,
  series?: StructuredNoteSeriesData
): KaminoMeridianAssetKind {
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
    `Unsupported Kamino MERIDIAN asset kind for symbol=${quote.assetSymbol}`
  );
}

/**
 * Generate a canonical Kamino Lend `ReserveConfig` derived from a live `NavOracleQuote`
 * plus optional `TrancheVaultState` / `StructuredNoteSeries` state.
 */
export function buildKaminoReserveConfig(
  params: BuildKaminoReserveConfigParams
): KaminoReserveConfig {
  const clusterPreset = getKaminoClusterPreset(params.cluster);
  const assetKind =
    params.assetKind ??
    inferKaminoAssetKind(params.quote, params.vault, params.series);
  const risk = KAMINO_ASSET_RISK_PRESETS[assetKind];
  const decimals = params.decimals ?? 6;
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

  const stressTighteningBps = params.vault?.inStressMode ? 500 : 0;
  const requestedLtvBps =
    params.ltvBpsOverride !== undefined
      ? Math.max(0, Math.min(risk.ltvBps, Math.floor(params.ltvBpsOverride)))
      : risk.ltvBps;

  // Strictly enforce `ltv <= min(preset, quote.recommendedLtvBps)` and `0` when frozen.
  const effectiveLtvBps = isHardFrozen
    ? 0
    : Math.max(
        0,
        Math.min(
          requestedLtvBps,
          params.quote.recommendedLtvBps
        ) - stressTighteningBps
      );

  const effectiveLiqThresholdBps = isHardFrozen
    ? 0
    : Math.min(
        risk.liquidationThresholdBps,
        params.quote.liquidationThresholdBps
      );

  const baseDepositCap =
    params.cluster === "mainnet-beta"
      ? risk.mainnetDepositCapMicro
      : risk.devnetDepositCapMicro;

  let tvlBoundedCap = baseDepositCap;
  if (params.vault) {
    const withdrawableTvl = computeTrancheWithdrawableNavMicro(params.vault);
    const shareBounded = mulDivFloor(
      withdrawableTvl,
      BigInt(risk.maxShareOfVaultTvlBps),
      BPS_DENOM
    );
    if (shareBounded < tvlBoundedCap) {
      tvlBoundedCap = shareBounded;
    }
    if (params.vault.inStressMode) {
      tvlBoundedCap = mulDivFloor(tvlBoundedCap, 5_000n, BPS_DENOM);
    }
  } else if (params.series) {
    const principalBound = mulDivFloor(
      params.series.totalPrincipalUsdcMicro,
      BigInt(risk.maxShareOfVaultTvlBps),
      BPS_DENOM
    );
    if (principalBound < tvlBoundedCap) {
      tvlBoundedCap = principalBound;
    }
  }

  const depositLimitMicro = isHardFrozen
    ? 0n
    : params.depositLimitOverrideMicro !== undefined
      ? params.depositLimitOverrideMicro < tvlBoundedCap
        ? params.depositLimitOverrideMicro
        : tvlBoundedCap
      : tvlBoundedCap;

  const withdrawalCapMicro = mulDivFloor(
    depositLimitMicro,
    BigInt(risk.withdrawalCapRatioBps),
    BPS_DENOM
  );

  // Conservative heuristic price bounds (`+/- 25%` around live mark, floored at `1` micro-USD, or `0..0` when frozen).
  const refPriceMicro = params.quote.conservativeCollateralPriceMicro;
  const down = mulDivFloor(refPriceMicro, 7_500n, BPS_DENOM);
  const clampedDown = down > 0n ? down : 1n;
  const lowerMicro = isHardFrozen
    ? 0n
    : clampedDown <= refPriceMicro
      ? clampedDown
      : refPriceMicro;
  const up = mulDivCeil(refPriceMicro, 12_500n, BPS_DENOM);
  const upperMicro = isHardFrozen
    ? 0n
    : up >= lowerMicro
      ? up
      : lowerMicro;

  const status: KaminoReserveStatus = seriesTerminated
    ? "Obsolete"
    : isHardFrozen
      ? "Hidden"
      : "Active";

  return {
    cluster: params.cluster,
    kaminoProgramId: clusterPreset.kaminoProgramId,
    lendingMarket: params.lendingMarket ?? clusterPreset.defaultLendingMarket,
    assetKind,
    tokenName: assetKind,
    mint: params.quote.mint,
    decimals,
    status,
    loanToValuePct: Math.floor(effectiveLtvBps / 100),
    loanToValueBps: effectiveLtvBps,
    liquidationThresholdPct: Math.floor(effectiveLiqThresholdBps / 100),
    liquidationThresholdBps: effectiveLiqThresholdBps,
    minLiquidationBonusBps: risk.minLiquidationBonusBps,
    maxLiquidationBonusBps: risk.maxLiquidationBonusBps,
    badDebtLiquidationBonusBps: risk.badDebtLiquidationBonusBps,
    borrowFactorPct: Math.ceil(risk.borrowWeightBps / 100),
    borrowWeightBps: risk.borrowWeightBps,
    depositLimitMicro,
    borrowLimitMicro: 0n,
    depositWithdrawalCap: {
      configCapacityMicro: withdrawalCapMicro,
      configIntervalLengthSeconds: risk.withdrawalCapWindowSeconds,
    },
    elevationGroups: isHardFrozen ? [] : risk.elevationGroups,
    disableUsageAsCollOutsideEmode: false,
    oracle: {
      pythFeedIdHex: externalOracles.pyth.feedIdHex,
      pythPriceAccount: params.pythPriceAccount ?? params.quote.mint,
      switchboardPriceAggregator:
        params.switchboardPriceAggregator ?? params.quote.mint,
      maxTwapDivergenceBps: risk.maxTwapDivergenceBps,
      maxAgePriceSeconds: clusterPreset.maxAgePriceSeconds,
      maxAgeTwapSeconds: clusterPreset.maxAgeTwapSeconds,
      heuristic: {
        lowerMicro,
        upperMicro,
        exp: -6,
      },
    },
    oracleQuote: params.quote,
    externalOracles,
  };
}

/**
 * Serialize a `KaminoReserveConfig` to canonical JSON (converting `bigint` fields to exact decimal strings).
 */
export function serializeKaminoReserveConfigJson(
  config: KaminoReserveConfig
): string {
  return JSON.stringify(
    config,
    (_key: string, value: unknown): unknown =>
      typeof value === "bigint" ? value.toString() : value,
    2
  );
}

// ============================================================================
// KAMINO COLLATERAL HEALTH EVALUATOR (STRICT FAIL-CLOSED)
// ============================================================================

export interface KaminoCollateralPositionInput {
  readonly amountAtomic: bigint;
  readonly decimals?: number;
  readonly quote: NavOracleQuote;
  readonly reserveConfig?: KaminoReserveConfig;
  readonly vault?: TrancheVaultStateData;
  readonly series?: StructuredNoteSeriesData;
  /** `true` when underlying market is in Invention #4B anomaly cooldown. */
  readonly anomalyCooldownActive?: boolean;
  /** Remaining anomaly cooldown seconds (`> 0` triggers fail-closed `$0`). */
  readonly anomalyCooldownRemS?: number;
  /** Optional signed shock in bps (e.g. `-2_000` for `-20%` stress test). */
  readonly priceShockBps?: number;
}

export interface KaminoDebtPositionInput {
  readonly symbol: string;
  readonly debtValueMicro: bigint;
  /** Borrow weight in bps (`>= 10_000`, default `10_000` for USDC). */
  readonly borrowWeightBps?: number;
}

export interface KaminoCollateralHealthParams {
  readonly cluster?: MeridianCluster;
  readonly collaterals: readonly KaminoCollateralPositionInput[];
  readonly debts: readonly KaminoDebtPositionInput[];
}

export interface KaminoCollateralPositionHealth {
  readonly mint: string;
  readonly assetSymbol: string;
  readonly failedClosed: boolean;
  readonly failClosedReasons: readonly string[];
  readonly effectivePriceMicro: bigint;
  readonly collateralValueMicro: bigint;
  readonly loanToValueBps: number;
  readonly liquidationThresholdBps: number;
  readonly borrowPowerMicro: bigint;
  readonly liquidationThresholdValueMicro: bigint;
}

export interface KaminoCollateralHealthResult {
  readonly totalGrossCollateralMicro: bigint;
  readonly maxBorrowCapacityMicro: bigint;
  readonly liquidationThresholdValueMicro: bigint;
  readonly totalRawDebtMicro: bigint;
  readonly weightedDebtMicro: bigint;
  readonly currentLtvBps: number;
  /**
   * Liquidation health factor in bps (`10_000` = `1.00x`).
   * - `U64_MAX` when `weightedDebtMicro === 0n`
   * - `< 10_000n` when liquidatable (`weightedDebtMicro > liquidationThresholdValueMicro`)
   */
  readonly healthFactorBps: bigint;
  readonly isLiquidatable: boolean;
  readonly isBorrowAllowed: boolean;
  readonly anyPositionFailedClosed: boolean;
  readonly positions: readonly KaminoCollateralPositionHealth[];
}

function applySignedPriceShock(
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
 * Evaluate Kamino obligation collateral health using exact pure-integer bigint math.
 *
 * Strictly fails closed (`0n` collateral value) for any position with:
 * - Pending tranche epoch rotation (`vault.shareEpoch !== vault.activeMintEpoch` or `quote.epochRotationPending`)
 * - Active anomaly cooldown (`anomalyCooldownActive` or `anomalyCooldownRemS > 0`)
 * - Zero/wiped tranche equity (`realizedEquityMicro <= 0 && totalShares > 0` or `withdrawableNav === 0`)
 * - Settled/terminated/breaker-tripped structured note
 * - Stale/frozen oracle quote
 */
export function computeKaminoCollateralHealth(
  params: KaminoCollateralHealthParams
): KaminoCollateralHealthResult {
  const cluster = params.cluster ?? "mainnet-beta";
  const positions: KaminoCollateralPositionHealth[] = [];

  let totalGrossCollateralMicro = 0n;
  let maxBorrowCapacityMicro = 0n;
  let liquidationThresholdValueMicro = 0n;
  let anyPositionFailedClosed = false;

  for (const pos of params.collaterals) {
    const reasons: string[] = [];

    if (
      pos.quote.epochRotationPending ||
      (pos.vault !== undefined &&
        pos.vault.shareEpoch !== pos.vault.activeMintEpoch)
    ) {
      reasons.push("EPOCH_ROTATION_PENDING");
    }
    if (
      pos.anomalyCooldownActive === true ||
      (pos.anomalyCooldownRemS !== undefined && pos.anomalyCooldownRemS > 0)
    ) {
      reasons.push("ANOMALY_COOLDOWN_ACTIVE");
    }
    if (
      pos.quote.isWipedOrSettledZero ||
      (pos.vault !== undefined &&
        ((pos.vault.realizedEquityMicro <= 0n && pos.vault.totalShares > 0n) ||
          computeTrancheWithdrawableNavMicro(pos.vault) === 0n))
    ) {
      reasons.push("ZERO_EQUITY_OR_WIPED");
    }
    if (
      pos.series !== undefined &&
      (pos.series.circuitBreakerTripped || pos.series.status >= 2)
    ) {
      reasons.push("SERIES_TERMINATED_OR_BREAKER");
    }
    if (
      pos.quote.isStaleOrFrozen ||
      pos.quote.conservativeCollateralPriceMicro === 0n
    ) {
      const reason = pos.quote.freezeReason ?? "ORACLE_STALE_OR_FROZEN";
      if (!reasons.includes(reason)) {
        reasons.push(reason);
      }
    }

    const failedClosed = reasons.length > 0;
    if (failedClosed) {
      anyPositionFailedClosed = true;
    }

    const decimals = pos.decimals ?? pos.reserveConfig?.decimals ?? 6;
    const scale = decimalScale(decimals);

    let ltvBps: number;
    let liqThresholdBps: number;
    if (pos.reserveConfig) {
      ltvBps = pos.reserveConfig.loanToValueBps;
      liqThresholdBps = pos.reserveConfig.liquidationThresholdBps;
    } else {
      const cfg = buildKaminoReserveConfig({
        cluster,
        quote: pos.quote,
        vault: pos.vault,
        series: pos.series,
        decimals,
      });
      ltvBps = cfg.loanToValueBps;
      liqThresholdBps = cfg.liquidationThresholdBps;
    }

    // Clamp LTV and liquidation threshold to quote floors even if caller passed a custom reserveConfig.
    ltvBps = failedClosed
      ? 0
      : Math.min(ltvBps, pos.quote.recommendedLtvBps);
    liqThresholdBps = failedClosed
      ? 0
      : Math.min(liqThresholdBps, pos.quote.liquidationThresholdBps);

    const effectivePriceMicro = failedClosed
      ? 0n
      : applySignedPriceShock(
          pos.quote.conservativeCollateralPriceMicro,
          pos.priceShockBps
        );

    const collateralValueMicro =
      failedClosed || pos.amountAtomic <= 0n
        ? 0n
        : mulDivFloor(pos.amountAtomic, effectivePriceMicro, scale);

    const borrowPowerMicro = mulDivFloor(
      collateralValueMicro,
      BigInt(ltvBps),
      BPS_DENOM
    );
    const posLiqValueMicro = mulDivFloor(
      collateralValueMicro,
      BigInt(liqThresholdBps),
      BPS_DENOM
    );

    totalGrossCollateralMicro += collateralValueMicro;
    maxBorrowCapacityMicro += borrowPowerMicro;
    liquidationThresholdValueMicro += posLiqValueMicro;

    positions.push({
      mint: pos.quote.mint,
      assetSymbol: pos.quote.assetSymbol,
      failedClosed,
      failClosedReasons: reasons,
      effectivePriceMicro,
      collateralValueMicro,
      loanToValueBps: ltvBps,
      liquidationThresholdBps: liqThresholdBps,
      borrowPowerMicro,
      liquidationThresholdValueMicro: posLiqValueMicro,
    });
  }

  let totalRawDebtMicro = 0n;
  let weightedDebtMicro = 0n;
  for (const debt of params.debts) {
    if (debt.debtValueMicro <= 0n) continue;
    const weightBps = Math.max(10_000, debt.borrowWeightBps ?? 10_000);
    totalRawDebtMicro += debt.debtValueMicro;
    weightedDebtMicro += mulDivCeil(
      debt.debtValueMicro,
      BigInt(weightBps),
      BPS_DENOM
    );
  }

  const healthFactorBps =
    weightedDebtMicro === 0n
      ? U64_MAX
      : mulDivFloor(
          liquidationThresholdValueMicro,
          BPS_DENOM,
          weightedDebtMicro
        );

  const currentLtvBps =
    weightedDebtMicro === 0n
      ? 0
      : totalGrossCollateralMicro === 0n
        ? 10_000
        : Math.min(
            10_000,
            Number(
              mulDivCeil(
                weightedDebtMicro,
                BPS_DENOM,
                totalGrossCollateralMicro
              )
            )
          );

  const isLiquidatable = weightedDebtMicro > liquidationThresholdValueMicro;
  const isBorrowAllowed =
    !anyPositionFailedClosed &&
    !isLiquidatable &&
    weightedDebtMicro <= maxBorrowCapacityMicro;

  // Guard against subtle unused-import warnings while preserving exact par scaling reference
  void PAR_NAV_MICRO;
  void saturatingSubBigInt;

  return {
    totalGrossCollateralMicro,
    maxBorrowCapacityMicro,
    liquidationThresholdValueMicro,
    totalRawDebtMicro,
    weightedDebtMicro,
    currentLtvBps,
    healthFactorBps,
    isLiquidatable,
    isBorrowAllowed,
    anyPositionFailedClosed,
    positions,
  };
}
