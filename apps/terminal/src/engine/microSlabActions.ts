/**
 * Pure permissionless Micro-Slab (`0x47` ManageMicroSlab) lifecycle action resolver.
 *
 * Ensures Action 5 (`MICRO_ACTION_ISO_DELEVERAGE`) is strictly gated on BOTH a valid underwater
 * `primaryMargin` AND a distinct eligible opposite-side `victimMargin` so the terminal never
 * submits a doomed `0x47:5` transaction.
 */

import {
  INSTRUMENT_BINARY_OUTCOME,
  MARKET_STATUS_ACTIVE,
  MARKET_STATUS_RESOLVED,
  MICRO_EMERGENCY_VOID_DCR_GRACE_S,
  MICRO_EMERGENCY_VOID_PYTH_GRACE_S,
  MICRO_FLAG_BOND_RECLAIMED,
  MICRO_FLAG_BOND_SLASHED,
  MICRO_FLAG_EMERGENCY_VOIDED,
  MICRO_FUNDING_VOLUNTARY_LOCK_S,
  MICRO_GRAD_BOND_LOCK_S,
  MICRO_GRAD_CKPT_MAX_DT_S,
  MICRO_GRAD_CKPT_MIN_DT_S,
  MICRO_GRAD_MIN_CKPTS,
  MICRO_GRAD_MIN_DEPTH_KUSD,
  MICRO_GRAD_MIN_REAL_FEES_MICRO,
  RESOLUTION_NON_PARAMETRIC_DCR,
  RESOLUTION_PARAMETRIC_PYTH,
  type GlobalConfigAccount,
} from "@meridian/sdk/codecs";
import type { AtRiskAccountDto, ExtendedMarketDto } from "./apiTypes";

export type { AtRiskAccountDto, ExtendedMarketDto };

export interface GraduationProgress {
  eligibleForGraduation: boolean;
  checkpointPct: number;
  feePct: number;
  overallPct: number;
  ckptCurrent: number;
  ckptRequired: number;
  feesCurrentUsd: number;
  feesRequiredUsd: number;
  readyToGraduate: boolean;
  blockedReason: string | null;
}

interface LegacyMicroSlabFixtureFields {
  checkpointsPassed?: number;
  checkpointsRequired?: number;
}

export interface MicroSlabActionSpec {
  action: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  label: string;
  description: string;
  tone: "default" | "accent" | "danger";
  primaryMargin?: string;
  victimMargin?: string;
  sourceMarketId?: number;
  anchorMarketId?: number;
  linkedEventMarketId?: number;
  amountMicroUsdc?: bigint;
  requiresConfirm?: boolean;
  warnNote?: string;
  disabledReason?: string;
}

export function classifyCommunityMarketType(market: ExtendedMarketDto): string {
  if (market.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
    if (market.simplex && market.simplex.nOutcomes > 1) {
      return market.resolutionKind === RESOLUTION_NON_PARAMETRIC_DCR
        ? "Multi-Choice Event"
        : "Price Range";
    }
    if (market.resolutionKind === RESOLUTION_NON_PARAMETRIC_DCR) return "Community Event";
    return "Price Bet";
  }
  if (market.fundingRate || market.equation?.eqOp === 5) return "Funding Swap";
  if (market.equation && market.equation.eqOp >= 1 && market.equation.eqOp <= 4) return "Formula Perp";
  return "Community Perp";
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/**
 * Decode a Solana Base58 32-byte public key into its little-endian u64 prefix (`bytes[0..8]`),
 * matching Rust `MarginAccount::margin_key_prefix()`.
 */
export function base58First8LeU64(b58: string): bigint | null {
  if (!b58) return null;
  const bytes = new Uint8Array(32);
  let acc = 0n;
  for (let i = 0; i < b58.length; i += 1) {
    const idx = BASE58_ALPHABET.indexOf(b58[i]!);
    if (idx < 0) return null;
    acc = acc * 58n + BigInt(idx);
  }
  for (let i = 31; i >= 0; i -= 1) {
    bytes[i] = Number(acc & 0xffn);
    acc >>= 8n;
  }
  if (acc !== 0n) return null;
  let prefix = 0n;
  for (let i = 0; i < 8; i += 1) {
    prefix |= BigInt(bytes[i]!) << BigInt(i * 8);
  }
  return prefix;
}

export function isMicroSlabCreator(
  callerMarginPubkey: string | null | undefined,
  callerPubkey: string | null | undefined,
  creatorMarginKeyPrefixHex?: string
): boolean {
  if (!creatorMarginKeyPrefixHex) return false;
  let expected: bigint;
  try {
    const norm = creatorMarginKeyPrefixHex.startsWith("0x")
      ? creatorMarginKeyPrefixHex
      : `0x${creatorMarginKeyPrefixHex}`;
    expected = BigInt(norm);
  } catch {
    return false;
  }
  if (expected === 0n) return false;
  if (callerMarginPubkey) {
    const marginPrefix = base58First8LeU64(callerMarginPubkey);
    if (marginPrefix !== null && marginPrefix === expected) return true;
  }
  if (callerPubkey) {
    const ownerPrefix = base58First8LeU64(callerPubkey);
    if (ownerPrefix !== null && ownerPrefix === expected) return true;
  }
  return false;
}

function parseBigIntSafe(raw: bigint | string | undefined | null, fallback = 0n): bigint {
  if (typeof raw === "bigint") return raw;
  if (!raw) return fallback;
  try {
    return BigInt(raw);
  } catch {
    return fallback;
  }
}

function formatUsdCompact(micro: bigint): string {
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  const usd = Number(abs) / 1_000_000;
  const text = usd.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${neg ? "-" : ""}$${text}`;
}

function formatBondUsd(micro: bigint): string {
  const abs = micro < 0n ? -micro : micro;
  const usd = Number(abs) / 1_000_000;
  const isWhole = abs % 1_000_000n === 0n;
  const text = usd.toLocaleString("en-US", {
    minimumFractionDigits: isWhole ? 0 : 2,
    maximumFractionDigits: isWhole ? 0 : 2,
  });
  return `$${text}`;
}

function isAccountUnderwater(acct: AtRiskAccountDto): boolean {
  if (!acct.marginPubkey) return false;
  if (Number.isFinite(acct.healthMaintBps) && acct.healthMaintBps > 0 && acct.healthMaintBps < 10_000) {
    return true;
  }
  const equity = parseBigIntSafe(acct.equityMicroUsdc, 0n);
  const maintReq = parseBigIntSafe(acct.maintReqMicroUsdc, 0n);
  return maintReq > 0n && equity < maintReq;
}

/**
 * Resolve a valid `(primaryMargin, victimMargin)` pair for `0x47` Action 5 (`ISO_DELEVERAGE`).
 *
 * Requires:
 * - A valid underwater `primaryMargin` from `atRiskAccounts` (`healthMaintBps < 10_000` or `equity < maintReq`)
 * - A distinct eligible opposite-side `victimMargin` from `candidateMakerMargins` (`victimMargin !== primaryMargin`)
 *
 * Returns `null` if either side is missing so UI and tx handlers never emit a doomed `0x47:5` call.
 */
export function resolveIsoDeleveragePair(params: {
  marketId: number;
  atRiskAccounts: readonly AtRiskAccountDto[];
  callerMarginPubkey?: string | null;
  candidateMakerMargins?: readonly string[];
}): { primaryMargin: string; victimMargin: string } | null {
  if (!Number.isFinite(params.marketId) || params.marketId <= 0) return null;

  const underwater = params.atRiskAccounts
    .filter(isAccountUnderwater)
    .sort((a, b) => a.healthMaintBps - b.healthMaintBps);
  if (underwater.length === 0) return null;

  const makers = (params.candidateMakerMargins ?? [])
    .map((pk) => pk.trim())
    .filter((pk) => pk.length > 0);
  if (makers.length === 0) return null;

  for (const primary of underwater) {
    const primaryPk = primary.marginPubkey.trim();
    if (!primaryPk) continue;
    const victimPk = makers.find((m) => m !== primaryPk);
    if (victimPk) {
      return { primaryMargin: primaryPk, victimMargin: victimPk };
    }
  }
  return null;
}

/**
 * Exact on-chain graduation progress math (single source of truth for both UI and `0x47:0` eligibility).
 * Applies strictly to isolated non-binary Perps, Formula Perps, and Funding Swaps.
 */
export function computeGraduationProgress(
  market: ExtendedMarketDto,
  _globalConfig?: GlobalConfigAccount | null
): GraduationProgress {
  const micro = market.microSlab;
  const isBinaryOutcome = market.instrumentKind === INSTRUMENT_BINARY_OUTCOME;

  const legacyMicro = micro as (typeof micro & LegacyMicroSlabFixtureFields) | undefined;
  const rawCkptCurrent =
    typeof micro?.gradCkptCount === "number" && Number.isFinite(micro.gradCkptCount)
      ? micro.gradCkptCount
      : typeof legacyMicro?.checkpointsPassed === "number" &&
          Number.isFinite(legacyMicro.checkpointsPassed)
        ? legacyMicro.checkpointsPassed
        : 0;
  const ckptCurrent = Math.max(0, Math.floor(rawCkptCurrent));

  const rawCkptRequired =
    typeof micro?.gradMinCkpts === "number" &&
    Number.isFinite(micro.gradMinCkpts) &&
    micro.gradMinCkpts > 0
      ? micro.gradMinCkpts
      : typeof legacyMicro?.checkpointsRequired === "number" &&
          Number.isFinite(legacyMicro.checkpointsRequired) &&
          legacyMicro.checkpointsRequired > 0
        ? legacyMicro.checkpointsRequired
        : MICRO_GRAD_MIN_CKPTS;
  const ckptRequired = Math.max(1, Math.floor(rawCkptRequired));

  const cumFees = parseBigIntSafe(micro?.cumRealFeesMicro, 0n);
  const minFees = parseBigIntSafe(
    micro?.gradMinRealFeesMicro,
    MICRO_GRAD_MIN_REAL_FEES_MICRO
  );
  const feesCurrentUsd = Math.max(0, Number(cumFees > 0n ? cumFees : 0n) / 1_000_000);
  const feesRequiredUsd = Math.max(0, Number(minFees > 0n ? minFees : 0n) / 1_000_000);

  const checkpointPct = Math.max(0, Math.min(100, (ckptCurrent / ckptRequired) * 100));
  const feePct =
    minFees <= 0n
      ? 100
      : cumFees <= 0n
        ? 0
        : Math.max(0, Math.min(100, (Number(cumFees) / Number(minFees)) * 100));
  const bothGatesMet = ckptCurrent >= ckptRequired && cumFees >= minFees;
  const overallPct = bothGatesMet
    ? 100
    : Math.min(99, Math.round((checkpointPct + feePct) / 2));

  const flags =
    typeof micro?.flags === "number" && Number.isFinite(micro.flags) ? micro.flags : 0;
  const windDown = Boolean(micro?.windDown);
  const bondSlashed = (flags & MICRO_FLAG_BOND_SLASHED) !== 0;
  const bondReclaimed = (flags & MICRO_FLAG_BOND_RECLAIMED) !== 0;
  const uncovered = parseBigIntSafe(micro?.uncoveredLossMicro, 0n);
  const rawCooldown = market.anomalyCooldown?.liveCooldownRemS ?? 0;
  const cooldownRemS =
    typeof rawCooldown === "number" && Number.isFinite(rawCooldown) && rawCooldown > 0
      ? Math.floor(rawCooldown)
      : 0;
  const isMarketActive = market.marketStatus === MARKET_STATUS_ACTIVE;

  const eligibleForGraduation = Boolean(
    micro && micro.isolated && !micro.graduated && !isBinaryOutcome
  );

  const readyToGraduate = Boolean(
    eligibleForGraduation &&
      !windDown &&
      !bondSlashed &&
      !bondReclaimed &&
      uncovered === 0n &&
      ckptCurrent >= ckptRequired &&
      cumFees >= minFees &&
      cooldownRemS === 0 &&
      isMarketActive
  );

  let blockedReason: string | null = null;
  if (isBinaryOutcome) {
    blockedReason = "Binary/range market";
  } else if (!micro || !micro.isolated) {
    blockedReason = "Core market";
  } else if (micro.graduated) {
    blockedReason = "Already graduated";
  } else if (windDown) {
    blockedReason = "Wind-down";
  } else if (bondSlashed) {
    blockedReason = "Bond slashed";
  } else if (bondReclaimed) {
    blockedReason = "Bond reclaimed";
  } else if (uncovered > 0n) {
    blockedReason = `Uncovered loss ${formatUsdCompact(uncovered)}`;
  } else if (cooldownRemS > 0) {
    blockedReason = `Cooldown ${cooldownRemS}s`;
  } else if (!isMarketActive) {
    blockedReason = "Not Active";
  } else if (!bothGatesMet) {
    const needCkpts = ckptCurrent < ckptRequired;
    const needFees = cumFees < minFees;
    if (needCkpts && needFees) {
      blockedReason = `Needs ${ckptRequired - ckptCurrent} checks & ${formatUsdCompact(minFees - cumFees)} fees`;
    } else if (needCkpts) {
      blockedReason = `Needs ${ckptRequired - ckptCurrent} more hourly checks`;
    } else {
      blockedReason = `Needs ${formatUsdCompact(minFees - cumFees)} more real fees`;
    }
  }

  return {
    eligibleForGraduation,
    checkpointPct: eligibleForGraduation || micro?.graduated ? checkpointPct : 0,
    feePct: eligibleForGraduation || micro?.graduated ? feePct : 0,
    overallPct: eligibleForGraduation || micro?.graduated ? overallPct : 0,
    ckptCurrent: micro ? ckptCurrent : 0,
    ckptRequired,
    feesCurrentUsd: micro ? feesCurrentUsd : 0,
    feesRequiredUsd,
    readyToGraduate,
    blockedReason,
  };
}

/**
 * Resolve all currently eligible `0x47` (`ManageMicroSlab`) actions for an isolated micro-slab market.
 */
export function resolveMicroSlabActions(params: {
  market: ExtendedMarketDto;
  callerPubkey?: string | null;
  callerMarginPubkey?: string | null;
  atRiskAccounts?: readonly AtRiskAccountDto[];
  candidateMakerMargins?: readonly string[];
  callerRealizedPnlMicro?: bigint | string | null;
  xrayMode?: boolean;
  nowTsS?: number;
}): MicroSlabActionSpec[] {
  const { market, callerPubkey, callerMarginPubkey, xrayMode = false } = params;
  const micro = market.microSlab;
  if (!micro) return [];

  const actions: MicroSlabActionSpec[] = [];
  const nowS = params.nowTsS ?? Math.floor(Date.now() / 1000);
  const uncovered = parseBigIntSafe(micro.uncoveredLossMicro);
  const creatorFees = parseBigIntSafe(micro.creatorFeeAccruedMicro);
  const bondMicro = parseBigIntSafe(micro.bondMicroUsdc);
  const isoPool = parseBigIntSafe(micro.isoPoolMicro);
  const openInterest = parseBigIntSafe(market.openInterestLots);
  const isCreator = isMicroSlabCreator(
    callerMarginPubkey,
    callerPubkey,
    micro.creatorMarginKeyPrefix
  );
  const flags = typeof micro.flags === "number" && Number.isFinite(micro.flags) ? micro.flags : 0;
  const bondReclaimed = (flags & MICRO_FLAG_BOND_RECLAIMED) !== 0;
  const emergencyVoided =
    Boolean(micro.emergencyVoided) ||
    Boolean(market.emergencyVoided) ||
    (flags & MICRO_FLAG_EMERGENCY_VOIDED) !== 0;
  const cooldownRemS = market.anomalyCooldown?.liveCooldownRemS ?? 0;
  const isMarketActive = market.marketStatus === MARKET_STATUS_ACTIVE;
  const isMarketResolved = market.marketStatus === MARKET_STATUS_RESOLVED;
  const isBinaryOutcome = market.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
  const isFundingSwap = Boolean(market.fundingRate || market.equation?.eqOp === 5);
  const fundingSourceMarketId =
    market.fundingRate?.sourceMarketId ??
    (market.equation?.eqOp === 5 ? market.equation.linkedEventMktId : undefined);
  const createdTsS = micro.microCreatedTsS ?? market.microCreatedTsS ?? 0;

  // Action 0: GRADUATE (Perp / Formula / Funding markets only — single source of truth)
  const grad = computeGraduationProgress(market);
  if (grad.readyToGraduate) {
    actions.push({
      action: 0,
      label: xrayMode ? "Graduate (0x47:0)" : "Upgrade to Core",
      description: "Upgrade this isolated market into the shared core cross-margin pool.",
      tone: "accent",
      linkedEventMarketId:
        market.equation?.eqOp === 4 ? market.equation.linkedEventMktId : undefined,
    });
  }

  // Action 7: EMERGENCY_VOID (Permissionless binary / Simplex / DCR past grace window)
  if (isBinaryOutcome && !isMarketResolved && !emergencyVoided && market.expiryTsS > 0) {
    const graceS =
      market.resolutionKind === RESOLUTION_NON_PARAMETRIC_DCR
        ? MICRO_EMERGENCY_VOID_DCR_GRACE_S
        : market.resolutionKind === RESOLUTION_PARAMETRIC_PYTH
          ? MICRO_EMERGENCY_VOID_PYTH_GRACE_S
          : 0;
    if (graceS > 0 && nowS >= market.expiryTsS + graceS) {
      actions.push({
        action: 7,
        label: xrayMode ? "Emergency Void (0x47:7)" : "Emergency Void & Refund",
        description:
          "Grace period elapsed without resolution. Void this market so all traders can claim refunds.",
        tone: "danger",
        anchorMarketId: market.simplex?.anchorMktId,
      });
    }
  }

  // Action 8: RELEASE_FUNDING_CHILD (Permissionless cleanup when Funding Swap is in wind-down)
  if (isFundingSwap && fundingSourceMarketId !== undefined && micro.windDown && openInterest === 0n) {
    actions.push({
      action: 8,
      label: xrayMode ? "Release Funding Slot (0x47:8)" : "Release Funding Slot",
      description:
        "Clear this wind-down Funding Swap from its parent perp so a new Funding Swap can be created.",
      tone: "default",
      sourceMarketId: fundingSourceMarketId,
    });
  }

  // Action 5: ISO_DELEVERAGE — strictly gated on BOTH underwater primaryMargin AND distinct victimMargin
  if (uncovered > 0n && (micro.windDown || isoPool === 0n)) {
    const pair = resolveIsoDeleveragePair({
      marketId: market.marketId,
      atRiskAccounts: params.atRiskAccounts ?? [],
      callerMarginPubkey,
      candidateMakerMargins: params.candidateMakerMargins,
    });
    if (pair) {
      actions.push({
        action: 5,
        label: xrayMode ? "Auto-Deleverage (0x47:5)" : "Auto-Deleverage",
        description:
          "Offset uncovered isolated bad debt by deleveraging an underwater account against an opposite-side counterparty.",
        tone: "danger",
        primaryMargin: pair.primaryMargin,
        victimMargin: pair.victimMargin,
      });
    }
  }

  // Action 4: SETTLE_ISOLATED_PNL
  const realizedPos = parseBigIntSafe(params.callerRealizedPnlMicro, 0n);
  if (realizedPos > 0n && isoPool > 0n) {
    const cap = realizedPos < isoPool ? realizedPos : isoPool;
    actions.push({
      action: 4,
      label: xrayMode
        ? `Settle ${formatUsdCompact(cap)} (0x47:4)`
        : `Claim ${formatUsdCompact(cap)} Profit`,
      description: "Withdraw realized profit from this market's isolated payout pool.",
      tone: "accent",
      primaryMargin: callerMarginPubkey ?? undefined,
      amountMicroUsdc: cap,
    });
  }

  // Action 1: CLAIM_CREATOR_FEES
  const claimAllowedInState = micro.graduated || !micro.windDown || bondReclaimed;
  if (isCreator && creatorFees > 0n && uncovered === 0n && claimAllowedInState) {
    actions.push({
      action: 1,
      label: xrayMode
        ? `Claim Fees ${formatUsdCompact(creatorFees)} (0x47:1)`
        : `Claim ${formatUsdCompact(creatorFees)} Fees`,
      description: "Claim trading fees earned as the market creator.",
      tone: "accent",
      primaryMargin: callerMarginPubkey ?? undefined,
    });
  }

  // Action 2: RECLAIM_BOND (supports Perp graduation/empty, Binary resolved, and Funding Swap 24h lock)
  const gradLockElapsed =
    micro.graduated && nowS >= micro.gradLastCkptTsS + Number(MICRO_GRAD_BOND_LOCK_S);
  const preGradEmpty = !micro.graduated && openInterest === 0n;
  const binaryResolvedReady = isBinaryOutcome && (isMarketResolved || emergencyVoided);
  if (
    isCreator &&
    !bondReclaimed &&
    bondMicro > 0n &&
    uncovered === 0n &&
    (gradLockElapsed || preGradEmpty || binaryResolvedReady)
  ) {
    const fundingVoluntaryLocked =
      isFundingSwap &&
      !micro.graduated &&
      createdTsS > 0 &&
      nowS < createdTsS + MICRO_FUNDING_VOLUNTARY_LOCK_S;
    const lockRemHours = fundingVoluntaryLocked
      ? Math.max(1, Math.ceil((createdTsS + MICRO_FUNDING_VOLUNTARY_LOCK_S - nowS) / 3600))
      : 0;
    actions.push({
      action: 2,
      label: xrayMode
        ? `Reclaim Bond ${formatBondUsd(bondMicro)} (0x47:2)`
        : `Reclaim ${formatBondUsd(bondMicro)} Bond`,
      description: fundingVoluntaryLocked
        ? `Funding Swap creator bond is locked for 24h after creation (~${lockRemHours}h remaining).`
        : "Withdraw the creator launch bond now that settlement or open-interest conditions are met.",
      tone: "default",
      primaryMargin: callerMarginPubkey ?? undefined,
      sourceMarketId: isFundingSwap && !micro.graduated ? fundingSourceMarketId : undefined,
      disabledReason: fundingVoluntaryLocked
        ? `24h lock active (~${lockRemHours}h remaining)`
        : undefined,
    });
  }

  // Action 3: CHECKPOINT (Perp / Formula / Funding markets only)
  const minDtS = Number(MICRO_GRAD_CKPT_MIN_DT_S);
  const maxDtS = Number(MICRO_GRAD_CKPT_MAX_DT_S);
  if (!isBinaryOutcome && !micro.graduated && !micro.windDown) {
    const dt = micro.gradLastCkptTsS > 0 ? nowS - micro.gradLastCkptTsS : minDtS;
    const depthObserved =
      micro.minDepthKusd !== 65_535 && micro.minDepthKusd >= MICRO_GRAD_MIN_DEPTH_KUSD;
    const healthy =
      dt >= minDtS &&
      dt <= maxDtS &&
      depthObserved &&
      uncovered === 0n &&
      cooldownRemS === 0 &&
      isMarketActive;
    if (healthy) {
      actions.push({
        action: 3,
        label: xrayMode ? "Checkpoint (0x47:3)" : "Log Hourly Check",
        description: "Log an hourly health check to advance the core upgrade streak.",
        tone: "default",
      });
    } else if (dt >= minDtS) {
      const warnNote =
        uncovered > 0n
          ? "Uncovered loss > $0 will reset the upgrade check streak to 0."
          : cooldownRemS > 0
            ? `Active cooldown (${cooldownRemS}s) will reset the upgrade check streak to 0.`
            : !isMarketActive
              ? "Market is not Active \u2014 running a check resets the upgrade streak to 0."
              : !depthObserved
                ? `Observed depth is below $${MICRO_GRAD_MIN_DEPTH_KUSD}k \u2014 running a check resets the upgrade streak to 0.`
                : "Check window elapsed (> 2h) \u2014 running a check resets the upgrade streak to 0.";
      actions.push({
        action: 3,
        label: xrayMode ? "Checkpoint (0x47:3) \u00B7 resets streak" : "Reset Check Streak",
        description: warnNote,
        tone: "danger",
        requiresConfirm: true,
        warnNote,
      });
    }
  }

  // Action 6: TOPUP_BOND (Perp / Formula / Funding markets only)
  if (!isBinaryOutcome && !micro.graduated && !micro.windDown && !bondReclaimed) {
    actions.push({
      action: 6,
      label: xrayMode ? "Top Up Bond $100 (0x47:6)" : "Add $100 Bond",
      description: "Deposit an additional $100 USDC into the creator launch bond.",
      tone: "default",
      primaryMargin: callerMarginPubkey ?? undefined,
      amountMicroUsdc: 100_000_000n,
    });
  }

  return actions;
}
