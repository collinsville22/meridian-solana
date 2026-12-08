/**
 * Jupiter AMM & Routing Adapter (`MeridianJupiterAmm`) for Project MERIDIAN v2.
 *
 * Implements Jupiter's canonical AMM routing interface across all 3 MERIDIAN Classic SPL
 * liquidity surfaces for BOTH Devnet (`6MG9Lp...` / `6GDnut...`) and Mainnet/local IDs:
 * 1. MTUVE Tranche Vaults (`mUSD-Senior`, `mLP`, `mTAIL`): `USDC -> Receipt SPL` (`0x35:0`)
 * 2. Structured Notes (`mBASIS-SOL`, `ETN`, & active series): `USDC -> Note SPL` (`0x82`)
 *    and `Note SPL -> USDC` (`0x85` when settled or instant-exit enabled)
 * 3. Fair-Genesis POL Pools (`0x8E EarlySellGenesisAllocation`): constant-product `x * y = k`
 *    with exact `0% / 20% / 65%` profit-only anti-windfall skim and slippage protection.
 */

import { PublicKey } from "@solana/web3.js";
import type { TransactionInstruction } from "@solana/web3.js";
import {
  DISC_FAIR_GENESIS_AUCTION,
  DISC_OP_AMM_POOL_STATE,
  DISC_SERIES_POOL_BINDING,
  DISC_STRUCTURED_NOTE_SERIES,
  DISC_TRANCHE_VAULT,
  NO_ED25519_IX,
  NoteTemplateKind,
  PYTH_LAZER_STORAGE_ID,
  RECEIPT_POOL_FLAG_BOUND,
  SERIES_STATUS_ACTIVE,
  SERIES_STATUS_INIT,
  SERIES_TYPE_FIXED,
  SPL_TOKEN_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  TRANCHE_SUBOP_DEPOSIT,
  buildEarlySellGenesisAllocationInstruction,
  buildManageTrancheVaultInstruction,
  buildMintStructuredNoteInstruction,
  buildRedeemStructuredNoteInstruction,
  decodeFairGenesisAuction,
  decodeOpAmmPoolState,
  decodeSeriesPoolBinding,
  decodeStructuredNoteSeries,
  decodeTrancheVaultState,
  deriveAssociatedTokenAddress,
  deriveAuctionAuthPda,
  deriveFairGenesisPda,
  deriveGenesisBidPda,
  deriveGenesisUsdcVaultPda,
  deriveGlobalConfigPda,
  deriveNoteReceiptPda,
  deriveOpAmmPoolPda,
  deriveSeriesAuthPda,
  deriveSeriesMarginPda,
  deriveSeriesPoolBindingPda,
  deriveSeriesReceiptMintPda,
  deriveSeriesUsdcVaultPda,
  deriveStructuredSeriesPda,
  deriveTrancheReceiptMintPda,
  deriveTrancheUsdcVaultPda,
  deriveTrancheVaultPda,
} from "@meridian/sdk";
import type {
  FairGenesisAuctionData,
  NoteReceiptAccountData,
  OpAmmPoolStateData,
  SeriesPoolBindingData,
  StructuredNoteSeriesData,
  TrancheVaultStateData,
} from "@meridian/sdk";
import {
  BPS_DENOM,
  ETN_DEFAULT_EQUATION_MARKET_ID,
  MIN_TRANCHE_DEPOSIT_MICRO,
  PAR_NAV_MICRO,
  VIRTUAL_ASSETS,
  VIRTUAL_SHARES,
  assertU64,
  getMeridianProgramConfig,
  mulDivCeil,
  mulDivFloor,
  saturatingSubBigInt,
} from "./constants.js";
import type { MeridianCluster } from "./constants.js";
import {
  computeEtnMtmNavMicro,
  computeFixedSeriesMtmBoundsMicro,
  computeTrancheDepositNavMicro,
  isDownsideExposedFixedTemplate,
  resolveStructuredInitialSpotMicro,
} from "./nav_oracle.js";

// ============================================================================
// JUPITER AMM CANONICAL TYPES
// ============================================================================

export type MeridianLiquiditySurface =
  | "TRANCHE_DEPOSIT"
  | "STRUCTURED_NOTE_MINT"
  | "STRUCTURED_NOTE_REDEEM"
  | "GENESIS_POL_EARLY_SELL";

export interface JupiterQuoteParams {
  readonly sourceMint: PublicKey;
  readonly destinationMint: PublicKey;
  /** Exact input amount in atomic units (micro-USDC, receipt shares, or Genesis lots). */
  readonly amount: bigint;
  /** Slippage tolerance in bps (`0..=10_000`, default `50` = 0.50%). */
  readonly slippageBps?: number;
  /** Current Unix timestamp in seconds (defaults to last `update()` context or `Math.floor(Date.now()/1000)`). */
  readonly nowTsS?: bigint;
  /** Live underlying spot price in micro-USDC (optional, used for ETN MTM valuation). */
  readonly liveSpotMicro?: bigint;
  /** For `STRUCTURED_NOTE_REDEEM`: enable instant exit on active series (default `false`). */
  readonly instantExit?: boolean;
  /** For `STRUCTURED_NOTE_MINT`: optional off-chain OP-AMM spread override in bps. */
  readonly opAmmSpreadBpsOverride?: number;
  /** Optional OP-AMM pool ID for `0x82` / `0x85` (defaults to matching `riskGroupId` pool). */
  readonly opAmmPoolId?: number;
  /** Optional user `NoteReceiptAccountData` for bound-pool routing and notice maturity on `0x85`. */
  readonly noteReceipt?: NoteReceiptAccountData;
  /** Optional series-level `SeriesPoolBindingData` for bound-pool routing on `0x82` / `0x85`. */
  readonly seriesPoolBinding?: SeriesPoolBindingData;
  /** For `GENESIS_POL_EARLY_SELL`: bidder's cost basis per lot (`GenesisBidReceipt.entryPriceMicro`). */
  readonly genesisEntryPriceMicro?: bigint;
}

export interface JupiterQuoteResult {
  readonly surface: MeridianLiquiditySurface;
  readonly sourceMint: PublicKey;
  readonly destinationMint: PublicKey;
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly minOutAmount: bigint;
  readonly feeAmount: bigint;
  readonly feeMint: PublicKey;
  readonly feeBps: number;
  readonly priceImpactBps: number;
  /** Additional profit-only anti-windfall skim for Fair-Genesis POL early sells (`0n` otherwise). */
  readonly profitSkimMicro: bigint;
  /** Unvested discount recapture for Structured Note early exits (`0n` otherwise). */
  readonly discountRecapturedMicro: bigint;
}

export interface JupiterSwapParams extends JupiterQuoteParams {
  readonly userTransferAuthority: PublicKey;
  readonly sourceTokenAccount?: PublicKey;
  readonly destinationTokenAccount?: PublicKey;
  /** Required for `STRUCTURED_NOTE_MINT` / `STRUCTURED_NOTE_REDEEM` when not set in adapter config. */
  readonly insuranceVault?: PublicKey;
  /** Required for `STRUCTURED_NOTE_MINT` / `STRUCTURED_NOTE_REDEEM` (defaults to `PYTH_LAZER_STORAGE_ID`). */
  readonly lazerStorage?: PublicKey;
  /** Required for `0x82` MintStructuredNote (`0xFF` reverts on-chain); optional for `0x85`. */
  readonly lazerEd25519Ix?: number;
  /** Required for `GENESIS_POL_EARLY_SELL`: `GenesisBidReceipt.bidSeq`. */
  readonly genesisBidSeq?: number;
  /** Optional explicit minimum output override (otherwise computed from quote + `slippageBps`). */
  readonly minOutAmountOverride?: bigint;
}

export interface JupiterUpdateContext {
  readonly nowTsS?: bigint;
  readonly liveSpotMicro?: bigint;
}

export interface TrancheDepositQuoteResult {
  readonly sharesOut: bigint;
  readonly depositNavMicro: bigint;
  readonly effectivePriceMicro: bigint;
}

export interface StructuredNoteMintQuoteResult {
  readonly sharesOut: bigint;
  readonly spreadFeeMicro: bigint;
  readonly spreadBps: number;
  readonly netPrincipalMicro: bigint;
  readonly effectiveNavPerShareMicro: bigint;
}

export interface StructuredNoteRedeemQuoteResult {
  readonly grossPayoutMicro: bigint;
  readonly discountRecapturedMicro: bigint;
  readonly exitFeeMicro: bigint;
  readonly netPayoutMicro: bigint;
  readonly effectiveUnitPayoutMicro: bigint;
}

export interface GenesisPolEarlySellQuoteResult {
  readonly rawUsdcOutMicro: bigint;
  readonly feeUsdcMicro: bigint;
  readonly grossUsdcMicro: bigint;
  readonly costBasisMicro: bigint;
  readonly profitSkimMicro: bigint;
  readonly netPayoutMicro: bigint;
  readonly minUsdcOutMicro: bigint;
  readonly priceImpactBps: number;
}

// ============================================================================
// PURE DETERMINISTIC QUOTE ENGINES (1-TO-1 PARITY WITH RUST KERNELS)
// ============================================================================

/**
 * Combine on-chain and optional off-chain deposit TVL caps, selecting the stricter non-zero cap.
 */
function resolveEffectiveDepositTvlCapMicro(
  onChainCapMicro: bigint,
  overrideCapMicro: bigint
): bigint {
  if (onChainCapMicro > 0n && overrideCapMicro > 0n) {
    return overrideCapMicro < onChainCapMicro ? overrideCapMicro : onChainCapMicro;
  }
  if (onChainCapMicro > 0n) {
    return onChainCapMicro;
  }
  if (overrideCapMicro > 0n) {
    return overrideCapMicro;
  }
  return 0n;
}

/**
 * Exact ERC-4626 virtual-share tranche deposit quote (`0x35:0`), mirroring
 * `compute_tranche_deposit_shares` in `crates/meridian-core/src/stage2_clearing.rs`.
 *
 * Enforces:
 * - `vault.allowDeposit === true`
 * - `vault.shareEpoch === vault.activeMintEpoch` (fail-closed epoch rotation guard)
 * - non-wiped equity (`!(realizedEquityMicro <= 0 && totalShares > 0)`)
 * - `amountMicro >= MIN_TRANCHE_DEPOSIT_MICRO` (`$10.00`)
 * - effective `depositTvlCapMicro` ceiling (stricter of on-chain `vault.depositTvlCapMicro`
 *   and optional override) checked against `max(realizedEquityMicro, 0) + amountMicro`
 */
export function quoteTrancheDeposit(
  vault: TrancheVaultStateData,
  amountMicro: bigint,
  depositTvlCapMicro = 0n
): TrancheDepositQuoteResult {
  if (!vault.allowDeposit) {
    throw new Error("DepositsDisabled: tranche vault allowDeposit is false");
  }
  if (vault.shareEpoch !== vault.activeMintEpoch) {
    throw new Error(
      `DepositsDisabled: tranche epoch rotation pending (shareEpoch=${vault.shareEpoch.toString()} !== activeMintEpoch=${vault.activeMintEpoch.toString()})`
    );
  }
  if (vault.realizedEquityMicro <= 0n && vault.totalShares > 0n) {
    throw new Error("DepositsDisabled: tranche vault equity is wiped");
  }
  if (amountMicro < MIN_TRANCHE_DEPOSIT_MICRO) {
    throw new Error(
      `DepositBelowMinimum: amount ${amountMicro.toString()} < ${MIN_TRANCHE_DEPOSIT_MICRO.toString()}`
    );
  }

  const effectiveCap = resolveEffectiveDepositTvlCapMicro(
    vault.depositTvlCapMicro,
    depositTvlCapMicro
  );
  const realizedNonNeg =
    vault.realizedEquityMicro > 0n ? vault.realizedEquityMicro : 0n;
  if (effectiveCap > 0n && realizedNonNeg + amountMicro > effectiveCap) {
    throw new Error(
      `DepositTvlCapExceeded: projected realized equity ${(realizedNonNeg + amountMicro).toString()} > cap ${effectiveCap.toString()}`
    );
  }

  const depositNavMicro = computeTrancheDepositNavMicro(vault);

  const sharesOut = mulDivFloor(
    amountMicro,
    vault.totalShares + VIRTUAL_SHARES,
    depositNavMicro + VIRTUAL_ASSETS
  );
  if (sharesOut === 0n) {
    throw new Error("SlippageExceeded: ERC-4626 deposit rounds to 0 shares");
  }
  assertU64(sharesOut, "trancheDepositSharesOut");

  const effectivePriceMicro = mulDivCeil(amountMicro, PAR_NAV_MICRO, sharesOut);
  return {
    sharesOut,
    depositNavMicro,
    effectivePriceMicro,
  };
}

/**
 * Derive conservative OP-AMM spread in bps from `OpAmmPoolState` and active `StructuredNoteSeries` legs.
 *
 * Parity with `crates/meridian-structured-core/src/op_amm.rs`: `pool.etaMinBps` (default `2_500` = `0.25`)
 * is a dimensionless adverse-selection netting multiplier applied to `leg.advSelBps`, NOT a flat additive fee.
 */
export function estimateOpAmmSpreadBps(
  series: StructuredNoteSeriesData,
  pool?: OpAmmPoolStateData
): number {
  const etaMultBps = pool
    ? BigInt(Math.max(0, Math.min(10_000, pool.etaMinBps)))
    : 5_000n;
  const legCount = Math.min(series.legCount, series.legs.length);
  let totalSpreadBps = 0n;
  for (let i = 0; i < legCount; i += 1) {
    const leg = series.legs[i];
    if (!leg || leg.survivalWeightBps <= 0) continue;
    const effAdvBps = (BigInt(leg.advSelBps) * etaMultBps + 9_999n) / 10_000n;
    const legBps = BigInt(leg.baseSpreadBps) + effAdvBps;
    totalSpreadBps +=
      (legBps * BigInt(leg.survivalWeightBps) + 9_999n) / 10_000n;
  }
  return Math.min(
    2_500,
    Math.max(10, Number(totalSpreadBps > 0n ? totalSpreadBps : 15n))
  );
}

/**
 * Quote `USDC -> Note SPL` (`0x82 MintStructuredNote`) with exact OP-AMM spread/fee deduction,
 * fixed-note `fair_mint` NAV floor (`compute_fixed_series_mtm_bounds_micro`), and pool TVL cap check.
 */
export function quoteStructuredNoteMint(
  series: StructuredNoteSeriesData,
  usdcAmountMicro: bigint,
  options: {
    readonly pool?: OpAmmPoolStateData;
    readonly nowTsS: bigint;
    readonly liveSpotMicro?: bigint;
    readonly spreadBpsOverride?: number;
  }
): StructuredNoteMintQuoteResult {
  if (options.pool?.isPaused) {
    throw new Error("PoolPaused: OP-AMM pool is paused");
  }
  if (
    options.pool &&
    (options.pool.eMlpMicro <= 0n ||
      options.pool.riskGroupId !== series.riskGroupId)
  ) {
    throw new Error(
      `InvalidTemplateConfig: OP-AMM pool ${options.pool.poolId} (riskGroupId=${options.pool.riskGroupId}, eMlpMicro=${options.pool.eMlpMicro.toString()}) is incompatible with series riskGroupId=${series.riskGroupId}`
    );
  }
  if (
    options.pool &&
    options.pool.maxPoolTvlCapMicro > 0n &&
    series.totalSharesMinted > 0n &&
    !series.seriesPoolCapTracked
  ) {
    throw new Error(
      "InvalidTemplateConfig: cannot retroactively mint onto capped OP-AMM pool while uncapped series shares are active"
    );
  }
  if (series.status !== SERIES_STATUS_ACTIVE) {
    throw new Error(
      `SeriesNotActive: structured note series status=${series.status}`
    );
  }
  if (series.circuitBreakerTripped) {
    throw new Error("BreakerAlreadyTripped: structured note circuit breaker tripped");
  }
  if (series.expiryTsS > 0n && options.nowTsS >= series.expiryTsS) {
    throw new Error("SeriesNotActive: structured note series has expired");
  }
  if (
    series.templateKind === NoteTemplateKind.SolAutocallable &&
    series.nextObsTsS > 0n &&
    options.nowTsS >= series.nextObsTsS
  ) {
    throw new Error(
      "SeriesNotActive: SolAutocallable observation is due; minting blocked until observed"
    );
  }
  if (
    series.templateKind === NoteTemplateKind.RangeAccrual &&
    (series.obsIndex > 0 ||
      series.couponsPaidCount > 0 ||
      (series.nextObsTsS > 0n && options.nowTsS >= series.nextObsTsS))
  ) {
    throw new Error(
      "SeriesNotActive: RangeAccrual observation schedule already started or due"
    );
  }
  if (usdcAmountMicro <= 0n) {
    throw new Error("InvalidAmount: usdcAmountMicro must be > 0");
  }
  if (options.liveSpotMicro !== undefined && options.liveSpotMicro <= 0n) {
    throw new Error("InvalidOracleAttestation: liveSpotMicro must be > 0");
  }
  if (
    series.templateKind === NoteTemplateKind.SharkFin &&
    series.barrierKiMicro > 0n
  ) {
    if (options.liveSpotMicro === undefined || options.liveSpotMicro <= 0n) {
      throw new Error(
        "InvalidOracleAttestation: active SharkFin mint requires positive liveSpotMicro"
      );
    }
    if (options.liveSpotMicro >= series.barrierKiMicro) {
      throw new Error(
        `SeriesNotActive: SharkFin knock-out barrier breached (liveSpotMicro=${options.liveSpotMicro.toString()} >= barrierKiMicro=${series.barrierKiMicro.toString()})`
      );
    }
  }

  let effectiveNavPerShareMicro = series.navPerShareMicro;
  if (series.templateKind === NoteTemplateKind.Etn) {
    if (options.liveSpotMicro === undefined || options.liveSpotMicro <= 0n) {
      throw new Error(
        "InvalidOracleAttestation: active ETN mint requires positive liveSpotMicro"
      );
    }
    const initSpot = resolveStructuredInitialSpotMicro(series);
    if (initSpot <= 0n) {
      throw new Error(
        "InvalidOracleAttestation: active ETN series missing positive initial spot price"
      );
    }
    const isSquared =
      series.legCount >= 2 &&
      series.legs[1] !== undefined &&
      series.legs[1].marketId === ETN_DEFAULT_EQUATION_MARKET_ID;
    const mtm = computeEtnMtmNavMicro(
      initSpot,
      options.liveSpotMicro,
      isSquared
    );
    if (mtm <= 0n) {
      throw new Error(
        "InvalidOracleAttestation: active ETN MTM NAV evaluated to 0"
      );
    }
    effectiveNavPerShareMicro = mtm;
  } else if (series.seriesType === SERIES_TYPE_FIXED) {
    const spotForBounds =
      options.liveSpotMicro !== undefined
        ? options.liveSpotMicro
        : resolveStructuredInitialSpotMicro(series) ||
          (series.strikePriceMicro > 0n
            ? series.strikePriceMicro
            : PAR_NAV_MICRO);
    const { fairMintNavMicro } = computeFixedSeriesMtmBoundsMicro(
      series,
      spotForBounds,
      options.nowTsS
    );
    effectiveNavPerShareMicro =
      fairMintNavMicro > series.navPerShareMicro
        ? fairMintNavMicro
        : series.navPerShareMicro;
  }
  if (effectiveNavPerShareMicro <= 0n) {
    throw new Error("InvalidNav: structured note navPerShareMicro is 0");
  }

  const rawSpreadBps =
    options.spreadBpsOverride !== undefined
      ? options.spreadBpsOverride
      : estimateOpAmmSpreadBps(series, options.pool);
  const spreadBps = Math.max(0, Math.min(9_999, Math.floor(rawSpreadBps)));

  const spreadFeeMicro = mulDivCeil(
    usdcAmountMicro,
    BigInt(spreadBps),
    BPS_DENOM
  );
  const netPrincipalMicro = saturatingSubBigInt(usdcAmountMicro, spreadFeeMicro);
  if (netPrincipalMicro === 0n) {
    throw new Error("SlippageExceeded: input amount consumed by OP-AMM spread");
  }

  const sharesOut = mulDivFloor(
    netPrincipalMicro,
    PAR_NAV_MICRO,
    effectiveNavPerShareMicro
  );
  if (sharesOut === 0n) {
    throw new Error("SlippageExceeded: structured note mint rounds to 0 shares");
  }
  assertU64(sharesOut, "structuredNoteSharesOut");

  const mintedPrincipalMicro = assertU64(
    mulDivCeil(sharesOut, effectiveNavPerShareMicro, PAR_NAV_MICRO),
    "structuredNoteMintedPrincipal"
  );
  if (
    options.pool &&
    options.pool.maxPoolTvlCapMicro > 0n &&
    options.pool.activeUnderwrittenPrincipalMicro + mintedPrincipalMicro >
      options.pool.maxPoolTvlCapMicro
  ) {
    throw new Error(
      `BidCapExceeded: OP-AMM pool TVL cap exceeded (projected ${(options.pool.activeUnderwrittenPrincipalMicro + mintedPrincipalMicro).toString()} > cap ${options.pool.maxPoolTvlCapMicro.toString()})`
    );
  }

  return {
    sharesOut,
    spreadFeeMicro,
    spreadBps,
    netPrincipalMicro,
    effectiveNavPerShareMicro,
  };
}

/**
 * Quote `Note SPL -> USDC` (`0x85 RedeemStructuredNote`), mirroring
 * `compute_and_apply_redemption_with_spl_bal` and live active-MTM caps in `notes_handlers.rs`.
 */
export function quoteStructuredNoteRedeem(
  series: StructuredNoteSeriesData,
  sharesToRedeem: bigint,
  options: {
    readonly nowTsS: bigint;
    readonly instantExit?: boolean;
    readonly noticeMatured?: boolean;
    readonly liveSpotMicro?: bigint;
  }
): StructuredNoteRedeemQuoteResult {
  if (series.status === SERIES_STATUS_INIT) {
    throw new Error("SeriesNotActive: structured note series uninitialized");
  }
  if (sharesToRedeem <= 0n || sharesToRedeem > series.totalSharesMinted) {
    throw new Error("InsufficientShares: invalid sharesToRedeem");
  }

  const isActive = series.status === SERIES_STATUS_ACTIVE;
  if (isActive) {
    if (series.templateKind === NoteTemplateKind.Cln) {
      throw new Error("SeriesNotActive: active CLN cannot be redeemed prior to DCR settlement");
    }
    if (series.expiryTsS > 0n && options.nowTsS >= series.expiryTsS) {
      throw new Error("SeriesNotActive: expired series must settle before redemption");
    }
    if (
      series.templateKind === NoteTemplateKind.SolAutocallable &&
      series.nextObsTsS > 0n &&
      options.nowTsS >= series.nextObsTsS
    ) {
      throw new Error("SeriesNotActive: autocallable observation due before redemption");
    }
    const canExitActive = Boolean(options.instantExit) || Boolean(options.noticeMatured);
    if (!canExitActive) {
      throw new Error(
        "InsufficientNoticePeriod: active structured note redemption requires instantExit=true or matured notice"
      );
    }
  }

  let effectiveUnitPayoutMicro: bigint;
  if (!isActive) {
    effectiveUnitPayoutMicro =
      series.settledPayoutPerShareMicro > 0n
        ? series.settledPayoutPerShareMicro
        : series.navPerShareMicro;
  } else if (series.templateKind === NoteTemplateKind.Etn) {
    if (options.liveSpotMicro === undefined || options.liveSpotMicro <= 0n) {
      throw new Error(
        "InvalidOracleAttestation: active ETN redemption requires liveSpotMicro > 0"
      );
    }
    const initSpot = resolveStructuredInitialSpotMicro(series);
    if (initSpot <= 0n) {
      throw new Error(
        "InvalidTemplateConfig: active ETN series missing initial spot reference"
      );
    }
    const isSquared =
      series.legCount >= 2 &&
      series.legs[1] !== undefined &&
      series.legs[1].marketId === ETN_DEFAULT_EQUATION_MARKET_ID;
    effectiveUnitPayoutMicro = computeEtnMtmNavMicro(
      initSpot,
      options.liveSpotMicro,
      isSquared
    );
  } else if (series.seriesType === SERIES_TYPE_FIXED) {
    if (isDownsideExposedFixedTemplate(series.templateKind)) {
      if (options.liveSpotMicro === undefined || options.liveSpotMicro <= 0n) {
        throw new Error(
          `InvalidOracleAttestation: active downside-exposed fixed note (templateKind=${series.templateKind}) redemption requires liveSpotMicro > 0`
        );
      }
      const { conservativeExitNavMicro } = computeFixedSeriesMtmBoundsMicro(
        series,
        options.liveSpotMicro,
        options.nowTsS
      );
      effectiveUnitPayoutMicro =
        series.navPerShareMicro < conservativeExitNavMicro
          ? series.navPerShareMicro
          : conservativeExitNavMicro;
    } else if (options.liveSpotMicro !== undefined) {
      if (options.liveSpotMicro <= 0n) {
        throw new Error(
          "InvalidOracleAttestation: liveSpotMicro must be > 0 for active redemption"
        );
      }
      const { conservativeExitNavMicro } = computeFixedSeriesMtmBoundsMicro(
        series,
        options.liveSpotMicro,
        options.nowTsS
      );
      effectiveUnitPayoutMicro =
        series.navPerShareMicro < conservativeExitNavMicro
          ? series.navPerShareMicro
          : conservativeExitNavMicro;
    } else {
      effectiveUnitPayoutMicro =
        series.navPerShareMicro < PAR_NAV_MICRO
          ? series.navPerShareMicro
          : PAR_NAV_MICRO;
    }
  } else {
    effectiveUnitPayoutMicro = series.navPerShareMicro;
  }

  const grossPayoutMicro = mulDivFloor(
    sharesToRedeem,
    effectiveUnitPayoutMicro,
    PAR_NAV_MICRO
  );
  assertU64(grossPayoutMicro, "structuredRedeemGrossPayout");

  let discountRecapturedMicro = 0n;
  if (
    isActive &&
    options.nowTsS < series.cliffVestEndTsS &&
    series.unvestedDiscountPoolMicro > 0n &&
    series.totalSharesMinted > 0n
  ) {
    const proRata = mulDivCeil(
      series.unvestedDiscountPoolMicro,
      sharesToRedeem,
      series.totalSharesMinted
    );
    discountRecapturedMicro =
      proRata < series.unvestedDiscountPoolMicro
        ? proRata
        : series.unvestedDiscountPoolMicro;
  }

  let exitFeeMicro = 0n;
  if (
    isActive &&
    (series.seriesType === SERIES_TYPE_FIXED || !options.noticeMatured)
  ) {
    exitFeeMicro = mulDivCeil(
      grossPayoutMicro,
      BigInt(series.earlyExitFeeBps),
      BPS_DENOM
    );
  }

  const netPayoutMicro = saturatingSubBigInt(
    grossPayoutMicro,
    discountRecapturedMicro + exitFeeMicro
  );

  return {
    grossPayoutMicro,
    discountRecapturedMicro,
    exitFeeMicro,
    netPayoutMicro,
    effectiveUnitPayoutMicro,
  };
}

/**
 * Exact progressive profit-only anti-windfall skim (`0%` on loss, `20%` on `(1.0x..1.5x]`,
 * `65%` on `> 1.5x`), bit-for-bit identical to `compute_profit_only_skim_micro_checked`
 * in `crates/meridian-structured-core/src/genesis.rs`.
 */
export function computeGenesisProfitOnlySkimMicro(
  grossProceedsMicro: bigint,
  costBasisMicro: bigint,
  skimTier1Bps: number,
  skimTier2Bps: number
): bigint {
  if (
    skimTier1Bps < 0 ||
    skimTier1Bps > 10_000 ||
    skimTier2Bps < 0 ||
    skimTier2Bps > 10_000
  ) {
    throw new RangeError("Invalid Genesis skim bps (must be in 0..=10_000)");
  }
  if (grossProceedsMicro <= costBasisMicro || costBasisMicro <= 0n) {
    return 0n;
  }
  const tier1Cap = mulDivFloor(costBasisMicro, 15_000n, BPS_DENOM);
  const cappedGross =
    grossProceedsMicro < tier1Cap ? grossProceedsMicro : tier1Cap;
  const tier1Profit = saturatingSubBigInt(cappedGross, costBasisMicro);
  const tier2Profit = saturatingSubBigInt(grossProceedsMicro, tier1Cap);

  const skim1 = mulDivCeil(tier1Profit, BigInt(skimTier1Bps), BPS_DENOM);
  const skim2 = mulDivCeil(tier2Profit, BigInt(skimTier2Bps), BPS_DENOM);
  const totalProfit = grossProceedsMicro - costBasisMicro;
  const rawTotal = skim1 + skim2;
  const bounded = rawTotal < totalProfit ? rawTotal : totalProfit;
  return assertU64(bounded, "genesisProfitOnlySkim");
}

/**
 * Exact constant-product POL AMM early-sell quote (`0x8E EarlySellGenesisAllocation`),
 * bit-for-bit identical to `execute_pol_early_sell_with_min_out` in
 * `crates/meridian-structured-core/src/genesis.rs`.
 */
export function quoteGenesisPolEarlySell(
  auction: FairGenesisAuctionData,
  lotsToSell: bigint,
  entryPriceMicro: bigint,
  slippageBps = 50
): GenesisPolEarlySellQuoteResult {
  if (lotsToSell <= 0n) {
    throw new Error("InsufficientShares: lotsToSell must be > 0");
  }
  if (auction.polUsdcMicro <= 0n || auction.polTokenLots <= 0n) {
    throw new Error("InsufficientPolLiquidity: Fair-Genesis POL reserves are empty");
  }
  if (slippageBps < 0 || slippageBps > 10_000) {
    throw new RangeError(`Invalid slippageBps: ${slippageBps}`);
  }

  const oldU = auction.polUsdcMicro;
  const oldT = auction.polTokenLots;
  const newT = assertU64(oldT + lotsToSell, "genesisPolNewTokenLots");
  // Round newU UP so k = u * t never decreases!
  const newU = assertU64(mulDivCeil(oldU, oldT, newT), "genesisPolNewUsdc");
  const rawUsdcOutMicro = assertU64(
    saturatingSubBigInt(oldU, newU),
    "genesisPolRawUsdcOut"
  );
  const feeUsdcMicro = assertU64(
    mulDivCeil(rawUsdcOutMicro, BigInt(auction.p2FeeBps), BPS_DENOM),
    "genesisPolFeeUsdc"
  );
  const grossUsdcMicro = saturatingSubBigInt(rawUsdcOutMicro, feeUsdcMicro);

  const costBasisMicro = assertU64(
    lotsToSell * entryPriceMicro,
    "genesisCostBasisMicro"
  );
  const profitSkimMicro = computeGenesisProfitOnlySkimMicro(
    grossUsdcMicro,
    costBasisMicro,
    auction.skimTier1Bps,
    auction.skimTier2Bps
  );
  const netPayoutMicro = saturatingSubBigInt(grossUsdcMicro, profitSkimMicro);
  if (netPayoutMicro === 0n) {
    throw new Error("InsufficientPolLiquidity: POL early-sell net payout is 0");
  }

  const minUsdcOutMicro = mulDivFloor(
    netPayoutMicro,
    BPS_DENOM - BigInt(slippageBps),
    BPS_DENOM
  );

  // Price impact vs pre-trade marginal spot `oldU / oldT`:
  // idealOut = floor(lotsToSell * oldU / oldT); impact = floor((idealOut - rawOut) * 10_000 / idealOut)
  const idealOut = mulDivFloor(lotsToSell, oldU, oldT);
  const priceImpactBps =
    idealOut > rawUsdcOutMicro && idealOut > 0n
      ? Number(
          mulDivFloor(idealOut - rawUsdcOutMicro, BPS_DENOM, idealOut)
        )
      : 0;

  return {
    rawUsdcOutMicro,
    feeUsdcMicro,
    grossUsdcMicro,
    costBasisMicro,
    profitSkimMicro,
    netPayoutMicro,
    minUsdcOutMicro,
    priceImpactBps: Math.min(10_000, priceImpactBps),
  };
}

// ============================================================================
// CANONICAL JUPITER AMM ROUTING ADAPTER CLASS (`MeridianJupiterAmm`)
// ============================================================================

export interface MeridianJupiterAmmConfig {
  readonly cluster?: MeridianCluster;
  readonly clearingProgramId?: PublicKey;
  readonly structuredProgramId?: PublicKey;
  readonly usdcMint?: PublicKey;
  readonly insuranceVault?: PublicKey;
  readonly defaultOpAmmPoolId?: number;
  /** Optional per-tranche deposit TVL cap (`trancheKind -> depositTvlCapMicro`). */
  readonly trancheTvlCapsMicro?: ReadonlyMap<number, bigint>;
  readonly label?: string;
}

export interface JupiterAmmAdapter {
  readonly label: string;
  readonly programId: PublicKey;
  getReserveMintPubkeys(): PublicKey[];
  update(
    accountMap: ReadonlyMap<string, Uint8Array>,
    context?: JupiterUpdateContext
  ): void;
  quote(params: JupiterQuoteParams): JupiterQuoteResult;
  createSwapInstructions(params: JupiterSwapParams): TransactionInstruction[];
}

export class MeridianJupiterAmm implements JupiterAmmAdapter {
  public readonly label: string;
  public readonly programId: PublicKey;
  public readonly structuredProgramId: PublicKey;
  public readonly usdcMint: PublicKey;
  public readonly insuranceVault?: PublicKey;
  public readonly defaultOpAmmPoolId: number;

  private readonly trancheVaultsByMint = new Map<string, TrancheVaultStateData>();
  private readonly trancheTvlCapsMicro = new Map<number, bigint>();
  private readonly noteSeriesByMint = new Map<string, StructuredNoteSeriesData>();
  private readonly opAmmPoolsById = new Map<number, OpAmmPoolStateData>();
  private readonly seriesPoolBindingsBySeriesId = new Map<
    bigint,
    SeriesPoolBindingData
  >();
  private readonly genesisAuctionsByMint = new Map<string, FairGenesisAuctionData>();
  private lastNowTsS: bigint;
  private lastLiveSpotMicro?: bigint;

  public constructor(config: MeridianJupiterAmmConfig = {}) {
    const preset = getMeridianProgramConfig(config.cluster ?? "mainnet-beta");
    this.label = config.label ?? "MERIDIAN v2 AMM";
    this.programId = config.clearingProgramId ?? preset.clearingProgramId;
    this.structuredProgramId =
      config.structuredProgramId ?? preset.structuredProgramId;
    this.usdcMint = config.usdcMint ?? preset.usdcMint;
    this.insuranceVault = config.insuranceVault ?? preset.insuranceVault;
    this.defaultOpAmmPoolId = config.defaultOpAmmPoolId ?? 0;
    this.lastNowTsS = BigInt(Math.floor(Date.now() / 1_000));

    if (config.trancheTvlCapsMicro) {
      for (const [kind, cap] of config.trancheTvlCapsMicro.entries()) {
        this.trancheTvlCapsMicro.set(kind, cap);
      }
    }
  }

  /** Set or update an optional TVL deposit cap for a specific tranche kind. */
  public setTrancheTvlCapMicro(trancheKind: number, capMicro: bigint): void {
    this.trancheTvlCapsMicro.set(trancheKind, capMicro);
  }

  /** Register a pre-decoded `TrancheVaultStateData` snapshot. */
  public registerTrancheVault(
    vault: TrancheVaultStateData,
    depositTvlCapMicro?: bigint
  ): void {
    this.trancheVaultsByMint.set(vault.receiptMint, vault);
    if (depositTvlCapMicro !== undefined) {
      this.trancheTvlCapsMicro.set(vault.trancheKind, depositTvlCapMicro);
    }
  }

  /** Register a pre-decoded `StructuredNoteSeriesData` snapshot. */
  public registerStructuredSeries(series: StructuredNoteSeriesData): void {
    this.noteSeriesByMint.set(series.receiptMint, series);
  }

  /** Register a pre-decoded `OpAmmPoolStateData` snapshot. */
  public registerOpAmmPool(pool: OpAmmPoolStateData): void {
    this.opAmmPoolsById.set(pool.poolId, pool);
  }

  /** Register a pre-decoded `SeriesPoolBindingData` snapshot. */
  public registerSeriesPoolBinding(binding: SeriesPoolBindingData): void {
    this.seriesPoolBindingsBySeriesId.set(binding.seriesId, binding);
  }

  /** Register a pre-decoded `FairGenesisAuctionData` snapshot. */
  public registerFairGenesisAuction(auction: FairGenesisAuctionData): void {
    this.genesisAuctionsByMint.set(auction.targetMintOrMarket, auction);
  }

  private resolveEffectiveSeriesPoolBinding(
    series: StructuredNoteSeriesData,
    override?: SeriesPoolBindingData
  ): SeriesPoolBindingData | undefined {
    return override ?? this.seriesPoolBindingsBySeriesId.get(series.seriesId);
  }

  /**
   * Resolve the OP-AMM pool for minting a series:
   * 1. If the series is actively bound (`seriesPoolBinding.isBound` with
   *    `series.totalSharesMinted > 0n || seriesPoolBinding.activePrincipalMicro > 0n`),
   *    pin minting strictly to `seriesPoolBinding.boundPoolId` instead of switching pools.
   * 2. Explicit `requestedPoolId` if provided.
   * 3. Among unpaused funded pools matching `series.riskGroupId`, evaluate each candidate
   *    pool's TVL cap headroom using that pool's own spread (`pool.etaMinBps`) via
   *    `quoteStructuredNoteMint`, skipping pools lacking headroom when another matching
   *    pool has sufficient headroom (preferring `defaultOpAmmPoolId`, then lowest `poolId`).
   * 4. If no matching pool has headroom, return the matching pool so `quoteStructuredNoteMint`
   *    surfaces the exact `BidCapExceeded` error.
   */
  private resolveOpAmmPoolForMint(
    series: StructuredNoteSeriesData,
    options: {
      readonly requestedPoolId?: number;
      readonly usdcAmountMicro: bigint;
      readonly nowTsS: bigint;
      readonly liveSpotMicro?: bigint;
      readonly spreadBpsOverride?: number;
      readonly seriesPoolBinding?: SeriesPoolBindingData;
    }
  ): OpAmmPoolStateData | undefined {
    const effectiveBinding = this.resolveEffectiveSeriesPoolBinding(
      series,
      options.seriesPoolBinding
    );
    if (
      series.seriesPoolBound &&
      series.totalSharesMinted > 0n &&
      !effectiveBinding?.isBound
    ) {
      throw new Error(
        "MissingAccount: active pool-bound series requires SeriesPoolBinding"
      );
    }
    const isActiveBindingPinned =
      effectiveBinding !== undefined &&
      effectiveBinding.isBound &&
      (series.totalSharesMinted > 0n ||
        effectiveBinding.activePrincipalMicro > 0n);

    if (isActiveBindingPinned) {
      if (
        options.requestedPoolId !== undefined &&
        options.requestedPoolId !== effectiveBinding.boundPoolId
      ) {
        throw new Error(
          `InvalidTemplateConfig: series ${series.seriesId.toString()} is bound to OP-AMM pool ${effectiveBinding.boundPoolId}, cannot switch to pool ${options.requestedPoolId}`
        );
      }
      return this.opAmmPoolsById.get(effectiveBinding.boundPoolId);
    }

    if (options.requestedPoolId !== undefined) {
      return this.opAmmPoolsById.get(options.requestedPoolId);
    }

    const requiresUncappedPool =
      series.totalSharesMinted > 0n && !series.seriesPoolCapTracked;

    const isBaseMatchingPool = (
      pool: OpAmmPoolStateData | undefined
    ): pool is OpAmmPoolStateData =>
      pool !== undefined &&
      !pool.isPaused &&
      pool.riskGroupId === series.riskGroupId &&
      pool.eMlpMicro > 0n;

    const isEligible = (
      pool: OpAmmPoolStateData | undefined
    ): pool is OpAmmPoolStateData =>
      isBaseMatchingPool(pool) &&
      (!requiresUncappedPool || pool.maxPoolTvlCapMicro === 0n);

    const hasHeadroom = (pool: OpAmmPoolStateData): boolean => {
      if (pool.maxPoolTvlCapMicro <= 0n) {
        return true;
      }
      try {
        quoteStructuredNoteMint(series, options.usdcAmountMicro, {
          pool,
          nowTsS: options.nowTsS,
          liveSpotMicro: options.liveSpotMicro,
          spreadBpsOverride: options.spreadBpsOverride,
        });
        return true;
      } catch (err: unknown) {
        if (err instanceof Error && err.message.startsWith("BidCapExceeded:")) {
          return false;
        }
        throw err;
      }
    };

    let sawCappedMatchingPool = false;
    const defaultPool = this.opAmmPoolsById.get(this.defaultOpAmmPoolId);
    if (
      requiresUncappedPool &&
      isBaseMatchingPool(defaultPool) &&
      defaultPool.maxPoolTvlCapMicro > 0n
    ) {
      sawCappedMatchingPool = true;
    }
    if (isEligible(defaultPool) && hasHeadroom(defaultPool)) {
      return defaultPool;
    }
    let matchedWithHeadroom: OpAmmPoolStateData | undefined;
    let fallbackMatched: OpAmmPoolStateData | undefined = isEligible(defaultPool)
      ? defaultPool
      : undefined;

    for (const pool of this.opAmmPoolsById.values()) {
      if (
        requiresUncappedPool &&
        isBaseMatchingPool(pool) &&
        pool.maxPoolTvlCapMicro > 0n
      ) {
        sawCappedMatchingPool = true;
      }
      if (!isEligible(pool)) continue;
      if (defaultPool !== undefined && pool.poolId === defaultPool.poolId) {
        continue;
      }
      if (hasHeadroom(pool)) {
        if (
          matchedWithHeadroom === undefined ||
          pool.poolId < matchedWithHeadroom.poolId
        ) {
          matchedWithHeadroom = pool;
        }
      } else if (
        fallbackMatched === undefined ||
        (!isEligible(defaultPool) && pool.poolId < fallbackMatched.poolId)
      ) {
        fallbackMatched = pool;
      }
    }
    const selected = matchedWithHeadroom ?? fallbackMatched;
    if (selected === undefined && requiresUncappedPool && sawCappedMatchingPool) {
      throw new Error(
        "InvalidTemplateConfig: cannot retroactively mint onto capped OP-AMM pool while uncapped series shares are active"
      );
    }
    return selected;
  }

  /**
   * Resolve the OP-AMM pool PDA for `0x85` redemption so `active_underwritten_principal_micro`
   * cap headroom is released cleanly (honors bound pools even when paused):
   * 1. `seriesPoolBinding.boundPoolId` when `isBound` is true.
   * 2. `noteReceipt.boundPoolId` when `(boundPoolFlags & RECEIPT_POOL_FLAG_BOUND) !== 0`.
   * 3. Explicit `opAmmPoolId` if provided.
   * 4. Matching `riskGroupId` pool (`defaultOpAmmPoolId`, then lowest `poolId`).
   */
  private resolveOpAmmPoolPdaForRedeem(
    series: StructuredNoteSeriesData,
    options: {
      readonly opAmmPoolId?: number;
      readonly noteReceipt?: NoteReceiptAccountData;
      readonly seriesPoolBinding?: SeriesPoolBindingData;
    } = {}
  ): PublicKey | undefined {
    const effectiveBinding = this.resolveEffectiveSeriesPoolBinding(
      series,
      options.seriesPoolBinding
    );
    if (effectiveBinding?.isBound) {
      return deriveOpAmmPoolPda(
        effectiveBinding.boundPoolId,
        this.structuredProgramId
      ).address;
    }
    if (
      options.noteReceipt !== undefined &&
      (options.noteReceipt.boundPoolFlags & RECEIPT_POOL_FLAG_BOUND) !== 0
    ) {
      return deriveOpAmmPoolPda(
        options.noteReceipt.boundPoolId,
        this.structuredProgramId
      ).address;
    }
    if (options.opAmmPoolId !== undefined) {
      const registered = this.opAmmPoolsById.get(options.opAmmPoolId);
      if (registered && registered.riskGroupId !== series.riskGroupId) {
        throw new Error(
          `InvalidTemplateConfig: OP-AMM pool ${options.opAmmPoolId} riskGroupId=${registered.riskGroupId} !== series riskGroupId=${series.riskGroupId}`
        );
      }
      return deriveOpAmmPoolPda(
        options.opAmmPoolId,
        this.structuredProgramId
      ).address;
    }
    const defaultPool = this.opAmmPoolsById.get(this.defaultOpAmmPoolId);
    if (defaultPool && defaultPool.riskGroupId === series.riskGroupId) {
      return deriveOpAmmPoolPda(
        defaultPool.poolId,
        this.structuredProgramId
      ).address;
    }
    let matched: OpAmmPoolStateData | undefined;
    for (const pool of this.opAmmPoolsById.values()) {
      if (pool.riskGroupId === series.riskGroupId) {
        if (matched === undefined || pool.poolId < matched.poolId) {
          matched = pool;
        }
      }
    }
    if (matched) {
      return deriveOpAmmPoolPda(matched.poolId, this.structuredProgramId).address;
    }
    return undefined;
  }

  /**
   * Return all active Classic SPL mints tradable through this AMM adapter
   * (USDC + registered Tranche receipts + Structured Note receipts + Fair-Genesis tokens).
   */
  public getReserveMintPubkeys(): PublicKey[] {
    const seen = new Set<string>();
    const out: PublicKey[] = [];
    const addMint = (mintStr: string): void => {
      if (!seen.has(mintStr)) {
        seen.add(mintStr);
        out.push(new PublicKey(mintStr));
      }
    };
    addMint(this.usdcMint.toBase58());
    for (const mint of this.trancheVaultsByMint.keys()) addMint(mint);
    for (const mint of this.noteSeriesByMint.keys()) addMint(mint);
    for (const mint of this.genesisAuctionsByMint.keys()) addMint(mint);
    return out;
  }

  /**
   * Refresh internal state caches from raw Solana account buffers keyed by base58 address.
   * Automatically dispatches `TrancheVaultState`, `StructuredNoteSeries`, `OpAmmPoolState`,
   * and `FairGenesisAuction` via their 8-byte little-endian discriminators.
   */
  public update(
    accountMap: ReadonlyMap<string, Uint8Array>,
    context?: JupiterUpdateContext
  ): void {
    if (context?.nowTsS !== undefined) {
      this.lastNowTsS = context.nowTsS;
    }
    if (context?.liveSpotMicro !== undefined) {
      this.lastLiveSpotMicro = context.liveSpotMicro;
    }
    for (const data of accountMap.values()) {
      if (data.byteLength < 8) continue;
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const disc = view.getBigUint64(0, true);
      if (disc === DISC_TRANCHE_VAULT) {
        const vault = decodeTrancheVaultState(data);
        this.trancheVaultsByMint.set(vault.receiptMint, vault);
      } else if (disc === DISC_STRUCTURED_NOTE_SERIES) {
        const series = decodeStructuredNoteSeries(data);
        this.noteSeriesByMint.set(series.receiptMint, series);
      } else if (disc === DISC_OP_AMM_POOL_STATE) {
        const pool = decodeOpAmmPoolState(data);
        this.opAmmPoolsById.set(pool.poolId, pool);
      } else if (disc === DISC_SERIES_POOL_BINDING) {
        const binding = decodeSeriesPoolBinding(data);
        this.seriesPoolBindingsBySeriesId.set(binding.seriesId, binding);
      } else if (disc === DISC_FAIR_GENESIS_AUCTION) {
        const auction = decodeFairGenesisAuction(data);
        this.genesisAuctionsByMint.set(auction.targetMintOrMarket, auction);
      }
    }
  }

  /**
   * Produce a deterministic Jupiter route quote across Tranche Vaults, Structured Notes,
   * or Fair-Genesis POL pools.
   */
  public quote(params: JupiterQuoteParams): JupiterQuoteResult {
    const srcStr = params.sourceMint.toBase58();
    const dstStr = params.destinationMint.toBase58();
    const usdcStr = this.usdcMint.toBase58();
    const slippageBps = params.slippageBps ?? 50;
    const nowTsS = params.nowTsS ?? this.lastNowTsS;
    const liveSpotMicro = params.liveSpotMicro ?? this.lastLiveSpotMicro;

    if (slippageBps < 0 || slippageBps > 10_000) {
      throw new RangeError(`Invalid slippageBps: ${slippageBps}`);
    }

    // 1. MTUVE Tranche Vault deposit (`USDC -> Tranche Receipt SPL`)
    if (srcStr === usdcStr && this.trancheVaultsByMint.has(dstStr)) {
      const vault = this.trancheVaultsByMint.get(dstStr)!;
      const overrideCap = this.trancheTvlCapsMicro.get(vault.trancheKind) ?? 0n;
      const tvlCap = resolveEffectiveDepositTvlCapMicro(
        vault.depositTvlCapMicro,
        overrideCap
      );
      const q = quoteTrancheDeposit(vault, params.amount, tvlCap);
      const minOutAmount = mulDivFloor(
        q.sharesOut,
        BPS_DENOM - BigInt(slippageBps),
        BPS_DENOM
      );
      return {
        surface: "TRANCHE_DEPOSIT",
        sourceMint: params.sourceMint,
        destinationMint: params.destinationMint,
        inAmount: params.amount,
        outAmount: q.sharesOut,
        minOutAmount,
        feeAmount: 0n,
        feeMint: this.usdcMint,
        feeBps: 0,
        priceImpactBps: 0,
        profitSkimMicro: 0n,
        discountRecapturedMicro: 0n,
      };
    }

    // 2A. Structured Note Mint (`USDC -> Note Receipt SPL`)
    if (srcStr === usdcStr && this.noteSeriesByMint.has(dstStr)) {
      const series = this.noteSeriesByMint.get(dstStr)!;
      const pool = this.resolveOpAmmPoolForMint(series, {
        requestedPoolId: params.opAmmPoolId,
        usdcAmountMicro: params.amount,
        nowTsS,
        liveSpotMicro,
        spreadBpsOverride: params.opAmmSpreadBpsOverride,
        seriesPoolBinding: params.seriesPoolBinding,
      });
      if (
        !pool &&
        params.opAmmPoolId === undefined &&
        this.opAmmPoolsById.size > 0
      ) {
        throw new Error(
          `MissingOpAmmPool: no active OP-AMM pool matches series riskGroupId=${series.riskGroupId}`
        );
      }
      const q = quoteStructuredNoteMint(series, params.amount, {
        pool,
        nowTsS,
        liveSpotMicro,
        spreadBpsOverride: params.opAmmSpreadBpsOverride,
      });
      const minOutAmount = mulDivFloor(
        q.sharesOut,
        BPS_DENOM - BigInt(slippageBps),
        BPS_DENOM
      );
      return {
        surface: "STRUCTURED_NOTE_MINT",
        sourceMint: params.sourceMint,
        destinationMint: params.destinationMint,
        inAmount: params.amount,
        outAmount: q.sharesOut,
        minOutAmount,
        feeAmount: q.spreadFeeMicro,
        feeMint: this.usdcMint,
        feeBps: q.spreadBps,
        priceImpactBps: q.spreadBps,
        profitSkimMicro: 0n,
        discountRecapturedMicro: 0n,
      };
    }

    // 2B. Structured Note Redeem (`Note Receipt SPL -> USDC`)
    if (dstStr === usdcStr && this.noteSeriesByMint.has(srcStr)) {
      const series = this.noteSeriesByMint.get(srcStr)!;
      const noticeMatured =
        params.noteReceipt !== undefined &&
        !params.instantExit &&
        params.noteReceipt.noticeShares >= params.amount &&
        nowTsS >= params.noteReceipt.noticeUnlockTsS;
      const q = quoteStructuredNoteRedeem(series, params.amount, {
        nowTsS,
        instantExit: params.instantExit,
        noticeMatured,
        liveSpotMicro,
      });
      const totalFees = q.exitFeeMicro + q.discountRecapturedMicro;
      const feeBps =
        q.grossPayoutMicro > 0n
          ? Number(mulDivFloor(totalFees, BPS_DENOM, q.grossPayoutMicro))
          : 0;
      const minOutAmount = mulDivFloor(
        q.netPayoutMicro,
        BPS_DENOM - BigInt(slippageBps),
        BPS_DENOM
      );
      return {
        surface: "STRUCTURED_NOTE_REDEEM",
        sourceMint: params.sourceMint,
        destinationMint: params.destinationMint,
        inAmount: params.amount,
        outAmount: q.netPayoutMicro,
        minOutAmount,
        feeAmount: totalFees,
        feeMint: this.usdcMint,
        feeBps: Math.min(10_000, feeBps),
        priceImpactBps: Math.min(10_000, feeBps),
        profitSkimMicro: 0n,
        discountRecapturedMicro: q.discountRecapturedMicro,
      };
    }

    // 3. Fair-Genesis POL Early Sell (`Genesis Token Lots -> USDC`)
    if (dstStr === usdcStr && this.genesisAuctionsByMint.has(srcStr)) {
      const auction = this.genesisAuctionsByMint.get(srcStr)!;
      const entryPriceMicro =
        params.genesisEntryPriceMicro ??
        (auction.lastClearingPriceMicro > 0n
          ? auction.lastClearingPriceMicro
          : auction.anchorFloorPriceMicro);
      const q = quoteGenesisPolEarlySell(
        auction,
        params.amount,
        entryPriceMicro,
        slippageBps
      );
      const totalFeeAndSkim = q.feeUsdcMicro + q.profitSkimMicro;
      const feeBps =
        q.rawUsdcOutMicro > 0n
          ? Number(
              mulDivFloor(totalFeeAndSkim, BPS_DENOM, q.rawUsdcOutMicro)
            )
          : auction.p2FeeBps;
      return {
        surface: "GENESIS_POL_EARLY_SELL",
        sourceMint: params.sourceMint,
        destinationMint: params.destinationMint,
        inAmount: params.amount,
        outAmount: q.netPayoutMicro,
        minOutAmount: q.minUsdcOutMicro,
        feeAmount: q.feeUsdcMicro,
        feeMint: this.usdcMint,
        feeBps: Math.min(10_000, feeBps),
        priceImpactBps: q.priceImpactBps,
        profitSkimMicro: q.profitSkimMicro,
        discountRecapturedMicro: 0n,
      };
    }

    throw new Error(
      `UnsupportedRoute: no MERIDIAN liquidity surface matches ${srcStr} -> ${dstStr}`
    );
  }

  /**
   * Build canonical MERIDIAN Pinocchio `TransactionInstruction[]` for Jupiter swap execution
   * (`0x35:0`, `0x82`, `0x85`, or `0x8E`), validating fail-closed invariants via `quote()`.
   */
  public createSwapInstructions(
    params: JupiterSwapParams
  ): TransactionInstruction[] {
    const q = this.quote(params);
    const minOut = params.minOutAmountOverride ?? q.minOutAmount;
    const user = params.userTransferAuthority;
    const globalConfig = deriveGlobalConfigPda(this.programId).address;

    switch (q.surface) {
      case "TRANCHE_DEPOSIT": {
        const vault = this.trancheVaultsByMint.get(
          params.destinationMint.toBase58()
        )!;
        const vaultPda = deriveTrancheVaultPda(vault.trancheKind, this.programId);
        const trancheUsdcVault = deriveTrancheUsdcVaultPda(
          vault.trancheKind,
          this.programId
        ).address;
        const receiptMint = deriveTrancheReceiptMintPda(
          vault.trancheKind,
          this.programId,
          vault.shareEpoch
        ).address;
        const userUsdcAta =
          params.sourceTokenAccount ??
          deriveAssociatedTokenAddress(user, this.usdcMint).address;
        const userReceiptAta =
          params.destinationTokenAccount ??
          deriveAssociatedTokenAddress(user, receiptMint).address;

        const ix = buildManageTrancheVaultInstruction(
          {
            globalConfig,
            caller: user,
            trancheVault: vaultPda.address,
            subAccounts: [
              userUsdcAta,
              trancheUsdcVault,
              receiptMint,
              userReceiptAta,
            ],
            readonlyAccounts: [SPL_TOKEN_PROGRAM_ID],
          },
          {
            subOp: TRANCHE_SUBOP_DEPOSIT,
            trancheKind: vault.trancheKind,
            bump: vaultPda.bump,
            amountOrShares: params.amount,
            minSharesOrAssetsOut: minOut,
          },
          this.programId
        );
        return [ix];
      }

      case "STRUCTURED_NOTE_MINT": {
        const series = this.noteSeriesByMint.get(
          params.destinationMint.toBase58()
        )!;
        if (
          params.lazerEd25519Ix === undefined ||
          params.lazerEd25519Ix === NO_ED25519_IX ||
          !Number.isInteger(params.lazerEd25519Ix) ||
          params.lazerEd25519Ix < 0 ||
          params.lazerEd25519Ix > NO_ED25519_IX
        ) {
          throw new Error(
            "MissingParameter: valid lazerEd25519Ix (< 0xFF) is required to build 0x82 MintStructuredNote"
          );
        }
        if (minOut > 0n && q.outAmount < minOut) {
          throw new Error(
            `SlippageExceeded: quoted shares ${q.outAmount.toString()} < minOut ${minOut.toString()}`
          );
        }
        const insuranceVault = params.insuranceVault ?? this.insuranceVault;
        if (!insuranceVault) {
          throw new Error(
            "MissingAccount: insuranceVault is required to build 0x82 MintStructuredNote"
          );
        }
        const seriesPda = deriveStructuredSeriesPda(
          series.seriesId,
          this.structuredProgramId
        ).address;
        const seriesAuthPda = deriveSeriesAuthPda(
          series.seriesId,
          this.structuredProgramId
        ).address;
        const receiptMint = deriveSeriesReceiptMintPda(
          series.seriesId,
          this.structuredProgramId
        ).address;
        const seriesUsdcVault = deriveSeriesUsdcVaultPda(
          series.seriesId,
          this.structuredProgramId
        ).address;
        const seriesMarginPda = deriveSeriesMarginPda(
          series.seriesId,
          this.structuredProgramId,
          this.programId
        ).address;
        const noteReceipt = deriveNoteReceiptPda(
          seriesPda,
          user,
          this.structuredProgramId
        );
        const nowTsS = params.nowTsS ?? this.lastNowTsS;
        const liveSpotMicro = params.liveSpotMicro ?? this.lastLiveSpotMicro;
        const effectiveBinding = this.resolveEffectiveSeriesPoolBinding(
          series,
          params.seriesPoolBinding
        );
        const matchedPool = this.resolveOpAmmPoolForMint(series, {
          requestedPoolId: params.opAmmPoolId,
          usdcAmountMicro: params.amount,
          nowTsS,
          liveSpotMicro,
          spreadBpsOverride: params.opAmmSpreadBpsOverride,
          seriesPoolBinding: effectiveBinding,
        });
        const isActiveBindingPinned =
          effectiveBinding !== undefined &&
          effectiveBinding.isBound &&
          (series.totalSharesMinted > 0n ||
            effectiveBinding.activePrincipalMicro > 0n);
        const resolvedPoolId =
          params.opAmmPoolId ??
          (isActiveBindingPinned ? effectiveBinding.boundPoolId : undefined) ??
          matchedPool?.poolId ??
          this.defaultOpAmmPoolId;
        const opAmmPool = deriveOpAmmPoolPda(
          resolvedPoolId,
          this.structuredProgramId
        ).address;
        const needsSeriesPoolBinding = Boolean(
          (matchedPool && matchedPool.maxPoolTvlCapMicro > 0n) ||
            series.seriesPoolBound ||
            series.seriesPoolCapTracked ||
            effectiveBinding?.isBound ||
            effectiveBinding?.isCapTracked
        );
        const seriesPoolBinding = needsSeriesPoolBinding
          ? deriveSeriesPoolBindingPda(seriesPda, this.structuredProgramId)
              .address
          : undefined;
        const userUsdcAta =
          params.sourceTokenAccount ??
          deriveAssociatedTokenAddress(user, this.usdcMint).address;
        const userReceiptAta =
          params.destinationTokenAccount ??
          deriveAssociatedTokenAddress(user, receiptMint).address;

        const ix = buildMintStructuredNoteInstruction(
          {
            user,
            userUsdcAta,
            userReceiptAta,
            noteReceiptPda: noteReceipt.address,
            seriesPda,
            seriesAuthPda,
            receiptMint,
            seriesUsdcVault,
            opAmmPool,
            seriesMarginPda,
            globalConfig,
            insuranceVault,
            lazerStorage: params.lazerStorage ?? PYTH_LAZER_STORAGE_ID,
            sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
            clearingProgram: this.programId,
            seriesPoolBinding,
          },
          {
            sharesToMint: q.outAmount,
            maxTotalDebitMicro: params.amount,
            lazerEd25519Ix: params.lazerEd25519Ix,
            rfqEd25519Ix: NO_ED25519_IX,
            useRfq: false,
            receiptBump: noteReceipt.bump,
          },
          this.structuredProgramId
        );
        return [ix];
      }

      case "STRUCTURED_NOTE_REDEEM": {
        const series = this.noteSeriesByMint.get(params.sourceMint.toBase58())!;
        const requiresActiveLazer =
          series.status === SERIES_STATUS_ACTIVE &&
          (series.templateKind === NoteTemplateKind.Etn ||
            isDownsideExposedFixedTemplate(series.templateKind));
        if (
          requiresActiveLazer &&
          (params.lazerEd25519Ix === undefined ||
            params.lazerEd25519Ix === NO_ED25519_IX ||
            !Number.isInteger(params.lazerEd25519Ix) ||
            params.lazerEd25519Ix < 0 ||
            params.lazerEd25519Ix >= NO_ED25519_IX)
        ) {
          throw new Error(
            `MissingParameter: valid lazerEd25519Ix (< 0xFF) is required for active 0x85 RedeemStructuredNote on templateKind=${series.templateKind}`
          );
        }
        if (
          params.lazerEd25519Ix !== undefined &&
          (!Number.isInteger(params.lazerEd25519Ix) ||
            params.lazerEd25519Ix < 0 ||
            params.lazerEd25519Ix > NO_ED25519_IX)
        ) {
          throw new RangeError(
            `Invalid lazerEd25519Ix (must be integer in 0..=255): ${params.lazerEd25519Ix}`
          );
        }
        if (
          params.minOutAmountOverride !== undefined &&
          params.minOutAmountOverride > 0n &&
          q.outAmount < params.minOutAmountOverride
        ) {
          throw new Error(
            `SlippageExceeded: quoted net payout ${q.outAmount.toString()} < minOutAmountOverride ${params.minOutAmountOverride.toString()}`
          );
        }
        const insuranceVault = params.insuranceVault ?? this.insuranceVault;
        if (!insuranceVault) {
          throw new Error(
            "MissingAccount: insuranceVault is required to build 0x85 RedeemStructuredNote"
          );
        }
        const seriesPda = deriveStructuredSeriesPda(
          series.seriesId,
          this.structuredProgramId
        ).address;
        const seriesAuthPda = deriveSeriesAuthPda(
          series.seriesId,
          this.structuredProgramId
        ).address;
        const receiptMint = deriveSeriesReceiptMintPda(
          series.seriesId,
          this.structuredProgramId
        ).address;
        const seriesUsdcVault = deriveSeriesUsdcVaultPda(
          series.seriesId,
          this.structuredProgramId
        ).address;
        const seriesMarginPda = deriveSeriesMarginPda(
          series.seriesId,
          this.structuredProgramId,
          this.programId
        ).address;
        const noteReceiptPda = deriveNoteReceiptPda(
          seriesPda,
          user,
          this.structuredProgramId
        ).address;
        const userReceiptAta =
          params.sourceTokenAccount ??
          deriveAssociatedTokenAddress(user, receiptMint).address;
        const userUsdcAta =
          params.destinationTokenAccount ??
          deriveAssociatedTokenAddress(user, this.usdcMint).address;
        const hasLazerIx =
          params.lazerEd25519Ix !== undefined &&
          params.lazerEd25519Ix !== NO_ED25519_IX;
        const effectiveBinding = this.resolveEffectiveSeriesPoolBinding(
          series,
          params.seriesPoolBinding
        );
        const opAmmPool = this.resolveOpAmmPoolPdaForRedeem(series, {
          opAmmPoolId: params.opAmmPoolId,
          noteReceipt: params.noteReceipt,
          seriesPoolBinding: effectiveBinding,
        });
        if (
          (series.seriesPoolCapTracked || Boolean(effectiveBinding?.isCapTracked)) &&
          !opAmmPool
        ) {
          throw new Error(
            "MissingAccount: cap-tracked structured note redemption requires bound OpAmmPoolState"
          );
        }
        if (
          (series.seriesPoolCapTracked || Boolean(effectiveBinding?.isCapTracked)) &&
          !effectiveBinding?.isBound &&
          params.opAmmPoolId === undefined &&
          (params.noteReceipt === undefined ||
            (params.noteReceipt.boundPoolFlags & RECEIPT_POOL_FLAG_BOUND) === 0)
        ) {
          let matchingPoolCount = 0;
          for (const pool of this.opAmmPoolsById.values()) {
            if (pool.riskGroupId === series.riskGroupId) {
              matchingPoolCount += 1;
            }
          }
          if (matchingPoolCount !== 1) {
            throw new Error(
              "MissingAccount: ambiguous or missing OpAmmPoolState for cap-tracked series redemption without SeriesPoolBinding or bound NoteReceiptAccount"
            );
          }
        }
        const needsSeriesPoolBinding = Boolean(
          series.seriesPoolCapTracked ||
            series.seriesPoolBound ||
            effectiveBinding?.isBound ||
            effectiveBinding?.isCapTracked
        );
        const seriesPoolBinding = needsSeriesPoolBinding
          ? deriveSeriesPoolBindingPda(seriesPda, this.structuredProgramId)
              .address
          : undefined;

        const ix = buildRedeemStructuredNoteInstruction(
          {
            user,
            userUsdcAta,
            userReceiptAta,
            noteReceiptPda,
            seriesPda,
            seriesAuthPda,
            receiptMint,
            seriesUsdcVault,
            seriesMarginPda,
            globalConfig,
            insuranceVault,
            clearingProgram: this.programId,
            lazerStorage: hasLazerIx
              ? (params.lazerStorage ?? PYTH_LAZER_STORAGE_ID)
              : undefined,
            sysvarInstructions: hasLazerIx ? SYSVAR_INSTRUCTIONS_ID : undefined,
            opAmmPool,
            seriesPoolBinding,
          },
          {
            shares: params.amount,
            instantExit: Boolean(params.instantExit),
            lazerEd25519Ix: params.lazerEd25519Ix ?? NO_ED25519_IX,
          },
          this.structuredProgramId
        );
        return [ix];
      }

      case "GENESIS_POL_EARLY_SELL": {
        const auction = this.genesisAuctionsByMint.get(
          params.sourceMint.toBase58()
        )!;
        if (params.genesisBidSeq === undefined) {
          throw new Error(
            "MissingParameter: genesisBidSeq is required to build 0x8E EarlySellGenesisAllocation"
          );
        }
        const auctionPda = deriveFairGenesisPda(
          auction.auctionId,
          this.structuredProgramId
        ).address;
        const auctionAuthPda = deriveAuctionAuthPda(
          auction.auctionId,
          this.structuredProgramId
        ).address;
        const bidReceiptPda = deriveGenesisBidPda(
          auctionPda,
          user,
          params.genesisBidSeq,
          this.structuredProgramId
        ).address;
        const usdcVault = deriveGenesisUsdcVaultPda(
          auction.auctionId,
          this.structuredProgramId
        ).address;
        const bidderUsdcAta =
          params.destinationTokenAccount ??
          deriveAssociatedTokenAddress(user, this.usdcMint).address;

        const ix = buildEarlySellGenesisAllocationInstruction(
          {
            bidder: user,
            bidderUsdcAta,
            auctionPda,
            auctionAuthPda,
            bidReceiptPda,
            usdcVault,
            tokenProgram: SPL_TOKEN_PROGRAM_ID,
          },
          {
            bidSeq: params.genesisBidSeq,
            lotsToSell: params.amount,
            minUsdcOutMicro: minOut,
          },
          this.structuredProgramId
        );
        return [ix];
      }
    }
  }
}
