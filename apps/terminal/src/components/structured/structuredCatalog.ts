import type {
  StructuredGoalCategory,
  StructuredSeriesDto,
  StructuredTemplateKind,
} from "../../engine/stage3Types";
import {
  TEMPLATE_BASIS_TRADE,
  TEMPLATE_CLN,
  TEMPLATE_DCI,
  TEMPLATE_DELTA_NEUTRAL_YIELD,
  TEMPLATE_ETN,
  TEMPLATE_FIXED_YIELD,
  TEMPLATE_LEVERAGED_BOOSTER,
  TEMPLATE_MBASIS_SOL,
  TEMPLATE_PPN,
  TEMPLATE_RANGE_ACCRUAL,
  TEMPLATE_REVERSE_CONVERTIBLE,
  TEMPLATE_SHARK_FIN,
  TEMPLATE_SOL_AUTOCALLABLE,
  TEMPLATE_SOL_COVERED_CALL,
} from "../../engine/stage3Types";
import type { SegmentedOption } from "../shared/SegmentedControl";

export type StructuredGoalFilter = "all" | StructuredGoalCategory;

export const STRUCTURED_GOAL_TABS: readonly SegmentedOption<StructuredGoalFilter>[] = [
  { value: "all", label: "All (14)" },
  { value: "delta-neutral", label: "Delta-Neutral" },
  { value: "protected", label: "Protected" },
  { value: "covered", label: "Covered" },
  { value: "pro-custom", label: "Pro-Custom" },
];

export interface LazerStatusTransitionMeta {
  readonly status: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  readonly label: string;
  readonly trigger: string;
  readonly tone: "neutral" | "zenith" | "nadir" | "warn";
}

export const LAZER_STATUS_TRANSITIONS: readonly LazerStatusTransitionMeta[] = [
  { status: 0, label: "Initializing", trigger: "Series PDA created", tone: "neutral" },
  { status: 1, label: "Active", trigger: "OP-AMM / RFQ minting live", tone: "zenith" },
  { status: 2, label: "Autocalled Early", trigger: "Lazer spot >= autocall barrier", tone: "zenith" },
  { status: 3, label: "Knocked In", trigger: "Lazer spot <= KI floor", tone: "warn" },
  { status: 4, label: "Matured at Par", trigger: "Expiry reached cleanly", tone: "zenith" },
  { status: 5, label: "Breaker Unwound", trigger: "2x 8h negative funding streak", tone: "warn" },
  { status: 6, label: "Settled", trigger: "Final USDC payout locked", tone: "zenith" },
  { status: 7, label: "Knocked Out", trigger: "Lazer spot >= KO rebate barrier", tone: "warn" },
  { status: 8, label: "Credit Default", trigger: "3-of-5 TEE DCR event", tone: "nadir" },
  { status: 9, label: "Emergency Void", trigger: "Admin / oracle void", tone: "nadir" },
];

export const OPTION_STYLE_LABELS: Readonly<Record<0 | 1 | 2, string>> = {
  0: "European",
  1: "Binary Digital",
  2: "Knock-In Barrier",
};

export interface Phase1CatalogPreviewItem {
  id: string;
  seriesId: number;
  templateKind: StructuredTemplateKind;
  goal: StructuredGoalCategory;
  title: string;
  institutionalName: string;
  subtitle: string;
  savingsRangeLabel: string;
  legCount: number;
}

export const PHASE1_CATALOG_PREVIEW: readonly Phase1CatalogPreviewItem[] = [
  {
    id: "fixed-yield-lock",
    seriesId: 13,
    templateKind: TEMPLATE_FIXED_YIELD,
    goal: "delta-neutral",
    title: "Fixed-Yield Lock (Fund Swap)",
    institutionalName: "FIXED-YIELD-90D",
    subtitle: "Lock 11.8% fixed USD yield over 90 days via SOL basis + #8 SOL-FUND-SWAP",
    savingsRangeLabel: "58% OP-AMM savings",
    legCount: 3,
  },
  {
    id: "delta-neutral-carry",
    seriesId: 14,
    templateKind: TEMPLATE_DELTA_NEUTRAL_YIELD,
    goal: "delta-neutral",
    title: "Delta-Neutral Iron Condor",
    institutionalName: "DN-CONDOR-SOL",
    subtitle: "6/6-leg basis + Iron Condor earning 23.6% APR with 99% delta cancellation",
    savingsRangeLabel: "60% OP-AMM savings",
    legCount: 6,
  },
  {
    id: "principal-protected",
    seriesId: 6,
    templateKind: TEMPLATE_PPN,
    goal: "protected",
    title: "Principal-Protected Note",
    institutionalName: "PPN-SOL-100",
    subtitle: "100% USD principal floor at maturity plus call spread upside on SOL rallies",
    savingsRangeLabel: "60% OP-AMM savings",
    legCount: 3,
  },
  {
    id: "shark-fin",
    seriesId: 8,
    templateKind: TEMPLATE_SHARK_FIN,
    goal: "protected",
    title: "Yield-Enhancement Shark-Fin",
    institutionalName: "SHARK-FIN-SOL",
    subtitle: "Accelerated upside inside target band with 100% floor + 6.4% KO rebate",
    savingsRangeLabel: "52% OP-AMM savings",
    legCount: 3,
  },
  {
    id: "booster-2x",
    seriesId: 9,
    templateKind: TEMPLATE_LEVERAGED_BOOSTER,
    goal: "protected",
    title: "2x Leveraged Booster",
    institutionalName: "BOOSTER-2X-SOL",
    subtitle: "2x SOL upside participation up to $215 with Tranched Collar downside buffer",
    savingsRangeLabel: "40% OP-AMM savings",
    legCount: 4,
  },
  {
    id: "dual-currency",
    seriesId: 7,
    templateKind: TEMPLATE_DCI,
    goal: "covered",
    title: "Dual-Currency Swap",
    institutionalName: "DCI-SOL-USDC",
    subtitle: "Set a target $162 SOL buy price and earn 26.8% APR short-dated option yield",
    savingsRangeLabel: "46% OP-AMM savings",
    legCount: 2,
  },
  {
    id: "reverse-convertible",
    seriesId: 5,
    templateKind: TEMPLATE_REVERSE_CONVERTIBLE,
    goal: "covered",
    title: "High-Coupon Reverse Note",
    institutionalName: "REV-CONV-SOL",
    subtitle: "Paid 24.2% APR fixed coupon in USDC; converts to SOL only below $150 strike",
    savingsRangeLabel: "45% OP-AMM savings",
    legCount: 3,
  },
  {
    id: "range-accrual",
    seriesId: 12,
    templateKind: TEMPLATE_RANGE_ACCRUAL,
    goal: "covered",
    title: "Daily Range Accrual",
    institutionalName: "RANGE-ACC-SOL",
    subtitle: "Accrues 21.4% APR daily coupon for every day SOL stays inside $155–$210 corridor",
    savingsRangeLabel: "54% OP-AMM savings",
    legCount: 3,
  },
  {
    id: "direct-basis",
    seriesId: 4,
    templateKind: TEMPLATE_BASIS_TRADE,
    goal: "pro-custom",
    title: "Direct Basis Trade",
    institutionalName: "BASIS-DIRECT-SOL",
    subtitle: "Zero-lockup 1x spot + 1x short perp basis leg with atomic OP-AMM cross-margin",
    savingsRangeLabel: "56% OP-AMM savings",
    legCount: 2,
  },
  {
    id: "credit-linked",
    seriesId: 10,
    templateKind: TEMPLATE_CLN,
    goal: "pro-custom",
    title: "Credit-Linked Note (DCR)",
    institutionalName: "CLN-MERIDIAN",
    subtitle: "Protected yield backed by ecosystem solvency reserves",
    savingsRangeLabel: "19% OP-AMM savings",
    legCount: 2,
  },
  {
    id: "equation-etn",
    seriesId: 11,
    templateKind: TEMPLATE_ETN,
    goal: "pro-custom",
    title: "Equation & Vol ETN (SOL\u00B2)",
    institutionalName: "EQ-SOL2-ETN",
    subtitle: "1-click convex SOL\u00B2 exposure and realized variance replication inside Classic SPL",
    savingsRangeLabel: "31% OP-AMM savings",
    legCount: 2,
  },
];

export function formatStructuredSeriesSubtitle(
  series: Pick<StructuredSeriesDto, "templateKind" | "subtitle">,
  isDesk: boolean
): string {
  if (isDesk) return series.subtitle;
  if (series.templateKind === TEMPLATE_CLN || /\b(?:TEE|DCR)\b/i.test(series.subtitle)) {
    return "Protected yield backed by ecosystem solvency reserves";
  }
  return series.subtitle;
}

export interface PayoffPoint {
  shockPct: number;
  expirySpotUsd: number;
  payoutUsd: number;
  pnlUsd: number;
  returnPct: number;
}

export interface StructuredOutcomeCard {
  id: string;
  title: string;
  conditionLabel: string;
  payoutUsd: number;
  returnLabel: string;
  description: string;
  tone: "zenith" | "nadir" | "noon" | "neutral";
  isActive: boolean;
}

export function evalStructuredPayoutUsd(
  series: StructuredSeriesDto,
  depositUsd: number,
  expirySpotUsd: number
): number {
  const spotRef = Math.max(1, Number(series.spotRefMicro || "178400000") / 1_000_000);
  const strikeRaw = Number(series.strikePriceMicro || "0") / 1_000_000;
  const strike = strikeRaw > 0 ? strikeRaw : spotRef;
  const barrierKi = Number(series.barrierKiMicro || "0") / 1_000_000;
  const barrierKo = Number(series.knockOutBarrierMicro || "0") / 1_000_000;
  const autocall = Number(series.autocallBarrierMicro || "0") / 1_000_000;
  // Exact on-chain per-period coupon fraction (`PAR * coupon_bps / 10_000` in `templates.rs:1678-1682`).
  const couponFrac = series.couponBps / 10_000;
  const ratio = expirySpotUsd / spotRef;

  switch (series.templateKind) {
    case TEMPLATE_MBASIS_SOL: {
      return depositUsd * (1 + couponFrac);
    }
    case TEMPLATE_SOL_AUTOCALLABLE: {
      const acLevel = autocall > 0 ? autocall : strike;
      if (expirySpotUsd >= acLevel) return depositUsd * (1 + 2 * couponFrac);
      if (barrierKi > 0 && expirySpotUsd <= barrierKi) return depositUsd * ratio;
      return depositUsd * (1 + couponFrac);
    }
    case TEMPLATE_SOL_COVERED_CALL: {
      // Premium collected upfront at mint; maturity settles strictly at `PAR * min(S_T, K) / S_0` (`templates.rs:1712-1724`).
      const cappedSpot = Math.min(expirySpotUsd, strike);
      return depositUsd * (cappedSpot / spotRef);
    }
    case TEMPLATE_BASIS_TRADE: {
      // Direct delta-neutral basis: spot-invariant par + realized basis coupon (`templates.rs:1725-1730`).
      return depositUsd * (1 + couponFrac);
    }
    case TEMPLATE_REVERSE_CONVERTIBLE: {
      // Honors `barrierKi` / `knockInTriggered` assignment gate (`templates.rs:1731-1756`).
      const convStrike = strike > 0 ? strike : spotRef * 0.84;
      const putAssigned =
        barrierKi > 0 && barrierKi < convStrike
          ? expirySpotUsd <= barrierKi || series.knockInTriggered
          : expirySpotUsd < convStrike;
      if (putAssigned && expirySpotUsd < convStrike) {
        return depositUsd * (expirySpotUsd / convStrike + couponFrac);
      }
      return depositUsd * (1 + couponFrac);
    }
    case TEMPLATE_PPN: {
      // 100% principal floor + capped Long Call Spread upside (`templates.rs:1757-1793`).
      const leg1Strike = Number(series.legs[1]?.strikeMicro || "0") / 1_000_000;
      const leg2Strike = Number(series.legs[2]?.strikeMicro || "0") / 1_000_000;
      let kLow: number;
      let kHigh: number;
      if (series.legs.length >= 3 && leg1Strike > 0 && leg2Strike > leg1Strike) {
        kLow = leg1Strike;
        kHigh = leg2Strike;
      } else if (barrierKi > 0 && strikeRaw > 0 && barrierKi !== strikeRaw) {
        kLow = Math.min(barrierKi, strikeRaw);
        kHigh = Math.max(barrierKi, strikeRaw);
      } else if (barrierKo > strike) {
        kLow = strike;
        kHigh = barrierKo;
      } else {
        kLow = spotRef;
        kHigh = Math.max(strike, spotRef);
      }
      const spreadPerSol = Math.max(0, Math.min(expirySpotUsd, kHigh) - kLow);
      const leg1QtyRaw = series.legs[1] ? Math.abs(Number(series.legs[1].qtyPerShareE6 || "0")) : 0;
      const upsideFrac =
        leg1QtyRaw > 0
          ? (leg1QtyRaw / 1_000_000) * spreadPerSol
          : ((series.couponBps > 0 ? Math.min(10_000, Math.max(500, series.couponBps)) : 4_500) /
              10_000) *
            (spreadPerSol / spotRef);
      return depositUsd * (1 + upsideFrac);
    }
    case TEMPLATE_DCI: {
      // Supports both Buy-Low Put (`(legs[1].flags & 1) !== 0`) and Sell-High Call (`templates.rs:1794-1824`).
      const dciStrike = strike > 0 ? strike : spotRef * 0.9;
      const isPutMode =
        (series.legs.length >= 2 && (series.legs[1]!.flags & 1) !== 0) ||
        (series.legs.length < 2 && dciStrike < spotRef);
      const baseFrac = isPutMode
        ? expirySpotUsd < dciStrike
          ? expirySpotUsd / dciStrike
          : 1
        : Math.min(expirySpotUsd, dciStrike) / spotRef;
      return depositUsd * (baseFrac + couponFrac);
    }
    case TEMPLATE_SHARK_FIN: {
      // 100% principal floor + call participation (`|legs[1].qtyPerShareE6| / 1e6`, default 0.5x) below KO; `1 + rebateFrac` at/above KO.
      const ko = barrierKo > strike ? barrierKo : barrierKi > strike ? barrierKi : spotRef * 1.26;
      const rebateFrac = couponFrac > 0 ? couponFrac : 0.04;
      if (series.knockOutTriggered || series.knockInTriggered || expirySpotUsd >= ko) {
        return depositUsd * (1 + rebateFrac);
      }
      if (expirySpotUsd <= strike) {
        return depositUsd;
      }
      const leg1QtyRaw = series.legs[1] ? Math.abs(Number(series.legs[1].qtyPerShareE6 || "0")) : 0;
      const upsideFrac =
        leg1QtyRaw > 0
          ? (leg1QtyRaw / 1_000_000) * (expirySpotUsd - strike)
          : 0.5 * ((expirySpotUsd - strike) / spotRef);
      return depositUsd * (1 + upsideFrac);
    }
    case TEMPLATE_LEVERAGED_BOOSTER: {
      // 2x collared perp on BOTH upside AND downside strictly within `[barrierKi, strike]` (`templates.rs:1874-1894`).
      const collarFloor = barrierKi > 0 ? barrierKi : spotRef * 0.81;
      const cap = strike > spotRef ? strike : spotRef * 1.21;
      const collared = Math.max(collarFloor, Math.min(expirySpotUsd, cap));
      return Math.max(0, depositUsd * (1 + (2 * (collared - spotRef)) / spotRef));
    }
    case TEMPLATE_CLN: {
      // Unpack `recoveryBps` from `legs[1].strikeMicro` (`& 0xffffn`, default `2_000` = 20%); 0 coupon on default.
      let recoveryBps = 2_000;
      const rawPackedStr = series.legs[1]?.strikeMicro;
      if (rawPackedStr) {
        try {
          const packed = BigInt(rawPackedStr);
          const rawProb = Number((packed >> 16n) & 0xffffn);
          const rawRec = Number(packed & 0xffffn);
          if (rawRec < 10_000 && (rawRec > 0 || rawProb > 0)) {
            recoveryBps = rawRec;
          }
        } catch {
          recoveryBps = 2_000;
        }
      }
      if (series.dcrTriggered || ratio < 0.55) {
        return depositUsd * (recoveryBps / 10_000);
      }
      return depositUsd * (1 + couponFrac);
    }
    case TEMPLATE_ETN: {
      // Exact unfloored `(S / S_0)^2` when `legs[1]?.marketId === 9`, else linear `S / S_0` (`templates.rs:1898-1912`).
      const leg1Entry = Number(series.legs[1]?.strikeMicro || "0") / 1_000_000;
      const entrySpot = spotRef > 0 ? spotRef : leg1Entry > 0 ? leg1Entry : 1;
      const etnRatio = Math.max(0, expirySpotUsd / entrySpot);
      const isQuadratic = series.legs.length >= 2 && series.legs[1]!.marketId === 9;
      return depositUsd * (isQuadratic ? etnRatio * etnRatio : etnRatio);
    }
    case TEMPLATE_RANGE_ACCRUAL: {
      // `PAR` outside corridor (`0` hits -> `0` coupon); `PAR * (1 + couponFrac)` inside corridor (`templates.rs:1913-1931`).
      const lo = barrierKi > 0 ? barrierKi : spotRef * 0.87;
      const hi = strike > lo ? strike : spotRef * 1.18;
      const rangeCouponFrac = couponFrac > 0 ? couponFrac : 0.1;
      if (expirySpotUsd >= lo && expirySpotUsd <= hi) {
        return depositUsd * (1 + rangeCouponFrac);
      }
      return depositUsd;
    }
    case TEMPLATE_FIXED_YIELD: {
      // Locked fixed-rate yield via `#8 SOL-FUND-SWAP` (`templates.rs:1932-1937`).
      return depositUsd * (1 + couponFrac);
    }
    case TEMPLATE_DELTA_NEUTRAL_YIELD: {
      // Exact bounded Iron Condor wing loss from `legs[2]=k_sc, legs[3]=k_lc, legs[4]=k_sp, legs[5]=k_lp` (`templates.rs:1938-1978`).
      let kSc = strike;
      let kLc = strike;
      let kSp = barrierKi;
      let kLp = barrierKi;
      let wingQty = 0;
      if (series.legs.length >= 6) {
        kSc = Number(series.legs[2]!.strikeMicro || "0") / 1_000_000;
        kLc = Number(series.legs[3]!.strikeMicro || "0") / 1_000_000;
        kSp = Number(series.legs[4]!.strikeMicro || "0") / 1_000_000;
        kLp = Number(series.legs[5]!.strikeMicro || "0") / 1_000_000;
        wingQty = Math.abs(Number(series.legs[2]!.qtyPerShareE6 || "0")) / 1_000_000;
      }
      const upperLossPerSol =
        kSc > 0 && expirySpotUsd > kSc ? Math.max(0, Math.min(expirySpotUsd, kLc) - kSc) : 0;
      const lowerLossPerSol =
        kSp > 0 && expirySpotUsd < kSp ? Math.max(0, kSp - Math.max(expirySpotUsd, kLp)) : 0;
      const condorLossFrac = wingQty * (upperLossPerSol + lowerLossPerSol);
      return Math.max(0, depositUsd * (1 + couponFrac - condorLossFrac));
    }
    default:
      return depositUsd;
  }
}

export function computeStructuredPayoffCurve(
  series: StructuredSeriesDto,
  depositUsd: number,
  samples = 64
): PayoffPoint[] {
  const spotRef = Math.max(1, Number(series.spotRefMicro || "178400000") / 1_000_000);
  const points: PayoffPoint[] = [];
  for (let i = 0; i <= samples; i += 1) {
    const shockPct = -60 + (i / samples) * 160; // -60% .. +100%
    const expirySpotUsd = spotRef * (1 + shockPct / 100);
    const payoutUsd = evalStructuredPayoutUsd(series, depositUsd, expirySpotUsd);
    const pnlUsd = payoutUsd - depositUsd;
    const returnPct = depositUsd > 0 ? (pnlUsd / depositUsd) * 100 : 0;
    points.push({ shockPct, expirySpotUsd, payoutUsd, pnlUsd, returnPct });
  }
  return points;
}

export function computeStructuredOutcomes(
  series: StructuredSeriesDto,
  depositUsd: number,
  scrubbedSpotUsd: number,
  xrayMode = false
): StructuredOutcomeCard[] {
  const spotRef = Math.max(1, Number(series.spotRefMicro || "178400000") / 1_000_000);
  const strike = Math.max(1, Number(series.strikePriceMicro || "180000000") / 1_000_000);
  const barrier = Math.max(1, Number(series.barrierKiMicro || "126000000") / 1_000_000);
  const barrierKo = Number(series.knockOutBarrierMicro || "0") / 1_000_000;
  const apyLabel = `+${(series.couponBps / 100).toFixed(1)}% APR`;
  const pctLabel = (out: number) => {
    const pct = ((out - depositUsd) / Math.max(1, depositUsd)) * 100;
    return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% net`;
  };

  if (
    series.templateKind === TEMPLATE_MBASIS_SOL ||
    series.templateKind === TEMPLATE_BASIS_TRADE ||
    series.templateKind === TEMPLATE_FIXED_YIELD
  ) {
    const baseOut = evalStructuredPayoutUsd(series, depositUsd, spotRef);
    const crashOut = evalStructuredPayoutUsd(series, depositUsd, spotRef * 0.55);
    const rallyOut = evalStructuredPayoutUsd(series, depositUsd, spotRef * 1.45);
    const isCrash = scrubbedSpotUsd < spotRef * 0.85;
    const isRally = scrubbedSpotUsd > spotRef * 1.15;
    const isFixed = series.templateKind === TEMPLATE_FIXED_YIELD;
    return [
      {
        id: "crash",
        title: "Market Crash (-45% SOL)",
        conditionLabel: `SOL < $${(spotRef * 0.85).toFixed(0)}`,
        payoutUsd: crashOut,
        returnLabel: apyLabel,
        description: isFixed
          ? "#8 SOL-FUND-SWAP locks fixed rate while 95% short perp cancels SOL spot drop."
          : "95% perp short cancels SOL drop; 5% USDC reserve buffer stays intact.",
        tone: "zenith",
        isActive: isCrash,
      },
      {
        id: "range",
        title: isFixed ? "Fixed-Rate Maturity Lock" : "Sideways Funding Carry",
        conditionLabel: `SOL ~$${spotRef.toFixed(0)}`,
        payoutUsd: baseOut,
        returnLabel: apyLabel,
        description: isFixed
          ? "Guaranteed fixed 90d coupon paid in USDC regardless of floating funding swings."
          : "Earns perp funding + JitoSOL staking yield with 16h negative-funding breaker.",
        tone: "zenith",
        isActive: !isCrash && !isRally,
      },
      {
        id: "rally",
        title: "Bull Funding Surge (+45%)",
        conditionLabel: `SOL > $${(spotRef * 1.15).toFixed(0)}`,
        payoutUsd: isFixed ? rallyOut : depositUsd * (1 + series.apyMaxBps / 10_000),
        returnLabel: `+${(series.apyMaxBps / 100).toFixed(1)}% APY`,
        description: isFixed
          ? "Zero directional exposure; principal + locked fixed APR settles cleanly in USDC."
          : "Positive perp funding accelerates delta-neutral yield with zero spot exposure.",
        tone: "zenith",
        isActive: isRally,
      },
    ];
  }

  if (series.templateKind === TEMPLATE_SOL_AUTOCALLABLE) {
    const ac = Number(series.autocallBarrierMicro || "0") / 1_000_000 || strike;
    const earlyOut = evalStructuredPayoutUsd(series, depositUsd, ac * 1.05);
    const rangeOut = evalStructuredPayoutUsd(series, depositUsd, (ac + barrier) / 2);
    const kiOut = evalStructuredPayoutUsd(series, depositUsd, scrubbedSpotUsd < barrier ? scrubbedSpotUsd : barrier * 0.82);
    const isEarly = scrubbedSpotUsd >= ac;
    const isKi = scrubbedSpotUsd < barrier;
    return [
      {
        id: "early-lock",
        title: "Early Profit Lock",
        conditionLabel: `SOL >= $${ac.toFixed(0)}`,
        payoutUsd: earlyOut,
        returnLabel: apyLabel,
        description: "Auto-closes early on check date, returning full USDC principal plus bonus coupon.",
        tone: "zenith",
        isActive: isEarly,
      },
      {
        id: "range-coupon",
        title: "Protected Range Coupon",
        conditionLabel: `SOL $${barrier.toFixed(0)} - $${ac.toFixed(0)}`,
        payoutUsd: rangeOut,
        returnLabel: apyLabel,
        description: "Barrier DI Put stays dormant; principal stays 100% USD-protected with coupon.",
        tone: "noon",
        isActive: !isEarly && !isKi,
      },
      {
        id: "crash-barrier",
        title: "Crash Barrier Knock-In",
        conditionLabel: `SOL < $${barrier.toFixed(0)}`,
        payoutUsd: kiOut,
        returnLabel: pctLabel(kiOut),
        description: "Converts to SOL exposure at maturity minus earned coupon cushion.",
        tone: "nadir",
        isActive: isKi,
      },
    ];
  }

  if (series.templateKind === TEMPLATE_SHARK_FIN) {
    const ko = barrierKo > strike ? barrierKo : spotRef * 1.26;
    const floorOut = evalStructuredPayoutUsd(series, depositUsd, spotRef * 0.72);
    const finOut = evalStructuredPayoutUsd(series, depositUsd, (strike + ko) * 0.52);
    const koOut = evalStructuredPayoutUsd(series, depositUsd, ko * 1.12);
    const isFloor = scrubbedSpotUsd <= strike;
    const isKo = scrubbedSpotUsd >= ko;
    return [
      {
        id: "sf-floor",
        title: "100% Principal Floor",
        conditionLabel: `SOL <= $${strike.toFixed(0)}`,
        payoutUsd: floorOut,
        returnLabel: pctLabel(floorOut),
        description: "mUSD-Senior zero-coupon sleeve preserves 100% USD principal on SOL sell-offs.",
        tone: "noon",
        isActive: isFloor,
      },
      {
        id: "sf-peak",
        title: "Shark-Fin Participation",
        conditionLabel: `SOL $${strike.toFixed(0)} - $${ko.toFixed(0)}`,
        payoutUsd: finOut,
        returnLabel: pctLabel(finOut),
        description: "Up-and-out call captures SOL upside right up to the knock-out crest above a 100% floor.",
        tone: "zenith",
        isActive: !isFloor && !isKo,
      },
      {
        id: "sf-ko",
        title: "Knock-Out Rebate Locked",
        conditionLabel: `SOL >= $${ko.toFixed(0)}`,
        payoutUsd: koOut,
        returnLabel: apyLabel,
        description: "Up-and-out leg extinguishes cleanly and pays guaranteed KO rebate coupon in USDC.",
        tone: "noon",
        isActive: isKo,
      },
    ];
  }

  if (series.templateKind === TEMPLATE_PPN) {
    const cap = barrierKo > strike ? barrierKo : strike * 1.28;
    const floorOut = evalStructuredPayoutUsd(series, depositUsd, spotRef * 0.65);
    const midOut = evalStructuredPayoutUsd(series, depositUsd, (strike + cap) / 2);
    const capOut = evalStructuredPayoutUsd(series, depositUsd, cap * 1.15);
    const isFloor = scrubbedSpotUsd <= strike;
    const isCap = scrubbedSpotUsd >= cap;
    return [
      {
        id: "ppn-floor",
        title: "100% Capital Protected",
        conditionLabel: `SOL <= $${strike.toFixed(0)}`,
        payoutUsd: floorOut,
        returnLabel: "+0.0% floor",
        description: "Zero downside loss: mUSD-Senior floor returns 100% of USDC principal at maturity.",
        tone: "noon",
        isActive: isFloor,
      },
      {
        id: "ppn-upside",
        title: "Call Spread Participation",
        conditionLabel: `SOL $${strike.toFixed(0)} - $${cap.toFixed(0)}`,
        payoutUsd: midOut,
        returnLabel: pctLabel(midOut),
        description: "Long ATM call captures SOL rally while principal stays protected.",
        tone: "zenith",
        isActive: !isFloor && !isCap,
      },
      {
        id: "ppn-cap",
        title: "Max Upside Cap",
        conditionLabel: `SOL >= $${cap.toFixed(0)}`,
        payoutUsd: capOut,
        returnLabel: pctLabel(capOut),
        description: "Settles at maximum call-spread payout in USDC at the upper strike.",
        tone: "zenith",
        isActive: isCap,
      },
    ];
  }

  if (series.templateKind === TEMPLATE_LEVERAGED_BOOSTER) {
    const floor = barrier > 0 ? barrier : spotRef * 0.81;
    const cap = strike > spotRef ? strike : spotRef * 1.21;
    const downOut = evalStructuredPayoutUsd(series, depositUsd, floor * 0.9);
    const boostOut = evalStructuredPayoutUsd(series, depositUsd, (spotRef + cap) / 2);
    const capOut = evalStructuredPayoutUsd(series, depositUsd, cap * 1.2);
    const isDown = scrubbedSpotUsd < spotRef;
    const isCap = scrubbedSpotUsd >= cap;
    return [
      {
        id: "boost-collar",
        title: xrayMode ? "0x32 Tranched Collar Buffer" : "Tranched Collar Buffer",
        conditionLabel: `SOL < $${spotRef.toFixed(0)}`,
        payoutUsd: downOut,
        returnLabel: pctLabel(downOut),
        description: `Long protective put caps downside drawdown at the $${floor.toFixed(0)} collar floor.`,
        tone: "nadir",
        isActive: isDown,
      },
      {
        id: "boost-2x",
        title: "2x Leveraged Rally Zone",
        conditionLabel: `SOL $${spotRef.toFixed(0)} - $${cap.toFixed(0)}`,
        payoutUsd: boostOut,
        returnLabel: pctLabel(boostOut),
        description: "Long perp + ATM call delivers 2.0x upside acceleration with zero liquidation risk.",
        tone: "zenith",
        isActive: !isDown && !isCap,
      },
      {
        id: "boost-cap",
        title: "Boosted Max Cap",
        conditionLabel: `SOL >= $${cap.toFixed(0)}`,
        payoutUsd: capOut,
        returnLabel: pctLabel(capOut),
        description: "Short 2x cap calls finance the collar and lock maximum boosted USDC return.",
        tone: "noon",
        isActive: isCap,
      },
    ];
  }

  if (series.templateKind === TEMPLATE_REVERSE_CONVERTIBLE || series.templateKind === TEMPLATE_DCI) {
    const conv = strike > 0 ? strike : spotRef * 0.88;
    const convOut = evalStructuredPayoutUsd(series, depositUsd, scrubbedSpotUsd < conv ? scrubbedSpotUsd : conv * 0.85);
    const midOut = evalStructuredPayoutUsd(series, depositUsd, spotRef);
    const hiOut = evalStructuredPayoutUsd(series, depositUsd, spotRef * 1.3);
    const isBelow = scrubbedSpotUsd < conv;
    const isHigh = scrubbedSpotUsd >= spotRef * 1.15;
    return [
      {
        id: "rc-convert",
        title: series.templateKind === TEMPLATE_DCI ? "Target SOL Buy Triggered" : "SOL Conversion Below Strike",
        conditionLabel: `SOL < $${conv.toFixed(0)}`,
        payoutUsd: convOut,
        returnLabel: pctLabel(convOut),
        description: `Acquires SOL at $${conv.toFixed(0)} effective strike while keeping full upfront option coupon.`,
        tone: "nadir",
        isActive: isBelow,
      },
      {
        id: "rc-coupon",
        title: "Full Enhanced USDC Coupon",
        conditionLabel: `SOL $${conv.toFixed(0)} - $${(spotRef * 1.15).toFixed(0)}`,
        payoutUsd: midOut,
        returnLabel: apyLabel,
        description: "Short put expires worthless; 100% USDC principal plus enhanced coupon returned.",
        tone: "zenith",
        isActive: !isBelow && !isHigh,
      },
      {
        id: "rc-rally",
        title: "Rally Cap (USDC Settled)",
        conditionLabel: `SOL >= $${(spotRef * 1.15).toFixed(0)}`,
        payoutUsd: hiOut,
        returnLabel: apyLabel,
        description: "Pays full fixed USDC coupon without taking upside spot volatility.",
        tone: "noon",
        isActive: isHigh,
      },
    ];
  }

  if (series.templateKind === TEMPLATE_RANGE_ACCRUAL || series.templateKind === TEMPLATE_DELTA_NEUTRAL_YIELD) {
    const lo = barrier > 0 ? barrier : spotRef * 0.86;
    const hi = strike > lo ? strike : spotRef * 1.16;
    const lowOut = evalStructuredPayoutUsd(series, depositUsd, lo * 0.82);
    const inOut = evalStructuredPayoutUsd(series, depositUsd, (lo + hi) / 2);
    const highOut = evalStructuredPayoutUsd(series, depositUsd, hi * 1.18);
    const isLow = scrubbedSpotUsd < lo;
    const isHigh = scrubbedSpotUsd > hi;
    return [
      {
        id: "rng-low",
        title: "Below Lower Corridor",
        conditionLabel: `SOL < $${lo.toFixed(0)}`,
        payoutUsd: lowOut,
        returnLabel: pctLabel(lowOut),
        description:
          series.templateKind === TEMPLATE_DELTA_NEUTRAL_YIELD
            ? "Long protective put wing caps downside while basis sleeve offsets drawdown."
            : "Accrual pauses outside corridor; mUSD-Senior base yield preserves principal.",
        tone: "noon",
        isActive: isLow,
      },
      {
        id: "rng-in",
        title: "Corridor Sweet Spot",
        conditionLabel: `SOL $${lo.toFixed(0)} - $${hi.toFixed(0)}`,
        payoutUsd: inOut,
        returnLabel: apyLabel,
        description:
          series.templateKind === TEMPLATE_DELTA_NEUTRAL_YIELD
            ? "99% delta-cancelled Iron Condor + basis collects peak APR inside the range."
            : "Accrues full daily corridor coupon for every observation day inside band.",
        tone: "zenith",
        isActive: !isLow && !isHigh,
      },
      {
        id: "rng-high",
        title: "Above Upper Corridor",
        conditionLabel: `SOL > $${hi.toFixed(0)}`,
        payoutUsd: highOut,
        returnLabel: pctLabel(highOut),
        description:
          series.templateKind === TEMPLATE_DELTA_NEUTRAL_YIELD
            ? "Long outer call wing strictly bounds upside exposure."
            : "Principal remains 100% USD-protected with base floor carry.",
        tone: "noon",
        isActive: isHigh,
      },
    ];
  }

  if (series.templateKind === TEMPLATE_CLN) {
    const dcrOut = evalStructuredPayoutUsd(series, depositUsd, spotRef * 0.45);
    const normOut = evalStructuredPayoutUsd(series, depositUsd, spotRef);
    const bullOut = evalStructuredPayoutUsd(series, depositUsd, spotRef * 1.4);
    const isCreditEvent = scrubbedSpotUsd < spotRef * 0.55 || Boolean(series.dcrTriggered);
    const isBull = scrubbedSpotUsd > spotRef * 1.2;
    return [
      {
        id: "cln-dcr",
        title: xrayMode ? "3-of-5 TEE DCR Credit Event" : "Solvency Reserve Credit Event",
        conditionLabel: "Credit Event / -45% Stress",
        payoutUsd: dcrOut,
        returnLabel: pctLabel(dcrOut),
        description: xrayMode
          ? `Verified 3-of-5 TEE attestation settles at packed recovery floor (${((dcrOut / Math.max(1, depositUsd)) * 100).toFixed(0)}% principal, 0% coupon).`
          : `Triggered only if a verified solvency event occurs; settles at the protected recovery floor (${((dcrOut / Math.max(1, depositUsd)) * 100).toFixed(0)}% principal).`,
        tone: "nadir",
        isActive: isCreditEvent,
      },
      {
        id: "cln-norm",
        title: "No Credit Event (Par + Spread)",
        conditionLabel: xrayMode ? "DCR Clear" : "Normal Conditions",
        payoutUsd: normOut,
        returnLabel: apyLabel,
        description: xrayMode
          ? "100% collateralized mUSD-Senior note collects credit-protection premium at par."
          : "Fully backed reserve note collects steady fixed yield at maturity.",
        tone: "zenith",
        isActive: !isCreditEvent && !isBull,
      },
      {
        id: "cln-bull",
        title: "Risk-On Tight Spreads",
        conditionLabel: `SOL > $${(spotRef * 1.2).toFixed(0)}`,
        payoutUsd: bullOut,
        returnLabel: apyLabel,
        description: xrayMode
          ? "Zero directional spot drift; collects steady fixed DCR coupon through maturity."
          : "Zero spot price risk; collects steady fixed yield through maturity.",
        tone: "zenith",
        isActive: isBull,
      },
    ];
  }

  if (series.templateKind === TEMPLATE_ETN) {
    const downOut = evalStructuredPayoutUsd(series, depositUsd, spotRef * 0.65);
    const flatOut = evalStructuredPayoutUsd(series, depositUsd, spotRef);
    const surgeOut = evalStructuredPayoutUsd(series, depositUsd, spotRef * 1.5);
    const isDown = scrubbedSpotUsd < spotRef * 0.9;
    const isSurge = scrubbedSpotUsd > spotRef * 1.15;
    return [
      {
        id: "etn-down",
        title: "Convex Cushion (No Liq)",
        conditionLabel: `SOL < $${(spotRef * 0.9).toFixed(0)}`,
        payoutUsd: downOut,
        returnLabel: pctLabel(downOut),
        description: "Quadratic SOL\u00B2 curve slows downside delta automatically with zero liquidation risk.",
        tone: "nadir",
        isActive: isDown,
      },
      {
        id: "etn-flat",
        title: "At-Spot Equation Par",
        conditionLabel: `SOL ~$${spotRef.toFixed(0)}`,
        payoutUsd: flatOut,
        returnLabel: pctLabel(flatOut),
        description: "Tracks normalized (SOL / SpotRef)\u00B2 equation perp inside Classic SPL.",
        tone: "noon",
        isActive: !isDown && !isSurge,
      },
      {
        id: "etn-surge",
        title: "Quadratic Gamma Surge",
        conditionLabel: `SOL > $${(spotRef * 1.15).toFixed(0)}`,
        payoutUsd: surgeOut,
        returnLabel: pctLabel(surgeOut),
        description: "Positive gamma compounds upside faster than linear 2x on strong SOL breakouts.",
        tone: "zenith",
        isActive: isSurge,
      },
    ];
  }

  // SOL Covered Call (Template 2)
  const downOut = evalStructuredPayoutUsd(series, depositUsd, scrubbedSpotUsd < spotRef * 0.9 ? scrubbedSpotUsd : spotRef * 0.78);
  const midOut = evalStructuredPayoutUsd(series, depositUsd, spotRef * 1.04);
  const capOut = evalStructuredPayoutUsd(series, depositUsd, strike * 1.15);
  const isCapped = scrubbedSpotUsd >= strike;
  const isDown = scrubbedSpotUsd < spotRef * 0.9;
  return [
    {
      id: "downside",
      title: "Option Premium Cushion",
      conditionLabel: `SOL < $${(spotRef * 0.9).toFixed(0)}`,
      payoutUsd: downOut,
      returnLabel: pctLabel(downOut),
      description: "Earned call premium + JitoSOL yield cushions spot drawdown vs holding spot alone.",
      tone: "nadir",
      isActive: isDown,
    },
    {
      id: "sweet-spot",
      title: "Hold & Collect Yield",
      conditionLabel: `SOL $${(spotRef * 0.9).toFixed(0)} - $${strike.toFixed(0)}`,
      payoutUsd: midOut,
      returnLabel: apyLabel,
      description: "Capture spot appreciation up to strike plus full option premium & staking yield.",
      tone: "zenith",
      isActive: !isDown && !isCapped,
    },
    {
      id: "capped",
      title: "Max Profit Cap Reached",
      conditionLabel: `SOL >= $${strike.toFixed(0)}`,
      payoutUsd: capOut,
      returnLabel: `+${(((capOut - depositUsd) / Math.max(1, depositUsd)) * 100).toFixed(1)}% max`,
      description: "Settles at maximum capped payout in USDC at the strike ceiling.",
      tone: "noon",
      isActive: isCapped,
    },
  ];
}
