/**
 * Pure Funding-Rate Perpetual (`EQ_OP_FUNDING_RATE_EMA = 5`, `#8 SOL-FUND-SWAP`) pricing & risk math.
 *
 * Mirrors the on-chain equation in `crates/meridian-math/src/equation.rs` and `packages/sdk/src/math.ts`:
 *   markUsd = parUsd + (aprPct / 100) * aprUnitUsd
 *   impliedAprPct = ((markUsd - parUsd) / aprUnitUsd) * 100
 *
 * Defaults:
 *   parUsd = $100 (0.0% APR par)
 *   aprUnitUsd = $100 ($100 per 100% APR => $1 per 1% APR, $0.01 per 1 bp)
 *   depthGateUsd = $50,000 (`FUNDING_EMA_MIN_SOURCE_DEPTH_MICRO = 50_000_000_000`)
 */

export const DEFAULT_FUNDING_PAR_USD = 100;
export const DEFAULT_FUNDING_APR_UNIT_USD = 100;
export const DEFAULT_FUNDING_DEPTH_GATE_USD = 50_000;

export interface FundingSwapMetrics {
  impliedAprPct: number;
  emaAprPct: number;
  spreadBps: number;
  dv01UsdPerBp: number;
  depthGateUsd: number;
  depthGateMet: boolean;
}

/**
 * Convert an annualized funding APR percentage (e.g. `12.5` for `+12.5%` APR, `-5` for `-5.0%` APR)
 * into the contract's par-referenced USD price (`parUsd + (aprPct / 100) * aprUnitUsd`).
 */
export function aprPctToParUsd(
  aprPct: number,
  parUsd = DEFAULT_FUNDING_PAR_USD,
  aprUnitUsd = DEFAULT_FUNDING_APR_UNIT_USD
): number {
  const safePar = Number.isFinite(parUsd) && parUsd > 0 ? parUsd : DEFAULT_FUNDING_PAR_USD;
  const safeUnit =
    Number.isFinite(aprUnitUsd) && aprUnitUsd > 0 ? aprUnitUsd : DEFAULT_FUNDING_APR_UNIT_USD;
  const safeApr = Number.isFinite(aprPct) ? aprPct : 0;
  return safePar + (safeApr / 100) * safeUnit;
}

/**
 * Convert a funding-rate perp USD price (e.g. `112.5` => `+12.5%` APR at `$100` par / `$100` unit)
 * into its implied annualized APR percentage (`((priceUsd - parUsd) / aprUnitUsd) * 100`).
 */
export function parUsdToAprPct(
  priceUsd: number,
  parUsd = DEFAULT_FUNDING_PAR_USD,
  aprUnitUsd = DEFAULT_FUNDING_APR_UNIT_USD
): number {
  const safePar = Number.isFinite(parUsd) && parUsd > 0 ? parUsd : DEFAULT_FUNDING_PAR_USD;
  const safeUnit =
    Number.isFinite(aprUnitUsd) && aprUnitUsd > 0 ? aprUnitUsd : DEFAULT_FUNDING_APR_UNIT_USD;
  if (!Number.isFinite(priceUsd)) return 0;
  return ((priceUsd - safePar) / safeUnit) * 100;
}

/**
 * Compute implied APR, EMA APR, implied-vs-EMA spread (bps), DV01 ($ per 1 bp APR move),
 * and source depth-gate status for a funding-rate swap position.
 */
export function computeFundingSwapMetrics(params: {
  markPriceMicro: number;
  emaAprBps: number;
  notionalUsd: number;
  depthUsd?: number;
  depthGateUsd?: number;
  parUsd?: number;
  aprUnitUsd?: number;
}): FundingSwapMetrics {
  const parUsd =
    params.parUsd !== undefined && Number.isFinite(params.parUsd) && params.parUsd > 0
      ? params.parUsd
      : DEFAULT_FUNDING_PAR_USD;
  const aprUnitUsd =
    params.aprUnitUsd !== undefined && Number.isFinite(params.aprUnitUsd) && params.aprUnitUsd > 0
      ? params.aprUnitUsd
      : DEFAULT_FUNDING_APR_UNIT_USD;

  const markUsd =
    Number.isFinite(params.markPriceMicro) && params.markPriceMicro > 0
      ? params.markPriceMicro / 1_000_000
      : parUsd;
  const impliedAprPct = parUsdToAprPct(markUsd, parUsd, aprUnitUsd);
  const emaAprBps = Number.isFinite(params.emaAprBps) ? params.emaAprBps : 0;
  const emaAprPct = emaAprBps / 100;

  const rawSpreadBps = impliedAprPct * 100 - emaAprBps;
  const spreadBps = Math.round(rawSpreadBps * 100) / 100;

  const absNotional = Number.isFinite(params.notionalUsd) ? Math.abs(params.notionalUsd) : 0;
  const dv01UsdPerBp = (absNotional * (aprUnitUsd / parUsd)) / 10_000;

  const depthGateUsd =
    params.depthGateUsd !== undefined &&
    Number.isFinite(params.depthGateUsd) &&
    params.depthGateUsd >= 0
      ? params.depthGateUsd
      : DEFAULT_FUNDING_DEPTH_GATE_USD;
  const depthUsd =
    params.depthUsd !== undefined && Number.isFinite(params.depthUsd) ? params.depthUsd : 0;
  const depthGateMet = depthUsd >= depthGateUsd;

  return {
    impliedAprPct,
    emaAprPct,
    spreadBps,
    dv01UsdPerBp,
    depthGateUsd,
    depthGateMet,
  };
}
