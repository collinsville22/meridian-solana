/**
 * Canonical constants, Devnet/Mainnet program presets, and pure-integer arithmetic helpers
 * for `@meridian/defi-adapters`.
 *
 * Parity targets:
 * - `crates/meridian-core/src/stage2_clearing.rs`
 * - `crates/meridian-structured-core/src/{genesis,templates,op_amm}.rs`
 * - `deployments/devnet.json`
 */

import { PublicKey } from "@solana/web3.js";
import {
  MERIDIAN_STRUCTURED_PROGRAM_ID_STR,
  NoteTemplateKind,
  PROGRAM_ID_STR,
  TrancheKind,
  U64_MAX,
} from "@meridian/sdk";

export type MeridianCluster = "devnet" | "mainnet-beta" | "localnet";

// Verified live Devnet deployments (`deployments/devnet.json`)
export const DEVNET_CLEARING_PROGRAM_ID_STR =
  "6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG";
export const DEVNET_STRUCTURED_PROGRAM_ID_STR =
  "6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq";
export const DEVNET_USDC_MINT_STR =
  "99CUeoqpo4w8ewfYrnWvm2b3jDrXLWatBqfomdEVidXc";
export const DEVNET_JITOSOL_MINT_STR =
  "FXKxLyPWnRwFik9HwJwXLuLkv1MkfE8imv1LoJ5XhAnZ";
export const DEVNET_INSURANCE_VAULT_STR =
  "Aab6oVnCCznXrxcVWpBCb4Th4PnygEnZiwsbXZxk6Hur";

// Mainnet / default program IDs & Circle USDC mint
export const MAINNET_CLEARING_PROGRAM_ID_STR = PROGRAM_ID_STR;
export const MAINNET_STRUCTURED_PROGRAM_ID_STR =
  MERIDIAN_STRUCTURED_PROGRAM_ID_STR;
export const MAINNET_USDC_MINT_STR =
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const MAINNET_JITOSOL_MINT_STR =
  "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn";

export interface MeridianProgramConfig {
  readonly cluster: MeridianCluster;
  readonly clearingProgramId: PublicKey;
  readonly structuredProgramId: PublicKey;
  readonly usdcMint: PublicKey;
  readonly jitoSolMint: PublicKey;
  readonly insuranceVault?: PublicKey;
}

export function getMeridianProgramConfig(
  cluster: MeridianCluster
): MeridianProgramConfig {
  if (cluster === "devnet") {
    return {
      cluster,
      clearingProgramId: new PublicKey(DEVNET_CLEARING_PROGRAM_ID_STR),
      structuredProgramId: new PublicKey(DEVNET_STRUCTURED_PROGRAM_ID_STR),
      usdcMint: new PublicKey(DEVNET_USDC_MINT_STR),
      jitoSolMint: new PublicKey(DEVNET_JITOSOL_MINT_STR),
      insuranceVault: new PublicKey(DEVNET_INSURANCE_VAULT_STR),
    };
  }
  return {
    cluster,
    clearingProgramId: new PublicKey(MAINNET_CLEARING_PROGRAM_ID_STR),
    structuredProgramId: new PublicKey(MAINNET_STRUCTURED_PROGRAM_ID_STR),
    usdcMint: new PublicKey(MAINNET_USDC_MINT_STR),
    jitoSolMint: new PublicKey(MAINNET_JITOSOL_MINT_STR),
  };
}

// ============================================================================
// CANONICAL PROTOCOL ECONOMIC CONSTANTS (1-TO-1 WITH RUST KERNEL)
// ============================================================================

export const BPS_DENOM = 10_000n;
export const PAR_NAV_MICRO = 1_000_000n;
export const VIRTUAL_SHARES = 1_000_000n;
export const VIRTUAL_ASSETS = 1_000_000n;
export const MIN_TRANCHE_DEPOSIT_MICRO = 10_000_000n; // $10.00 USDC

/** `stage2_clearing.rs`: >= 10% haircut (<= 90% LTV) for mUSD-Senior & StructuredNoteSeries. */
export const HAIRCUT_FLOOR_SENIOR_AND_NOTE_BPS = 1_000;
/** `stage2_clearing.rs`: >= 35% haircut (<= 65% LTV) for mTAIL & mLP. */
export const HAIRCUT_FLOOR_JUNIOR_TRANCHE_BPS = 3_500;

export const RECOMMENDED_LTV_SENIOR_AND_NOTE_BPS = 9_000;
export const RECOMMENDED_LTV_JUNIOR_TRANCHE_BPS = 6_500;

export const DEFAULT_LIQ_THRESHOLD_SENIOR_AND_NOTE_BPS = 9_300;
export const DEFAULT_LIQ_THRESHOLD_JUNIOR_TRANCHE_BPS = 7_500;

/** `stage2_clearing.rs`: 10h soft staleness & 24h hard staleness ($0) for mBASIS-SOL pledges. */
export const MBASIS_FUNDING_CHECK_MAX_AGE_S = 36_000n;
export const MBASIS_FUNDING_CHECK_HARD_STALE_S = 86_400n;

/** `stage2_clearing.rs`: 4.20% T-bill/USDC floor APR threshold for mUSD-Senior. */
export const SENIOR_TBILL_FLOOR_APR_BPS = 420;

/** `templates.rs`: Canonical ETN equation market ID (`#9 SOL^2`). */
export const ETN_DEFAULT_EQUATION_MARKET_ID = 9;

/** `genesis.rs`: Default profit-only anti-windfall skim tiers (`20%` on 1.0x-1.5x, `65%` > 1.5x). */
export const GENESIS_SKIM_TIER1_DEFAULT_BPS = 2_000;
export const GENESIS_SKIM_TIER2_DEFAULT_BPS = 6_500;

export const TRANCHE_SYMBOLS: Readonly<Record<number, string>> = {
  [TrancheKind.Sitg]: "mSITG",
  [TrancheKind.MTail]: "mTAIL",
  [TrancheKind.MLp]: "mLP",
  [TrancheKind.MusdSenior]: "mUSD-Senior",
};

export const NOTE_TEMPLATE_SYMBOLS: Readonly<Record<number, string>> = {
  [NoteTemplateKind.MbasisSol]: "mBASIS-SOL",
  [NoteTemplateKind.SolAutocallable]: "mAC-SOL",
  [NoteTemplateKind.SolCoveredCall]: "mCC-SOL",
  [NoteTemplateKind.BasisTrade]: "mBASIS-FIX",
  [NoteTemplateKind.ReverseConvertible]: "mRC-SOL",
  [NoteTemplateKind.Ppn]: "mPPN-SOL",
  [NoteTemplateKind.Dci]: "mDCI-SOL",
  [NoteTemplateKind.SharkFin]: "mSHARK-SOL",
  [NoteTemplateKind.LeveragedBooster]: "mBOOST-SOL",
  [NoteTemplateKind.Cln]: "mCLN-USDC",
  [NoteTemplateKind.Etn]: "ETN",
  [NoteTemplateKind.RangeAccrual]: "mRANGE-SOL",
  [NoteTemplateKind.FixedYield]: "mFIX-SOL",
  [NoteTemplateKind.DeltaNeutralYield]: "mDNY-SOL",
};

// ============================================================================
// EXACT PURE-INTEGER BIGINT ARITHMETIC HELPERS (ZERO FLOATS)
// ============================================================================

/** Exact unsigned `floor((a * b) / den)`. Returns `0n` if `den <= 0n || a <= 0n || b <= 0n`. */
export function mulDivFloor(a: bigint, b: bigint, den: bigint): bigint {
  if (den <= 0n || a <= 0n || b <= 0n) {
    return 0n;
  }
  return (a * b) / den;
}

/** Exact unsigned `ceil((a * b) / den)`. Returns `0n` if `den <= 0n || a <= 0n || b <= 0n`. */
export function mulDivCeil(a: bigint, b: bigint, den: bigint): bigint {
  if (den <= 0n || a <= 0n || b <= 0n) {
    return 0n;
  }
  return (a * b + den - 1n) / den;
}

/** Exact signed truncation toward zero `trunc((a * b) / den)` matching Rust `mul_div_i128_trunc`. */
export function mulDivSignedTrunc(a: bigint, b: bigint, den: bigint): bigint {
  if (den === 0n || a === 0n || b === 0n) {
    return 0n;
  }
  return (a * b) / den;
}

/** Clamp a `bigint` into `[minVal, maxVal]`. */
export function clampBigIntValue(
  value: bigint,
  minVal: bigint,
  maxVal: bigint
): bigint {
  if (value < minVal) return minVal;
  if (value > maxVal) return maxVal;
  return value;
}

/** Saturating unsigned subtraction `max(0n, a - b)`. */
export function saturatingSubBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a - b : 0n;
}

/** Narrowing checked conversion to Solana `u64` range `[0, 2^64 - 1]`. */
export function assertU64(value: bigint, label: string): bigint {
  if (value < 0n || value > U64_MAX) {
    throw new RangeError(`${label} out of u64 bounds: ${value.toString()}`);
  }
  return value;
}

/** Scale factor `10^decimals` for SPL token decimals (`6` or `9` standard, up to `18`). */
export function decimalScale(decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new RangeError(`Invalid SPL token decimals: ${decimals}`);
  }
  return 10n ** BigInt(decimals);
}
