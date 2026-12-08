/**
 * Lazy-loaded TransactionInstruction builders for all user-signable MERIDIAN opcodes.
 * Dynamically imported ONLY when executing or simulating a transaction so the initial
 * `Trade` bundle stays well below the 50 KiB gzipped budget.
 */

import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MICRO_MIN_BOND_MICRO_USDC,
  ORDER_FLAG_ORACLE_PEGGED,
  ORDER_FLAG_POST_ONLY,
  ORDER_FLAG_RPI,
  RESOLUTION_PERPETUAL,
  decodeMeridianError,
  type GlobalConfigAccount,
} from "@meridian/sdk/codecs";
import type { UserRestingOrderDto } from "@meridian/sdk/api-types";
import {
  buildAtomicPairFlowInstruction,
  buildBatchUpdateMarketInstruction,
  buildCancelOrderInstruction,
  buildCancelUpToTickInstruction,
  buildChallengeDcrProposalInstruction,
  buildCloseAccountRentInstruction,
  buildConvertNegRiskSimplexInstruction,
  buildDepositOrWithdrawMarginInstruction,
  buildExecuteHybridTradeInstruction,
  buildExecuteHyperSimplexTradeInstruction,
  buildFinalizeDcrResolutionInstruction,
  buildInitCompactBinaryMarketInstruction,
  buildInitHyperSimplexMarketInstruction,
  buildInitMarketAndSlabInstruction,
  buildInitOrFundLiquidityVaultInstruction,
  buildLiquidateCollarStopInstruction,
  buildLiquidatePartialSpanInstruction,
  buildManageHyperSimplexLiquidityInstruction,
  buildManageMicroSlabInstruction,
  buildMarkOrExpireOptionSeriesInstruction,
  buildOpenTranchedCollarInstruction,
  buildPlaceMakerOrderInstruction,
  buildProvidePmAmmLiquidityInstruction,
  buildRedeemHyperSimplexPositionInstruction,
  buildRedeemResolvedOutcomeInstruction,
  buildReduceOrderQtyInstruction,
  buildResolveHyperSimplexInstruction,
  buildSettleContingentPerpInstruction,
  buildSettleParametricMarketInstruction,
  buildTradeOrSettleOptionSeriesInstruction,
  buildVaultLpDepositOrWithdrawInstruction,
  getAcePriorityTier,
  hashSha256,
  type CancelOrderArgs,
  type CloseAccountRentArgs,
  type HyperSimplexTradeArgs,
  type InitCompactBinaryArgs,
  type InitHyperSimplexArgs,
  type ManageMicroSlabArgs,
  type PlaceMakerOrderArgs,
} from "@meridian/sdk/instructions";
export { hashSha256 };
import {
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  deriveCompactSlabPda,
  deriveCorrelationClusterPda,
  deriveGlobalConfigPda,
  deriveHyperSimplexMarketPda,
  deriveHyperSimplexPositionPda,
  deriveJitoSolVaultPda,
  deriveLiquidityVaultPda,
  deriveLpPositionPda,
  deriveMarginAccountPda,
  deriveMarketRiskLedgerPda,
  deriveMarketStatePda,
  deriveMarketUsdcVaultPda,
  deriveOptionSeriesPda,
  deriveOrderbookSlabPda,
  deriveSolVaultPda,
} from "@meridian/sdk/pda";
import { getBundledDevnetDeployment } from "../config/networks";
import type { DemoAccountsDto, ExtendedMarginResponse, ExtendedMarketDto, VaultSummaryDto } from "./apiTypes";
import type { GatewayApiClient } from "./gatewayApi";
import type {
  AtomicPairSubmitPayload,
  RangeSubmitPayload,
  SingleOrderSubmitPayload,
} from "../components/composer/composerHelpers";
import type { LaunchMicroSlabPayload } from "../hooks/useMeridianWorkspace";

export { decodeMeridianError, getAcePriorityTier };

const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

export function deriveAssociatedTokenAddress(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  )[0];
}

/**
 * Idempotent SPL Associated Token Account creation instruction (`ATokenGPv...` instruction byte `1`).
 * Prepended on `0x42` SPL withdrawals so fresh wallets without an existing USDC/JitoSOL ATA never fail.
 */
export function createAssociatedTokenAccountIdempotentIx(
  payer: PublicKey,
  owner: PublicKey,
  mint: PublicKey
): TransactionInstruction {
  const ata = deriveAssociatedTokenAddress(owner, mint);
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Uint8Array.of(1) as unknown as Buffer,
  });
}

function appendAccountIfMissing(
  ix: TransactionInstruction,
  pubkey: PublicKey,
  isSigner = false,
  isWritable = false
): void {
  if (!ix.keys.some((k) => k.pubkey.equals(pubkey))) {
    ix.keys.push({ pubkey, isSigner, isWritable });
  }
}

export function createTxBuildContext(params: {
  programIdStr: string;
  traderPk: PublicKey;
  subaccountId: number;
  juniorTailVaultStr?: string | null;
  usdcMintStr?: string | null;
  markets: readonly ExtendedMarketDto[];
  activeMarketId: number;
  margin: ExtendedMarginResponse | null;
  /** Optional map/list of all user subaccount margins so cross-subaccount cancels/reprices/withdraws resolve exact extraMarkets (`P1-6`). */
  allMargins?: readonly ExtendedMarginResponse[];
  api: GatewayApiClient;
  toWireTick: (market: ExtendedMarketDto, priceValue: number) => Promise<number>;
  ensureBaseGlobalTick: (marketId: number) => Promise<number>;
}): TxBuildContext {
  const programId = new PublicKey(params.programIdStr);
  const marginPda = deriveMarginAccountPda(params.traderPk, params.subaccountId, programId).address;
  const globalConfigPda = deriveGlobalConfigPda(programId).address;
  const juniorTailVaultPda = params.juniorTailVaultStr
    ? new PublicKey(params.juniorTailVaultStr)
    : deriveLiquidityVaultPda(1, 0, programId).address;
  const resolvedUsdcMintStr = params.usdcMintStr ?? getBundledDevnetDeployment()?.usdcMint ?? null;
  const usdcMint = resolvedUsdcMintStr ? new PublicKey(resolvedUsdcMintStr) : null;

  const resolveExtraMarketPdas = (
    excludeMarketIds: number[],
    limit = 12,
    subaccountIdOverride?: number
  ): PublicKey[] => {
    const excluded = new Set<number>(excludeMarketIds);
    const ids = new Set<number>();
    const targetSub = subaccountIdOverride ?? params.subaccountId;
    const targetMargin =
      (params.allMargins ?? []).find((m) => m.subaccountId === targetSub) ??
      (params.margin && params.margin.subaccountId === targetSub ? params.margin : null);
    // 1. Target subaccount's active position & resting order markets (always highest priority)
    if (targetMargin) {
      for (const p of targetMargin.perpPositions) {
        if (BigInt(p.baseLots) !== 0n || BigInt(p.lockedBidLots) > 0n || BigInt(p.lockedAskLots) > 0n) {
          if (!excluded.has(p.marketId)) ids.add(p.marketId);
        }
      }
      for (const o of targetMargin.outcomePositions) {
        if (BigInt(o.yesLots) > 0n || BigInt(o.noLots) > 0n || BigInt(o.lockedOrderLots) > 0n) {
          if (!excluded.has(o.marketId)) ids.add(o.marketId);
        }
      }
    }
    // 2. Linked markets for excluded/target markets (equations, contingent perps, simplex anchors)
    for (const m of params.markets) {
      if (!excluded.has(m.marketId)) continue;
      if (m.equation?.linkedEventMktId && !excluded.has(m.equation.linkedEventMktId)) {
        ids.add(m.equation.linkedEventMktId);
      }
      if (m.contingentEventMarketId && !excluded.has(m.contingentEventMarketId)) {
        ids.add(m.contingentEventMarketId);
      }
      if (m.contingentTargetPerpMarketId && !excluded.has(m.contingentTargetPerpMarketId)) {
        ids.add(m.contingentTargetPerpMarketId);
      }
      if (m.simplex?.anchorMktId && !excluded.has(m.simplex.anchorMktId)) {
        ids.add(m.simplex.anchorMktId);
      }
    }
    // 3. Remaining active non-isolated core markets so matched makers' cross-market SPAN checks never hit 6030 MissingMarketState
    for (const m of params.markets) {
      if (ids.size >= limit) break;
      if (excluded.has(m.marketId) || m.microSlab?.isolated) continue;
      ids.add(m.marketId);
    }
    return Array.from(ids)
      .slice(0, limit)
      .map((id) => deriveMarketStatePda(id, programId).address);
  };

  const resolveMakers = async (
    marketId: number,
    makerSide: "buy" | "sell",
    limit: number,
    excludeMargin: PublicKey
  ): Promise<PublicKey[]> => {
    try {
      const res = await params.api.resolveMakers(marketId, makerSide, limit);
      return res.makerMarginPubkeys
        .map((s) => new PublicKey(s))
        .filter((pk) => !pk.equals(excludeMargin));
    } catch {
      return [];
    }
  };

  return {
    programId,
    trader: params.traderPk,
    subaccountId: params.subaccountId,
    marginPda,
    globalConfigPda,
    juniorTailVaultPda,
    usdcMint,
    markets: params.markets,
    activeMarketId: params.activeMarketId,
    toWireTick: params.toWireTick,
    ensureBaseGlobalTick: params.ensureBaseGlobalTick,
    resolveMakers,
    resolveExtraMarketPdas,
  };
}

export async function buildCollateralWithCustodyTxIx(params: {
  ctx: TxBuildContext;
  api?: GatewayApiClient;
  networkMode?: "devnet" | "local";
  globalConfig: GlobalConfigAccount | null;
  demoAccounts: DemoAccountsDto | null;
  subaccountId: number;
  isDeposit: boolean;
  assetId: 0 | 1 | 2;
  rawAmount: bigint;
}): Promise<TransactionInstruction> {
  const { ctx, globalConfig, demoAccounts, subaccountId, isDeposit, assetId, rawAmount } = params;
  const dep = getBundledDevnetDeployment();
  let userTokenAccount: PublicKey;
  let vaultTokenAccount: PublicKey;
  if (assetId === 1) {
    userTokenAccount = ctx.trader;
    const solVaultStr = demoAccounts?.solVault ?? dep?.solVault;
    vaultTokenAccount = solVaultStr
      ? new PublicKey(solVaultStr)
      : deriveSolVaultPda(ctx.programId).address;
  } else {
    const usdcMintStr = globalConfig?.usdcMint || demoAccounts?.usdcMint || dep?.usdcMint || null;
    const jitoMintStr = globalConfig?.jitosolMint || demoAccounts?.jitosolMint || dep?.jitosolMint || null;
    const insuranceVaultStr =
      globalConfig?.insuranceVault || demoAccounts?.insuranceVault || dep?.insuranceVault || null;
    const usdcMint = usdcMintStr ? new PublicKey(usdcMintStr) : null;
    const jitoMint = jitoMintStr ? new PublicKey(jitoMintStr) : null;
    const insuranceVault = insuranceVaultStr ? new PublicKey(insuranceVaultStr) : null;
    if (assetId === 0) {
      if (!usdcMint || !insuranceVault) throw new Error("USDC custody accounts not configured on Devnet.");
      userTokenAccount = deriveAssociatedTokenAddress(ctx.trader, usdcMint);
      vaultTokenAccount = insuranceVault;
    } else {
      if (!jitoMint) throw new Error("JitoSOL custody mint not configured on Devnet.");
      userTokenAccount = deriveAssociatedTokenAddress(ctx.trader, jitoMint);
      const jitoVaultStr = demoAccounts?.jitosolVault ?? dep?.jitosolVault;
      vaultTokenAccount = jitoVaultStr
        ? new PublicKey(jitoVaultStr)
        : deriveJitoSolVaultPda(ctx.programId).address;
    }
  }
  return buildCollateralTxIx({
    programId: ctx.programId,
    trader: ctx.trader,
    globalConfigPda: ctx.globalConfigPda,
    subaccountId,
    isDeposit,
    assetId,
    rawAmount,
    userTokenAccount,
    vaultTokenAccount,
    extraMarkets:
      !isDeposit || assetId !== 0 ? ctx.resolveExtraMarketPdas([], 12, subaccountId) : undefined,
  });
}

/**
 * P1-6 fix: Plural custody builder returning `[createAtaIdempotent?, 0x42 DepositOrWithdrawMargin]`
 * so SPL USDC / JitoSOL withdrawals never fail with `AccountNotInitialized` on fresh wallets.
 */
export async function buildCollateralWithCustodyTxIxs(params: {
  ctx: TxBuildContext;
  api?: GatewayApiClient;
  networkMode?: "devnet" | "local";
  globalConfig: GlobalConfigAccount | null;
  demoAccounts: DemoAccountsDto | null;
  subaccountId: number;
  isDeposit: boolean;
  assetId: 0 | 1 | 2;
  rawAmount: bigint;
}): Promise<TransactionInstruction[]> {
  const { ctx, globalConfig, demoAccounts, assetId } = params;
  const ixs: TransactionInstruction[] = [];
  if (assetId !== 1) {
    const dep = getBundledDevnetDeployment();
    const mintStr =
      assetId === 0
        ? globalConfig?.usdcMint || demoAccounts?.usdcMint || dep?.usdcMint || null
        : globalConfig?.jitosolMint || demoAccounts?.jitosolMint || dep?.jitosolMint || null;
    if (mintStr) {
      ixs.push(createAssociatedTokenAccountIdempotentIx(ctx.trader, ctx.trader, new PublicKey(mintStr)));
    }
  }
  ixs.push(await buildCollateralWithCustodyTxIx(params));
  return ixs;
}

export function buildFundVaultAutoTxIx(params: {
  ctx: TxBuildContext;
  vault: VaultSummaryDto;
  depositAmountMicroUsdc: bigint;
  globalConfig: GlobalConfigAccount | null;
  demoAccounts: DemoAccountsDto | null;
}): TransactionInstruction {
  const dep = getBundledDevnetDeployment();
  const usdcMintStr =
    params.globalConfig?.usdcMint || params.demoAccounts?.usdcMint || dep?.usdcMint || null;
  const insuranceVaultStr =
    params.globalConfig?.insuranceVault ||
    params.demoAccounts?.insuranceVault ||
    dep?.insuranceVault ||
    null;
  const usdcMint = usdcMintStr ? new PublicKey(usdcMintStr) : null;
  const insuranceVault = insuranceVaultStr ? new PublicKey(insuranceVaultStr) : null;
  return buildFundVaultTxIx({
    ctx: params.ctx,
    vault: params.vault,
    depositAmountMicroUsdc: params.depositAmountMicroUsdc,
    usdcMint,
    insuranceVault,
  });
}

let clientOrderSeq = BigInt(Date.now() % 1_000_000) * 1000n;
function nextClientOrderId(): bigint {
  clientOrderSeq += 1n;
  return clientOrderSeq;
}

export interface TxBuildContext {
  programId: PublicKey;
  trader: PublicKey;
  subaccountId?: number;
  marginPda: PublicKey;
  globalConfigPda: PublicKey;
  juniorTailVaultPda: PublicKey;
  usdcMint?: PublicKey | null;
  markets: readonly ExtendedMarketDto[];
  activeMarketId: number;
  toWireTick: (market: ExtendedMarketDto, priceValue: number) => Promise<number>;
  ensureBaseGlobalTick: (marketId: number) => Promise<number>;
  resolveMakers: (
    marketId: number,
    makerSide: "buy" | "sell",
    limit: number,
    excludeMargin: PublicKey
  ) => Promise<PublicKey[]>;
  resolveExtraMarketPdas: (
    excludeMarketIds: number[],
    limit?: number,
    subaccountIdOverride?: number
  ) => PublicKey[];
}

export type RangeStripMode = "threshold" | "simplex-buckets";

export interface RangeStripSubmitPayload extends RangeSubmitPayload {
  mode?: RangeStripMode;
  upperLimitYesBps?: number;
}

export async function buildRangeStripBatchTx(
  ctx: TxBuildContext,
  draft: RangeStripSubmitPayload
): Promise<TransactionInstruction[]> {
  const { programId, trader, marginPda, globalConfigPda } = ctx;
  const lowMkt = ctx.markets.find((m) => m.marketId === draft.lowerMarketId);
  const highMkt = ctx.markets.find((m) => m.marketId === draft.upperMarketId);
  const lowStrike = BigInt(lowMkt?.parametricStrikeQ64 || "0");
  const highStrike = BigInt(highMkt?.parametricStrikeQ64 || "0");
  const effectiveMode: RangeStripMode =
    draft.mode ?? (lowStrike === 0n || highStrike === 0n ? "simplex-buckets" : "threshold");

  const lowMktPda = deriveMarketStatePda(draft.lowerMarketId, programId).address;

  if (effectiveMode === "simplex-buckets") {
    if (draft.upperMarketId === draft.lowerMarketId) {
      const lowMakers = await ctx.resolveMakers(draft.lowerMarketId, "buy", 10, marginPda);
      const baseExtras = ctx.resolveExtraMarketPdas([draft.lowerMarketId], 12);
      return [
        buildExecuteHybridTradeInstruction(
          {
            takerOrDelegate: trader,
            globalConfig: globalConfigPda,
            marketState: lowMktPda,
            orderbookSlab: deriveOrderbookSlabPda(draft.lowerMarketId, programId).address,
            takerMargin: marginPda,
            makerMargins: lowMakers,
            extraMarkets: baseExtras,
          },
          { side: 1, isNo: 0, limitPriceBps: draft.lowerLimitYesBps, maxLots: draft.lots, tif: 1 },
          programId
        ),
      ];
    }

    const highMktPda = deriveMarketStatePda(draft.upperMarketId, programId).address;
    const [lowMakers, highMakers] = await Promise.all([
      ctx.resolveMakers(draft.lowerMarketId, "buy", 10, marginPda),
      ctx.resolveMakers(draft.upperMarketId, "buy", 10, marginPda),
    ]);
    const baseExtras = ctx.resolveExtraMarketPdas([draft.lowerMarketId, draft.upperMarketId], 10);
    const upperYesLimitBps = Math.max(
      100,
      Math.min(9_900, Math.round(draft.upperLimitYesBps ?? draft.upperLimitNoBps))
    );
    return [
      buildExecuteHybridTradeInstruction(
        {
          takerOrDelegate: trader,
          globalConfig: globalConfigPda,
          marketState: lowMktPda,
          orderbookSlab: deriveOrderbookSlabPda(draft.lowerMarketId, programId).address,
          takerMargin: marginPda,
          makerMargins: lowMakers,
          extraMarkets: [...baseExtras, highMktPda],
        },
        { side: 1, isNo: 0, limitPriceBps: draft.lowerLimitYesBps, maxLots: draft.lots, tif: 1 },
        programId
      ),
      buildExecuteHybridTradeInstruction(
        {
          takerOrDelegate: trader,
          globalConfig: globalConfigPda,
          marketState: highMktPda,
          orderbookSlab: deriveOrderbookSlabPda(draft.upperMarketId, programId).address,
          takerMargin: marginPda,
          makerMargins: highMakers,
          extraMarkets: [...baseExtras, lowMktPda],
        },
        { side: 1, isNo: 0, limitPriceBps: upperYesLimitBps, maxLots: draft.lots, tif: 1 },
        programId
      ),
    ];
  }

  const highMktPda = deriveMarketStatePda(draft.upperMarketId, programId).address;
  const [lowMakers, highMakers] = await Promise.all([
    ctx.resolveMakers(draft.lowerMarketId, "buy", 10, marginPda),
    ctx.resolveMakers(draft.upperMarketId, "sell", 10, marginPda),
  ]);
  const baseExtras = ctx.resolveExtraMarketPdas([draft.lowerMarketId, draft.upperMarketId], 10);
  return [
    buildExecuteHybridTradeInstruction(
      {
        takerOrDelegate: trader,
        globalConfig: globalConfigPda,
        marketState: lowMktPda,
        orderbookSlab: deriveOrderbookSlabPda(draft.lowerMarketId, programId).address,
        takerMargin: marginPda,
        makerMargins: lowMakers,
        extraMarkets: [...baseExtras, highMktPda],
      },
      { side: 1, isNo: 0, limitPriceBps: draft.lowerLimitYesBps, maxLots: draft.lots, tif: 1 },
      programId
    ),
    buildExecuteHybridTradeInstruction(
      {
        takerOrDelegate: trader,
        globalConfig: globalConfigPda,
        marketState: highMktPda,
        orderbookSlab: deriveOrderbookSlabPda(draft.upperMarketId, programId).address,
        takerMargin: marginPda,
        makerMargins: highMakers,
        extraMarkets: [...baseExtras, lowMktPda],
      },
      { side: 1, isNo: 1, limitPriceBps: draft.upperLimitNoBps, maxLots: draft.lots, tif: 1 },
      programId
    ),
  ];
}

export async function buildDraftInstructions(
  ctx: TxBuildContext,
  draft: SingleOrderSubmitPayload | AtomicPairSubmitPayload | RangeStripSubmitPayload,
  targetMarketId?: number
): Promise<TransactionInstruction[]> {
  const { programId, trader, marginPda, globalConfigPda } = ctx;

  if ("lowerMarketId" in draft) {
    return buildRangeStripBatchTx(ctx, draft);
  }

  if ("marketBId" in draft) {
    const mktA = ctx.markets.find((m) => m.marketId === draft.marketAId);
    const mktB = ctx.markets.find((m) => m.marketId === draft.marketBId);
    if (!mktA || !mktB) return [];
    const [tickA, tickB] = await Promise.all([
      ctx.toWireTick(mktA, draft.limitPriceAValue),
      ctx.toWireTick(mktB, draft.limitPriceBValue),
    ]);
    const sideACanBuy = (draft.sideA === "BUY") !== draft.isNoA;
    const sideBCanBuy = (draft.sideB === "BUY") !== draft.isNoB;
    const [makersA, makersB] = await Promise.all([
      ctx.resolveMakers(draft.marketAId, sideACanBuy ? "buy" : "sell", 4, marginPda),
      ctx.resolveMakers(draft.marketBId, sideBCanBuy ? "buy" : "sell", 4, marginPda),
    ]);
    const seen = new Set<string>([marginPda.toBase58()]);
    const makers: PublicKey[] = [];
    for (const pk of [...makersA, ...makersB]) {
      const b58 = pk.toBase58();
      if (!seen.has(b58) && makers.length < 6) {
        seen.add(b58);
        makers.push(pk);
      }
    }
    const extraMarkets = ctx.resolveExtraMarketPdas([draft.marketAId, draft.marketBId], 4);
    return [
      buildAtomicPairFlowInstruction(
        {
          takerOrDelegate: trader,
          globalConfig: globalConfigPda,
          marketA: deriveMarketStatePda(draft.marketAId, programId).address,
          slabA: deriveOrderbookSlabPda(draft.marketAId, programId).address,
          marketB: deriveMarketStatePda(draft.marketBId, programId).address,
          slabB: deriveOrderbookSlabPda(draft.marketBId, programId).address,
          takerMargin: marginPda,
          makerMargins: makers,
          extraMarkets,
        },
        {
          mode: draft.execMode,
          flags: 0,
          sideA: draft.sideA === "BUY" ? 1 : 0,
          isNoA: draft.isNoA ? 1 : 0,
          limitPriceABps: tickA,
          sideB: draft.sideB === "BUY" ? 1 : 0,
          isNoB: draft.isNoB ? 1 : 0,
          limitPriceBBps: tickB,
          ratioA: draft.ratioA,
          ratioB: draft.ratioB,
          minBundles: draft.execMode === 0 ? draft.bundles : 1n,
          maxBundles: draft.bundles,
          maxNetDebitPerBundleMicro: 0n,
        },
        programId
      ),
    ];
  }

  const effectiveMarketId = targetMarketId ?? ctx.activeMarketId;
  const m = ctx.markets.find((x) => x.marketId === effectiveMarketId);
  if (!m) return [];
  const marketPda = deriveMarketStatePda(m.marketId, programId).address;
  const slabPda = deriveOrderbookSlabPda(m.marketId, programId).address;
  const extraMarkets = ctx.resolveExtraMarketPdas([m.marketId], 12);

  if (draft.mode === "collar") {
    const makers = await ctx.resolveMakers(m.marketId, "buy", 12, marginPda);
    return [
      buildOpenTranchedCollarInstruction(
        {
          trader,
          globalConfig: globalConfigPda,
          marketState: marketPda,
          orderbookSlab: slabPda,
          traderMargin: marginPda,
          juniorTailVault: ctx.juniorTailVaultPda,
          makerMargins: makers,
          extraMarkets,
        },
        {
          lots: draft.lots,
          floorBps: draft.floorBps,
          limitPriceBps: Math.max(1, Math.min(9_999, Math.round(draft.priceValue))),
        },
        programId
      ),
    ];
  }

  const wireTick = await ctx.toWireTick(m, draft.priceValue);
  if (draft.mode === "limit" || draft.mode === "pegged") {
    const flags =
      ORDER_FLAG_POST_ONLY |
      (draft.mode === "pegged" ? ORDER_FLAG_ORACLE_PEGGED : 0) |
      (draft.isRpi ? ORDER_FLAG_RPI : 0);
    return [
      buildPlaceMakerOrderInstruction(
        {
          traderOrDelegate: trader,
          globalConfig: globalConfigPda,
          marketState: marketPda,
          orderbookSlab: slabPda,
          marginAccount: marginPda,
          extraMarkets,
        },
        {
          side: draft.side === "BUY" ? 1 : 0,
          isNo: draft.isNo ? 1 : 0,
          priceBps: wireTick,
          qtyLots: draft.lots,
          clientId: nextClientOrderId(),
          flags,
          pegOrTtl: draft.mode === "pegged" ? draft.pegOffsetBps : 0,
        },
        programId
      ),
    ];
  }

  const isCanBuy = (draft.side === "BUY") !== draft.isNo;
  const makers = await ctx.resolveMakers(m.marketId, isCanBuy ? "buy" : "sell", 12, marginPda);
  return [
    buildExecuteHybridTradeInstruction(
      {
        takerOrDelegate: trader,
        globalConfig: globalConfigPda,
        marketState: marketPda,
        orderbookSlab: slabPda,
        takerMargin: marginPda,
        makerMargins: makers,
        extraMarkets,
      },
      {
        side: draft.side === "BUY" ? 1 : 0,
        isNo: draft.isNo ? 1 : 0,
        limitPriceBps: wireTick,
        maxLots: draft.lots,
        tif: draft.tif,
      },
      programId
    ),
  ];
}

export function buildCancelOrderTxIx(
  ctx: TxBuildContext,
  order: UserRestingOrderDto
): TransactionInstruction {
  const marginPda = deriveMarginAccountPda(ctx.trader, order.subaccountId, ctx.programId).address;
  return buildCancelOrderInstruction(
    {
      traderOrDelegate: ctx.trader,
      marketState: deriveMarketStatePda(order.marketId, ctx.programId).address,
      orderbookSlab: deriveOrderbookSlabPda(order.marketId, ctx.programId).address,
      marginAccount: marginPda,
      globalConfig: ctx.globalConfigPda,
      extraMarkets: ctx.resolveExtraMarketPdas([order.marketId], 12, order.subaccountId),
    },
    { orderSlotIdx: order.slotIdx, orderId: BigInt(order.orderId) },
    ctx.programId
  );
}

export function buildReduceOrderTxIx(
  ctx: TxBuildContext,
  order: UserRestingOrderDto,
  newQtyLots: bigint
): TransactionInstruction {
  const marginPda = deriveMarginAccountPda(ctx.trader, order.subaccountId, ctx.programId).address;
  return buildReduceOrderQtyInstruction(
    {
      traderOrDelegate: ctx.trader,
      marketState: deriveMarketStatePda(order.marketId, ctx.programId).address,
      orderbookSlab: deriveOrderbookSlabPda(order.marketId, ctx.programId).address,
      marginAccount: marginPda,
      globalConfig: ctx.globalConfigPda,
      extraMarkets: ctx.resolveExtraMarketPdas([order.marketId], 12, order.subaccountId),
    },
    { orderSlotIdx: order.slotIdx, newQtyLots },
    ctx.programId
  );
}

export async function buildRepriceOrderTxIxs(
  ctx: TxBuildContext,
  order: UserRestingOrderDto,
  newTickIdx: number
): Promise<TransactionInstruction[]> {
  const mkt = ctx.markets.find((m) => m.marketId === order.marketId);
  const isBinary = mkt?.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
  let wirePriceBps = newTickIdx;
  if (!isBinary) {
    const bgt = await ctx.ensureBaseGlobalTick(order.marketId);
    wirePriceBps = Math.max(0, Math.min(9_983, newTickIdx - bgt));
  } else {
    wirePriceBps = Math.max(100, Math.min(9_900, newTickIdx));
  }
  const marginPda = deriveMarginAccountPda(ctx.trader, order.subaccountId, ctx.programId).address;
  const marketPda = deriveMarketStatePda(order.marketId, ctx.programId).address;
  const slabPda = deriveOrderbookSlabPda(order.marketId, ctx.programId).address;
  const extraMarkets = ctx.resolveExtraMarketPdas([order.marketId], 12, order.subaccountId);

  const isSyntheticNoOrder = isBinary && Boolean(order.isSyntheticNo);
  // Canonical YES slab stores BUY NO @ p as canonical YES SELL @ (10_000 - p).
  // Re-encoding with isNo=1 requires inverting back to user NO side & NO price!
  const wireSide: 0 | 1 = isSyntheticNoOrder
    ? order.side === "buy"
      ? 0
      : 1
    : order.side === "buy"
      ? 1
      : 0;
  const finalPriceBps = isSyntheticNoOrder
    ? Math.max(100, Math.min(9_900, 10_000 - wirePriceBps))
    : wirePriceBps;

  return [
    buildCancelOrderInstruction(
      {
        traderOrDelegate: ctx.trader,
        marketState: marketPda,
        orderbookSlab: slabPda,
        marginAccount: marginPda,
        globalConfig: ctx.globalConfigPda,
        extraMarkets,
      },
      { orderSlotIdx: order.slotIdx, orderId: BigInt(order.orderId) },
      ctx.programId
    ),
    buildPlaceMakerOrderInstruction(
      {
        traderOrDelegate: ctx.trader,
        globalConfig: ctx.globalConfigPda,
        marketState: marketPda,
        orderbookSlab: slabPda,
        marginAccount: marginPda,
        extraMarkets,
      },
      {
        side: wireSide,
        isNo: isSyntheticNoOrder ? 1 : 0,
        priceBps: finalPriceBps,
        qtyLots: BigInt(order.qtyLots),
        clientId: nextClientOrderId(),
        flags:
          ORDER_FLAG_POST_ONLY |
          (order.isOraclePegged ? ORDER_FLAG_ORACLE_PEGGED : 0) |
          (order.isRpi ? ORDER_FLAG_RPI : 0),
        pegOrTtl: order.isOraclePegged ? ((order as { pegOrTtl?: number }).pegOrTtl ?? 0) : 0,
      },
      ctx.programId
    ),
  ];
}

export function buildCollateralTxIx(params: {
  programId: PublicKey;
  trader: PublicKey;
  globalConfigPda: PublicKey;
  subaccountId: number;
  isDeposit: boolean;
  assetId: 0 | 1 | 2;
  rawAmount: bigint;
  userTokenAccount: PublicKey;
  vaultTokenAccount: PublicKey;
  extraMarkets?: PublicKey[];
}): TransactionInstruction {
  const marginPda = deriveMarginAccountPda(params.trader, params.subaccountId, params.programId).address;
  const ix = buildDepositOrWithdrawMarginInstruction(
    {
      owner: params.trader,
      globalConfig: params.globalConfigPda,
      marginAccount: marginPda,
      userTokenAccount: params.userTokenAccount,
      vaultTokenAccount: params.vaultTokenAccount,
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
      systemProgram: SYSTEM_PROGRAM_ID,
      extraMarkets: params.extraMarkets,
    },
    {
      isDeposit: params.isDeposit ? 1 : 0,
      assetId: params.assetId,
      amount: params.rawAmount,
      subaccountId: params.subaccountId,
    },
    params.programId
  );
  // Always ensure fee payer is writable & SystemProgram is appended on deposits so a user's first
  // deposit auto-allocates their MarginAccount PDA on Solana Devnet (USDC, SOL, and JitoSOL).
  if (params.isDeposit) {
    if (ix.keys[0]) {
      ix.keys[0].isWritable = true;
    }
    appendAccountIfMissing(ix, SYSTEM_PROGRAM_ID, false, false);
  }
  return ix;
}

/**
 * P1-6 fix: Build `0x42` collateral instructions, automatically prepending idempotent ATA creation
 * on SPL (USDC / JitoSOL) withdrawals so fresh wallets without an existing token account never fail.
 */
export function buildCollateralTxIxs(params: {
  programId: PublicKey;
  trader: PublicKey;
  globalConfigPda: PublicKey;
  subaccountId: number;
  isDeposit: boolean;
  assetId: 0 | 1 | 2;
  rawAmount: bigint;
  userTokenAccount: PublicKey;
  vaultTokenAccount: PublicKey;
  mint?: PublicKey | null;
  extraMarkets?: PublicKey[];
}): TransactionInstruction[] {
  const ixs: TransactionInstruction[] = [];
  if (!params.isDeposit && params.assetId !== 1 && params.mint) {
    ixs.push(createAssociatedTokenAccountIdempotentIx(params.trader, params.trader, params.mint));
  }
  ixs.push(buildCollateralTxIx(params));
  return ixs;
}

export function buildSimplexRebalanceTxIx(
  ctx: TxBuildContext,
  groupId: number,
  clusterMarkets: ExtendedMarketDto[]
): TransactionInstruction {
  const sorted = [...clusterMarkets].sort(
    (a, b) => (a.simplex?.outcomeIdx ?? 0) - (b.simplex?.outcomeIdx ?? 0)
  );
  return buildConvertNegRiskSimplexInstruction(
    {
      keeper: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      keeperMargin: ctx.marginPda,
      marketStates: sorted.map((m) => deriveMarketStatePda(m.marketId, ctx.programId).address),
      extraMarkets: ctx.resolveExtraMarketPdas(sorted.map((m) => m.marketId), 12),
    },
    { simplexGroupId: groupId, nOutcomes: sorted.length, maxQLots: 0n, minSurplusMicroUsdc: 0n },
    ctx.programId
  );
}

export function buildLaunchMicroSlabTxIx(
  ctx: TxBuildContext,
  payload: LaunchMicroSlabPayload,
  subaccountId: number
): TransactionInstruction {
  // `[P1-7 / NEW-P1-3]`: Route standalone binary community market creation straight to 1-tx `0x07 CompactBinarySlab` (~0.075 SOL)!
  if (payload.isBinaryStandalone || payload.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
    const takerFee = Math.max(0, Math.min(500, Math.round(payload.takerFeeBps)));
    const signedRebate = -Math.min(Math.floor(takerFee / 2), Math.abs(Math.round(payload.makerRebateBps)));
    const strikeMicro = payload.parametricStrikeMicroUsdc ?? 0n;
    const hasPythParams = payload.pythLazerFeedId > 0 && strikeMicro > 0n;
    const resolutionKind =
      payload.resolutionKind === 1 && hasPythParams
        ? 1
        : payload.resolutionKind === 2
          ? 2
          : hasPythParams
            ? 1
            : 2;
    const expiryTsS = payload.expiryTsS ?? BigInt(Math.floor(Date.now() / 1000) + 86_400);
    const hasNonZeroSpec =
      payload.resolutionSpecHash !== undefined && payload.resolutionSpecHash.some((b) => b !== 0);
    const resolutionSpecHash = hasNonZeroSpec
      ? payload.resolutionSpecHash!
      : hashSha256(
          new TextEncoder().encode(
            `meridian:compact:${payload.marketId}:${expiryTsS.toString()}`
          )
        );
    return buildInitCompactBinaryTxIx(ctx, {
      marketId: payload.marketId,
      riskGroupId: payload.riskGroupId ?? 0,
      resolutionKind,
      comparisonOp: payload.comparisonOp ?? 0,
      outcomeIdx: 0,
      hyperEventId: 0,
      pythLazerFeedId: resolutionKind === 1 ? payload.pythLazerFeedId : 0,
      baseTakerFeeBps: takerFee,
      baseMakerRebateBps: signedRebate,
      initMarkProbBps: payload.initMarkProbBps ?? 5_000,
      creatorSubaccountId: subaccountId,
      expiryTsS,
      parametricStrikeMicroUsdc: resolutionKind === 1 ? strikeMicro : 0n,
      upperStrikeMicroUsdc: resolutionKind === 1 ? (payload.upperStrikeMicroUsdc ?? 0n) : 0n,
      bondMicroUsdc: payload.bondMicroUsdc,
      ammInitialLLots: 0n,
      resolutionSpecHash,
      subaccountId,
    });
  }
  if (!payload.pythLazerFeedId || payload.pythLazerFeedId === 6) {
    throw new Error("Isolated markets cannot reuse the core SOL collateral feed (#6). Choose another oracle feed.");
  }
  const takerFee = Math.max(5, Math.min(100, Math.round(payload.takerFeeBps)));
  const maxRebate = Math.floor(takerFee / 2);
  const signedRebate = -Math.min(maxRebate, Math.abs(Math.round(payload.makerRebateBps)));
  const initPriceU16 = Math.max(1, Math.min(65_535, Math.round(payload.initMarkPriceUsd)));
  const bond =
    payload.bondMicroUsdc >= MICRO_MIN_BOND_MICRO_USDC
      ? payload.bondMicroUsdc
      : MICRO_MIN_BOND_MICRO_USDC;
  const mktPda = deriveMarketStatePda(payload.marketId, ctx.programId);
  const slabPda = deriveOrderbookSlabPda(payload.marketId, ctx.programId);
  const vaultPda = deriveMarketUsdcVaultPda(payload.marketId, ctx.programId);
  const ix = buildInitMarketAndSlabInstruction(
    {
      admin: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      marketState: mktPda.address,
      orderbookSlab: slabPda.address,
      usdcVault: vaultPda.address,
      creatorMargin: ctx.marginPda,
      extraMarkets: ctx.resolveExtraMarketPdas([payload.marketId], 12),
    },
    {
      marketId: payload.marketId,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 2,
      resolutionKind: RESOLUTION_PERPETUAL,
      comparisonOp: 0,
      bump: mktPda.bump,
      vaultBump: vaultPda.bump,
      slabBump: slabPda.bump,
      tickSizeMicroUsdc: payload.tickSizeMicroUsdc ?? 10_000,
      pythLazerFeedId: payload.pythLazerFeedId,
      baseTakerFeeBps: takerFee,
      baseMakerRebateBps: signedRebate,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: initPriceU16,
      lotSizeMicroUsdc: 1_000_000n,
      expiryTsS: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      initDEffMicroUsdc: 0n,
      resolutionSpecHash: new Uint8Array(32),
      microSlab: { bondMicroUsdc: bond, creatorSubaccountId: subaccountId },
    },
    ctx.programId
  );
  // Append SystemProgram + UsdcMint + TokenProgram so permissionless Micro-Slab creation
  // auto-allocates MarketState, OrderbookSlab, and MarketUsdcVault SPL Token account on Devnet.
  appendAccountIfMissing(ix, SYSTEM_PROGRAM_ID, false, false);
  const usdcMint =
    ctx.usdcMint ??
    (getBundledDevnetDeployment()?.usdcMint
      ? new PublicKey(getBundledDevnetDeployment()!.usdcMint!)
      : null);
  if (usdcMint) {
    appendAccountIfMissing(ix, usdcMint, false, false);
  }
  appendAccountIfMissing(ix, SPL_TOKEN_PROGRAM_ID, false, false);
  return ix;
}

export function buildManageMicroSlabTxIx(
  ctx: TxBuildContext,
  marketId: number,
  action: ManageMicroSlabArgs["action"],
  opts?: {
    amountMicroUsdc?: bigint;
    primaryMargin?: PublicKey | string;
    victimMargin?: PublicKey | string;
    sourceMarketId?: number;
    anchorMarketId?: number;
    linkedEventMarketId?: number;
  }
): TransactionInstruction {
  const toPk = (v?: PublicKey | string): PublicKey | undefined =>
    v === undefined ? undefined : typeof v === "string" ? new PublicKey(v) : v;
  const mkt = ctx.markets.find((m) => m.marketId === marketId);
  const needsPrimary = action === 1 || action === 2 || action === 4 || action === 5 || action === 6;
  const primaryMargin = toPk(opts?.primaryMargin) ?? (needsPrimary ? ctx.marginPda : undefined);
  const victimMargin = toPk(opts?.victimMargin);
  if (action === 5) {
    if (!primaryMargin || !victimMargin) {
      throw new Error(
        "ManageMicroSlab action 5 (ISO_DELEVERAGE) requires both primaryMargin and victimMargin."
      );
    }
    if (primaryMargin.equals(victimMargin)) {
      throw new Error("ManageMicroSlab victimMargin must not equal primaryMargin.");
    }
  }
  const resolvedSourceId =
    opts?.sourceMarketId ??
    ((action === 2 || action === 8)
      ? (mkt?.fundingRate?.sourceMarketId ??
        (mkt?.equation?.eqOp === 5 ? mkt.equation.linkedEventMktId : undefined))
      : undefined);
  const sourceSlab =
    resolvedSourceId !== undefined &&
    (action === 8 || (action === 2 && !mkt?.microSlab?.graduated))
      ? deriveOrderbookSlabPda(resolvedSourceId, ctx.programId).address
      : undefined;
  const resolvedAnchorId =
    opts?.anchorMarketId ?? (action === 7 ? mkt?.simplex?.anchorMktId : undefined);
  const anchorMarket =
    resolvedAnchorId !== undefined && resolvedAnchorId !== marketId
      ? deriveMarketStatePda(resolvedAnchorId, ctx.programId).address
      : undefined;
  const resolvedLinkedId =
    opts?.linkedEventMarketId ??
    (action === 0 && mkt?.equation?.eqOp === 4 ? mkt.equation.linkedEventMktId : undefined);
  const linkedEventMarket =
    resolvedLinkedId !== undefined
      ? deriveMarketStatePda(resolvedLinkedId, ctx.programId).address
      : undefined;

  return buildManageMicroSlabInstruction(
    {
      signer: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      marketState: deriveMarketStatePda(marketId, ctx.programId).address,
      orderbookSlab: deriveOrderbookSlabPda(marketId, ctx.programId).address,
      primaryMargin,
      victimMargin,
      sourceSlab,
      anchorMarket,
      linkedEventMarket,
      extraMarkets: needsPrimary ? ctx.resolveExtraMarketPdas([marketId], 12) : undefined,
    },
    { action, amountMicroUsdc: opts?.amountMicroUsdc ?? 0n },
    ctx.programId
  );
}

/**
 * Opcode `0x03` (`SettleParametricMarket`): Permissionless Pyth settlement with V6.2 Simplex `anchorMarket`.
 */
export function buildSettleParametricTxIx(
  ctx: TxBuildContext,
  marketId: number,
  ed25519IxIdx = 0,
  anchorMarketId?: number
): TransactionInstruction {
  const mkt = ctx.markets.find((m) => m.marketId === marketId);
  const resolvedAnchor = anchorMarketId ?? mkt?.simplex?.anchorMktId;
  return buildSettleParametricMarketInstruction(
    {
      keeper: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      marketState: deriveMarketStatePda(marketId, ctx.programId).address,
      anchorMarket:
        resolvedAnchor !== undefined && resolvedAnchor !== marketId
          ? deriveMarketStatePda(resolvedAnchor, ctx.programId).address
          : undefined,
    },
    { ed25519IxIdx },
    ctx.programId
  );
}

export function buildPmAmmLpTxIx(
  ctx: TxBuildContext,
  marketId: number,
  isDeposit: boolean,
  shareAmount: bigint
): TransactionInstruction {
  const mktPda = deriveMarketStatePda(marketId, ctx.programId).address;
  const ix = buildProvidePmAmmLiquidityInstruction(
    {
      lpOwner: ctx.trader,
      marketState: mktPda,
      marginAccount: ctx.marginPda,
      lpPosition: deriveLpPositionPda(mktPda, ctx.trader, ctx.programId).address,
      globalConfig: ctx.globalConfigPda,
      extraMarkets: isDeposit ? ctx.resolveExtraMarketPdas([marketId], 12) : undefined,
    },
    { isDeposit: isDeposit ? 1 : 0, shareAmount },
    ctx.programId
  );
  if (ix.keys[0]) {
    ix.keys[0].isWritable = true;
  }
  appendAccountIfMissing(ix, SYSTEM_PROGRAM_ID, false, false);
  return ix;
}

export function buildFundVaultTxIx(params: {
  ctx: TxBuildContext;
  vault: VaultSummaryDto;
  depositAmountMicroUsdc: bigint;
  usdcMint: PublicKey | null;
  insuranceVault: PublicKey | null;
}): TransactionInstruction {
  const { ctx, vault, depositAmountMicroUsdc, usdcMint, insuranceVault } = params;
  const { address: vaultPda, bump } = deriveLiquidityVaultPda(vault.vaultKind, 0, ctx.programId);
  const ix = buildInitOrFundLiquidityVaultInstruction(
    {
      adminOrFunder: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      liquidityVault: vaultPda,
      funderUsdcToken: usdcMint ? deriveAssociatedTokenAddress(ctx.trader, usdcMint) : undefined,
      insuranceVault: insuranceVault ?? undefined,
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
    },
    {
      vaultKind: vault.vaultKind,
      bump,
      marketId: 0,
      maxSingleMarketCapBps: vault.maxSingleMarketCapBps,
      maxGroupCapBps: vault.maxGroupCapBps,
      maxUtilizationBps: vault.maxUtilizationBps,
      depositAmountMicroUsdc,
    },
    ctx.programId
  );
  if (ix.keys[0]) {
    ix.keys[0].isWritable = true;
  }
  appendAccountIfMissing(ix, SYSTEM_PROGRAM_ID, false, false);
  return ix;
}

export function buildChallengeDcrTxIx(
  ctx: TxBuildContext,
  marketId: number,
  counterOutcomeBps: 0 | 5000 | 10000
): TransactionInstruction {
  return buildChallengeDcrProposalInstruction(
    {
      challenger: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      marketState: deriveMarketStatePda(marketId, ctx.programId).address,
      challengerMarginOrUsdc: ctx.marginPda,
      marketUsdcVault: deriveMarketUsdcVaultPda(marketId, ctx.programId).address,
      extraMarkets: ctx.resolveExtraMarketPdas([marketId], 12),
    },
    { counterOutcomeBps },
    ctx.programId
  );
}

export function buildFinalizeDcrTxIx(
  ctx: TxBuildContext,
  marketId: number,
  simplexAnchorId?: number,
  opts?: {
    winnerMarginStr?: string;
    mode?: 0 | 1 | 2;
    councilMerkleProof?: readonly Uint8Array[];
    includeOrderbookSlab?: boolean;
    isCompactSlab?: boolean;
    insuranceVaultStr?: string;
  }
): TransactionInstruction {
  const mkt = ctx.markets.find((m) => m.marketId === marketId);
  const compactSlabPda = deriveCompactSlabPda(marketId, ctx.programId).address;
  const isCompact = Boolean(
    opts?.isCompactSlab ??
      (mkt?.slabPubkey && mkt.slabPubkey === compactSlabPda.toBase58())
  );
  const isMicro = Boolean(
    opts?.includeOrderbookSlab ?? (isCompact || mkt?.microSlab?.isolated || marketId >= 0x8000)
  );
  const winnerMargin = opts?.winnerMarginStr
    ? new PublicKey(opts.winnerMarginStr)
    : ctx.marginPda;
  const marketUsdcVault = isCompact
    ? opts?.insuranceVaultStr
      ? new PublicKey(opts.insuranceVaultStr)
      : mkt?.usdcVaultPubkey
        ? new PublicKey(mkt.usdcVaultPubkey)
        : deriveMarketUsdcVaultPda(marketId, ctx.programId).address
    : deriveMarketUsdcVaultPda(marketId, ctx.programId).address;
  return buildFinalizeDcrResolutionInstruction(
    {
      caller: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      marketState: deriveMarketStatePda(marketId, ctx.programId).address,
      marketUsdcVault,
      winnerMarginOrUsdc: winnerMargin,
      sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
      simplexAnchorMarket:
        simplexAnchorId && simplexAnchorId !== marketId
          ? deriveMarketStatePda(simplexAnchorId, ctx.programId).address
          : undefined,
      orderbookSlab: isCompact
        ? compactSlabPda
        : isMicro
          ? deriveOrderbookSlabPda(marketId, ctx.programId).address
          : undefined,
    },
    {
      mode: opts?.mode ?? 0,
      ed25519IxIdx: 0xff,
      councilMerkleProof: opts?.councilMerkleProof,
    },
    ctx.programId
  );
}

export function buildLiquidateCollarStopTxIx(
  ctx: TxBuildContext,
  marketId: number,
  liquidateeMarginStr: string,
  outcomeSlotIdx: number,
  maxLots: bigint
): TransactionInstruction {
  return buildLiquidateCollarStopInstruction(
    {
      keeper: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      marketState: deriveMarketStatePda(marketId, ctx.programId).address,
      liquidateeMargin: new PublicKey(liquidateeMarginStr),
      keeperMargin: ctx.marginPda,
      juniorTailVault: ctx.juniorTailVaultPda,
      extraMarkets: ctx.resolveExtraMarketPdas([marketId], 12),
    },
    { outcomeSlotIdx, maxLots },
    ctx.programId
  );
}

export function buildRedeemOutcomeTxIx(
  ctx: TxBuildContext,
  marketId: number
): TransactionInstruction {
  return buildRedeemResolvedOutcomeInstruction(
    {
      owner: ctx.trader,
      marketState: deriveMarketStatePda(marketId, ctx.programId).address,
      marginAccount: ctx.marginPda,
      juniorTailVault: ctx.juniorTailVaultPda,
      globalConfig: ctx.globalConfigPda,
    },
    { marketId },
    ctx.programId
  );
}

export function buildSettleContingentPerpTxIx(
  ctx: TxBuildContext,
  contingentMarketId: number,
  eventMarketId: number,
  targetPerpMarketId?: number
): TransactionInstruction {
  return buildSettleContingentPerpInstruction(
    {
      caller: ctx.trader,
      contingentMarketState: deriveMarketStatePda(contingentMarketId, ctx.programId).address,
      eventMarketState: deriveMarketStatePda(eventMarketId, ctx.programId).address,
      traderMargin: ctx.marginPda,
      targetPerpMarketState:
        targetPerpMarketId !== undefined
          ? deriveMarketStatePda(targetPerpMarketId, ctx.programId).address
          : undefined,
      contingentOrderbookSlab: deriveOrderbookSlabPda(contingentMarketId, ctx.programId).address,
      globalConfig: ctx.globalConfigPda,
    },
    { contingentMarketId },
    ctx.programId
  );
}

/**
 * Opcode `0x11` (`CancelUpToTick`): Bulk-cancel resting orders on one side up to a price tick.
 * - For bids (`isBid = 1`): cancels resting bids with `order_global >= limit_global` (default `0` clears all bids).
 * - For asks (`isBid = 0`): cancels resting asks with `order_global <= limit_global` (default `9999` / `9983` clears all asks).
 */
export async function buildCancelUpToTickTxIx(
  ctx: TxBuildContext,
  params: {
    marketId: number;
    side: "BUY" | "SELL";
    maxTickIdx?: number;
    maxCancels?: number;
    subaccountId?: number;
  }
): Promise<TransactionInstruction> {
  const mkt = ctx.markets.find((m) => m.marketId === params.marketId);
  const isBinary = mkt?.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
  const isBid: 0 | 1 = params.side === "BUY" ? 1 : 0;
  let limitTickBps: number;
  if (params.maxTickIdx !== undefined) {
    if (isBinary) {
      limitTickBps = Math.max(1, Math.min(9_999, Math.round(params.maxTickIdx)));
    } else {
      const bgt = await ctx.ensureBaseGlobalTick(params.marketId);
      limitTickBps = Math.max(0, Math.min(9_983, Math.round(params.maxTickIdx) - bgt));
    }
  } else {
    limitTickBps = isBid === 1 ? 0 : isBinary ? 9_999 : 9_983;
  }
  const marginPda =
    params.subaccountId !== undefined
      ? deriveMarginAccountPda(ctx.trader, params.subaccountId, ctx.programId).address
      : ctx.marginPda;
  const maxCancels = Math.max(1, Math.min(32, Math.floor(params.maxCancels ?? 16)));
  return buildCancelUpToTickInstruction(
    {
      traderOrDelegate: ctx.trader,
      marketState: deriveMarketStatePda(params.marketId, ctx.programId).address,
      orderbookSlab: deriveOrderbookSlabPda(params.marketId, ctx.programId).address,
      marginAccount: marginPda,
      globalConfig: ctx.globalConfigPda,
      extraMarkets: ctx.resolveExtraMarketPdas([params.marketId], 12, params.subaccountId),
    },
    { isBid, limitTickBps, maxCancels },
    ctx.programId
  );
}

/**
 * Opcode `0x20` (`LiquidatePartialSpan`): Permissionless partial liquidation targeting another underwater account.
 * Strictly forbids self-liquidation (`liquidateeMargin !== ctx.marginPda`).
 */
export function buildLiquidatePartialSpanTxIx(
  ctx: TxBuildContext,
  params: {
    marketId: number;
    liquidateeMarginStr: string;
    targetGroup?: number;
    maxLots?: bigint;
    backstopMlpVaultStr?: string | null;
    isMicroSlab?: boolean;
  }
): TransactionInstruction {
  const liquidateeMargin = new PublicKey(params.liquidateeMarginStr);
  if (liquidateeMargin.equals(ctx.marginPda)) {
    throw new Error("Self-liquidation is forbidden; target another underwater margin account.");
  }
  const mkt = ctx.markets.find((m) => m.marketId === params.marketId);
  const targetGroup = params.targetGroup ?? mkt?.riskGroupId ?? 0;
  const isMicroSlab =
    params.isMicroSlab ?? Boolean(mkt?.microSlab?.isolated || mkt?.microSlab?.graduated);
  const backstopMlpVault = isMicroSlab
    ? undefined
    : params.backstopMlpVaultStr
      ? new PublicKey(params.backstopMlpVaultStr)
      : deriveLiquidityVaultPda(0, 0, ctx.programId).address;
  const juniorTailVault = isMicroSlab ? undefined : ctx.juniorTailVaultPda;
  return buildLiquidatePartialSpanInstruction(
    {
      liquidator: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      marketState: deriveMarketStatePda(params.marketId, ctx.programId).address,
      orderbookSlab: deriveOrderbookSlabPda(params.marketId, ctx.programId).address,
      liquidateeMargin,
      liquidatorMargin: ctx.marginPda,
      backstopMlpVault,
      juniorTailVault,
      extraMarkets: ctx.resolveExtraMarketPdas([params.marketId], 12),
    },
    {
      targetGroup: Math.max(0, Math.min(2, targetGroup)),
      maxLots: params.maxLots && params.maxLots > 0n ? params.maxLots : 10n,
    },
    ctx.programId
  );
}

/**
 * Opcode `0x41` (`BatchUpdateMarket`, strictly non-VRF user quote replacement):
 * Atomically cancels and reposts resting maker orders on a single market (`vrfIxIdx` omitted).
 */
export function buildBatchUpdateMarketTxIx(
  ctx: TxBuildContext,
  params: {
    marketId: number;
    cancels?: readonly CancelOrderArgs[];
    posts?: readonly PlaceMakerOrderArgs[];
    subaccountId?: number;
  }
): TransactionInstruction {
  const marginPda =
    params.subaccountId !== undefined
      ? deriveMarginAccountPda(ctx.trader, params.subaccountId, ctx.programId).address
      : ctx.marginPda;
  return buildBatchUpdateMarketInstruction(
    {
      submitter: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      marketState: deriveMarketStatePda(params.marketId, ctx.programId).address,
      orderbookSlab: deriveOrderbookSlabPda(params.marketId, ctx.programId).address,
      primaryMargin: marginPda,
      extraMarkets: ctx.resolveExtraMarketPdas([params.marketId], 12, params.subaccountId),
    },
    {
      cancels: (params.cancels ?? []).slice(0, 16),
      posts: (params.posts ?? []).slice(0, 16),
    },
    ctx.programId
  );
}

/**
 * Build a non-VRF `0x41` batch that atomically cancels & reposts a user's resting orders on a market.
 */
export async function buildReplaceQuotesBatchTxIx(
  ctx: TxBuildContext,
  orders: readonly UserRestingOrderDto[],
  marketId: number,
  preferredSubaccountId?: number
): Promise<TransactionInstruction | null> {
  const allForMarket = orders.filter((o) => o.marketId === marketId);
  if (allForMarket.length === 0) return null;
  const targetSubId =
    preferredSubaccountId !== undefined &&
    allForMarket.some((o) => o.subaccountId === preferredSubaccountId)
      ? preferredSubaccountId
      : allForMarket[0]!.subaccountId;
  const marketOrders = allForMarket
    .filter((o) => o.subaccountId === targetSubId)
    .slice(0, 8);
  if (marketOrders.length === 0) return null;
  const mkt = ctx.markets.find((m) => m.marketId === marketId);
  const isBinary = mkt?.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
  const bgt = isBinary ? 0 : await ctx.ensureBaseGlobalTick(marketId);

  const cancels: CancelOrderArgs[] = [];
  const posts: PlaceMakerOrderArgs[] = [];
  for (const order of marketOrders) {
    cancels.push({
      orderSlotIdx: order.slotIdx,
      orderId: BigInt(order.orderId),
    });
    const isSyntheticNoOrder = isBinary && Boolean(order.isSyntheticNo);
    const wireSide: 0 | 1 = isSyntheticNoOrder
      ? order.side === "buy"
        ? 0
        : 1
      : order.side === "buy"
        ? 1
        : 0;
    const rawTick = isBinary
      ? Math.max(100, Math.min(9_900, order.tickIdx))
      : Math.max(0, Math.min(9_983, order.tickIdx - bgt));
    const finalPriceBps = isSyntheticNoOrder
      ? Math.max(100, Math.min(9_900, 10_000 - rawTick))
      : rawTick;
    posts.push({
      side: wireSide,
      isNo: isSyntheticNoOrder ? 1 : 0,
      priceBps: finalPriceBps,
      qtyLots: BigInt(order.qtyLots),
      clientId: nextClientOrderId(),
      flags:
        ORDER_FLAG_POST_ONLY |
        (order.isOraclePegged ? ORDER_FLAG_ORACLE_PEGGED : 0) |
        (order.isRpi ? ORDER_FLAG_RPI : 0),
      pegOrTtl: order.isOraclePegged ? ((order as { pegOrTtl?: number }).pegOrTtl ?? 0) : 0,
    });
  }
  return buildBatchUpdateMarketTxIx(ctx, {
    marketId,
    cancels,
    posts,
    subaccountId: targetSubId,
  });
}

// ============================================================================
// PHASE 1 / 2 / 3 1-TX BUILDERS: Hyper-Simplex (0x06/0x48/0x49),
// CompactBinarySlab (0x07), CloseAccountRent (0x09), & Withdrawable Vault LP (0x05)
// ============================================================================

/** Phase 1 (`0x06`): 1-tx creation of a 2–64 outcome `HyperSimplexMarket` (~0.0294 SOL). */
export function buildInitHyperSimplexTxIx(
  ctx: TxBuildContext,
  args: Omit<InitHyperSimplexArgs, "bump"> & { subaccountId?: number }
): TransactionInstruction {
  const hmPda = deriveHyperSimplexMarketPda(args.eventId, ctx.programId);
  const subId = args.subaccountId ?? ctx.subaccountId;
  const marginPda = deriveMarginAccountPda(ctx.trader, subId, ctx.programId).address;
  const posPda = deriveHyperSimplexPositionPda(args.eventId, ctx.trader, subId, ctx.programId);
  return buildInitHyperSimplexMarketInstruction(
    {
      creator: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      hyperMarket: hmPda.address,
      creatorMargin: marginPda,
      creatorHyperPos: posPda.address,
      systemProgram: SYSTEM_PROGRAM_ID,
    },
    { ...args, bump: hmPda.bump, creatorSubaccountId: subId },
    ctx.programId
  );
}

/** Phase 1 (`0x07`): 1-tx creation of a standalone `MarketState + CompactBinarySlab` (~0.075 SOL). */
export function buildInitCompactBinaryTxIx(
  ctx: TxBuildContext,
  args: Omit<InitCompactBinaryArgs, "marketBump" | "slabBump"> & { subaccountId?: number }
): TransactionInstruction {
  const mktPda = deriveMarketStatePda(args.marketId, ctx.programId);
  const slabPda = deriveCompactSlabPda(args.marketId, ctx.programId);
  const subId = args.subaccountId ?? ctx.subaccountId;
  const marginPda = deriveMarginAccountPda(ctx.trader, subId, ctx.programId).address;
  return buildInitCompactBinaryMarketInstruction(
    {
      creatorOrPayer: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      marketOrHyperMarket: mktPda.address,
      compactSlab: slabPda.address,
      creatorMargin: marginPda,
      systemProgram: SYSTEM_PROGRAM_ID,
    },
    { ...args, marketBump: mktPda.bump, slabBump: slabPda.bump, creatorSubaccountId: subId },
    ctx.programId
  );
}

/** Phase 1 (`0x48`): Trade YES_i or NO_i on a 2–64 outcome `HyperSimplexMarket` (O(1) + auto-NegRisk merge). */
export function buildExecuteHyperSimplexTradeTxIx(
  ctx: TxBuildContext,
  params: {
    eventId: number;
    outcomeIdx: number;
    side: 0 | 1;
    isNo: 0 | 1;
    qtyMicro: bigint;
    limitUsdcMicro?: bigint;
    maxSlippageBps?: number;
    subaccountId?: number;
  }
): TransactionInstruction {
  const subId = params.subaccountId ?? ctx.subaccountId;
  const hmPda = deriveHyperSimplexMarketPda(params.eventId, ctx.programId).address;
  const marginPda = deriveMarginAccountPda(ctx.trader, subId, ctx.programId).address;
  const posPda = deriveHyperSimplexPositionPda(params.eventId, ctx.trader, subId, ctx.programId);
  const tradeArgs: HyperSimplexTradeArgs = {
    outcomeIdx: params.outcomeIdx,
    side: params.side,
    isNo: params.isNo,
    posBump: posPda.bump,
    subaccountId: subId,
    maxSlippageBps: params.maxSlippageBps ?? 500,
    qtyMicro: params.qtyMicro,
    limitUsdcMicro: params.limitUsdcMicro ?? 0n,
  };
  return buildExecuteHyperSimplexTradeInstruction(
    {
      trader: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      hyperMarket: hmPda,
      traderMargin: marginPda,
      traderHyperPos: posPda.address,
      systemProgram: SYSTEM_PROGRAM_ID,
    },
    tradeArgs,
    ctx.programId
  );
}

/** Phase 1 (`0x34`): Deposit or withdraw proportional LMSR LP shares on a `HyperSimplexMarket`. */
export function buildManageHyperSimplexLiquidityTxIx(
  ctx: TxBuildContext,
  params: {
    eventId: number;
    isDeposit: boolean;
    shareAmount: bigint;
    subaccountId?: number;
  }
): TransactionInstruction {
  const subId = params.subaccountId ?? ctx.subaccountId;
  const hmPda = deriveHyperSimplexMarketPda(params.eventId, ctx.programId).address;
  const marginPda = deriveMarginAccountPda(ctx.trader, subId, ctx.programId).address;
  const posPda = deriveHyperSimplexPositionPda(params.eventId, ctx.trader, subId, ctx.programId);
  return buildManageHyperSimplexLiquidityInstruction(
    {
      lp: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      hyperMarket: hmPda,
      lpMargin: marginPda,
      lpHyperPos: posPda.address,
      systemProgram: SYSTEM_PROGRAM_ID,
    },
    {
      isDeposit: params.isDeposit ? 1 : 0,
      posBump: posPda.bump,
      subaccountId: subId,
      shareAmount: params.shareAmount,
    },
    ctx.programId
  );
}

/** Phase 1 (`0x49`): Redeem winning or emergency-voided `HyperSimplexPosition`. */
export function buildRedeemHyperSimplexTxIx(
  ctx: TxBuildContext,
  eventId: number,
  subaccountId?: number
): TransactionInstruction {
  const subId = subaccountId ?? ctx.subaccountId;
  return buildRedeemHyperSimplexPositionInstruction(
    {
      trader: ctx.trader,
      hyperMarket: deriveHyperSimplexMarketPda(eventId, ctx.programId).address,
      traderMargin: deriveMarginAccountPda(ctx.trader, subId, ctx.programId).address,
      traderHyperPos: deriveHyperSimplexPositionPda(eventId, ctx.trader, subId, ctx.programId).address,
      globalConfig: ctx.globalConfigPda,
    },
    { eventId, subaccountId: subId },
    ctx.programId
  );
}

/** Phase 1 (`0x09`): Reclaim 100% SOL rent from any settled/empty MERIDIAN PDA. */
export function buildCloseAccountRentTxIx(
  ctx: TxBuildContext,
  params: CloseAccountRentArgs & {
    targetPda: PublicKey;
    companionPda?: PublicKey;
    companionWritable?: boolean;
    authorityAccount?: PublicKey;
    recipient?: PublicKey;
  }
): TransactionInstruction {
  return buildCloseAccountRentInstruction(
    {
      authorityOrPayer: ctx.trader,
      recipient: params.recipient ?? ctx.trader,
      targetPda: params.targetPda,
      companionPda: params.companionPda,
      companionWritable: params.companionWritable,
      authorityAccount: params.authorityAccount,
    },
    params,
    ctx.programId
  );
}

/** Phase 2 (`P0-3`, `0x05 + VaultWithdrawExt`): Margin-backed LP deposit or withdrawal on `BackstopMlpVault` / `JuniorTailVault`. */
export function buildVaultLpTxIx(
  ctx: TxBuildContext,
  params: {
    vaultKind: 0 | 1;
    marketId?: number;
    amountOrShares: bigint;
    isWithdraw: boolean;
    subaccountId?: number;
  }
): TransactionInstruction {
  const mktId = params.vaultKind === 0 ? 0 : (params.marketId ?? 0);
  const subId = params.subaccountId ?? ctx.subaccountId;
  const vaultPda = deriveLiquidityVaultPda(params.vaultKind, mktId, ctx.programId);
  const marginPda = deriveMarginAccountPda(ctx.trader, subId, ctx.programId).address;
  const lpPosPda = deriveLpPositionPda(vaultPda.address, ctx.trader, ctx.programId).address;
  return buildVaultLpDepositOrWithdrawInstruction(
    {
      lpAuthority: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      liquidityVault: vaultPda.address,
      lpMargin: marginPda,
      lpPosition: lpPosPda,
      systemProgram: SYSTEM_PROGRAM_ID,
    },
    {
      vaultKind: params.vaultKind,
      marketId: mktId,
      bump: vaultPda.bump,
      depositAmountMicroUsdc: params.amountOrShares,
      isWithdraw: params.isWithdraw,
    },
    ctx.programId
  );
}

/** Phase 2 (`0x4C`): Trade or settle an `OptionSeriesState`. */
export function buildTradeOrSettleOptionSeriesTxIx(
  ctx: TxBuildContext,
  params: {
    seriesId: number;
    subOp: number;
    isLong?: boolean;
    notionalDeltaMicro?: bigint;
    payoutMicroOverride?: bigint;
    marketId?: number;
    clusterId?: number;
  }
): TransactionInstruction {
  const seriesPda = deriveOptionSeriesPda(params.seriesId, ctx.programId).address;
  const riskLedgerPda = deriveMarketRiskLedgerPda(params.marketId ?? params.seriesId, ctx.programId).address;
  const corrClusterPda = deriveCorrelationClusterPda(params.clusterId ?? 1, ctx.programId).address;
  return buildTradeOrSettleOptionSeriesInstruction(
    {
      globalConfig: ctx.globalConfigPda,
      authority: ctx.trader,
      optionSeries: seriesPda,
      marketRiskLedger: riskLedgerPda,
      correlationCluster: corrClusterPda,
    },
    {
      subOp: params.subOp,
      isLong: params.isLong ? 1 : 0,
      notionalDeltaMicro: params.notionalDeltaMicro ?? 0n,
      payoutMicroOverride: params.payoutMicroOverride ?? 0n,
    },
    ctx.programId
  );
}

/** Phase 2 (`0x15`): Mark or expire an `OptionSeriesState`. */
export function buildMarkOrExpireOptionSeriesTxIx(
  ctx: TxBuildContext,
  params: {
    seriesId: number;
    action: number;
    lazerSpotQ64Override?: bigint;
  }
): TransactionInstruction {
  const seriesPda = deriveOptionSeriesPda(params.seriesId, ctx.programId).address;
  return buildMarkOrExpireOptionSeriesInstruction(
    {
      globalConfig: ctx.globalConfigPda,
      caller: ctx.trader,
      optionSeries: seriesPda,
    },
    {
      action: params.action,
      lazerSpotQ64Override: params.lazerSpotQ64Override ?? 0n,
    },
    ctx.programId
  );
}

/** Phase 2 (`0x08`): Resolve, fast-track, challenge, or eliminate an outcome on a `HyperSimplexMarket`. */
export function buildResolveOrEliminateHyperSimplexTxIx(
  ctx: TxBuildContext,
  params: {
    eventId: number;
    action: number;
    mode: number;
    outcomeIdx?: number;
  }
): TransactionInstruction {
  const hmPda = deriveHyperSimplexMarketPda(params.eventId, ctx.programId).address;
  return buildResolveHyperSimplexInstruction(
    {
      caller: ctx.trader,
      globalConfig: ctx.globalConfigPda,
      hyperMarket: hmPda,
    },
    {
      action: params.action,
      mode: params.mode,
      outcomeIdx: params.outcomeIdx ?? 0,
    },
    ctx.programId
  );
}
