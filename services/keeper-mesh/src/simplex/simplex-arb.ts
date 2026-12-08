import {
  INSTRUMENT_BINARY_OUTCOME,
  MARKET_STATUS_ACTIVE,
  RESOLUTION_PARAMETRIC_PYTH,
  SIMPLEX_FLAG_WINNER_LOCKED,
  type MarketStateAccount,
} from "@meridian/sdk/codecs";
import { encodeConvertNegRiskSimplexIx } from "@meridian/sdk/instructions";
import { solveSimplexRebalanceQ64 } from "@meridian/sdk/math";
import { ONE_Q64, q64ToBpsFloor } from "@meridian/sdk/q64";

export interface SimplexRebalancePlan {
  readonly simplexGroupId: number;
  readonly nOutcomes: number;
  readonly anchorMarketId: number;
  readonly marketIds: readonly number[];
  readonly sumProbBps: number;
  readonly direction: "MINT_SELL" | "BUY_MERGE";
  readonly qLots: bigint;
  readonly expectedSurplusMicroUsdc: bigint;
  readonly minSurplusMicroUsdc: bigint;
  readonly ixData: Uint8Array;
}

export interface SimplexArbOptions {
  /** Minimum atomic arbitrage surplus (micro-USDC) required to submit `0x45`. Default: `100` ($0.0001). */
  readonly minSurplusMicroUsdc?: bigint;
  /** Maximum complete-set lots per `0x45` rebalance tx (`0n` = solver full equilibrium). Default: `0n`. */
  readonly maxQLots?: bigint;
  /** Minimum `|sum(P_i) - 10_000|` deviation in bps before invoking solver. Default: `5` bps. */
  readonly minDeviationBps?: number;
  /** Optional arena unix timestamp (seconds) to pre-filter expired Simplex legs (`[P0-SIM-2]`). */
  readonly nowTsS?: bigint;
}

/**
 * Scan active `Simplex-pm-AMM` NegRisk clusters (`N in 2..=8`), detect `sum(P_i) != 1.00`,
 * run the exact Rust-parity Newton-Bisection solver (`solveSimplexRebalanceQ64`), and build
 * ready-to-submit `0x45 ConvertNegRiskSimplex` rebalance plans.
 */
export function planSimplexRebalances(
  markets: readonly MarketStateAccount[],
  opts: SimplexArbOptions = {},
): SimplexRebalancePlan[] {
  const minSurplusMicroUsdc = opts.minSurplusMicroUsdc ?? 100n;
  const maxQLots = opts.maxQLots ?? 0n;
  const minDeviationBps = opts.minDeviationBps ?? 5;
  const nowTsS = opts.nowTsS;

  const byGroup = new Map<number, MarketStateAccount[]>();
  for (const m of markets) {
    if (
      !m.isSimplexMarket ||
      m.instrumentKind !== INSTRUMENT_BINARY_OUTCOME ||
      m.marketStatus !== MARKET_STATUS_ACTIVE ||
      m.dcrState !== 0 ||
      m.orEnabled ||
      m.orZOffsetQ64 !== 0n ||
      m.simplexGroupId === 0 ||
      m.simplexNOutcomes < 2 ||
      m.simplexNOutcomes > 8 ||
      (m.simplexFlags & SIMPLEX_FLAG_WINNER_LOCKED) !== 0 ||
      m.simplexEmergencyVoid ||
      m.isEmergencyVoided ||
      m.simplexResolvedNoMask !== 0 ||
      (m.isMicroSlab && m.resolutionKind === RESOLUTION_PARAMETRIC_PYTH && m.lastLazerTsUs === 0n) ||
      (nowTsS !== undefined && m.expiryTsS > 0n && nowTsS >= m.expiryTsS)
    ) {
      continue;
    }
    const list = byGroup.get(m.simplexGroupId) ?? [];
    list.push(m);
    byGroup.set(m.simplexGroupId, list);
  }

  const plans: SimplexRebalancePlan[] = [];
  for (const [groupId, groupMarkets] of byGroup.entries()) {
    const sorted = [...groupMarkets].sort((a, b) => a.simplexOutcomeIdx - b.simplexOutcomeIdx);
    const nOutcomes = sorted[0]!.simplexNOutcomes;
    const anchorMarketId = sorted[0]!.simplexAnchorMktId;
    if (sorted.length !== nOutcomes) continue;
    // V6.2: Permissionless Simplex clusters MUST have every bucket initialized (`simplex_init_mask == (1 << N) - 1`) before 0x45!
    if (sorted[0]!.isMicroSlab) {
      const fullMask = (1 << nOutcomes) - 1;
      if (sorted[0]!.simplexInitMask !== fullMask) continue;
    }

    let validCluster = true;
    const x0: bigint[] = [];
    const y0: bigint[] = [];
    const l0: bigint[] = [];
    const vMinted: bigint[] = [];
    const marketIds: number[] = [];
    let sumProbBps = 0;

    for (let i = 0; i < nOutcomes; i++) {
      const m = sorted[i]!;
      if (
        m.simplexOutcomeIdx !== i ||
        m.simplexNOutcomes !== nOutcomes ||
        m.simplexAnchorMktId !== anchorMarketId ||
        m.marketId !== anchorMarketId + i ||
        m.ammYesReserveQ64 < ONE_Q64 ||
        m.ammNoReserveQ64 < ONE_Q64 ||
        m.ammLEffQ64 < ONE_Q64
      ) {
        validCluster = false;
        break;
      }
      x0.push(m.ammYesReserveQ64);
      y0.push(m.ammNoReserveQ64);
      l0.push(m.ammLEffQ64);
      vMinted.push(m.vaultMintedPairsLots);
      marketIds.push(m.marketId);
      sumProbBps += Math.max(1, Math.min(9_999, q64ToBpsFloor(m.markPriceQ64)));
    }
    if (!validCluster) continue;

    if (Math.abs(sumProbBps - 10_000) < minDeviationBps) continue;

    const qNetCur = sorted[0]!.simplexNetCompleteSetsLots;
    const sol = solveSimplexRebalanceQ64({
      x0,
      y0,
      l0,
      vMinted,
      qNetCur,
      maxQLots,
    });
    if (!sol || sol.qLots <= 0n || sol.surplusLots <= 0n) {
      continue;
    }
    const expectedSurplusMicroUsdc = sol.surplusLots * 1_000_000n;
    if (expectedSurplusMicroUsdc < minSurplusMicroUsdc) {
      continue;
    }

    const reqMaxQ = maxQLots > 0n ? maxQLots : sol.qLots;
    const ixData = encodeConvertNegRiskSimplexIx({
      simplexGroupId: groupId,
      nOutcomes,
      maxQLots: reqMaxQ,
      minSurplusMicroUsdc,
    });

    plans.push({
      simplexGroupId: groupId,
      nOutcomes,
      anchorMarketId,
      marketIds,
      sumProbBps,
      direction: sol.isMintAndSell ? "MINT_SELL" : "BUY_MERGE",
      qLots: sol.qLots,
      expectedSurplusMicroUsdc,
      minSurplusMicroUsdc,
      ixData,
    });
  }

  return plans.sort((a, b) =>
    a.expectedSurplusMicroUsdc > b.expectedSurplusMicroUsdc
      ? -1
      : a.expectedSurplusMicroUsdc < b.expectedSurplusMicroUsdc
        ? 1
        : a.simplexGroupId - b.simplexGroupId,
  );
}

/**
 * Stateful `0x45 ConvertNegRiskSimplex` arbitrage rebalancer helper for `KeeperMeshService`.
 */
export class SimplexArbRebalancer {
  readonly opts: {
    readonly minSurplusMicroUsdc: bigint;
    readonly maxQLots: bigint;
    readonly minDeviationBps: number;
  };
  public totalPlansBuilt = 0;

  constructor(opts: SimplexArbOptions = {}) {
    this.opts = {
      minSurplusMicroUsdc: opts.minSurplusMicroUsdc ?? 100n,
      maxQLots: opts.maxQLots ?? 0n,
      minDeviationBps: opts.minDeviationBps ?? 5,
    };
  }

  plan(markets: readonly MarketStateAccount[], nowTsS?: bigint): SimplexRebalancePlan[] {
    const plans = planSimplexRebalances(markets, { ...this.opts, nowTsS });
    this.totalPlansBuilt += plans.length;
    return plans;
  }
}
