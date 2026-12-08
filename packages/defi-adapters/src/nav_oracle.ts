/**
 * Deterministic On-Chain NAV & Risk Oracle Adapter for MERIDIAN Classic SPL Receipts.
 *
 * Decodes live `TrancheVaultState` (`mUSD-Senior`, `mLP`, `mTAIL`, `mSITG`) and
 * `StructuredNoteSeries` (`mBASIS-SOL`, `ETN`, and all 14 templates `0..=13`) into
 * standardized DeFi collateral oracle snapshots (`NavOracleQuote`) plus Pyth V2 /
 * Switchboard-compatible price-feed payloads for external lending protocols (Kamino / Marginfi).
 *
 * Parity target: `crates/meridian-core/src/stage2_clearing.rs`
 * (`tranche_withdrawable_nav_micro`, `tranche_deposit_nav_micro`,
 *  `compute_tranche_collateral_ext_gross_and_net_micro`,
 *  `compute_structured_conservative_mtm_unit_nav_micro`).
 */

import {
  DISC_STRUCTURED_NOTE_SERIES,
  DISC_TRANCHE_VAULT,
  LEG_FLAG_IS_PUT,
  LEG_KIND_DIGITAL_SIMPLEX,
  LEG_KIND_OPTION,
  NoteTemplateKind,
  SERIES_STATUS_ACTIVE,
  SERIES_STATUS_BREAKER_UNWOUND,
  SERIES_STATUS_CREDIT_DEFAULT,
  SERIES_STATUS_INIT,
  SERIES_STATUS_SETTLED,
  SERIES_TYPE_FIXED,
  SERIES_TYPE_OPEN_ENDED_VAULT,
  TRANCHE_FLAG_SENIOR_TBILL_MODE,
  TrancheKind,
  U64_MAX,
  decodeStructuredNoteSeries,
  decodeTrancheVaultState,
  pubkeyToBytes,
} from "@meridian/sdk";
import type {
  StructuredNoteSeriesData,
  TrancheVaultStateData,
} from "@meridian/sdk";
import {
  BPS_DENOM,
  DEFAULT_LIQ_THRESHOLD_JUNIOR_TRANCHE_BPS,
  DEFAULT_LIQ_THRESHOLD_SENIOR_AND_NOTE_BPS,
  ETN_DEFAULT_EQUATION_MARKET_ID,
  HAIRCUT_FLOOR_JUNIOR_TRANCHE_BPS,
  HAIRCUT_FLOOR_SENIOR_AND_NOTE_BPS,
  MBASIS_FUNDING_CHECK_HARD_STALE_S,
  MBASIS_FUNDING_CHECK_MAX_AGE_S,
  NOTE_TEMPLATE_SYMBOLS,
  PAR_NAV_MICRO,
  RECOMMENDED_LTV_JUNIOR_TRANCHE_BPS,
  RECOMMENDED_LTV_SENIOR_AND_NOTE_BPS,
  TRANCHE_SYMBOLS,
  VIRTUAL_ASSETS,
  VIRTUAL_SHARES,
  clampBigIntValue,
  mulDivCeil,
  mulDivFloor,
  mulDivSignedTrunc,
  saturatingSubBigInt,
} from "./constants.js";

export type NavOracleAssetClass = "TRANCHE_RECEIPT" | "STRUCTURED_NOTE";

export interface NavOracleQuote {
  readonly mint: string;
  readonly assetSymbol: string;
  readonly assetClass: NavOracleAssetClass;
  /** Unhaircutted mark NAV per 1.0 share (micro-USDC, 6 decimals). */
  readonly navPerShareMicro: bigint;
  /** Conservative fail-closed collateral valuation per 1.0 share (micro-USDC, 6 decimals). */
  readonly conservativeCollateralPriceMicro: bigint;
  /** Uncertainty / confidence half-width in bps (`10_000` when frozen/stale). */
  readonly confidenceBps: number;
  /** Max collateral LTV matching Rust `CollateralExt` haircut floors (`9_000` Senior/Notes, `6_500` mLP/mTAIL). */
  readonly recommendedLtvBps: number;
  /** Recommended external lending liquidation threshold in bps. */
  readonly liquidationThresholdBps: number;
  /** `true` whenever price must fail closed or be gated from fresh borrowing. */
  readonly isStaleOrFrozen: boolean;
  readonly slot: bigint;
  readonly tsS: bigint;
  /** Rust `CollateralExt` minimum haircut floor in bps (`1_000` Senior/Notes, `3_500` mLP/mTAIL). */
  readonly haircutFloorBps: number;
  /** `true` when `mUSD-Senior` 72h basis EMA is below the 4.20% T-bill floor (`TRANCHE_FLAG_SENIOR_TBILL_MODE`). */
  readonly isSeniorTbillMode: boolean;
  /** `true` when `TrancheVaultState.shareEpoch !== activeMintEpoch` (fail-closed `$0`). */
  readonly epochRotationPending: boolean;
  /** `true` when tranche equity is wiped or note is settled/terminated at `$0`. */
  readonly isWipedOrSettledZero: boolean;
  /** Pending loss reserve deducted from conservative NAV (`0n` for structured notes). */
  readonly pendingLossReserveMicro: bigint;
  readonly trancheKind?: number;
  readonly templateKind?: number;
  readonly seriesStatus?: number;
  readonly freezeReason?: string;
}

export interface TrancheNavOracleOptions {
  readonly slot: bigint;
  readonly tsS: bigint;
  /** Optional explicit asset symbol override (defaults to `mUSD-Senior`, `mLP`, `mTAIL`, `mSITG`). */
  readonly assetSymbolOverride?: string;
  /** Optional last oracle sync timestamp to enforce quote freshness. */
  readonly lastSyncTsS?: bigint;
  /** Optional maximum age in seconds before marking quote stale/frozen. */
  readonly maxQuoteAgeS?: bigint;
}

export interface StructuredNoteNavOracleOptions {
  readonly slot: bigint;
  readonly tsS: bigint;
  /** Live underlying spot price in micro-USDC (e.g. `$150.00 = 150_000_000n`) for conservative MTM bounds. */
  readonly liveSpotMicro?: bigint;
  /**
   * When `true` (default), settled/terminated notes fail closed to `$0` so external lending
   * markets cannot originate new borrows against expired receipts.
   * When `false`, matured non-settled notes with `settledPayoutPerShareMicro > 0` return
   * `min(settledPayoutPerShareMicro, navPerShareMicro)` matching Rust refresh semantics.
   */
  readonly failClosedOnSettled?: boolean;
  /** Optional explicit asset symbol override. */
  readonly assetSymbolOverride?: string;
}

// ============================================================================
// TRANCHE VAULT NAV MATH (1-TO-1 WITH `stage2_clearing.rs`)
// ============================================================================

/**
 * Conservative withdrawable NAV of a `TrancheVaultState`:
 * excludes positive `unrealizedPnlInvMicro`, deducts negative `unrealizedPnlInvMicro`
 * and `pendingLossReserveMicro`. Mirrors `tranche_withdrawable_nav_micro`.
 */
export function computeTrancheWithdrawableNavMicro(
  vault: Pick<
    TrancheVaultStateData,
    "realizedEquityMicro" | "unrealizedPnlInvMicro" | "pendingLossReserveMicro"
  >
): bigint {
  const negUpnl =
    vault.unrealizedPnlInvMicro < 0n ? -vault.unrealizedPnlInvMicro : 0n;
  const eqPos = vault.realizedEquityMicro > 0n ? vault.realizedEquityMicro : 0n;
  return saturatingSubBigInt(
    saturatingSubBigInt(eqPos, negUpnl),
    vault.pendingLossReserveMicro
  );
}

/**
 * Deposit NAV of a `TrancheVaultState`:
 * includes positive `unrealizedPnlInvMicro` to block MTM sandwiching, deducts `pendingLossReserveMicro`.
 * Mirrors `tranche_deposit_nav_micro`.
 */
export function computeTrancheDepositNavMicro(
  vault: Pick<
    TrancheVaultStateData,
    "realizedEquityMicro" | "unrealizedPnlInvMicro" | "pendingLossReserveMicro"
  >
): bigint {
  const raw =
    vault.realizedEquityMicro +
    vault.unrealizedPnlInvMicro -
    vault.pendingLossReserveMicro;
  return raw > 0n ? raw : 0n;
}

/**
 * Compute deterministic `NavOracleQuote` for a `TrancheVaultState` (raw `1,024 B` buffer or decoded struct).
 */
export function quoteTrancheVaultNav(
  vaultOrBytes: Uint8Array | TrancheVaultStateData,
  options: TrancheNavOracleOptions
): NavOracleQuote {
  const vault =
    vaultOrBytes instanceof Uint8Array
      ? decodeTrancheVaultState(vaultOrBytes)
      : vaultOrBytes;

  const assetSymbol =
    options.assetSymbolOverride ??
    TRANCHE_SYMBOLS[vault.trancheKind] ??
    `TRANCHE#${vault.trancheKind}`;

  const isSenior = vault.trancheKind === TrancheKind.MusdSenior;
  const isSitg = vault.trancheKind === TrancheKind.Sitg;
  const isJunior =
    vault.trancheKind === TrancheKind.MLp ||
    vault.trancheKind === TrancheKind.MTail;

  const haircutFloorBps = isSenior
    ? HAIRCUT_FLOOR_SENIOR_AND_NOTE_BPS
    : isJunior
      ? HAIRCUT_FLOOR_JUNIOR_TRANCHE_BPS
      : 10_000;
  const recommendedLtvBps = isSenior
    ? RECOMMENDED_LTV_SENIOR_AND_NOTE_BPS
    : isJunior
      ? RECOMMENDED_LTV_JUNIOR_TRANCHE_BPS
      : 0;
  const liquidationThresholdBps = isSenior
    ? DEFAULT_LIQ_THRESHOLD_SENIOR_AND_NOTE_BPS
    : isJunior
      ? DEFAULT_LIQ_THRESHOLD_JUNIOR_TRANCHE_BPS
      : 0;

  const isSeniorTbillMode =
    isSenior &&
    (vault.isSeniorTbillMode ||
      (vault.flags & TRANCHE_FLAG_SENIOR_TBILL_MODE) !== 0);

  const epochRotationPending = vault.shareEpoch !== vault.activeMintEpoch;
  const withdrawableNavMicro = computeTrancheWithdrawableNavMicro(vault);
  const depositNavMicro = computeTrancheDepositNavMicro(vault);
  const isWiped =
    (vault.realizedEquityMicro <= 0n && vault.totalShares > 0n) ||
    withdrawableNavMicro === 0n;

  const rawNavPerShareMicro =
    vault.realizedEquityMicro <= 0n && vault.totalShares > 0n
      ? 0n
      : mulDivFloor(
          depositNavMicro + VIRTUAL_ASSETS,
          PAR_NAV_MICRO,
          vault.totalShares + VIRTUAL_SHARES
        );

  const syncFutureSkew =
    options.lastSyncTsS !== undefined && options.lastSyncTsS > options.tsS + 30n;
  const syncStale =
    syncFutureSkew ||
    (options.maxQuoteAgeS !== undefined &&
      options.lastSyncTsS !== undefined &&
      (options.lastSyncTsS <= 0n ||
        options.tsS - options.lastSyncTsS > options.maxQuoteAgeS));

  let freezeReason: string | undefined;
  if (isSitg) {
    freezeReason = "SITG_NON_COLLATERALIZABLE";
  } else if (epochRotationPending) {
    freezeReason = "EPOCH_ROTATION_PENDING";
  } else if (isWiped) {
    freezeReason = "TRANCHE_WIPED_ZERO_EQUITY";
  } else if (syncStale) {
    freezeReason = "ORACLE_SYNC_STALE";
  }

  const isStaleOrFrozen = freezeReason !== undefined;

  // Conservative fail-closed collateral valuation: strictly $0 on pending epoch rotation, wipe, SITG, or stale sync.
  const conservativeCollateralPriceMicro = isStaleOrFrozen
    ? 0n
    : mulDivFloor(
        withdrawableNavMicro + VIRTUAL_ASSETS,
        PAR_NAV_MICRO,
        vault.totalShares + VIRTUAL_SHARES
      );

  let confidenceBps: number;
  if (isStaleOrFrozen) {
    confidenceBps = 10_000;
  } else {
    const baseConf = isSenior
      ? isSeniorTbillMode
        ? 10
        : 25
      : vault.trancheKind === TrancheKind.MLp
        ? 75
        : 150;
    const stressAddon = vault.inStressMode ? 100 : 0;
    const ivAddon = vault.endogenousGroupIvBps > 12_000 ? 50 : 0;
    confidenceBps = Math.min(2_500, baseConf + stressAddon + ivAddon);
  }

  return {
    mint: vault.receiptMint,
    assetSymbol,
    assetClass: "TRANCHE_RECEIPT",
    navPerShareMicro: rawNavPerShareMicro,
    conservativeCollateralPriceMicro,
    confidenceBps,
    recommendedLtvBps,
    liquidationThresholdBps,
    isStaleOrFrozen,
    slot: options.slot,
    tsS: options.tsS,
    haircutFloorBps,
    isSeniorTbillMode,
    epochRotationPending,
    isWipedOrSettledZero: isWiped,
    pendingLossReserveMicro: vault.pendingLossReserveMicro,
    trancheKind: vault.trancheKind,
    freezeReason,
  };
}

// ============================================================================
// STRUCTURED NOTE SERIES NAV MATH (ALL 14 TEMPLATES 0..=13, 1-TO-1 WITH RUST)
// ============================================================================

export const SHARK_FIN_DEFAULT_REBATE_BPS = 400;
export const RANGE_ACCRUAL_DEFAULT_COUPON_BPS = 1_000;
export const PPN_DEFAULT_PARTICIPATION_BPS = 4_500;

/**
 * Returns `true` for the 6 downside-exposed `SERIES_TYPE_FIXED` templates that require a live
 * spot oracle for active conservative MTM valuation and early redemption (`notes_handlers.rs`).
 */
export function isDownsideExposedFixedTemplate(templateKind: number): boolean {
  return (
    templateKind === NoteTemplateKind.SolAutocallable ||
    templateKind === NoteTemplateKind.SolCoveredCall ||
    templateKind === NoteTemplateKind.ReverseConvertible ||
    templateKind === NoteTemplateKind.Dci ||
    templateKind === NoteTemplateKind.LeveragedBooster ||
    templateKind === NoteTemplateKind.DeltaNeutralYield
  );
}

export function resolveStructuredInitialSpotMicro(
  series: StructuredNoteSeriesData
): bigint {
  const legs = series.legs;
  const legCount = Math.min(series.legCount, legs.length);
  if (
    series.templateKind === NoteTemplateKind.Etn &&
    legCount >= 2 &&
    legs[1] !== undefined &&
    legs[1].strikeMicro > 0n
  ) {
    return legs[1].strikeMicro;
  }
  const templatesWithLeg0Spot: readonly number[] = [
    NoteTemplateKind.SolAutocallable,
    NoteTemplateKind.SolCoveredCall,
    NoteTemplateKind.Dci,
    NoteTemplateKind.LeveragedBooster,
  ];
  if (
    legCount >= 1 &&
    legs[0] !== undefined &&
    templatesWithLeg0Spot.includes(series.templateKind) &&
    legs[0].strikeMicro > 0n &&
    legs[0].legKind !== LEG_KIND_OPTION &&
    legs[0].legKind !== LEG_KIND_DIGITAL_SIMPLEX
  ) {
    return legs[0].strikeMicro;
  }
  if (
    series.templateKind === NoteTemplateKind.LeveragedBooster &&
    legCount >= 1 &&
    legs[0] !== undefined &&
    legs[0].qtyPerShareE6 !== 0n
  ) {
    const absQty =
      legs[0].qtyPerShareE6 < 0n
        ? -legs[0].qtyPerShareE6
        : legs[0].qtyPerShareE6;
    const half = absQty / 2n;
    if (half > 0n) {
      return 1_000_000_000_000n / half;
    }
  }
  return 0n;
}

/**
 * Exact live MTM NAV per share for `TEMPLATE_ETN` (linear `S/S0` or quadratic `#9 SOL^2` `(S/S0)^2`),
 * mirroring `compute_etn_mtm_nav_micro` in `crates/meridian-structured-core/src/templates.rs`.
 */
export function computeEtnMtmNavMicro(
  initialSpotMicro: bigint,
  liveSpotMicro: bigint,
  isSquared: boolean
): bigint {
  if (initialSpotMicro <= 0n || liveSpotMicro <= 0n) {
    return 0n;
  }
  const r1 = mulDivFloor(PAR_NAV_MICRO, liveSpotMicro, initialSpotMicro);
  const raw = isSquared
    ? mulDivFloor(r1, liveSpotMicro, initialSpotMicro)
    : r1;
  return raw > U64_MAX ? U64_MAX : raw;
}

export interface FixedSeriesMtmBounds {
  readonly conservativeExitNavMicro: bigint;
  readonly fairMintNavMicro: bigint;
}

/**
 * Exact TypeScript mirror of `compute_fixed_series_mtm_bounds_micro` in
 * `crates/meridian-structured-core/src/templates.rs`:
 * - `conservativeExitNavMicro <= PAR_NAV_MICRO` (blocks free `$1.00` par put on underwater notes)
 * - `fairMintNavMicro >= PAR_NAV_MICRO` (blocks late pre-maturity / ITM mint dilution at par)
 */
export function computeFixedSeriesMtmBoundsMicro(
  series: StructuredNoteSeriesData,
  spotMicro: bigint,
  nowTsS: bigint
): FixedSeriesMtmBounds {
  if (spotMicro <= 0n) {
    throw new Error("InvalidOracleAttestation: spotMicro must be > 0");
  }
  if (series.seriesType !== SERIES_TYPE_FIXED) {
    return {
      conservativeExitNavMicro:
        series.navPerShareMicro < PAR_NAV_MICRO
          ? series.navPerShareMicro
          : PAR_NAV_MICRO,
      fairMintNavMicro:
        series.navPerShareMicro > PAR_NAV_MICRO
          ? series.navPerShareMicro
          : PAR_NAV_MICRO,
    };
  }

  const initialSpotMicro = resolveStructuredInitialSpotMicro(series);
  const refSpot =
    initialSpotMicro > 0n
      ? initialSpotMicro
      : series.strikePriceMicro > 0n
        ? series.strikePriceMicro
        : spotMicro;

  const fullCouponMicro = mulDivFloor(
    PAR_NAV_MICRO,
    BigInt(series.couponBps),
    BPS_DENOM
  );

  let fullTenorS = 0n;
  if (
    series.legCount > 0 &&
    series.legs[0] !== undefined &&
    series.legs[0].tauDaysE4 > 0
  ) {
    const secs = mulDivFloor(BigInt(series.legs[0].tauDaysE4), 86_400n, 10_000n);
    fullTenorS = secs > 1n ? secs : 1n;
  }

  let accruedCouponMicro = 0n;
  if (
    fullCouponMicro > 0n &&
    series.expiryTsS > 0n &&
    fullTenorS > 0n &&
    nowTsS > 0n
  ) {
    const startTsS = series.expiryTsS - fullTenorS;
    if (nowTsS <= startTsS) {
      accruedCouponMicro = 0n;
    } else if (nowTsS >= series.expiryTsS) {
      accruedCouponMicro = fullCouponMicro;
    } else {
      const elapsedS = nowTsS - startTsS;
      const accrued = mulDivCeil(fullCouponMicro, elapsedS, fullTenorS);
      accruedCouponMicro = accrued < fullCouponMicro ? accrued : fullCouponMicro;
    }
  }

  let conservativeExit = PAR_NAV_MICRO;
  let fairMint = PAR_NAV_MICRO;

  switch (series.templateKind) {
    case NoteTemplateKind.SolAutocallable: {
      if (series.strikePriceMicro === 0n) {
        throw new Error("InvalidTemplateConfig: autocallable strikePriceMicro is 0");
      }
      if (spotMicro >= series.strikePriceMicro) {
        const mult = series.obsIndex > 0 ? 2n : 1n;
        conservativeExit = PAR_NAV_MICRO;
        fairMint = PAR_NAV_MICRO + fullCouponMicro * mult;
      } else if (spotMicro < refSpot) {
        const spotRatio = mulDivFloor(PAR_NAV_MICRO, spotMicro, refSpot);
        conservativeExit = spotRatio < PAR_NAV_MICRO ? spotRatio : PAR_NAV_MICRO;
        fairMint =
          series.barrierKiMicro > 0n && spotMicro <= series.barrierKiMicro
            ? PAR_NAV_MICRO
            : PAR_NAV_MICRO + accruedCouponMicro;
      } else {
        conservativeExit = PAR_NAV_MICRO;
        fairMint = PAR_NAV_MICRO + accruedCouponMicro;
      }
      break;
    }
    case NoteTemplateKind.SolCoveredCall: {
      if (series.strikePriceMicro === 0n) {
        throw new Error("InvalidTemplateConfig: covered call strikePriceMicro is 0");
      }
      const cappedSpot =
        spotMicro < series.strikePriceMicro ? spotMicro : series.strikePriceMicro;
      const intrinsic = mulDivFloor(PAR_NAV_MICRO, cappedSpot, refSpot);
      conservativeExit = intrinsic < PAR_NAV_MICRO ? intrinsic : PAR_NAV_MICRO;
      fairMint = intrinsic > PAR_NAV_MICRO ? intrinsic : PAR_NAV_MICRO;
      break;
    }
    case NoteTemplateKind.ReverseConvertible: {
      if (series.strikePriceMicro === 0n) {
        throw new Error(
          "InvalidTemplateConfig: reverse convertible strikePriceMicro is 0"
        );
      }
      if (spotMicro < series.strikePriceMicro) {
        const down = mulDivFloor(PAR_NAV_MICRO, spotMicro, series.strikePriceMicro);
        const hasKiBarrier =
          series.barrierKiMicro > 0n &&
          series.barrierKiMicro < series.strikePriceMicro;
        const putCurrentlyAssigned = hasKiBarrier
          ? spotMicro <= series.barrierKiMicro || series.knockInTriggered
          : true;
        conservativeExit = down < PAR_NAV_MICRO ? down : PAR_NAV_MICRO;
        if (putCurrentlyAssigned) {
          const withCoupon = down + accruedCouponMicro;
          fairMint = withCoupon > PAR_NAV_MICRO ? withCoupon : PAR_NAV_MICRO;
        } else {
          fairMint = PAR_NAV_MICRO + accruedCouponMicro;
        }
      } else {
        conservativeExit = PAR_NAV_MICRO;
        fairMint = PAR_NAV_MICRO + accruedCouponMicro;
      }
      break;
    }
    case NoteTemplateKind.Dci: {
      if (series.strikePriceMicro === 0n) {
        throw new Error("InvalidTemplateConfig: DCI strikePriceMicro is 0");
      }
      const isPutMode =
        (series.legCount >= 2 &&
          series.legs[1] !== undefined &&
          (series.legs[1].flags & LEG_FLAG_IS_PUT) !== 0) ||
        (series.legCount < 2 && series.strikePriceMicro < refSpot);
      let base: bigint;
      if (isPutMode) {
        base =
          spotMicro < series.strikePriceMicro
            ? mulDivFloor(PAR_NAV_MICRO, spotMicro, series.strikePriceMicro)
            : PAR_NAV_MICRO;
      } else {
        const effSpot =
          spotMicro < series.strikePriceMicro ? spotMicro : series.strikePriceMicro;
        base = mulDivFloor(PAR_NAV_MICRO, effSpot, refSpot);
      }
      conservativeExit = base < PAR_NAV_MICRO ? base : PAR_NAV_MICRO;
      const basePlusCoupon = base + accruedCouponMicro;
      fairMint = basePlusCoupon > PAR_NAV_MICRO ? basePlusCoupon : PAR_NAV_MICRO;
      break;
    }
    case NoteTemplateKind.LeveragedBooster: {
      if (
        series.strikePriceMicro === 0n ||
        series.barrierKiMicro === 0n ||
        series.barrierKiMicro >= series.strikePriceMicro
      ) {
        throw new Error("InvalidTemplateConfig: invalid booster bounds");
      }
      const collaredSpot = clampBigIntValue(
        spotMicro,
        series.barrierKiMicro,
        series.strikePriceMicro
      );
      const deltaSpot = collaredSpot - refSpot;
      const pnlMicro = mulDivSignedTrunc(2n * PAR_NAV_MICRO, deltaSpot, refSpot);
      const rawIntrinsic = PAR_NAV_MICRO + pnlMicro;
      const intrinsic = rawIntrinsic > 0n ? rawIntrinsic : 0n;
      conservativeExit = intrinsic < PAR_NAV_MICRO ? intrinsic : PAR_NAV_MICRO;
      fairMint = intrinsic > PAR_NAV_MICRO ? intrinsic : PAR_NAV_MICRO;
      break;
    }
    case NoteTemplateKind.DeltaNeutralYield: {
      let kSc = series.strikePriceMicro;
      let kLc = series.strikePriceMicro;
      let kSp = series.barrierKiMicro;
      let kLp = series.barrierKiMicro;
      let wingQtyE6 = 0n;
      if (
        series.legCount >= 6 &&
        series.legs[2] !== undefined &&
        series.legs[3] !== undefined &&
        series.legs[4] !== undefined &&
        series.legs[5] !== undefined
      ) {
        kSc = series.legs[2].strikeMicro;
        kLc = series.legs[3].strikeMicro;
        kSp = series.legs[4].strikeMicro;
        kLp = series.legs[5].strikeMicro;
        const rawQty = series.legs[2].qtyPerShareE6;
        wingQtyE6 = rawQty < 0n ? -rawQty : rawQty;
      }
      const upperLoss =
        kSc > 0n && spotMicro > kSc
          ? saturatingSubBigInt(spotMicro < kLc ? spotMicro : kLc, kSc)
          : 0n;
      const lowerLoss =
        kSp > 0n && spotMicro < kSp
          ? saturatingSubBigInt(kSp, spotMicro > kLp ? spotMicro : kLp)
          : 0n;
      const condorLoss = mulDivFloor(
        wingQtyE6,
        upperLoss + lowerLoss,
        PAR_NAV_MICRO
      );
      conservativeExit = saturatingSubBigInt(PAR_NAV_MICRO, condorLoss);
      const mintWithCoupon = saturatingSubBigInt(
        PAR_NAV_MICRO + accruedCouponMicro,
        condorLoss
      );
      fairMint = mintWithCoupon > PAR_NAV_MICRO ? mintWithCoupon : PAR_NAV_MICRO;
      break;
    }
    case NoteTemplateKind.Ppn: {
      let kLow: bigint;
      let kHigh: bigint;
      if (
        series.legCount >= 3 &&
        series.legs[1] !== undefined &&
        series.legs[2] !== undefined &&
        series.legs[1].strikeMicro > 0n &&
        series.legs[2].strikeMicro > series.legs[1].strikeMicro
      ) {
        kLow = series.legs[1].strikeMicro;
        kHigh = series.legs[2].strikeMicro;
      } else if (
        series.barrierKiMicro > 0n &&
        series.barrierKiMicro !== series.strikePriceMicro
      ) {
        kLow =
          series.barrierKiMicro < series.strikePriceMicro
            ? series.barrierKiMicro
            : series.strikePriceMicro;
        kHigh =
          series.barrierKiMicro > series.strikePriceMicro
            ? series.barrierKiMicro
            : series.strikePriceMicro;
      } else {
        kLow = refSpot;
        kHigh =
          series.strikePriceMicro > refSpot ? series.strikePriceMicro : refSpot;
      }
      const cappedSpot = spotMicro < kHigh ? spotMicro : kHigh;
      const spreadPerSol = saturatingSubBigInt(cappedSpot, kLow);
      let callQtyE6: bigint;
      if (
        series.legCount >= 2 &&
        series.legs[1] !== undefined &&
        series.legs[1].qtyPerShareE6 !== 0n
      ) {
        const rawQty = series.legs[1].qtyPerShareE6;
        callQtyE6 = rawQty < 0n ? -rawQty : rawQty;
      } else {
        const oneUsd = 1_000_000_000_000n / refSpot;
        const partBps =
          series.couponBps > 0
            ? BigInt(Math.max(500, Math.min(10_000, series.couponBps)))
            : BigInt(PPN_DEFAULT_PARTICIPATION_BPS);
        callQtyE6 = mulDivFloor(oneUsd, partBps, BPS_DENOM);
      }
      const upsideMicro = mulDivFloor(callQtyE6, spreadPerSol, PAR_NAV_MICRO);
      conservativeExit = PAR_NAV_MICRO;
      fairMint = PAR_NAV_MICRO + upsideMicro;
      break;
    }
    case NoteTemplateKind.SharkFin: {
      if (
        series.strikePriceMicro === 0n ||
        series.barrierKiMicro <= series.strikePriceMicro
      ) {
        throw new Error("InvalidTemplateConfig: invalid shark-fin barrier");
      }
      let intrinsic: bigint;
      if (spotMicro >= series.barrierKiMicro || series.knockInTriggered) {
        const rebateBps =
          series.couponBps > 0
            ? BigInt(series.couponBps)
            : BigInt(SHARK_FIN_DEFAULT_REBATE_BPS);
        const rebateMicro = mulDivFloor(PAR_NAV_MICRO, rebateBps, BPS_DENOM);
        intrinsic = PAR_NAV_MICRO + rebateMicro;
      } else {
        const upsidePerSol = saturatingSubBigInt(
          spotMicro,
          series.strikePriceMicro
        );
        const callQtyE6 =
          series.legCount >= 2 &&
          series.legs[1] !== undefined &&
          series.legs[1].qtyPerShareE6 !== 0n
            ? series.legs[1].qtyPerShareE6 < 0n
              ? -series.legs[1].qtyPerShareE6
              : series.legs[1].qtyPerShareE6
            : (1_000_000_000_000n / refSpot) >> 1n;
        const upsideMicro = mulDivFloor(callQtyE6, upsidePerSol, PAR_NAV_MICRO);
        intrinsic = PAR_NAV_MICRO + upsideMicro;
      }
      conservativeExit = PAR_NAV_MICRO;
      fairMint = intrinsic > PAR_NAV_MICRO ? intrinsic : PAR_NAV_MICRO;
      break;
    }
    case NoteTemplateKind.BasisTrade:
    case NoteTemplateKind.FixedYield:
    case NoteTemplateKind.Cln: {
      conservativeExit = PAR_NAV_MICRO;
      fairMint = PAR_NAV_MICRO + accruedCouponMicro;
      break;
    }
    case NoteTemplateKind.RangeAccrual: {
      const totalObs = BigInt(Math.max(1, series.obsCount));
      const totalCouponBps =
        series.couponBps > 0
          ? BigInt(series.couponBps)
          : BigInt(RANGE_ACCRUAL_DEFAULT_COUPON_BPS);
      const fullRaCoupon = mulDivFloor(PAR_NAV_MICRO, totalCouponBps, BPS_DENOM);
      const hits = BigInt(
        Math.min(series.couponsPaidCount, Math.max(1, series.obsCount))
      );
      const accruedHits = mulDivFloor(fullRaCoupon, hits, totalObs);
      const byHits = PAR_NAV_MICRO + accruedHits;
      const byTime = PAR_NAV_MICRO + accruedCouponMicro;
      conservativeExit = PAR_NAV_MICRO;
      fairMint = byHits > byTime ? byHits : byTime;
      break;
    }
    default: {
      throw new Error(
        `InvalidTemplateConfig: unsupported fixed templateKind=${series.templateKind}`
      );
    }
  }

  return {
    conservativeExitNavMicro:
      conservativeExit < PAR_NAV_MICRO ? conservativeExit : PAR_NAV_MICRO,
    fairMintNavMicro: fairMint > PAR_NAV_MICRO ? fairMint : PAR_NAV_MICRO,
  };
}

function computeConservativeStructuredUnitNav(
  series: StructuredNoteSeriesData,
  liveSpotMicro: bigint | undefined,
  nowTsS: bigint,
  failClosedOnSettled: boolean
): {
  readonly unitNavMicro: bigint;
  readonly isStaleOrFrozen: boolean;
  readonly isWipedOrSettledZero: boolean;
  readonly confidenceBps: number;
  readonly freezeReason?: string;
} {
  if (
    series.status === SERIES_STATUS_INIT ||
    series.status > 9 ||
    series.templateKind > NoteTemplateKind.DeltaNeutralYield ||
    series.seriesType > SERIES_TYPE_OPEN_ENDED_VAULT ||
    series.riskGroupId >= 3
  ) {
    return {
      unitNavMicro: 0n,
      isStaleOrFrozen: true,
      isWipedOrSettledZero: true,
      confidenceBps: 10_000,
      freezeReason: "INVALID_SERIES_METADATA",
    };
  }

  const expectedType =
    series.templateKind === NoteTemplateKind.MbasisSol ||
    series.templateKind === NoteTemplateKind.Etn
      ? SERIES_TYPE_OPEN_ENDED_VAULT
      : SERIES_TYPE_FIXED;
  if (series.seriesType !== expectedType) {
    return {
      unitNavMicro: 0n,
      isStaleOrFrozen: true,
      isWipedOrSettledZero: true,
      confidenceBps: 10_000,
      freezeReason: "MISMATCHED_SERIES_TYPE",
    };
  }

  // Hard settled / breaker / credit-default / zero-NAV guards
  if (series.navPerShareMicro === 0n) {
    return {
      unitNavMicro: 0n,
      isStaleOrFrozen: true,
      isWipedOrSettledZero: true,
      confidenceBps: 10_000,
      freezeReason: "SERIES_ZERO_NAV",
    };
  }

  if (series.circuitBreakerTripped) {
    return {
      unitNavMicro: 0n,
      isStaleOrFrozen: true,
      isWipedOrSettledZero: true,
      confidenceBps: 10_000,
      freezeReason: "CIRCUIT_BREAKER_TRIPPED",
    };
  }

  if (series.status >= 2) {
    const isHardSettled =
      series.status === SERIES_STATUS_SETTLED ||
      series.status === SERIES_STATUS_BREAKER_UNWOUND ||
      series.status === SERIES_STATUS_CREDIT_DEFAULT ||
      series.settledPayoutPerShareMicro === 0n;
    if (failClosedOnSettled || isHardSettled) {
      return {
        unitNavMicro: 0n,
        isStaleOrFrozen: true,
        isWipedOrSettledZero: true,
        confidenceBps: 10_000,
        freezeReason: "SERIES_SETTLED_OR_TERMINATED",
      };
    }
    const terminalVal =
      series.settledPayoutPerShareMicro < series.navPerShareMicro
        ? series.settledPayoutPerShareMicro
        : series.navPerShareMicro;
    return {
      unitNavMicro: terminalVal,
      isStaleOrFrozen: true,
      isWipedOrSettledZero: terminalVal === 0n,
      confidenceBps: 250,
      freezeReason: "SERIES_MATURED_AWAITING_REDEMPTION",
    };
  }

  // Active series checks
  if (
    series.seriesType === SERIES_TYPE_FIXED &&
    (series.expiryTsS <= 0n || nowTsS >= series.expiryTsS)
  ) {
    return {
      unitNavMicro: 0n,
      isStaleOrFrozen: true,
      isWipedOrSettledZero: true,
      confidenceBps: 10_000,
      freezeReason: "SERIES_EXPIRED_UNSETTLED",
    };
  }

  if (
    series.seriesType === SERIES_TYPE_OPEN_ENDED_VAULT &&
    series.expiryTsS > 0n &&
    nowTsS >= series.expiryTsS
  ) {
    return {
      unitNavMicro: 0n,
      isStaleOrFrozen: true,
      isWipedOrSettledZero: true,
      confidenceBps: 10_000,
      freezeReason: "SERIES_EXPIRED_UNSETTLED",
    };
  }

  // Fail-closed missing / non-positive live spot oracle guards for active series
  if (liveSpotMicro !== undefined && liveSpotMicro <= 0n) {
    return {
      unitNavMicro: 0n,
      isStaleOrFrozen: true,
      isWipedOrSettledZero: true,
      confidenceBps: 10_000,
      freezeReason: "MISSING_LIVE_SPOT_ORACLE",
    };
  }
  if (
    (series.templateKind === NoteTemplateKind.Etn ||
      isDownsideExposedFixedTemplate(series.templateKind)) &&
    (liveSpotMicro === undefined || liveSpotMicro <= 0n)
  ) {
    return {
      unitNavMicro: 0n,
      isStaleOrFrozen: true,
      isWipedOrSettledZero: true,
      confidenceBps: 10_000,
      freezeReason: "MISSING_LIVE_SPOT_ORACLE",
    };
  }

  // Template 0: mBASIS-SOL (freshness-gated funding check)
  if (series.templateKind === NoteTemplateKind.MbasisSol) {
    const isMissingOrFuture =
      series.lastFundingCheckTsS <= 0n ||
      series.lastFundingCheckTsS > nowTsS + 30n;
    const ageS = isMissingOrFuture
      ? U64_MAX
      : nowTsS - series.lastFundingCheckTsS;
    if (ageS > MBASIS_FUNDING_CHECK_HARD_STALE_S) {
      return {
        unitNavMicro: 0n,
        isStaleOrFrozen: true,
        isWipedOrSettledZero: true,
        confidenceBps: 10_000,
        freezeReason: "MBASIS_FUNDING_HARD_STALE_24H",
      };
    }
    if (ageS > MBASIS_FUNDING_CHECK_MAX_AGE_S) {
      const markedDown = mulDivFloor(series.navPerShareMicro, 9_000n, BPS_DENOM);
      return {
        unitNavMicro: markedDown,
        isStaleOrFrozen: true,
        isWipedOrSettledZero: markedDown === 0n,
        confidenceBps: 1_000,
        freezeReason: "MBASIS_FUNDING_SOFT_STALE_10H",
      };
    }
    return {
      unitNavMicro: series.navPerShareMicro,
      isStaleOrFrozen: false,
      isWipedOrSettledZero: false,
      confidenceBps: 35,
    };
  }

  // Template 10: ETN (Linear or Quadratic #9 SOL^2)
  if (series.templateKind === NoteTemplateKind.Etn) {
    const initSpot = resolveStructuredInitialSpotMicro(series);
    if (liveSpotMicro === undefined || liveSpotMicro <= 0n) {
      return {
        unitNavMicro: 0n,
        isStaleOrFrozen: true,
        isWipedOrSettledZero: true,
        confidenceBps: 10_000,
        freezeReason: "MISSING_LIVE_SPOT_ORACLE",
      };
    }
    if (initSpot === 0n) {
      return {
        unitNavMicro: 0n,
        isStaleOrFrozen: true,
        isWipedOrSettledZero: true,
        confidenceBps: 10_000,
        freezeReason: "ETN_MISSING_INITIAL_SPOT",
      };
    }
    const isSquared =
      series.legCount >= 2 &&
      series.legs[1] !== undefined &&
      series.legs[1].marketId === ETN_DEFAULT_EQUATION_MARKET_ID;
    const mtm = computeEtnMtmNavMicro(initSpot, liveSpotMicro, isSquared);
    return {
      unitNavMicro: mtm,
      isStaleOrFrozen: mtm === 0n,
      isWipedOrSettledZero: mtm === 0n,
      confidenceBps: isSquared ? 150 : 75,
      freezeReason: mtm === 0n ? "ETN_MTM_ZERO" : undefined,
    };
  }

  // Fixed-term templates (1..=9, 11..=13): mirror `stage2_clearing.rs` conservative exit MTM bounds
  if (
    series.templateKind === NoteTemplateKind.SharkFin &&
    (series.strikePriceMicro === 0n ||
      series.barrierKiMicro <= series.strikePriceMicro)
  ) {
    return {
      unitNavMicro: 0n,
      isStaleOrFrozen: true,
      isWipedOrSettledZero: true,
      confidenceBps: 10_000,
      freezeReason: "INVALID_SHARK_FIN_BARRIER",
    };
  }
  if (liveSpotMicro === undefined || liveSpotMicro <= 0n) {
    // Without live spot, cap conservatively at min(navPerShareMicro, PAR_NAV_MICRO)
    const conservativeNoSpot =
      series.navPerShareMicro < PAR_NAV_MICRO
        ? series.navPerShareMicro
        : PAR_NAV_MICRO;
    return {
      unitNavMicro: conservativeNoSpot,
      isStaleOrFrozen: false,
      isWipedOrSettledZero: conservativeNoSpot === 0n,
      confidenceBps: 100,
    };
  }

  const initSpot = resolveStructuredInitialSpotMicro(series);
  const refSpot =
    initSpot > 0n
      ? initSpot
      : series.strikePriceMicro > 0n
        ? series.strikePriceMicro
        : liveSpotMicro;

  let conservativeExit = PAR_NAV_MICRO;

  switch (series.templateKind) {
    case NoteTemplateKind.SolAutocallable: {
      if (series.strikePriceMicro === 0n) {
        return {
          unitNavMicro: 0n,
          isStaleOrFrozen: true,
          isWipedOrSettledZero: true,
          confidenceBps: 10_000,
          freezeReason: "INVALID_AUTOCALL_STRIKE",
        };
      }
      if (liveSpotMicro < series.strikePriceMicro && liveSpotMicro < refSpot) {
        const down = mulDivFloor(PAR_NAV_MICRO, liveSpotMicro, refSpot);
        conservativeExit = down < PAR_NAV_MICRO ? down : PAR_NAV_MICRO;
      } else {
        conservativeExit = PAR_NAV_MICRO;
      }
      break;
    }
    case NoteTemplateKind.SolCoveredCall: {
      if (series.strikePriceMicro === 0n) {
        return {
          unitNavMicro: 0n,
          isStaleOrFrozen: true,
          isWipedOrSettledZero: true,
          confidenceBps: 10_000,
          freezeReason: "INVALID_COVERED_CALL_STRIKE",
        };
      }
      const cappedSpot =
        liveSpotMicro < series.strikePriceMicro
          ? liveSpotMicro
          : series.strikePriceMicro;
      const val = mulDivFloor(PAR_NAV_MICRO, cappedSpot, refSpot);
      conservativeExit = val < PAR_NAV_MICRO ? val : PAR_NAV_MICRO;
      break;
    }
    case NoteTemplateKind.ReverseConvertible: {
      if (series.strikePriceMicro === 0n) {
        return {
          unitNavMicro: 0n,
          isStaleOrFrozen: true,
          isWipedOrSettledZero: true,
          confidenceBps: 10_000,
          freezeReason: "INVALID_RC_STRIKE",
        };
      }
      if (liveSpotMicro < series.strikePriceMicro) {
        const val = mulDivFloor(
          PAR_NAV_MICRO,
          liveSpotMicro,
          series.strikePriceMicro
        );
        conservativeExit = val < PAR_NAV_MICRO ? val : PAR_NAV_MICRO;
      } else {
        conservativeExit = PAR_NAV_MICRO;
      }
      break;
    }
    case NoteTemplateKind.Dci: {
      if (series.strikePriceMicro === 0n) {
        return {
          unitNavMicro: 0n,
          isStaleOrFrozen: true,
          isWipedOrSettledZero: true,
          confidenceBps: 10_000,
          freezeReason: "INVALID_DCI_STRIKE",
        };
      }
      const isPutMode =
        (series.legCount >= 2 &&
          series.legs[1] !== undefined &&
          (series.legs[1].flags & LEG_FLAG_IS_PUT) !== 0) ||
        (series.legCount < 2 && series.strikePriceMicro < refSpot);
      if (isPutMode) {
        if (liveSpotMicro < series.strikePriceMicro) {
          const val = mulDivFloor(
            PAR_NAV_MICRO,
            liveSpotMicro,
            series.strikePriceMicro
          );
          conservativeExit = val < PAR_NAV_MICRO ? val : PAR_NAV_MICRO;
        } else {
          conservativeExit = PAR_NAV_MICRO;
        }
      } else {
        const effSpot =
          liveSpotMicro < series.strikePriceMicro
            ? liveSpotMicro
            : series.strikePriceMicro;
        const val = mulDivFloor(PAR_NAV_MICRO, effSpot, refSpot);
        conservativeExit = val < PAR_NAV_MICRO ? val : PAR_NAV_MICRO;
      }
      break;
    }
    case NoteTemplateKind.LeveragedBooster: {
      if (
        series.strikePriceMicro === 0n ||
        series.barrierKiMicro === 0n ||
        series.barrierKiMicro >= series.strikePriceMicro
      ) {
        return {
          unitNavMicro: 0n,
          isStaleOrFrozen: true,
          isWipedOrSettledZero: true,
          confidenceBps: 10_000,
          freezeReason: "INVALID_BOOSTER_BOUNDS",
        };
      }
      const collared = clampBigIntValue(
        liveSpotMicro,
        series.barrierKiMicro,
        series.strikePriceMicro
      );
      const delta = collared - refSpot;
      const pnl = mulDivSignedTrunc(2n * PAR_NAV_MICRO, delta, refSpot);
      const rawIntrinsic = PAR_NAV_MICRO + pnl;
      const intrinsic = rawIntrinsic > 0n ? rawIntrinsic : 0n;
      conservativeExit = intrinsic < PAR_NAV_MICRO ? intrinsic : PAR_NAV_MICRO;
      break;
    }
    case NoteTemplateKind.DeltaNeutralYield: {
      let kSc = series.strikePriceMicro;
      let kLc = series.strikePriceMicro;
      let kSp = series.barrierKiMicro;
      let kLp = series.barrierKiMicro;
      let wingQtyE6 = 0n;
      if (
        series.legCount >= 6 &&
        series.legs[2] !== undefined &&
        series.legs[3] !== undefined &&
        series.legs[4] !== undefined &&
        series.legs[5] !== undefined
      ) {
        kSc = series.legs[2].strikeMicro;
        kLc = series.legs[3].strikeMicro;
        kSp = series.legs[4].strikeMicro;
        kLp = series.legs[5].strikeMicro;
        const rawQty = series.legs[2].qtyPerShareE6;
        wingQtyE6 = rawQty < 0n ? -rawQty : rawQty;
      }
      const upperLoss =
        kSc > 0n && liveSpotMicro > kSc
          ? saturatingSubBigInt(
              liveSpotMicro < kLc ? liveSpotMicro : kLc,
              kSc
            )
          : 0n;
      const lowerLoss =
        kSp > 0n && liveSpotMicro < kSp
          ? saturatingSubBigInt(
              kSp,
              liveSpotMicro > kLp ? liveSpotMicro : kLp
            )
          : 0n;
      const condorLoss = mulDivFloor(
        wingQtyE6,
        upperLoss + lowerLoss,
        PAR_NAV_MICRO
      );
      conservativeExit = saturatingSubBigInt(PAR_NAV_MICRO, condorLoss);
      break;
    }
    case NoteTemplateKind.SharkFin: {
      if (
        series.strikePriceMicro === 0n ||
        series.barrierKiMicro <= series.strikePriceMicro
      ) {
        return {
          unitNavMicro: 0n,
          isStaleOrFrozen: true,
          isWipedOrSettledZero: true,
          confidenceBps: 10_000,
          freezeReason: "INVALID_SHARK_FIN_BARRIER",
        };
      }
      conservativeExit = PAR_NAV_MICRO;
      break;
    }
    case NoteTemplateKind.Ppn:
    case NoteTemplateKind.BasisTrade:
    case NoteTemplateKind.Cln:
    case NoteTemplateKind.RangeAccrual:
    case NoteTemplateKind.FixedYield: {
      conservativeExit = PAR_NAV_MICRO;
      break;
    }
    default: {
      return {
        unitNavMicro: 0n,
        isStaleOrFrozen: true,
        isWipedOrSettledZero: true,
        confidenceBps: 10_000,
        freezeReason: "UNSUPPORTED_TEMPLATE_KIND",
      };
    }
  }

  const bounded =
    series.navPerShareMicro < conservativeExit
      ? series.navPerShareMicro
      : conservativeExit;

  return {
    unitNavMicro: bounded,
    isStaleOrFrozen: bounded === 0n,
    isWipedOrSettledZero: bounded === 0n,
    confidenceBps: series.templateKind === NoteTemplateKind.Cln ? 200 : 75,
    freezeReason: bounded === 0n ? "CONSERVATIVE_MTM_ZERO" : undefined,
  };
}

/**
 * Compute deterministic `NavOracleQuote` for any `StructuredNoteSeries` (all 14 templates `0..=13`).
 */
export function quoteStructuredNoteNav(
  seriesOrBytes: Uint8Array | StructuredNoteSeriesData,
  options: StructuredNoteNavOracleOptions
): NavOracleQuote {
  const series =
    seriesOrBytes instanceof Uint8Array
      ? decodeStructuredNoteSeries(seriesOrBytes)
      : seriesOrBytes;

  const assetSymbol =
    options.assetSymbolOverride ??
    NOTE_TEMPLATE_SYMBOLS[series.templateKind] ??
    `NOTE#${series.seriesId.toString()}`;

  const failClosedOnSettled = options.failClosedOnSettled ?? true;
  const evaluation = computeConservativeStructuredUnitNav(
    series,
    options.liveSpotMicro,
    options.tsS,
    failClosedOnSettled
  );

  // Raw NAV: for ETN with live spot use MTM; otherwise on-chain `navPerShareMicro`.
  let navPerShareMicro = series.navPerShareMicro;
  if (
    series.templateKind === NoteTemplateKind.Etn &&
    options.liveSpotMicro !== undefined &&
    options.liveSpotMicro > 0n &&
    series.status === SERIES_STATUS_ACTIVE
  ) {
    const initSpot = resolveStructuredInitialSpotMicro(series);
    if (initSpot > 0n) {
      const isSquared =
        series.legCount >= 2 &&
        series.legs[1] !== undefined &&
        series.legs[1].marketId === ETN_DEFAULT_EQUATION_MARKET_ID;
      navPerShareMicro = computeEtnMtmNavMicro(
        initSpot,
        options.liveSpotMicro,
        isSquared
      );
    }
  }

  return {
    mint: series.receiptMint,
    assetSymbol,
    assetClass: "STRUCTURED_NOTE",
    navPerShareMicro,
    conservativeCollateralPriceMicro: evaluation.unitNavMicro,
    confidenceBps: evaluation.confidenceBps,
    recommendedLtvBps: RECOMMENDED_LTV_SENIOR_AND_NOTE_BPS,
    liquidationThresholdBps: DEFAULT_LIQ_THRESHOLD_SENIOR_AND_NOTE_BPS,
    isStaleOrFrozen: evaluation.isStaleOrFrozen,
    slot: options.slot,
    tsS: options.tsS,
    haircutFloorBps: HAIRCUT_FLOOR_SENIOR_AND_NOTE_BPS,
    isSeniorTbillMode: false,
    epochRotationPending: false,
    isWipedOrSettledZero: evaluation.isWipedOrSettledZero,
    pendingLossReserveMicro: 0n,
    templateKind: series.templateKind,
    seriesStatus: series.status,
    freezeReason: evaluation.freezeReason,
  };
}

/**
 * Auto-dispatch decoder that inspects the 8-byte little-endian discriminator of a raw
 * Solana account buffer (`TrancheVaultState` or `StructuredNoteSeries`) and returns a `NavOracleQuote`.
 */
export function decodeAndQuoteCollateralAccount(
  rawAccountData: Uint8Array,
  options: {
    readonly slot: bigint;
    readonly tsS: bigint;
    readonly liveSpotMicro?: bigint;
    readonly failClosedOnSettled?: boolean;
    readonly lastSyncTsS?: bigint;
    readonly maxQuoteAgeS?: bigint;
  }
): NavOracleQuote {
  if (rawAccountData.byteLength < 8) {
    throw new Error(
      `Collateral account buffer too small: ${rawAccountData.byteLength} B`
    );
  }
  const view = new DataView(
    rawAccountData.buffer,
    rawAccountData.byteOffset,
    rawAccountData.byteLength
  );
  const disc = view.getBigUint64(0, true);
  if (disc === DISC_TRANCHE_VAULT) {
    return quoteTrancheVaultNav(rawAccountData, options);
  }
  if (disc === DISC_STRUCTURED_NOTE_SERIES) {
    return quoteStructuredNoteNav(rawAccountData, options);
  }
  throw new Error(
    `Unsupported collateral oracle account discriminator: 0x${disc.toString(16)}`
  );
}

// ============================================================================
// PYTH V2 & SWITCHBOARD-COMPATIBLE EXTERNAL ORACLE PAYLOAD FORMATTERS
// ============================================================================

export type PythFeedTradingStatus = "TRADING" | "HALTED";

export interface PythCompatiblePriceFeed {
  /** 32-byte deterministic hex feed ID derived from the Classic SPL receipt mint pubkey. */
  readonly feedIdHex: string;
  readonly mint: string;
  readonly assetSymbol: string;
  /** Standard Pyth integer exponent (`-6` for micro-USDC). */
  readonly expo: -6;
  /** Conservative collateral price in `10^-6` USD integer units as decimal string. */
  readonly price: string;
  /** Confidence interval in `10^-6` USD integer units as decimal string. */
  readonly conf: string;
  /** Raw unhaircutted EMA / mark NAV reference in `10^-6` USD integer units. */
  readonly emaPrice: string;
  readonly emaConf: string;
  readonly publishTime: number;
  readonly slot: bigint;
  readonly status: PythFeedTradingStatus;
}

export interface SwitchboardCompatibleFeed {
  readonly mint: string;
  readonly assetSymbol: string;
  /** Exact fixed-point decimal mantissa scaled to `10^9` (`scale: 9`). */
  readonly mantissa: bigint;
  readonly scale: 9;
  /** Standard deviation in `10^9` scaled units. */
  readonly stdDev: bigint;
  readonly minResponses: 1;
  readonly slot: bigint;
  readonly timestamp: bigint;
  readonly isStale: boolean;
}

export interface ExternalOraclePayloads {
  readonly pyth: PythCompatiblePriceFeed;
  readonly switchboard: SwitchboardCompatibleFeed;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Format a `NavOracleQuote` as a Pyth V2 / Hermes-compatible price-feed payload
 * for external Solana lending protocols (Kamino / Marginfi).
 */
export function formatPythCompatiblePriceFeed(
  quote: NavOracleQuote
): PythCompatiblePriceFeed {
  const mintBytes = pubkeyToBytes(quote.mint);
  const feedIdHex = `0x${bytesToHex(mintBytes)}`;
  const confMicro = quote.isStaleOrFrozen
    ? quote.conservativeCollateralPriceMicro
    : mulDivCeil(
        quote.conservativeCollateralPriceMicro,
        BigInt(quote.confidenceBps),
        BPS_DENOM
      );
  const emaPriceMicro = quote.isStaleOrFrozen ? 0n : quote.navPerShareMicro;
  const emaConfMicro = quote.isStaleOrFrozen
    ? 0n
    : mulDivCeil(
        emaPriceMicro,
        BigInt(Math.min(10_000, quote.confidenceBps)),
        BPS_DENOM
      );

  return {
    feedIdHex,
    mint: quote.mint,
    assetSymbol: quote.assetSymbol,
    expo: -6,
    price: quote.conservativeCollateralPriceMicro.toString(),
    conf: confMicro.toString(),
    emaPrice: emaPriceMicro.toString(),
    emaConf: emaConfMicro.toString(),
    publishTime: Number(quote.tsS),
    slot: quote.slot,
    status: quote.isStaleOrFrozen ? "HALTED" : "TRADING",
  };
}

/**
 * Format a `NavOracleQuote` as a Switchboard On-Demand / Pull-compatible decimal feed payload.
 */
export function formatSwitchboardCompatibleFeed(
  quote: NavOracleQuote
): SwitchboardCompatibleFeed {
  // Scale 6-decimal micro-USDC to Switchboard canonical 9-decimal fixed point (`* 1_000n`)
  const mantissa = quote.conservativeCollateralPriceMicro * 1_000n;
  const stdDev = quote.isStaleOrFrozen
    ? mantissa
    : mulDivCeil(mantissa, BigInt(quote.confidenceBps), BPS_DENOM);

  return {
    mint: quote.mint,
    assetSymbol: quote.assetSymbol,
    mantissa,
    scale: 9,
    stdDev,
    minResponses: 1,
    slot: quote.slot,
    timestamp: quote.tsS,
    isStale: quote.isStaleOrFrozen,
  };
}

/**
 * Produce both Pyth V2 and Switchboard-compatible payloads from a single `NavOracleQuote`.
 */
export function formatExternalOraclePayloads(
  quote: NavOracleQuote
): ExternalOraclePayloads {
  return {
    pyth: formatPythCompatiblePriceFeed(quote),
    switchboard: formatSwitchboardCompatibleFeed(quote),
  };
}
