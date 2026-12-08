import {
  INSTRUMENT_BINARY_OUTCOME,
  LEVERAGE_MODE_TRANCHED_COLLAR,
  MARKET_STATUS_RESOLVED,
  computeAnomalyCooldownRemainingS,
  computeEquationPerpStandaloneReqMicro,
  computeGroupEffectiveRadiusBps,
  evaluateMarginAccountSpanHealth as sdkEvaluateMarginSpan,
  resolvePerpMarkMicro,
  type GlobalConfigAccount,
  type MarginAccountData,
  type MarketStateAccount,
} from "@meridian/sdk/codecs";
import {
  encodeLiquidateCollarStopIx as sdkEncodeLiquidateCollarStopIx,
  encodeLiquidatePartialSpanIx as sdkEncodeLiquidatePartialSpanIx,
} from "@meridian/sdk/instructions";
import {
  ANOMALY_COOLDOWN_SEC,
  EQ_OP_PROB_WEIGHTED,
  computeAccountHealthBps as sdkComputeAccountHealthBps,
  computeLiveCollarDrift,
  computePerpFundingOwedMicro,
  effectiveStressRadiusBps as sdkEffectiveStressRadiusBps,
  evaluateGroupSpanLossMicro as sdkEvaluateGroupSpanLossMicro,
  outcomeTwoCornerLossMicro,
  pinRiskDecayFactorBps as sdkPinRiskDecayFactorBps,
  solveGroupPartialLiquidationSliceBps as sdkSolveSliceBps,
  valueCollateralConservativeMicro as sdkValueCollateralConservativeMicro,
} from "@meridian/sdk/math";
import { q64ToBpsFloor } from "@meridian/sdk/q64";

export interface SpanGlobalConfigInput {
  readonly groupSpotPriceMicro: readonly [bigint, bigint, bigint];
  readonly groupMaintRadiusBps: readonly [number, number, number];
  readonly groupInitRadiusBps: readonly [number, number, number];
  readonly jitoRateBps: number;
  readonly solMaintWeightBps: number;
  readonly solInitWeightBps: number;
  readonly jitosolMaintWeightBps: number;
  readonly jitosolInitWeightBps: number;
  readonly groupImpliedVolBps?: readonly [number, number, number];
  readonly solLazerFeedId?: number;
}

export interface SpanPerpSlotInput {
  readonly isActive: boolean;
  readonly marketId: number;
  readonly riskGroupId: number;
  readonly baseLots: bigint;
  readonly quoteEntryMicroUsdc: bigint;
  readonly cachedMarkPriceMicroUsdc: bigint;
  readonly oiMultInitBps: number;
  readonly oiMultMaintBps: number;
  readonly lastCumFundingQ64?: bigint;
  readonly lockedBidLots?: bigint;
  readonly lockedAskLots?: bigint;
  readonly realizedPnlMicro?: bigint;
  readonly isContingentSlot?: boolean;
  readonly isAnomalyProfitSlot?: boolean;
}

export interface SpanOutcomeSlotInput {
  readonly isActive: boolean;
  readonly marketId: number;
  readonly riskGroupId: number;
  readonly yesLots: bigint;
  readonly noLots: bigint;
  readonly strikePriceMicroUsdc: bigint;
  readonly cachedMarkProbBps: number;
  readonly cachedPhiZBps: number;
  readonly expiryTsS: bigint;
  readonly comparisonOp: number;
  readonly isTranchedCollar: boolean;
  readonly remainingTraderCollMicro: bigint;
  readonly collarFloorBps?: number;
  readonly collarLiqBufferBps?: number;
  readonly trancheTailDebtMicro?: bigint;
  readonly lastCumTailFundingQ64?: bigint;
  readonly lockedOrderLots?: bigint;
}

export interface SpanMarginAccountInput {
  readonly marginPubkey: string;
  readonly ownerPubkey: string;
  readonly usdcBalanceMicro: bigint;
  readonly lockedOrderUsdcMicro?: bigint;
  readonly solLamports: bigint;
  readonly jitosolLamports: bigint;
  readonly anomalyProfitMask?: number;
  readonly perpPositions: readonly SpanPerpSlotInput[];
  readonly outcomePositions: readonly SpanOutcomeSlotInput[];
}

export interface SpanHealthEvaluation {
  readonly marginPubkey: string;
  readonly ownerPubkey: string;
  readonly healthMaintBps: number;
  readonly equityMicro: bigint;
  readonly weightedCollateralMicro: bigint;
  readonly unrealizedPnlMicro: bigint;
  readonly unwarmedAnomalyProfitMicro?: bigint;
  readonly totalMaintReqMicro: bigint;
  readonly groupMaintReqsMicro: readonly [bigint, bigint, bigint];
  readonly macroReqMicro: bigint;
  readonly worstGroup: number;
}

export interface PartialLiquidationPlan {
  readonly action?: "span-partial" | "collar-stop" | "deficit-sweep";
  readonly outcomeSlotIdx?: number;
  readonly liquidateeMarginPubkey: string;
  readonly targetGroup: number;
  readonly targetMarketId: number;
  readonly healthBeforeBps: number;
  readonly sliceBps: number;
  readonly maxLots: bigint;
  readonly ixData: Uint8Array;
  readonly needsJuniorTailVault?: boolean;
  readonly isMicroSlab?: boolean;
  readonly isMicroSlabIsolated?: boolean;
  readonly extraMarketIds?: readonly number[];
}

export function valueCollateralConservativeMicro(params: {
  readonly usdcMicro: bigint;
  readonly solLamports: bigint;
  readonly jitosolLamports: bigint;
  readonly solMarkMicro: bigint;
  readonly solConfBps: number;
  readonly solEmaMicro: bigint;
  readonly jitoRateBps: number;
  readonly jitoDexBps: number;
  readonly solWeightBps: number;
  readonly jitoWeightBps: number;
}): bigint {
  return sdkValueCollateralConservativeMicro(params);
}

export function pinRiskDecayFactorBps(tauRemSec: bigint, totalDurationSec = 86_400n): bigint {
  return BigInt(sdkPinRiskDecayFactorBps(tauRemSec, totalDurationSec));
}

export function evaluateGroupSpanLossMicro(params: {
  readonly spotMicro: bigint;
  readonly stressRadiusBps: number;
  readonly nowTsS: bigint;
  readonly perps: readonly SpanPerpSlotInput[];
  readonly outcomes: readonly SpanOutcomeSlotInput[];
  readonly isMaintenance: boolean;
}): bigint {
  return sdkEvaluateGroupSpanLossMicro({
    spotMicro: params.spotMicro,
    stressRadiusBps: params.stressRadiusBps,
    nowTsS: params.nowTsS,
    perps: params.perps.map((p) => ({
      baseLots: p.baseLots,
      markPriceMicro: p.cachedMarkPriceMicroUsdc,
      oiMultBps: params.isMaintenance ? p.oiMultMaintBps : p.oiMultInitBps,
    })),
    outcomes: params.outcomes.map((o) => ({
      yesLots: o.yesLots,
      noLots: o.noLots,
      strikePriceMicro: o.strikePriceMicroUsdc,
      markProbBps: o.cachedMarkProbBps,
      collarFloorBps: o.collarFloorBps ?? 0,
      phiZBps: o.cachedPhiZBps,
      expiryTsS: o.expiryTsS,
      comparisonOp: o.comparisonOp,
      isTranchedCollar: o.isTranchedCollar,
      remainingTraderCollMicro: o.remainingTraderCollMicro,
    })),
  });
}

export function computeAccountHealthBps(
  weightedCollateralMicro: bigint,
  unrealizedPnlMicro: bigint,
  totalMarginReqMicro: bigint,
): number {
  const bps = sdkComputeAccountHealthBps(
    weightedCollateralMicro,
    unrealizedPnlMicro,
    0n,
    totalMarginReqMicro,
  );
  return bps > 1_000_000n ? 1_000_000 : Number(bps);
}

/** Convert decoded `@meridian/sdk` accounts into `SpanMarginAccountInput`. */
export function fromDecodedSdkAccounts(
  marginPubkey: string,
  margin: MarginAccountData,
): SpanMarginAccountInput {
  return {
    marginPubkey,
    ownerPubkey: margin.owner,
    usdcBalanceMicro: margin.usdcBalanceMicro,
    lockedOrderUsdcMicro: margin.lockedOrderUsdcMicro,
    solLamports: margin.solLamports,
    jitosolLamports: margin.jitosolLamports,
    anomalyProfitMask: (margin.accountFlags >>> 4) & 0x0f,
    perpPositions: margin.perpPositions.map((p) => ({
      isActive: p.isActive,
      marketId: p.marketId,
      riskGroupId: p.riskGroupId,
      baseLots: p.baseLots,
      quoteEntryMicroUsdc: p.quoteEntryMicroUsdc,
      cachedMarkPriceMicroUsdc: p.cachedMarkPriceQ64 >> 64n,
      oiMultInitBps: p.oiMultInitBps,
      oiMultMaintBps: p.oiMultMaintBps,
      lastCumFundingQ64: p.lastCumFundingQ64,
      lockedBidLots: p.lockedBidLots,
      lockedAskLots: p.lockedAskLots,
      realizedPnlMicro: p.realizedPnlMicro,
      isContingentSlot: p.isContingentSlot,
      isAnomalyProfitSlot: p.isAnomalyProfitSlot,
    })),
    outcomePositions: margin.outcomePositions.map((o) => ({
      isActive: o.isActive,
      marketId: o.marketId,
      riskGroupId: o.riskGroupId,
      yesLots: o.yesLots,
      noLots: o.noLots,
      strikePriceMicroUsdc: o.parametricStrikeQ64 >> 64n,
      cachedMarkProbBps: o.cachedMarkProbBps,
      cachedPhiZBps: o.cachedPhiZBps,
      expiryTsS: o.expiryTsS,
      comparisonOp: o.comparisonOp,
      isTranchedCollar: o.leverageMode === LEVERAGE_MODE_TRANCHED_COLLAR,
      remainingTraderCollMicro: o.trancheTraderCollateralMicro,
      collarFloorBps: o.collarFloorBps,
      collarLiqBufferBps: o.collarLiqBufferBps,
      trancheTailDebtMicro: o.trancheTailDebtMicro,
      lastCumTailFundingQ64: o.lastCumTailFundingQ64,
      lockedOrderLots: o.lockedOrderLots,
    })),
  };
}

export function fromDecodedSdkGlobal(global: GlobalConfigAccount): SpanGlobalConfigInput {
  const jitoRateBps = Number((global.jitosolExchangeRateQ64 * 10_000n) >> 64n);
  return {
    groupSpotPriceMicro: [
      global.groupSpotPriceQ64[0] >> 64n,
      global.groupSpotPriceQ64[1] >> 64n,
      global.groupSpotPriceQ64[2] >> 64n,
    ],
    groupMaintRadiusBps: global.groupMaintRadiusBps,
    groupInitRadiusBps: global.groupInitRadiusBps,
    jitoRateBps: Math.max(10_000, Math.min(20_000, jitoRateBps)),
    solMaintWeightBps: global.solMaintWeightBps,
    solInitWeightBps: global.solInitWeightBps,
    jitosolMaintWeightBps: global.jitosolMaintWeightBps,
    jitosolInitWeightBps: global.jitosolInitWeightBps,
    groupImpliedVolBps: global.groupImpliedVolBps,
    solLazerFeedId: global.solLazerFeedId,
  };
}

function selectWorstRiskGroup(
  groupReqs: readonly [bigint, bigint, bigint],
  perpGroupMask: readonly [boolean, boolean, boolean],
): number {
  const anyPerp = perpGroupMask[0] || perpGroupMask[1] || perpGroupMask[2];
  let bestGroup = 0;
  let bestReq = -1n;
  for (let g = 0; g < 3; g++) {
    if (anyPerp && !perpGroupMask[g]) continue;
    if (groupReqs[g]! > bestReq) {
      bestReq = groupReqs[g]!;
      bestGroup = g;
    }
  }
  return bestGroup;
}

/** Evaluate full SPAN health using `@meridian/sdk`'s exact BigInt evaluator. */
export function evaluateDecodedAccountSpanHealth(
  global: GlobalConfigAccount,
  marginPubkey: string,
  margin: MarginAccountData,
  nowTsS: bigint,
  isMaintenance = true,
  markets: readonly MarketStateAccount[] = [],
): SpanHealthEvaluation {
  const summary = sdkEvaluateMarginSpan(global, margin, nowTsS, isMaintenance, markets);
  const g0 = summary.groupDetails[0]!.requiredMarginMicro;
  const g1 = summary.groupDetails[1]!.requiredMarginMicro;
  const g2 = summary.groupDetails[2]!.requiredMarginMicro;
  const perpMask: [boolean, boolean, boolean] = [false, false, false];
  for (const p of margin.perpPositions) {
    if (p.isActive && p.baseLots !== 0n && p.riskGroupId >= 0 && p.riskGroupId < 3) {
      perpMask[p.riskGroupId as 0 | 1 | 2] = true;
    }
  }
  const worstGroup = selectWorstRiskGroup([g0, g1, g2], perpMask);

  return {
    marginPubkey,
    ownerPubkey: margin.owner,
    healthMaintBps: summary.healthBps > 1_000_000n ? 1_000_000 : Number(summary.healthBps),
    equityMicro: summary.equityMicro,
    weightedCollateralMicro: summary.weightedCollateralMicro,
    unrealizedPnlMicro: summary.unrealizedPnlMicro,
    unwarmedAnomalyProfitMicro: summary.unwarmedAnomalyProfitMicro,
    totalMaintReqMicro: summary.totalMarginReqMicro,
    groupMaintReqsMicro: [g0, g1, g2],
    macroReqMicro: summary.macroReqMicro,
    worstGroup,
  };
}

export function evaluateMarginAccountSpanHealth(
  global: SpanGlobalConfigInput,
  margin: SpanMarginAccountInput,
  nowTsS: bigint,
  isMaintenance = true,
  marketMarksMicro?: ReadonlyMap<number, bigint>,
  marketsById?: ReadonlyMap<number, MarketStateAccount>,
): SpanHealthEvaluation {
  const solSpotMicro = global.groupSpotPriceMicro[0] > 1n ? global.groupSpotPriceMicro[0] : 1n;
  const solW = isMaintenance ? global.solMaintWeightBps : global.solInitWeightBps;
  const jitoW = isMaintenance ? global.jitosolMaintWeightBps : global.jitosolInitWeightBps;
  const lockedUsdc = margin.lockedOrderUsdcMicro ?? 0n;

  const weightedCollateralMicro = sdkValueCollateralConservativeMicro({
    usdcMicro: margin.usdcBalanceMicro + lockedUsdc,
    solLamports: margin.solLamports,
    jitosolLamports: margin.jitosolLamports,
    solMarkMicro: solSpotMicro,
    solConfBps: 20,
    solEmaMicro: solSpotMicro,
    jitoRateBps: global.jitoRateBps,
    jitoDexBps: global.jitoRateBps,
    solWeightBps: solW,
    jitoWeightBps: jitoW,
  });

  let unrealizedPnlMicro = 0n;
  const groupReqs: [bigint, bigint, bigint] = [0n, 0n, 0n];
  let macroReqMicro = lockedUsdc;
  const allMarketsList = marketsById ? Array.from(marketsById.values()) : [];
  const globalLike =
    allMarketsList.length > 0
      ? ({
          groupSpotPriceQ64: [
            global.groupSpotPriceMicro[0] << 64n,
            global.groupSpotPriceMicro[1] << 64n,
            global.groupSpotPriceMicro[2] << 64n,
          ],
          groupMaintRadiusBps: [
            global.groupMaintRadiusBps[0],
            global.groupMaintRadiusBps[1],
            global.groupMaintRadiusBps[2],
          ],
          groupInitRadiusBps: [
            global.groupInitRadiusBps[0],
            global.groupInitRadiusBps[1],
            global.groupInitRadiusBps[2],
          ],
          groupImpliedVolBps: [
            global.groupImpliedVolBps?.[0] ?? 0,
            global.groupImpliedVolBps?.[1] ?? 0,
            global.groupImpliedVolBps?.[2] ?? 0,
          ],
          solLazerFeedId: global.solLazerFeedId ?? 6,
        } as unknown as GlobalConfigAccount)
      : null;

  for (let g = 0; g < 3; g++) {
    const gSpot = global.groupSpotPriceMicro[g]! > 1n ? global.groupSpotPriceMicro[g]! : 1n;
    const baseRadiusBps = isMaintenance
      ? global.groupMaintRadiusBps[g]!
      : global.groupInitRadiusBps[g]!;
    const impliedVolBps = global.groupImpliedVolBps?.[g] ?? 0;
    const radiusBps = globalLike
      ? computeGroupEffectiveRadiusBps(globalLike, g, allMarketsList, nowTsS, isMaintenance)
      : sdkEffectiveStressRadiusBps(baseRadiusBps, impliedVolBps, isMaintenance);

    const perps: SpanPerpSlotInput[] = [];
    let contingentStandaloneReq = 0n;
    for (const p of margin.perpPositions) {
      const isContSlot = Boolean(p.isContingentSlot);
      const hasEscrowedRpnl = isContSlot && (p.realizedPnlMicro ?? 0n) !== 0n;
      if (
        p.isActive &&
        p.riskGroupId === g &&
        (p.baseLots !== 0n || p.quoteEntryMicroUsdc !== 0n || hasEscrowedRpnl)
      ) {
        const liveMkt = marketsById?.get(p.marketId);
        const isMicroSlot = Boolean(liveMkt?.isMicroSlab) || p.marketId >= 0x8000;
        let contingentUnresolved = isMicroSlot;
        if (liveMkt && liveMkt.isContingentPerp) {
          const evMkt = marketsById?.get(liveMkt.contingentEventMarketId);
          if (
            evMkt &&
            evMkt.instrumentKind === INSTRUMENT_BINARY_OUTCOME &&
            evMkt.marketStatus === MARKET_STATUS_RESOLVED
          ) {
            const condMet =
              liveMkt.contingentTriggerOutcome === 1
                ? evMkt.resolvedOutcomeBps === 10_000
                : liveMkt.contingentTriggerOutcome === 2
                  ? evMkt.resolvedOutcomeBps === 0
                  : false;
            if (!condMet) {
              continue; // Resolved AGAINST: exact $0.00 PnL and 0 req!
            }
          } else {
            contingentUnresolved = true;
          }
        } else if (!liveMkt && isContSlot) {
          contingentUnresolved = true;
        }
        const isLiveProbWeighted =
          liveMkt !== undefined &&
          liveMkt.instrumentKind !== INSTRUMENT_BINARY_OUTCOME &&
          liveMkt.eqOp === EQ_OP_PROB_WEIGHTED &&
          allMarketsList.some(
            (m) =>
              m.marketId === liveMkt.eqLinkedEventMktId &&
              m.instrumentKind === INSTRUMENT_BINARY_OUTCOME,
          );
        const liveMarkFromMkt =
          liveMkt && liveMkt.instrumentKind !== INSTRUMENT_BINARY_OUTCOME
            ? resolvePerpMarkMicro(
                liveMkt,
                p.cachedMarkPriceMicroUsdc << 64n,
                gSpot,
                allMarketsList,
              )
            : undefined;
        // `[P1-3]`, `[G3.5-P2-2]`, `[G3.8c-P1-3c]`: Live derived `PROB_WEIGHTED` mark takes precedence
        // over stale cached `marketMarksMicro`, matching Rust `clearing.rs::resolve_perp_mark_micro`!
        const markMicro = isLiveProbWeighted
          ? liveMarkFromMkt!
          : (marketMarksMicro?.get(p.marketId) ??
            liveMarkFromMkt ??
            (gSpot > 0n ? gSpot : p.cachedMarkPriceMicroUsdc > 0n ? p.cachedMarkPriceMicroUsdc : 1n));
        let slotPnl =
          p.baseLots * markMicro +
          p.quoteEntryMicroUsdc +
          (isContSlot && !isMicroSlot ? (p.realizedPnlMicro ?? 0n) : 0n);
        if (
          p.baseLots !== 0n &&
          (!isContSlot || isMicroSlot) &&
          liveMkt &&
          !liveMkt.isContingentPerp &&
          p.lastCumFundingQ64 !== undefined
        ) {
          const curCum = p.baseLots > 0n ? liveMkt.cumFundingLongQ64 : liveMkt.cumFundingShortQ64;
          slotPnl -= computePerpFundingOwedMicro(
            p.baseLots,
            curCum - p.lastCumFundingQ64,
          );
        }
        unrealizedPnlMicro += contingentUnresolved ? (slotPnl < 0n ? slotPnl : 0n) : slotPnl;
        if (p.baseLots !== 0n) {
          const oiMult = Math.max(isMaintenance ? p.oiMultMaintBps : p.oiMultInitBps, 10_000);
          // `[G3.8c-P1-3c]`: Check `isEquationMarket` BEFORE `contingentUnresolved` (matching Rust `clearing.rs:1566-1587` & `codecs.ts`)!
          if (liveMkt && liveMkt.isEquationMarket) {
            contingentStandaloneReq += computeEquationPerpStandaloneReqMicro(
              liveMkt,
              p.baseLots,
              markMicro,
              Math.max(100, radiusBps),
              oiMult,
              allMarketsList,
              isMaintenance,
            );
          } else if (isMicroSlot) {
            // Gate 5 `#7` (`R2`): Micro-slab standalone `20% IM / 10% MM` floor (`max(r, 2000/1000)`) matching Rust `clearing.rs:1635`!
            const absLots = p.baseLots < 0n ? -p.baseLots : p.baseLots;
            const notMicro = absLots * (markMicro > 1n ? markMicro : 1n);
            const microFloorBps = isMaintenance ? 1_000 : 2_000;
            const microRadius = Math.max(Math.max(100, radiusBps), microFloorBps);
            contingentStandaloneReq +=
              (notMicro * BigInt(microRadius) * BigInt(oiMult)) / 100_000_000n;
          } else if (contingentUnresolved) {
            const absLots = p.baseLots < 0n ? -p.baseLots : p.baseLots;
            const notMicro = absLots * (markMicro > 1n ? markMicro : 1n);
            contingentStandaloneReq +=
              (notMicro * BigInt(Math.max(100, radiusBps)) * BigInt(oiMult)) / 100_000_000n;
          } else {
            perps.push({ ...p, cachedMarkPriceMicroUsdc: markMicro });
          }
        }
      }
    }

    const outcomes: SpanOutcomeSlotInput[] = [];
    for (const o of margin.outcomePositions) {
      const isMacroCorner = o.riskGroupId >= 3 || o.strikePriceMicroUsdc < 2_000_000n;
      if (o.isActive && o.riskGroupId === g && !isMacroCorner) {
        const rawMkt = marketsById?.get(o.marketId);
        const liveMkt = rawMkt && rawMkt.instrumentKind === INSTRUMENT_BINARY_OUTCOME ? rawMkt : undefined;
        const driftedFloorBps =
          o.isTranchedCollar
            ? liveMkt && o.trancheTailDebtMicro !== undefined
              ? computeLiveCollarDrift({
                  yesLots: o.yesLots,
                  collarFloorBps: o.collarFloorBps ?? 0,
                  collarLiqBufferBps: o.collarLiqBufferBps ?? 200,
                  trancheTraderCollateralMicro: o.remainingTraderCollMicro,
                  trancheTailDebtMicro: o.trancheTailDebtMicro,
                  lastCumTailFundingQ64: o.lastCumTailFundingQ64 ?? 0n,
                  marketCumTailFundingQ64: liveMkt.cumTailFundingQ64,
                }).driftedFloorBps
              : o.collarFloorBps ?? 0
            : 0;

        if (liveMkt && liveMkt.marketStatus === MARKET_STATUS_RESOLVED) {
          const resBps = Math.min(10_000, liveMkt.resolvedOutcomeBps);
          const yesL = o.yesLots > 0n ? o.yesLots : 0n;
          const noL = o.noLots > 0n ? o.noLots : 0n;
          if (o.isTranchedCollar) {
            unrealizedPnlMicro +=
              yesL * BigInt(Math.max(0, resBps - driftedFloorBps)) * 100n +
              noL * BigInt(10_000 - resBps) * 100n;
          } else {
            unrealizedPnlMicro +=
              yesL * BigInt(resBps) * 100n + noL * BigInt(10_000 - resBps) * 100n;
          }
          continue;
        }

        const markProbBps = liveMkt
          ? Math.max(1, Math.min(9_999, q64ToBpsFloor(liveMkt.markPriceQ64)))
          : Math.max(1, Math.min(9_999, o.cachedMarkProbBps || 5_000));
        const effExpiryTsS = liveMkt ? liveMkt.expiryTsS : o.expiryTsS;

        let collarMark = 0n;
        if (o.isTranchedCollar) {
          const yesL = o.yesLots > 0n ? o.yesLots : 0n;
          collarMark =
            driftedFloorBps > 0
              ? yesL * BigInt(Math.max(0, markProbBps - driftedFloorBps)) * 100n
              : o.remainingTraderCollMicro;
          unrealizedPnlMicro += collarMark;
        } else {
          const yesL = o.yesLots > 0n ? o.yesLots : 0n;
          const noL = o.noLots > 0n ? o.noLots : 0n;
          const spotMark =
            yesL * BigInt(markProbBps) * 100n + noL * BigInt(10_000 - markProbBps) * 100n;
          unrealizedPnlMicro += spotMark;
        }

        if (effExpiryTsS > 0n && nowTsS >= effExpiryTsS) {
          macroReqMicro += outcomeTwoCornerLossMicro({
            yesLots: o.yesLots,
            noLots: o.noLots,
            strikePriceMicro: o.strikePriceMicroUsdc,
            markProbBps,
            collarFloorBps: driftedFloorBps,
            phiZBps: o.cachedPhiZBps,
            expiryTsS: effExpiryTsS,
            comparisonOp: o.comparisonOp,
            isTranchedCollar: o.isTranchedCollar,
            remainingTraderCollMicro: collarMark,
          });
          continue;
        }

        outcomes.push({
          ...o,
          cachedMarkProbBps: markProbBps,
          collarFloorBps: driftedFloorBps,
          expiryTsS: effExpiryTsS,
          remainingTraderCollMicro: o.isTranchedCollar ? collarMark : o.remainingTraderCollMicro,
        });
      }
    }

    if (perps.length > 0 || outcomes.length > 0) {
      groupReqs[g] =
        evaluateGroupSpanLossMicro({
          spotMicro: gSpot,
          stressRadiusBps: Math.max(100, radiusBps),
          nowTsS,
          perps,
          outcomes,
          isMaintenance,
        }) + contingentStandaloneReq;
    } else {
      groupReqs[g] = contingentStandaloneReq;
    }
  }

  for (const o of margin.outcomePositions) {
    const isMacroCorner = o.riskGroupId >= 3 || o.strikePriceMicroUsdc < 2_000_000n;
    if (o.isActive && isMacroCorner) {
      const rawMkt = marketsById?.get(o.marketId);
      const liveMkt = rawMkt && rawMkt.instrumentKind === INSTRUMENT_BINARY_OUTCOME ? rawMkt : undefined;
      const driftedFloorBps =
        o.isTranchedCollar
          ? liveMkt && o.trancheTailDebtMicro !== undefined
            ? computeLiveCollarDrift({
                yesLots: o.yesLots,
                collarFloorBps: o.collarFloorBps ?? 0,
                collarLiqBufferBps: o.collarLiqBufferBps ?? 200,
                trancheTraderCollateralMicro: o.remainingTraderCollMicro,
                trancheTailDebtMicro: o.trancheTailDebtMicro,
                lastCumTailFundingQ64: o.lastCumTailFundingQ64 ?? 0n,
                marketCumTailFundingQ64: liveMkt.cumTailFundingQ64,
              }).driftedFloorBps
            : o.collarFloorBps ?? 0
          : 0;
      if (liveMkt && liveMkt.marketStatus === MARKET_STATUS_RESOLVED) {
        const resBps = Math.min(10_000, liveMkt.resolvedOutcomeBps);
        const yesL = o.yesLots > 0n ? o.yesLots : 0n;
        const noL = o.noLots > 0n ? o.noLots : 0n;
        if (o.isTranchedCollar) {
          unrealizedPnlMicro +=
            yesL * BigInt(Math.max(0, resBps - driftedFloorBps)) * 100n +
            noL * BigInt(10_000 - resBps) * 100n;
        } else {
          unrealizedPnlMicro +=
            yesL * BigInt(resBps) * 100n + noL * BigInt(10_000 - resBps) * 100n;
        }
        continue;
      }
      const markProbBps = liveMkt
        ? Math.max(1, Math.min(9_999, q64ToBpsFloor(liveMkt.markPriceQ64)))
        : Math.max(1, Math.min(9_999, o.cachedMarkProbBps || 5_000));
      if (o.isTranchedCollar) {
        const yesL = o.yesLots > 0n ? o.yesLots : 0n;
        const collarMark =
          driftedFloorBps > 0
            ? yesL * BigInt(Math.max(0, markProbBps - driftedFloorBps)) * 100n
            : o.remainingTraderCollMicro;
        unrealizedPnlMicro += collarMark;
        macroReqMicro += collarMark;
      } else {
        const yesL = o.yesLots > 0n ? o.yesLots : 0n;
        const noL = o.noLots > 0n ? o.noLots : 0n;
        const spotMark =
          yesL * BigInt(markProbBps) * 100n + noL * BigInt(10_000 - markProbBps) * 100n;
        const minCorner = (yesL < noL ? yesL : noL) * 1_000_000n;
        const cornerLoss = spotMark > minCorner ? spotMark - minCorner : 0n;
        unrealizedPnlMicro += spotMark;
        macroReqMicro += cornerLoss;
      }
    }
  }

  // Invention #4B: Deduct linearly-unwarmed anomaly cooldown profit strictly on Initial Margin
  // (`!isMaintenance`), NEVER on Maintenance Margin (`0` grief liquidations!).
  let unwarmedAnomalyProfitMicro = 0n;
  if (!isMaintenance && marketsById) {
    const mask = margin.anomalyProfitMask ?? 0;
    for (let i = 0; i < margin.perpPositions.length; i++) {
      const p = margin.perpPositions[i]!;
      const armed = Boolean(p.isAnomalyProfitSlot) || (mask & (1 << i)) !== 0;
      if (!p.isActive && !armed) continue;
      const pm = marketsById.get(p.marketId);
      if (!pm || pm.instrumentKind === INSTRUMENT_BINARY_OUTCOME || pm.isContingentPerp || pm.isMicroSlab) continue;
      const remS = BigInt(computeAnomalyCooldownRemainingS(pm, nowTsS));
      if (remS <= 0n) continue;
      let upnlPos = 0n;
      if (p.isActive && p.baseLots !== 0n) {
        // `[G3.8d-P2-1]`: Resolve live `PROB_WEIGHTED` mark (matching Rust `clearing.rs:256`)!
        const resolvedMark = resolvePerpMarkMicro(pm, pm.markPriceQ64, 0n, allMarketsList);
        const markMicro = resolvedMark > 1n ? resolvedMark : 1n;
        const curCum = p.baseLots >= 0n ? pm.cumFundingLongQ64 : pm.cumFundingShortQ64;
        const pendingOwed =
          p.lastCumFundingQ64 !== undefined
            ? computePerpFundingOwedMicro(p.baseLots, curCum - p.lastCumFundingQ64)
            : 0n;
        const rawUpnl = p.baseLots * markMicro + p.quoteEntryMicroUsdc - pendingOwed;
        if (rawUpnl > 0n) upnlPos = rawUpnl;
      }
      const rpnlPos = armed && (p.realizedPnlMicro ?? 0n) > 0n ? (p.realizedPnlMicro ?? 0n) : 0n;
      const combined = upnlPos + rpnlPos;
      if (combined > 0n) {
        unwarmedAnomalyProfitMicro += (combined * remS) / BigInt(ANOMALY_COOLDOWN_SEC);
      }
    }
  }
  const adjUnrealizedPnlMicro = unrealizedPnlMicro - unwarmedAnomalyProfitMicro;

  const totalMaintReqMicro = groupReqs[0] + groupReqs[1] + groupReqs[2] + macroReqMicro;
  const healthMaintBps = computeAccountHealthBps(
    weightedCollateralMicro,
    adjUnrealizedPnlMicro,
    totalMaintReqMicro,
  );
  const equityMicro = weightedCollateralMicro + adjUnrealizedPnlMicro;

  const perpMask: [boolean, boolean, boolean] = [false, false, false];
  for (const p of margin.perpPositions) {
    if (p.isActive && p.baseLots !== 0n && p.riskGroupId >= 0 && p.riskGroupId < 3) {
      perpMask[p.riskGroupId as 0 | 1 | 2] = true;
    }
  }
  const worstGroup = selectWorstRiskGroup(groupReqs, perpMask);

  return {
    marginPubkey: margin.marginPubkey,
    ownerPubkey: margin.ownerPubkey,
    healthMaintBps,
    equityMicro,
    weightedCollateralMicro,
    unrealizedPnlMicro: adjUnrealizedPnlMicro,
    unwarmedAnomalyProfitMicro,
    totalMaintReqMicro,
    groupMaintReqsMicro: groupReqs,
    macroReqMicro,
    worstGroup,
  };
}

export function solveGroupPartialLiquidationSliceBps(params: {
  readonly equityMicro: bigint;
  readonly totalMaintReqMicro: bigint;
  readonly targetGroupMaintMicro: bigint;
  readonly targetGroupNotionalMicro: bigint;
  readonly liqFeeBps?: number;
}): number {
  return sdkSolveSliceBps({
    equityMicro: params.equityMicro,
    totalMaintReqMicro: params.totalMaintReqMicro,
    targetGroupMaintMicro: params.targetGroupMaintMicro,
    targetGroupNotionalMicro: params.targetGroupNotionalMicro,
    liqFeeBps: params.liqFeeBps ?? 50,
  });
}

/** Encode `LiquidatePartialSpan` (`0x20`, 10 bytes exact) via `@meridian/sdk`. */
export function encodeLiquidatePartialSpanIx(targetGroup: number, maxLots: bigint): Uint8Array {
  if (targetGroup < 0 || targetGroup > 255) {
    throw new RangeError(`Invalid targetGroup ${targetGroup}`);
  }
  if (maxLots < 0n) {
    throw new RangeError("maxLots must be >= 0");
  }
  return sdkEncodeLiquidatePartialSpanIx({ targetGroup, maxLots });
}

/** Compact binary Min-Heap ordered by `healthMaintBps` ascending. */
export class SpanHealthMinHeap {
  private heap: SpanHealthEvaluation[] = [];

  get size(): number {
    return this.heap.length;
  }

  clear(): void {
    this.heap.length = 0;
  }

  push(item: SpanHealthEvaluation): void {
    this.heap.push(item);
    this.siftUp(this.heap.length - 1);
  }

  peek(): SpanHealthEvaluation | undefined {
    return this.heap[0];
  }

  pop(): SpanHealthEvaluation | undefined {
    if (this.heap.length === 0) return undefined;
    const top = this.heap[0]!;
    const last = this.heap.pop()!;
    if (this.heap.length > 0) {
      this.heap[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  private siftUp(idx: number): void {
    let i = idx;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.heap[parent]!.healthMaintBps <= this.heap[i]!.healthMaintBps) break;
      const tmp = this.heap[parent]!;
      this.heap[parent] = this.heap[i]!;
      this.heap[i] = tmp;
      i = parent;
    }
  }

  private siftDown(idx: number): void {
    let i = idx;
    const len = this.heap.length;
    while (true) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let smallest = i;
      if (left < len && this.heap[left]!.healthMaintBps < this.heap[smallest]!.healthMaintBps) {
        smallest = left;
      }
      if (right < len && this.heap[right]!.healthMaintBps < this.heap[smallest]!.healthMaintBps) {
        smallest = right;
      }
      if (smallest === i) break;
      const tmp = this.heap[i]!;
      this.heap[i] = this.heap[smallest]!;
      this.heap[smallest] = tmp;
      i = smallest;
    }
  }
}

/**
 * Group-Proportional SPAN Partial Liquidator (`0x20`).
 */
export class SpanLiquidator {
  private readonly minHeap = new SpanHealthMinHeap();
  public totalLiquidationsBuilt = 0;

  refreshAccounts(
    global: SpanGlobalConfigInput,
    accounts: readonly SpanMarginAccountInput[],
    nowTsS: bigint,
    marketMarksMicro?: ReadonlyMap<number, bigint>,
    marketsById?: ReadonlyMap<number, MarketStateAccount>,
  ): SpanHealthEvaluation[] {
    this.minHeap.clear();
    const evaluations: SpanHealthEvaluation[] = [];
    for (const acct of accounts) {
      const ev = evaluateMarginAccountSpanHealth(
        global,
        acct,
        nowTsS,
        true,
        marketMarksMicro,
        marketsById,
      );
      this.minHeap.push(ev);
      evaluations.push(ev);
    }
    return evaluations;
  }

  planUnderwaterLiquidations(
    global: SpanGlobalConfigInput,
    accounts: readonly SpanMarginAccountInput[],
    nowTsS: bigint,
    fallbackMarketIdByGroup: ReadonlyMap<number, number> = new Map(),
    marketMarksMicro?: ReadonlyMap<number, bigint>,
    marketsById?: ReadonlyMap<number, MarketStateAccount>,
  ): PartialLiquidationPlan[] {
    const accountByPubkey = new Map<string, SpanMarginAccountInput>();
    for (const a of accounts) {
      accountByPubkey.set(a.marginPubkey, a);
    }

    const evaluations = this.refreshAccounts(
      global,
      accounts,
      nowTsS,
      marketMarksMicro,
      marketsById,
    );
    const plans: PartialLiquidationPlan[] = [];
    const plannedPubkeys = new Set<string>();

    const collectExtraMarketIds = (margin: SpanMarginAccountInput, targetMarketId: number): number[] => {
      const ids = new Set<number>();
      for (const p of margin.perpPositions) {
        if (
          p.isActive ||
          p.baseLots !== 0n ||
          p.quoteEntryMicroUsdc !== 0n ||
          (p.isContingentSlot && (p.realizedPnlMicro ?? 0n) !== 0n) ||
          (p.lockedBidLots ?? 0n) !== 0n ||
          (p.lockedAskLots ?? 0n) !== 0n
        ) {
          if (p.marketId !== targetMarketId) ids.add(p.marketId);
          const pm = marketsById?.get(p.marketId);
          if (pm && pm.isContingentPerp && pm.contingentEventMarketId !== targetMarketId) {
            ids.add(pm.contingentEventMarketId);
          }
          if (pm && pm.isProbWeightedEquation && pm.eqLinkedEventMktId > 0 && pm.eqLinkedEventMktId !== targetMarketId) {
            ids.add(pm.eqLinkedEventMktId);
          }
        }
      }
      for (const o of margin.outcomePositions) {
        if (
          o.isActive ||
          o.yesLots !== 0n ||
          o.noLots !== 0n ||
          (o.lockedOrderLots ?? 0n) !== 0n ||
          (o.trancheTailDebtMicro ?? 0n) !== 0n ||
          o.remainingTraderCollMicro !== 0n
        ) {
          if (o.marketId !== targetMarketId) ids.add(o.marketId);
        }
      }
      return Array.from(ids).sort((a, b) => a - b);
    };

    const allMarketsList = marketsById ? Array.from(marketsById.values()) : [];

    // 1. Primary MinHeap pass: SPAN underwater (`healthMaintBps < 10_000`)
    while (true) {
      const top = this.minHeap.peek();
      if (!top || top.healthMaintBps >= 10_000) break;
      this.minHeap.pop();

      const margin = accountByPubkey.get(top.marginPubkey);
      if (!margin) continue;

      // `[P0-05]` + `[G3.5-P2-2]`: Debt-free `1x` holders (`0` non-zero Perps and non-negative realized cash) are NEVER SPAN-liquidated
      const hasNonzeroPerp = margin.perpPositions.some((p) => p.isActive && p.baseLots !== 0n);
      const realizedCashMicro = margin.usdcBalanceMicro + (margin.lockedOrderUsdcMicro ?? 0n);
      if (!hasNonzeroPerp && realizedCashMicro >= 0n) {
        continue;
      }

      const targetGroup = top.worstGroup;
      const gSpot = global.groupSpotPriceMicro[targetGroup]! > 1n ? global.groupSpotPriceMicro[targetGroup]! : 1n;
      const gReq = top.groupMaintReqsMicro[targetGroup]!;
      const canSeizeDeficitCollateral =
        realizedCashMicro < 0n &&
        (margin.solLamports > 0n || margin.jitosolLamports > 0n);
      if (gReq <= 0n && !canSeizeDeficitCollateral) {
        continue;
      }

      let groupNotionalMicro = 0n;
      let targetMarketId: number | undefined = undefined;
      let maxAbsPerpLots = 0n;

      for (const p of margin.perpPositions) {
        if (p.isActive && p.riskGroupId === targetGroup && p.baseLots !== 0n) {
          const absLots = p.baseLots < 0n ? -p.baseLots : p.baseLots;
          // `[G3.8d-P2-1]`: Resolve live `PROB_WEIGHTED` mark (matching Rust `clearing.rs:2146`)!
          const liveMkt = marketsById?.get(p.marketId);
          const isLiveProbWeighted =
            liveMkt !== undefined &&
            liveMkt.instrumentKind !== INSTRUMENT_BINARY_OUTCOME &&
            liveMkt.eqOp === EQ_OP_PROB_WEIGHTED &&
            allMarketsList.some(
              (m) =>
                m.marketId === liveMkt.eqLinkedEventMktId &&
                m.instrumentKind === INSTRUMENT_BINARY_OUTCOME,
            );
          const liveMktPx =
            liveMkt && liveMkt.instrumentKind !== INSTRUMENT_BINARY_OUTCOME
              ? resolvePerpMarkMicro(
                  liveMkt,
                  p.cachedMarkPriceMicroUsdc << 64n,
                  gSpot,
                  allMarketsList,
                )
              : undefined;
          const mPx = isLiveProbWeighted
            ? liveMktPx!
            : (marketMarksMicro?.get(p.marketId) ??
              liveMktPx ??
              (gSpot > 0n ? gSpot : p.cachedMarkPriceMicroUsdc > 0n ? p.cachedMarkPriceMicroUsdc : 1n));
          groupNotionalMicro += absLots * mPx;
          if (absLots > maxAbsPerpLots) {
            maxAbsPerpLots = absLots;
            targetMarketId = p.marketId;
          }
        }
      }

      let maxOutcomeLots = 0n;
      for (const o of margin.outcomePositions) {
        if (o.isActive && o.riskGroupId === targetGroup && !o.isTranchedCollar) {
          const absY = o.yesLots < 0n ? -o.yesLots : o.yesLots;
          const absN = o.noLots < 0n ? -o.noLots : o.noLots;
          if (absY + absN > maxOutcomeLots) {
            maxOutcomeLots = absY + absN;
          }
          if (targetMarketId === undefined) {
            targetMarketId = o.marketId;
          }
        }
      }

      if (targetMarketId === undefined) {
        targetMarketId = fallbackMarketIdByGroup.get(targetGroup) ?? 0;
      }

      const sliceBps =
        gReq > 0n
          ? solveGroupPartialLiquidationSliceBps({
              equityMicro: top.equityMicro,
              totalMaintReqMicro: top.totalMaintReqMicro,
              targetGroupMaintMicro: gReq,
              targetGroupNotionalMicro: groupNotionalMicro,
              liqFeeBps: 50,
            })
          : 10_000;
      if (sliceBps <= 0) continue;

      const baseForMax = maxAbsPerpLots > 0n ? maxAbsPerpLots : maxOutcomeLots;
      const computedMaxLots =
        baseForMax > 0n ? (baseForMax * BigInt(sliceBps) + 9_999n) / 10_000n : 1n;
      const maxLots = computedMaxLots > 0n ? computedMaxLots : 1n;

      const targetMktState = marketsById?.get(targetMarketId);
      const isMicroSlab = Boolean(targetMktState?.isMicroSlab) || targetMarketId >= 0x8000;
      const isMicroSlabIsolated = targetMktState
        ? Boolean(targetMktState.isMicroSlabIsolated)
        : targetMarketId >= 0x8000;
      this.totalLiquidationsBuilt += 1;
      plannedPubkeys.add(margin.marginPubkey);
      plans.push({
        action: "span-partial",
        liquidateeMarginPubkey: margin.marginPubkey,
        targetGroup,
        targetMarketId,
        healthBeforeBps: top.healthMaintBps,
        sliceBps,
        maxLots,
        ixData: encodeLiquidatePartialSpanIx(targetGroup, maxLots),
        needsJuniorTailVault:
          !isMicroSlab &&
          margin.outcomePositions.some(
            (o) => o.isActive && o.isTranchedCollar && o.marketId === targetMarketId,
          ),
        isMicroSlab,
        isMicroSlabIsolated,
        extraMarketIds: collectExtraMarketIds(margin, targetMarketId),
      });
    }

    // 2. Kill-Shot #4: Dedicated Collar Stop-Liquidation (`0x24 LiquidateCollarStop`) when `markProbBps <= driftedFloorBps + liqBufferBps`
    //    AND `[P1-5]` / Kill-Shot #2: `0 bps`-Penalty Multi-Asset Negative-USDC Deficit Conversion (`usdcBalanceMicro < 0` w/ SOL/JitoSOL)
    for (const ev of evaluations) {
      if (plannedPubkeys.has(ev.marginPubkey)) continue;
      const margin = accountByPubkey.get(ev.marginPubkey);
      if (!margin) continue;

      // Check Collar Stop-Liquidation first -> emit permissionless `0x24 LiquidateCollarStop`
      let collarStopSlot: SpanOutcomeSlotInput | undefined = undefined;
      let collarStopSlotIdx = 0;
      for (let slotIdx = 0; slotIdx < margin.outcomePositions.length; slotIdx++) {
        const o = margin.outcomePositions[slotIdx]!;
        if (!o.isActive || !o.isTranchedCollar || o.yesLots <= 0n || (o.collarFloorBps ?? 0) <= 0) {
          continue;
        }
        const rawMkt = marketsById?.get(o.marketId);
        const liveMkt = rawMkt && rawMkt.instrumentKind === INSTRUMENT_BINARY_OUTCOME ? rawMkt : undefined;
        if (liveMkt && liveMkt.marketStatus === MARKET_STATUS_RESOLVED) continue;
        // `[G3.5-P2-2]`: Mirror `clearing.rs:2529` & `2563` — pre-check `nowTsS < expiryTsS` & `vwapPrice300sBps <= driftedLiqBps`!
        const effExpiryTsS = liveMkt ? liveMkt.expiryTsS : o.expiryTsS;
        if (effExpiryTsS > 0n && nowTsS >= effExpiryTsS) continue;
        const markProbBps = liveMkt
          ? Math.max(1, Math.min(9_999, q64ToBpsFloor(liveMkt.markPriceQ64)))
          : Math.max(1, Math.min(9_999, o.cachedMarkProbBps || 5_000));
        const driftedLiqBps =
          liveMkt && o.trancheTailDebtMicro !== undefined
            ? computeLiveCollarDrift({
                yesLots: o.yesLots,
                collarFloorBps: o.collarFloorBps ?? 0,
                collarLiqBufferBps: o.collarLiqBufferBps ?? 200,
                trancheTraderCollateralMicro: o.remainingTraderCollMicro,
                trancheTailDebtMicro: o.trancheTailDebtMicro,
                lastCumTailFundingQ64: o.lastCumTailFundingQ64 ?? 0n,
                marketCumTailFundingQ64: liveMkt.cumTailFundingQ64,
              }).driftedLiqBps
            : Math.min(9_999, (o.collarFloorBps ?? 0) + (o.collarLiqBufferBps ?? 200));
        const vwapBps = liveMkt?.vwapPrice300sBps ?? 0;
        const vwapConfirmed = vwapBps === 0 || vwapBps <= driftedLiqBps;
        if (markProbBps <= driftedLiqBps && vwapConfirmed) {
          collarStopSlot = o;
          collarStopSlotIdx = slotIdx;
          break;
        }
      }

      if (collarStopSlot) {
        const targetGroup = collarStopSlot.riskGroupId < 3 ? collarStopSlot.riskGroupId : 0;
        const maxLots = collarStopSlot.yesLots > 0n ? collarStopSlot.yesLots : 1n;
        this.totalLiquidationsBuilt += 1;
        plannedPubkeys.add(margin.marginPubkey);
        plans.push({
          action: "collar-stop",
          outcomeSlotIdx: collarStopSlotIdx,
          liquidateeMarginPubkey: margin.marginPubkey,
          targetGroup,
          targetMarketId: collarStopSlot.marketId,
          healthBeforeBps: ev.healthMaintBps,
          sliceBps: 10_000,
          maxLots,
          ixData: sdkEncodeLiquidateCollarStopIx({ outcomeSlotIdx: collarStopSlotIdx, maxLots }),
          needsJuniorTailVault: true,
          extraMarketIds: collectExtraMarketIds(margin, collarStopSlot.marketId),
        });
        continue;
      }

      // `[P1-5]`, `[G3.5-P2-2]` & Kill-Shot #2: Healthy 100% JitoSOL/SOL account with realized negative-USDC deficit
      // (`usdcBalanceMicro + lockedOrderUsdcMicro < 0n`) -> `10 bps`-incentivized Spot Collateral Deficit Conversion!
      const realizedCashMicro = margin.usdcBalanceMicro + (margin.lockedOrderUsdcMicro ?? 0n);
      if (
        realizedCashMicro < 0n &&
        (margin.solLamports > 0n || margin.jitosolLamports > 0n)
      ) {
        const targetGroup = ev.worstGroup;
        const activePerpMkt = margin.perpPositions.find((p) => p.isActive)?.marketId;
        const targetMarketId = activePerpMkt ?? fallbackMarketIdByGroup.get(targetGroup) ?? 0;
        const sweepMktState = marketsById?.get(targetMarketId);
        const sweepIsMicroSlab = Boolean(sweepMktState?.isMicroSlab) || targetMarketId >= 0x8000;
        const sweepIsMicroIsolated = sweepMktState
          ? Boolean(sweepMktState.isMicroSlabIsolated)
          : targetMarketId >= 0x8000;
        this.totalLiquidationsBuilt += 1;
        plannedPubkeys.add(margin.marginPubkey);
        plans.push({
          action: "deficit-sweep",
          liquidateeMarginPubkey: margin.marginPubkey,
          targetGroup,
          targetMarketId,
          healthBeforeBps: ev.healthMaintBps,
          sliceBps: 0,
          maxLots: 1n,
          ixData: encodeLiquidatePartialSpanIx(targetGroup, 1n),
          needsJuniorTailVault: false,
          isMicroSlab: sweepIsMicroSlab,
          isMicroSlabIsolated: sweepIsMicroIsolated,
          extraMarketIds: collectExtraMarketIds(margin, targetMarketId),
        });
      }
    }

    return plans;
  }
}
