/**
 * Pure Browser-Safe DeFi Composability Math (`@meridian/defi-adapters/browser-math`).
 *
 * ZERO `@solana/web3.js`, ZERO Node built-ins, ZERO crypto polyfills.
 * Safe for lazy client-side route chunks (`EarnSpace`, `StructuredPage`) while
 * matching `nav_oracle.ts`, `jupiter_amm.ts`, `kamino_adapter.ts`, and `marginfi_adapter.ts`
 * 1-to-1 in pure-integer bigint arithmetic.
 */

export type BrowserDefiAssetKind = "mUSD-Senior" | "mLP" | "mBASIS-SOL" | "ETN" | "mTAIL";

export type JupiterSurfaceId =
  | "COMPACT_BINARY_SLAB"
  | "ORDERBOOK_SLAB"
  | "HYPER_SIMPLEX_MARKET"
  | "STRUCTURED_SERIES"
  | "TRANCHE_DEPOSIT"
  | "GENESIS_POL_EARLY_SELL";

export interface BrowserNavRiskPreset {
  readonly assetKind: BrowserDefiAssetKind;
  /** External lending (Kamino / Marginfi) initial LTV in bps (`8500` = 85%). */
  readonly externalLtvBps: number;
  /** External lending liquidation threshold in bps. */
  readonly externalLiqThresholdBps: number;
  /** On-chain `CollateralExt` (`0x4B`) minimum haircut floor in bps (`1000` Senior/Notes, `3500` mLP/mTAIL). */
  readonly collateralExtHaircutFloorBps: number;
  /** On-chain `CollateralExt` (`0x4B`) max LTV in bps (`9000` Senior/Notes, `6500` mLP/mTAIL). */
  readonly collateralExtMaxLtvBps: number;
  /** Kamino / Marginfi borrow weight on debt in bps (`10000` = 1.00x). */
  readonly borrowWeightBps: number;
  /** Max allowed TWAP divergence before oracle freezes in bps. */
  readonly maxTwapDivergenceBps: number;
}

export const BROWSER_NAV_RISK_PRESETS: Readonly<Record<BrowserDefiAssetKind, BrowserNavRiskPreset>> = {
  "mUSD-Senior": {
    assetKind: "mUSD-Senior",
    externalLtvBps: 8_500,
    externalLiqThresholdBps: 9_000,
    collateralExtHaircutFloorBps: 1_000,
    collateralExtMaxLtvBps: 9_000,
    borrowWeightBps: 10_000,
    maxTwapDivergenceBps: 200,
  },
  "mBASIS-SOL": {
    assetKind: "mBASIS-SOL",
    externalLtvBps: 8_000,
    externalLiqThresholdBps: 8_600,
    collateralExtHaircutFloorBps: 1_000,
    collateralExtMaxLtvBps: 9_000,
    borrowWeightBps: 10_500,
    maxTwapDivergenceBps: 300,
  },
  mLP: {
    assetKind: "mLP",
    externalLtvBps: 6_000,
    externalLiqThresholdBps: 7_000,
    collateralExtHaircutFloorBps: 3_500,
    collateralExtMaxLtvBps: 6_500,
    borrowWeightBps: 11_500,
    maxTwapDivergenceBps: 500,
  },
  ETN: {
    assetKind: "ETN",
    externalLtvBps: 5_500,
    externalLiqThresholdBps: 6_500,
    collateralExtHaircutFloorBps: 1_000,
    collateralExtMaxLtvBps: 9_000,
    borrowWeightBps: 12_500,
    maxTwapDivergenceBps: 750,
  },
  mTAIL: {
    assetKind: "mTAIL",
    externalLtvBps: 0,
    externalLiqThresholdBps: 0,
    collateralExtHaircutFloorBps: 3_500,
    collateralExtMaxLtvBps: 6_500,
    borrowWeightBps: 14_000,
    maxTwapDivergenceBps: 1_000,
  },
};

const BPS_DENOM = 10_000n;
const PAR_NAV_MICRO = 1_000_000n;
const VIRTUAL_SHARES = 1_000_000n;
const VIRTUAL_ASSETS = 1_000_000n;
const MIN_TRANCHE_DEPOSIT_MICRO = 10_000_000n;

function mulDivFloor(a: bigint, b: bigint, den: bigint): bigint {
  if (den <= 0n || a <= 0n || b <= 0n) return 0n;
  return (a * b) / den;
}

function mulDivCeil(a: bigint, b: bigint, den: bigint): bigint {
  if (den <= 0n || a <= 0n || b <= 0n) return 0n;
  return (a * b + den - 1n) / den;
}

export interface NavOracleHaircutPreviewInput {
  readonly assetKind: BrowserDefiAssetKind;
  /** Quantity of receipt shares in 6-decimal atomic units (`1_000_000n` = 1.0 share). */
  readonly sharesAtomic: bigint;
  /** Live NAV per 1.0 share in micro-USDC (`1_000_000n` = $1.00). */
  readonly navPerShareMicro: bigint;
  /** Optional tranche/series stress tightening (`inStressMode`). */
  readonly inStressMode?: boolean;
  /** Fail closed to `$0` when epoch rotation is pending (`shareEpoch !== activeMintEpoch`). */
  readonly epochRotationPending?: boolean;
  /** Fail closed to `$0` when oracle is stale or circuit breaker tripped. */
  readonly isStaleOrFrozen?: boolean;
}

export interface NavOracleHaircutPreviewResult {
  readonly assetKind: BrowserDefiAssetKind;
  readonly failedClosed: boolean;
  readonly freezeReason: string | null;
  readonly grossValueMicro: bigint;
  readonly conservativePriceMicro: bigint;
  readonly externalLtvBps: number;
  readonly externalLiqThresholdBps: number;
  readonly collateralExtLtvBps: number;
  readonly haircutBps: number;
  readonly maxExternalBorrowMicro: bigint;
  readonly maxInternalMarginCreditMicro: bigint;
}

/**
 * Pure browser preview of NavOracle collateral haircut & LTV across Kamino/Marginfi
 * (`mUSD-Senior 85%`, `mLP 60%`, `mBASIS-SOL 80%`, `ETN 55%`, `mTAIL 0% unsupported`) vs on-chain `CollateralExt`.
 */
export function computeNavOracleHaircutPreview(
  input: NavOracleHaircutPreviewInput
): NavOracleHaircutPreviewResult {
  const preset = BROWSER_NAV_RISK_PRESETS[input.assetKind];
  const shares = input.sharesAtomic > 0n ? input.sharesAtomic : 0n;
  const navMicro = input.navPerShareMicro > 0n ? input.navPerShareMicro : 0n;
  const grossValueMicro = mulDivFloor(shares, navMicro, PAR_NAV_MICRO);

  let freezeReason: string | null = null;
  if (input.epochRotationPending) {
    freezeReason = "EPOCH_ROTATION_PENDING";
  } else if (input.isStaleOrFrozen) {
    freezeReason = "ORACLE_STALE_OR_FROZEN";
  } else if (navMicro <= 0n) {
    freezeReason = "ZERO_NAV";
  }

  const failedClosed = freezeReason !== null;
  const stressPenaltyBps = input.inStressMode ? 500 : 0;
  const effectiveExtLtvBps =
    failedClosed || preset.externalLtvBps === 0
      ? 0
      : Math.max(0, preset.externalLtvBps - stressPenaltyBps);
  const effectiveLiqBps =
    failedClosed || preset.externalLiqThresholdBps === 0
      ? 0
      : preset.externalLiqThresholdBps;
  const effectiveExtMarginLtvBps = failedClosed
    ? 0
    : Math.max(0, preset.collateralExtMaxLtvBps - stressPenaltyBps);
  const haircutBps = failedClosed ? 10_000 : 10_000 - effectiveExtLtvBps;
  const conservativePriceMicro = failedClosed ? 0n : navMicro;

  const maxExternalBorrowMicro = mulDivFloor(
    grossValueMicro,
    BigInt(effectiveExtLtvBps),
    BPS_DENOM
  );
  const maxInternalMarginCreditMicro = mulDivFloor(
    grossValueMicro,
    BigInt(effectiveExtMarginLtvBps),
    BPS_DENOM
  );

  return {
    assetKind: input.assetKind,
    failedClosed,
    freezeReason,
    grossValueMicro,
    conservativePriceMicro,
    externalLtvBps: effectiveExtLtvBps,
    externalLiqThresholdBps: effectiveLiqBps,
    collateralExtLtvBps: effectiveExtMarginLtvBps,
    haircutBps,
    maxExternalBorrowMicro,
    maxInternalMarginCreditMicro,
  };
}

export interface JupiterFourSurfacePreviewInput {
  readonly surface: JupiterSurfaceId;
  /** Input notional or shares in micro-units (`1_000_000n` = $1.00 or 1 share). */
  readonly amountInMicro: bigint;
  /** Unit reference price in micro-USDC (`1_000_000n` = $1.00; for binaries `500_000n` = 50c). */
  readonly refUnitPriceMicro: bigint;
  /** Surface liquidity depth / TVL in micro-USDC (`> 0n` for price impact preview). */
  readonly surfaceDepthMicro: bigint;
  /** Base fee / OP-AMM spread in bps. */
  readonly feeBps: number;
  /** Slippage tolerance in bps (default `50` = 0.50%). */
  readonly slippageBps?: number;
  /** Optional Genesis POL cost-basis multiplier in bps (`15_000` = 1.5x). */
  readonly genesisProfitMultipleBps?: number;
  /** Optional exact Genesis bid entry price per lot in micro-USDC (matches `quoteGenesisPolEarlySell`). */
  readonly genesisEntryPriceMicro?: bigint;
  /** Optional Genesis skim tier 1 bps (default `2_000` = 20%). */
  readonly skimTier1Bps?: number;
  /** Optional Genesis skim tier 2 bps (default `6_500` = 65%). */
  readonly skimTier2Bps?: number;
  /** Optional tranche deposit TVL cap in micro-USDC (`0n` = uncapped). */
  readonly depositTvlCapMicro?: bigint;
  /** Optional current realized tranche equity in micro-USDC for TVL cap check. */
  readonly existingVaultEquityMicro?: bigint;
}

export interface JupiterFourSurfacePreviewResult {
  readonly surface: JupiterSurfaceId;
  readonly grossOutMicro: bigint;
  readonly feeMicro: bigint;
  readonly profitSkimMicro: bigint;
  readonly netOutMicro: bigint;
  readonly minOutMicro: bigint;
  readonly priceImpactBps: number;
  readonly effectivePriceMicro: bigint;
}

/**
 * Preview Jupiter 4-surface routing impact & fee breakdown across MERIDIAN's liquidity surfaces,
 * aligned 1-to-1 with `packages/defi-adapters/src/jupiter_amm.ts`:
 * - `TRANCHE_DEPOSIT`: exact ERC-4626 virtual-share math + `$10` min + TVL cap (`0` synthetic impact)
 * - `STRUCTURED_SERIES`: `quoteStructuredNoteMint` spread deduction (`0` synthetic depth drift)
 * - `GENESIS_POL_EARLY_SELL`: `x * y = k` ceil-rounded POL AMM + `20% / 65%` progressive profit skim
 */
export function previewJupiterFourSurfaceRoute(
  input: JupiterFourSurfacePreviewInput
): JupiterFourSurfacePreviewResult {
  const amt = input.amountInMicro > 0n ? input.amountInMicro : 0n;
  const refPx = input.refUnitPriceMicro > 0n ? input.refUnitPriceMicro : PAR_NAV_MICRO;
  const depth = input.surfaceDepthMicro > 0n ? input.surfaceDepthMicro : 100_000_000_000n;
  const feeBps = Math.max(0, Math.min(2_500, Math.trunc(input.feeBps)));
  const slippageBps = Math.max(0, Math.min(2_500, Math.trunc(input.slippageBps ?? 50)));

  if (amt === 0n) {
    return {
      surface: input.surface,
      grossOutMicro: 0n,
      feeMicro: 0n,
      profitSkimMicro: 0n,
      netOutMicro: 0n,
      minOutMicro: 0n,
      priceImpactBps: 0,
      effectivePriceMicro: refPx,
    };
  }

  if (input.surface === "TRANCHE_DEPOSIT") {
    const tvlCap = input.depositTvlCapMicro ?? 0n;
    const existingEq = input.existingVaultEquityMicro ?? depth;
    const capped = tvlCap > 0n && existingEq + amt > tvlCap;
    if (amt < MIN_TRANCHE_DEPOSIT_MICRO || capped) {
      return {
        surface: input.surface,
        grossOutMicro: 0n,
        feeMicro: 0n,
        profitSkimMicro: 0n,
        netOutMicro: 0n,
        minOutMicro: 0n,
        priceImpactBps: 0,
        effectivePriceMicro: refPx,
      };
    }
    const depositNav = mulDivFloor(depth, refPx, PAR_NAV_MICRO);
    const sharesOut = mulDivFloor(amt, depth + VIRTUAL_SHARES, depositNav + VIRTUAL_ASSETS);
    const minOutMicro = mulDivFloor(sharesOut, BPS_DENOM - BigInt(slippageBps), BPS_DENOM);
    const effectivePriceMicro = sharesOut > 0n ? mulDivCeil(amt, PAR_NAV_MICRO, sharesOut) : refPx;
    return {
      surface: input.surface,
      grossOutMicro: sharesOut,
      feeMicro: 0n,
      profitSkimMicro: 0n,
      netOutMicro: sharesOut,
      minOutMicro,
      priceImpactBps: 0,
      effectivePriceMicro,
    };
  }

  if (input.surface === "STRUCTURED_SERIES") {
    const spreadFeeMicro = mulDivCeil(amt, BigInt(feeBps), BPS_DENOM);
    const netPrincipalMicro = amt > spreadFeeMicro ? amt - spreadFeeMicro : 0n;
    const sharesOut = mulDivFloor(netPrincipalMicro, PAR_NAV_MICRO, refPx);
    const grossOutMicro = mulDivFloor(amt, PAR_NAV_MICRO, refPx);
    const minOutMicro = mulDivFloor(sharesOut, BPS_DENOM - BigInt(slippageBps), BPS_DENOM);
    const effectivePriceMicro = sharesOut > 0n ? mulDivCeil(amt, PAR_NAV_MICRO, sharesOut) : refPx;
    return {
      surface: input.surface,
      grossOutMicro,
      feeMicro: spreadFeeMicro,
      profitSkimMicro: 0n,
      netOutMicro: sharesOut,
      minOutMicro,
      priceImpactBps: 0,
      effectivePriceMicro,
    };
  }

  if (input.surface === "GENESIS_POL_EARLY_SELL") {
    const oldU = depth;
    const oldT = refPx > 0n ? mulDivFloor(depth, PAR_NAV_MICRO, refPx) : depth;
    const newT = oldT + amt;
    const newU = newT > 0n ? mulDivCeil(oldU, oldT, newT) : oldU;
    const rawUsdcOutMicro = oldU > newU ? oldU - newU : 0n;
    const feeMicro = mulDivCeil(rawUsdcOutMicro, BigInt(feeBps), BPS_DENOM);
    const grossUsdcMicro = rawUsdcOutMicro > feeMicro ? rawUsdcOutMicro - feeMicro : 0n;

    const skimTier1Bps = BigInt(Math.max(0, Math.min(10_000, Math.trunc(input.skimTier1Bps ?? 2_000))));
    const skimTier2Bps = BigInt(Math.max(0, Math.min(10_000, Math.trunc(input.skimTier2Bps ?? 6_500))));
    let costBasisMicro = 0n;
    if (input.genesisEntryPriceMicro !== undefined && input.genesisEntryPriceMicro > 0n) {
      costBasisMicro = mulDivFloor(amt, input.genesisEntryPriceMicro, PAR_NAV_MICRO);
    } else if (
      input.genesisProfitMultipleBps !== undefined &&
      input.genesisProfitMultipleBps > 10_000
    ) {
      costBasisMicro = mulDivFloor(grossUsdcMicro, BPS_DENOM, BigInt(input.genesisProfitMultipleBps));
    }

    let profitSkimMicro = 0n;
    if (costBasisMicro > 0n && grossUsdcMicro > costBasisMicro) {
      const tier1Cap = mulDivFloor(costBasisMicro, 15_000n, BPS_DENOM);
      const cappedGross = grossUsdcMicro < tier1Cap ? grossUsdcMicro : tier1Cap;
      const tier1Profit = cappedGross > costBasisMicro ? cappedGross - costBasisMicro : 0n;
      const tier2Profit = grossUsdcMicro > tier1Cap ? grossUsdcMicro - tier1Cap : 0n;
      const skim1 = mulDivCeil(tier1Profit, skimTier1Bps, BPS_DENOM);
      const skim2 = mulDivCeil(tier2Profit, skimTier2Bps, BPS_DENOM);
      const totalProfit = grossUsdcMicro - costBasisMicro;
      const rawTotal = skim1 + skim2;
      profitSkimMicro = rawTotal < totalProfit ? rawTotal : totalProfit;
    }

    const netOutMicro = grossUsdcMicro > profitSkimMicro ? grossUsdcMicro - profitSkimMicro : 0n;
    const minOutMicro = mulDivFloor(netOutMicro, BPS_DENOM - BigInt(slippageBps), BPS_DENOM);
    const idealOut = oldT > 0n ? mulDivFloor(amt, oldU, oldT) : 0n;
    const priceImpactBps =
      idealOut > rawUsdcOutMicro && idealOut > 0n
        ? Math.min(10_000, Number(mulDivFloor(idealOut - rawUsdcOutMicro, BPS_DENOM, idealOut)))
        : 0;
    const effectivePriceMicro = netOutMicro > 0n ? mulDivCeil(netOutMicro, PAR_NAV_MICRO, amt) : refPx;
    return {
      surface: input.surface,
      grossOutMicro: rawUsdcOutMicro,
      feeMicro,
      profitSkimMicro,
      netOutMicro,
      minOutMicro,
      priceImpactBps,
      effectivePriceMicro,
    };
  }

  // CLOB / Binary Slab / Hyper-Simplex LMSR depth impact approximation
  const rawImpact = Number(mulDivFloor(amt, BPS_DENOM, depth + amt));
  const surfaceMult =
    input.surface === "ORDERBOOK_SLAB" || input.surface === "COMPACT_BINARY_SLAB" ? 1 : 2;
  const priceImpactBps = Math.min(5_000, Math.max(0, rawImpact * surfaceMult));

  const grossBeforeImpact = mulDivFloor(amt, PAR_NAV_MICRO, refPx);
  const impactedGross = mulDivFloor(
    grossBeforeImpact,
    BPS_DENOM - BigInt(priceImpactBps),
    BPS_DENOM
  );
  const feeMicro = mulDivCeil(impactedGross, BigInt(feeBps), BPS_DENOM);
  const netOutMicro = impactedGross > feeMicro ? impactedGross - feeMicro : 0n;
  const minOutMicro = mulDivFloor(netOutMicro, BPS_DENOM - BigInt(slippageBps), BPS_DENOM);
  const effectivePriceMicro =
    netOutMicro > 0n ? mulDivCeil(amt, PAR_NAV_MICRO, netOutMicro) : refPx;

  return {
    surface: input.surface,
    grossOutMicro: impactedGross,
    feeMicro,
    profitSkimMicro: 0n,
    netOutMicro,
    minOutMicro,
    priceImpactBps,
    effectivePriceMicro,
  };
}

export interface KaminoMarginfiBorrowInput {
  readonly protocol: "Kamino" | "Marginfi";
  readonly collaterals: ReadonlyArray<{
    readonly assetKind: BrowserDefiAssetKind;
    readonly sharesAtomic: bigint;
    readonly navPerShareMicro: bigint;
    readonly inStressMode?: boolean;
    readonly epochRotationPending?: boolean;
    readonly isStaleOrFrozen?: boolean;
  }>;
  /** Existing USDC debt in micro-USDC (`1_000_000n` = $1.00). */
  readonly existingDebtMicro: bigint;
  /** Proposed additional USDC borrow in micro-USDC. */
  readonly proposedBorrowMicro?: bigint;
}

export interface KaminoMarginfiBorrowPreview {
  readonly protocol: "Kamino" | "Marginfi";
  readonly totalGrossCollateralMicro: bigint;
  readonly maxBorrowCapacityMicro: bigint;
  readonly liquidationThresholdValueMicro: bigint;
  readonly projectedDebtMicro: bigint;
  readonly remainingBorrowHeadroomMicro: bigint;
  readonly projectedLtvBps: number;
  readonly healthFactorBps: number;
  readonly isBorrowAllowed: boolean;
  readonly anyFailedClosed: boolean;
}

/**
 * Pure browser calculation of Kamino / Marginfi max borrow capacity, LTV headroom,
 * and liquidation health factor against MERIDIAN SPL receipts.
 * Enforces `mTAIL` unsupported (`0` borrow capacity / `isBorrowAllowed: false`),
 * fail-closed stress mode & `-20%` spot shock health-factor guard (`HF >= 1.00x`).
 */
export function computeKaminoMarginfiBorrowPreview(
  input: KaminoMarginfiBorrowInput
): KaminoMarginfiBorrowPreview {
  let totalGrossCollateralMicro = 0n;
  let maxBorrowCapacityMicro = 0n;
  let liquidationThresholdValueMicro = 0n;
  let anyFailedClosed = false;
  let hasUnsupportedAsset = false;
  let hasStressMode = false;

  for (const col of input.collaterals) {
    if (col.inStressMode) {
      hasStressMode = true;
    }
    const preset = BROWSER_NAV_RISK_PRESETS[col.assetKind];
    if (preset.externalLtvBps === 0) {
      hasUnsupportedAsset = true;
      continue;
    }
    const preview = computeNavOracleHaircutPreview({
      assetKind: col.assetKind,
      sharesAtomic: col.sharesAtomic,
      navPerShareMicro: col.navPerShareMicro,
      inStressMode: col.inStressMode,
      epochRotationPending: col.epochRotationPending,
      isStaleOrFrozen: col.isStaleOrFrozen,
    });
    if (preview.failedClosed) {
      anyFailedClosed = true;
      continue;
    }
    const gross = preview.grossValueMicro;
    totalGrossCollateralMicro += gross;
    maxBorrowCapacityMicro += preview.maxExternalBorrowMicro;
    liquidationThresholdValueMicro += mulDivFloor(
      gross,
      BigInt(preview.externalLiqThresholdBps),
      BPS_DENOM
    );
  }

  const existing = input.existingDebtMicro > 0n ? input.existingDebtMicro : 0n;
  const proposed =
    input.proposedBorrowMicro && input.proposedBorrowMicro > 0n
      ? input.proposedBorrowMicro
      : 0n;
  const projectedDebtMicro = existing + proposed;

  const remainingBorrowHeadroomMicro =
    maxBorrowCapacityMicro > projectedDebtMicro
      ? maxBorrowCapacityMicro - projectedDebtMicro
      : 0n;

  const projectedLtvBps =
    projectedDebtMicro === 0n
      ? 0
      : totalGrossCollateralMicro === 0n
        ? 10_000
        : Math.min(
            10_000,
            Number(mulDivCeil(projectedDebtMicro, BPS_DENOM, totalGrossCollateralMicro))
          );

  const healthFactorBps =
    projectedDebtMicro === 0n
      ? 999_000
      : liquidationThresholdValueMicro === 0n
        ? 0
        : Math.min(
            999_000,
            Number(mulDivFloor(liquidationThresholdValueMicro, BPS_DENOM, projectedDebtMicro))
          );

  const isBorrowAllowed =
    !anyFailedClosed &&
    !hasUnsupportedAsset &&
    !hasStressMode &&
    healthFactorBps >= 10_000 &&
    projectedDebtMicro <= maxBorrowCapacityMicro &&
    projectedDebtMicro <= liquidationThresholdValueMicro;

  return {
    protocol: input.protocol,
    totalGrossCollateralMicro,
    maxBorrowCapacityMicro,
    liquidationThresholdValueMicro,
    projectedDebtMicro,
    remainingBorrowHeadroomMicro,
    projectedLtvBps,
    healthFactorBps,
    isBorrowAllowed,
    anyFailedClosed,
  };
}
