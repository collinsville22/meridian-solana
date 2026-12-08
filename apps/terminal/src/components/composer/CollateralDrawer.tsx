import React, { useEffect, useMemo, useState } from "react";
import "../../styles/spaces.css";
import "../predict/predictV45.css";
import * as Dialog from "@radix-ui/react-dialog";
import { AlertTriangle, ExternalLink, Lock, ShieldCheck, Sparkles, X } from "lucide-react";
import type { MarginSubaccountEntryDto } from "@meridian/sdk/api-types";
import type { ExtendedMarketDto, GatewayPrintJitoYieldDto } from "../../engine/apiTypes";
import { useStage3State } from "../../engine/stage3Client";
import type {
  CollateralExtPledgeItem,
  Stage3ActionResult,
  Stage3WalletSigner,
} from "../../engine/stage3Types";
import { useDepthRail } from "../../hooks/useDepthRail";
import { computeNavOracleHaircutPreview, type BrowserDefiAssetKind } from "@meridian/defi-adapters/browser-math";
import { EM_DASH, MINUS, formatUsd, parseDecimalToBigInt } from "../../utils/numFormat";
import { Num } from "../ui/Num";
import { formatJitoSolCollateralStrip } from "./composerHelpers";

export interface CollateralDrawerProps {
  open: boolean;
  onClose: () => void;
  usdcMicro: bigint;
  solLamports: bigint;
  jitosolLamports: bigint;
  subaccountId: number;
  subaccounts?: readonly MarginSubaccountEntryDto[];
  onChangeSubaccount?: (subaccountId: number) => void;
  /** Optional active markets used to detect anomaly cooldown elevated IM on Withdraw. */
  markets?: readonly ExtendedMarketDto[];
  walletConnected?: boolean;
  lastFaucetSolscanUrl?: string | null;
  submitting: boolean;
  faucetBusy?: boolean;
  onSubmitCollateral: (
    isDeposit: boolean,
    assetId: 0 | 1 | 2,
    rawAmount: bigint,
    subaccountId: number
  ) => Promise<void>;
  onFaucetTopUp?: () => Promise<void>;
  onConnectWallet?: () => Promise<void>;
  xrayMode?: boolean;
  /** Optional live JitoSOL yield telemetry for the honest JitoSOL collateral strip */
  printJitoYield?: GatewayPrintJitoYieldDto | null;
  /** Optional fallback exchange rate in bps (defaults to 11850 = 1.1850 SOL) */
  jitoExchangeRateBps?: number;
  /** Optional span fallback for jitosolApySource / jitosolApyBps */
  spanJitoFallback?: {
    jitosolApyBps?: number | null;
    jitosolApySource?: "onchain-accrual" | "fixture-no-accrual" | "warming";
  } | null;
  /** Optional Stage 2 SPL Notes/Vaults override for testing or custom wiring */
  ownerPubkey?: string;
  gatewayUrl?: string;
  walletSigner?: Stage3WalletSigner | null;
  stage3Assets?: readonly CollateralExtPledgeItem[];
  onSubmitCollateralExt?: (
    isPledge: boolean,
    asset: CollateralExtPledgeItem,
    rawAmount: bigint,
    subaccountId: number
  ) => Promise<Stage3ActionResult | void>;
}

const ASSET_META: Record<0 | 1 | 2, { label: string; decimals: number; defaultInput: string }> = {
  0: { label: "USDC", decimals: 6, defaultInput: "5000" },
  1: { label: "SOL", decimals: 9, defaultInput: "1" },
  2: { label: "JitoSOL", decimals: 9, defaultInput: "1" },
};

/**
 * Exact non-negative Max-amount formatter for `0x42` collateral withdrawal.
 * Strictly clamps negative balances to `"0"` so `Max` never emits a negative decimal.
 */
export function formatMaxCollateralInput(raw: bigint, assetId: 0 | 1 | 2): string {
  const safeMax = raw > 0n ? raw : 0n;
  if (assetId === 0) {
    const whole = safeMax / 1_000_000n;
    const frac = (safeMax % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : whole.toString();
  }
  const whole = safeMax / 1_000_000_000n;
  const frac = (safeMax % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/**
 * Check whether a positive withdraw amount exceeds available non-negative balance.
 * Negative balances clamp to `0n`, so clicking Max (`"0"`) never shows a false alert.
 */
export function isWithdrawExceedingBalance(
  isDeposit: boolean,
  parsedAmount: bigint | null,
  maxAvailableRaw: bigint | null
): boolean {
  if (isDeposit || parsedAmount === null || parsedAmount <= 0n || maxAvailableRaw === null) {
    return false;
  }
  const effectiveMax = maxAvailableRaw > 0n ? maxAvailableRaw : 0n;
  return parsedAmount > effectiveMax;
}

function formatLamports(lamports: bigint): string {
  const neg = lamports < 0n;
  const abs = neg ? -lamports : lamports;
  const whole = abs / 1_000_000_000n;
  const frac = ((abs % 1_000_000_000n) / 1_000_000n).toString().padStart(3, "0");
  return `${neg ? MINUS : ""}${whole.toLocaleString("en-US")}.${frac}`;
}

/**
 * MERIDIAN Centered Collateral Modal (`@radix-ui/react-dialog`, 440px, 24px pad, ZERO blur)
 * for exact bigint `0x42` USDC / SOL / JitoSOL deposit & withdrawal on Solana Devnet,
 * honest JitoSOL strip, negative-max clamp, multi-subaccount routing, and Solana Devnet Faucet.
 */
export const CollateralDrawer: React.FC<CollateralDrawerProps> = ({
  open,
  onClose,
  usdcMicro,
  solLamports,
  jitosolLamports,
  subaccountId,
  subaccounts = [],
  onChangeSubaccount,
  markets = [],
  walletConnected = false,
  lastFaucetSolscanUrl = null,
  submitting,
  faucetBusy = false,
  onSubmitCollateral,
  onFaucetTopUp,
  onConnectWallet,
  xrayMode = false,
  printJitoYield = null,
  jitoExchangeRateBps = 11_850,
  spanJitoFallback = null,
  ownerPubkey,
  gatewayUrl,
  walletSigner,
  stage3Assets,
  onSubmitCollateralExt,
}) => {
  const depthRail = useDepthRail();
  const effectiveXray = xrayMode || depthRail.isXray;
  const showDesk = depthRail.isDesk || effectiveXray;
  const stage3 = useStage3State(ownerPubkey, gatewayUrl, walletSigner);
  const [drawerMode, setDrawerMode] = useState<"core" | "spl-ext">("core");
  const [isDeposit, setIsDeposit] = useState<boolean>(true);
  const [assetId, setAssetId] = useState<0 | 1 | 2>(0);
  const [amountStr, setAmountStr] = useState<string>("5000");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [draftSubaccountId, setDraftSubaccountId] = useState<number>(subaccountId);

  const [extAction, setExtAction] = useState<"pledge" | "unpledge" | "refresh" | "seize">("pledge");
  const isPledge = extAction === "pledge";
  const [selectedExtId, setSelectedExtId] = useState<string>("");
  const [extAmountStr, setExtAmountStr] = useState<string>("500");
  const [seizeTargetMargin, setSeizeTargetMargin] = useState<string>("");
  const [seizeDeficitStr, setSeizeDeficitStr] = useState<string>("250");
  const [extBusy, setExtBusy] = useState<boolean>(false);
  const [extNotice, setExtNotice] = useState<string | null>(null);

  const pledgeableAssets = stage3Assets ?? stage3.pledgeableAssets;
  const activeExtAsset = useMemo(
    () =>
      pledgeableAssets.find((a) => a.id === selectedExtId) ??
      pledgeableAssets.find((a) => BigInt(a.balanceRaw || "0") > 0n || BigInt(a.pledgedRaw || "0") > 0n) ??
      pledgeableAssets[0] ??
      null,
    [pledgeableAssets, selectedExtId]
  );

  const extParsedAmount = useMemo(
    () => parseDecimalToBigInt(extAmountStr, activeExtAsset?.decimals ?? 6),
    [extAmountStr, activeExtAsset?.decimals]
  );

  const extMaxRaw = useMemo(() => {
    if (!activeExtAsset) return 0n;
    return BigInt(isPledge ? activeExtAsset.balanceRaw || "0" : activeExtAsset.pledgedRaw || "0");
  }, [activeExtAsset, isPledge]);

  const extExceedsBalance =
    (extAction === "pledge" || extAction === "unpledge") &&
    extParsedAmount !== null &&
    extParsedAmount > 0n &&
    extParsedAmount > extMaxRaw;

  const extLtvBps = useMemo(() => {
    const hc = activeExtAsset?.haircutBps ?? 1_000;
    return Math.max(0, Math.min(10_000, 10_000 - hc));
  }, [activeExtAsset?.haircutBps]);

  const navAdapterKind = useMemo<BrowserDefiAssetKind>(() => {
    const sym = activeExtAsset?.symbol ?? "";
    if (sym.includes("Senior")) return "mUSD-Senior";
    if (sym.includes("mLP")) return "mLP";
    if (sym.includes("mTAIL")) return "mTAIL";
    if (sym.includes("ETN")) return "ETN";
    return "mBASIS-SOL";
  }, [activeExtAsset?.symbol]);

  const navPreview = useMemo(() => {
    if (!activeExtAsset) return null;
    const shares =
      extParsedAmount && extParsedAmount > 0n
        ? extParsedAmount
        : BigInt(activeExtAsset.pledgedRaw || activeExtAsset.balanceRaw || "0");
    return computeNavOracleHaircutPreview({
      assetKind: navAdapterKind,
      sharesAtomic: shares,
      navPerShareMicro: BigInt(activeExtAsset.navPerUnitMicro || "1000000"),
    });
  }, [activeExtAsset, extParsedAmount, navAdapterKind]);

  const extValuationMicro = useMemo(() => {
    if (!activeExtAsset || !extParsedAmount || extParsedAmount <= 0n) return 0n;
    const nav = BigInt(activeExtAsset.navPerUnitMicro || "1000000");
    const scale = 10n ** BigInt(activeExtAsset.decimals);
    return (extParsedAmount * nav * BigInt(extLtvBps)) / (scale * 10_000n);
  }, [activeExtAsset, extParsedAmount, extLtvBps]);

  useEffect(() => {
    if (open) {
      setSubmitError(null);
      setExtNotice(null);
      setDraftSubaccountId(subaccountId);
    }
  }, [open, subaccountId]);

  const existingSubaccountIds = useMemo(() => {
    const ids = new Set<number>([0, subaccountId]);
    for (const s of subaccounts) ids.add(s.subaccountId);
    return ids;
  }, [subaccounts, subaccountId]);

  const subaccountOptions = useMemo(
    () => Array.from(existingSubaccountIds).sort((a, b) => a - b),
    [existingSubaccountIds]
  );

  const nextFreeSubaccountId = useMemo(() => {
    for (let id = 1; id <= 15; id += 1) {
      if (!existingSubaccountIds.has(id)) return id;
    }
    return null;
  }, [existingSubaccountIds]);

  const isNewDraftSubaccount = !existingSubaccountIds.has(draftSubaccountId);
  const effectiveIsDeposit = isNewDraftSubaccount ? true : isDeposit;

  const displayUsdcMicro = isNewDraftSubaccount ? 0n : usdcMicro;
  const displaySolLamports = isNewDraftSubaccount ? 0n : solLamports;
  const displayJitosolLamports = isNewDraftSubaccount ? 0n : jitosolLamports;

  const meta = ASSET_META[assetId];
  const parsedAmount = useMemo(
    () => parseDecimalToBigInt(amountStr, meta.decimals),
    [amountStr, meta.decimals]
  );

  const maxAvailableRaw = useMemo(() => {
    if (effectiveIsDeposit) return null;
    if (assetId === 0) return displayUsdcMicro;
    if (assetId === 1) return displaySolLamports;
    return displayJitosolLamports;
  }, [effectiveIsDeposit, assetId, displayUsdcMicro, displaySolLamports, displayJitosolLamports]);

  const exceedsWithdraw = isWithdrawExceedingBalance(
    effectiveIsDeposit,
    parsedAmount,
    maxAvailableRaw
  );

  const isInvalidInput = amountStr.trim().length > 0 && parsedAmount === null;
  const canSubmit =
    walletConnected && !submitting && parsedAmount !== null && parsedAmount > 0n && !exceedsWithdraw;

  const activeCooldownMarket = useMemo(() => {
    for (const m of markets) {
      const cd = m.anomalyCooldown as
        | (NonNullable<ExtendedMarketDto["anomalyCooldown"]> & { active?: boolean })
        | undefined;
      if (cd && (cd.active || cd.liveCooldownRemS > 0)) {
        return m;
      }
    }
    return null;
  }, [markets]);

  const jitoStrip = useMemo(
    () => formatJitoSolCollateralStrip(printJitoYield, jitoExchangeRateBps, spanJitoFallback),
    [printJitoYield, jitoExchangeRateBps, spanJitoFallback]
  );

  if (!open) return null;

  const isBrowser = typeof document !== "undefined";

  const handleSelectSubaccount = (nextId: number) => {
    setDraftSubaccountId(nextId);
    if (existingSubaccountIds.has(nextId)) {
      onChangeSubaccount?.(nextId);
    } else {
      setIsDeposit(true);
    }
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canSubmit || !parsedAmount) return;
    setSubmitError(null);
    try {
      await onSubmitCollateral(effectiveIsDeposit, assetId, parsedAmount, draftSubaccountId);
      if (isNewDraftSubaccount) {
        onChangeSubaccount?.(draftSubaccountId);
      }
      onClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmitExt = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!activeExtAsset) return;
    if ((extAction === "pledge" || extAction === "unpledge") && (!extParsedAmount || extParsedAmount <= 0n || extExceedsBalance)) {
      return;
    }
    setSubmitError(null);
    setExtNotice(null);
    setExtBusy(true);
    try {
      if (extAction === "refresh") {
        await stage3.refresh();
        const creditText = navPreview
          ? formatUsd(navPreview.maxInternalMarginCreditMicro)
          : formatUsd(BigInt(activeExtAsset.pledgedValueMicro || "0"));
        setExtNotice(
          `Refreshed ${activeExtAsset.symbol} NavOracle valuation (${(extLtvBps / 100).toFixed(0)}% LTV · ${creditText} margin credit).`
        );
        return;
      }

      if (extAction === "seize") {
        const targetPk = seizeTargetMargin.trim();
        const deficitMicro = parseDecimalToBigInt(seizeDeficitStr, 6) ?? 0n;
        if (targetPk.length < 32 || deficitMicro <= 0n) {
          setSubmitError("Enter a valid Base58 liquidatee margin account and positive deficit USDC.");
          return;
        }
        if (stage3.source === "gateway" && gatewayUrl) {
          const [{ PublicKey }, builders] = await Promise.all([
            import("@solana/web3.js"),
            import("../../engine/stage3TxBuilders"),
          ]);
          const signerPk = walletSigner?.publicKey
            ? new PublicKey(walletSigner.publicKey.toBase58())
            : new PublicKey(ownerPubkey || targetPk);
          const ix = builders.buildManageCollateralExtIx({
            signer: signerPk,
            subaccountId: draftSubaccountId,
            subOp: 3,
            sourceKind: activeExtAsset.sourceKind,
            receiptMint: new PublicKey(activeExtAsset.receiptMint),
            sourceState: new PublicKey(activeExtAsset.sourceStatePubkey),
            amountRaw: BigInt(activeExtAsset.pledgedRaw || "0"),
            seizeDeficitMicro: deficitMicro,
            liquidateeMarginAccount: new PublicKey(targetPk),
          });
          setExtNotice(
            effectiveXray
              ? `Built 0x4B:3 Seize instruction (${ix.data.length} B) targeting ${targetPk.slice(0, 6)}… for ${formatUsd(deficitMicro)} deficit.`
              : `Prepared cross-margin seize check targeting ${targetPk.slice(0, 6)}… for ${formatUsd(deficitMicro)} deficit.`
          );
          return;
        }
        setExtNotice(
          effectiveXray
            ? `Simulated 0x4B:3 Seize of ${activeExtAsset.symbol} collateral against ${targetPk.slice(0, 6)}… covering ${formatUsd(deficitMicro)} deficit.`
            : `Simulated cross-margin seize of ${activeExtAsset.symbol} collateral against ${targetPk.slice(0, 6)}… covering ${formatUsd(deficitMicro)} deficit.`
        );
        return;
      }

      if (onSubmitCollateralExt && extParsedAmount) {
        const res = await onSubmitCollateralExt(
          isPledge,
          activeExtAsset,
          extParsedAmount,
          draftSubaccountId
        );
        if (res && "summary" in res) {
          setExtNotice(res.summary);
        } else {
          setExtNotice(
            isPledge
              ? `Pledged ${extAmountStr} ${activeExtAsset.symbol} to Cross-Margin`
              : `Unpledged ${extAmountStr} ${activeExtAsset.symbol} to wallet`
          );
        }
        return;
      }
      if (!extParsedAmount) return;
      const res = await stage3.submitAction({
        kind: isPledge ? "pledgeCollateralExt" : "unpledgeCollateralExt",
        subaccountId: draftSubaccountId,
        sourceKind: activeExtAsset.sourceKind,
        seriesId:
          activeExtAsset.sourceKind === 2
            ? Number(activeExtAsset.id.replace("series-", ""))
            : undefined,
        trancheKind:
          activeExtAsset.sourceKind === 1
            ? (Number(activeExtAsset.id.replace("tranche-", "")) as 0 | 1 | 2 | 3)
            : undefined,
        receiptMint: activeExtAsset.receiptMint,
        sourceStatePubkey: activeExtAsset.sourceStatePubkey,
        amountRaw: extParsedAmount.toString(),
      });
      if (!res.ok) {
        setSubmitError(res.errorMsg ?? res.summary);
        return;
      }
      setExtNotice(res.summary);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setExtBusy(false);
    }
  };

  const modalBody = (
    <>
      <div className="collateral-modal-head">
        {isBrowser ? (
          <Dialog.Title className="collateral-modal-title">Collateral</Dialog.Title>
        ) : (
          <h2 className="collateral-modal-title">Collateral</h2>
        )}
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          aria-label="Close collateral modal"
          onClick={onClose}
        >
          <X size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      {/* Mode Switch: Core Assets vs SPL Receipt Collateral (0x4B) */}
      <div className="space-seg-group space-seg-group-stretch" role="tablist" aria-label="Collateral mode">
        <button
          type="button"
          role="tab"
          aria-selected={drawerMode === "core"}
          className={`space-seg-btn ${drawerMode === "core" ? "is-active" : ""}`}
          onClick={() => setDrawerMode("core")}
        >
          Core Assets{effectiveXray ? " (0x42)" : ""}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={drawerMode === "spl-ext"}
          className={`space-seg-btn ${drawerMode === "spl-ext" ? "is-active" : ""}`}
          onClick={() => setDrawerMode("spl-ext")}
        >
          SPL Vaults &amp; Notes{effectiveXray ? " (0x4B)" : ""}
        </button>
      </div>

      {drawerMode === "spl-ext" ? (
        <form className="collateral-form" onSubmit={(e) => void handleSubmitExt(e)}>
          <div className="collateral-field">
            <div className="collateral-field-head">
              <span>Classic SPL Receipt</span>
              <span className="chip chip-zenith">
                {(extLtvBps / 100).toFixed(0)}% LTV ({((activeExtAsset?.haircutBps ?? 1_000) / 100).toFixed(0)}% Haircut)
              </span>
            </div>
            <div className="input-box">
              <select
                aria-label="SPL receipt asset"
                value={activeExtAsset?.id ?? ""}
                onChange={(e) => setSelectedExtId(e.target.value)}
              >
                {pledgeableAssets.map((item) => (
                  <option key={item.id} value={item.id}>
                    {`${item.symbol} (${item.sourceLabel})`}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-seg-group space-seg-group-stretch" role="group" aria-label="CollateralExt action">
            {(
              [
                { id: "pledge", label: "Pledge" },
                { id: "unpledge", label: "Unpledge" },
                { id: "refresh", label: "Refresh" },
                { id: "seize", label: "Seize" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`space-seg-btn ${
                  extAction === opt.id
                    ? opt.id === "pledge"
                      ? "is-zenith"
                      : opt.id === "unpledge" || opt.id === "seize"
                        ? "is-nadir"
                        : "is-active"
                    : ""
                }`}
                aria-pressed={extAction === opt.id}
                onClick={() => {
                  setExtAction(opt.id);
                  setSubmitError(null);
                  setExtNotice(null);
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {activeExtAsset && (
            <div className="space-well kv-list">
              <div className="kv-row">
                <span className="kv-k">Wallet SPL Balance</span>
                <span className="num">
                  {(Number(activeExtAsset.balanceRaw) / 10 ** activeExtAsset.decimals).toLocaleString("en-US", {
                    maximumFractionDigits: 2,
                  })}{" "}
                  {activeExtAsset.symbol}
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-k">Pledged in Margin</span>
                <span className="num">
                  {(Number(activeExtAsset.pledgedRaw) / 10 ** activeExtAsset.decimals).toLocaleString("en-US", {
                    maximumFractionDigits: 2,
                  })}{" "}
                  {activeExtAsset.symbol} ({formatUsd(BigInt(activeExtAsset.pledgedValueMicro))})
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-k">Collateral Credit</span>
                <span className="num tone-zenith">
                  {(extLtvBps / 100).toFixed(0)}% LTV ({(activeExtAsset.haircutBps / 100).toFixed(0)}% haircut) {"\u00B7"}{" "}
                  {formatUsd(extValuationMicro)} margin credit
                </span>
              </div>
              {showDesk && navPreview && (
                <div className="kv-row">
                  <span className="kv-k">External Kamino/Marginfi Cap</span>
                  <span className="num">
                    {(navPreview.externalLtvBps / 100).toFixed(0)}% LTV {"\u00B7"}{" "}
                    {formatUsd(navPreview.maxExternalBorrowMicro)}
                  </span>
                </div>
              )}
            </div>
          )}

          {(extAction === "pledge" || extAction === "unpledge") && (
            <div className="collateral-field">
              <div className="collateral-field-head">
                <span>Amount</span>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    const raw = extMaxRaw;
                    const dec = activeExtAsset?.decimals ?? 6;
                    const scale = 10n ** BigInt(dec);
                    const whole = raw / scale;
                    const frac = (raw % scale).toString().padStart(dec, "0").replace(/0+$/, "");
                    setExtAmountStr(frac ? `${whole}.${frac}` : whole.toString());
                  }}
                >
                  Max
                </button>
              </div>
              <div className="input-box">
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="SPL receipt amount"
                  value={extAmountStr}
                  onChange={(e) => setExtAmountStr(e.target.value)}
                  placeholder="0.00"
                />
                <span className="input-suffix">{activeExtAsset?.symbol ?? "SPL"}</span>
              </div>
            </div>
          )}

          {extAction === "seize" && (
            <>
              <div className="collateral-field">
                <div className="collateral-field-head">
                  <span>Liquidatee Margin Account</span>
                </div>
                <div className="input-box">
                  <input
                    type="text"
                    aria-label="Liquidatee margin account Base58"
                    value={seizeTargetMargin}
                    onChange={(e) => setSeizeTargetMargin(e.target.value)}
                    placeholder="Base58 margin PDA..."
                  />
                </div>
              </div>
              <div className="collateral-field">
                <div className="collateral-field-head">
                  <span>Deficit to Cover</span>
                </div>
                <div className="input-box">
                  <input
                    type="text"
                    inputMode="decimal"
                    aria-label="Seize deficit USDC"
                    value={seizeDeficitStr}
                    onChange={(e) => setSeizeDeficitStr(e.target.value)}
                    placeholder="250"
                  />
                  <span className="input-suffix">USDC</span>
                </div>
              </div>
            </>
          )}

          {extExceedsBalance && (
            <div className="space-alert" role="alert">
              <AlertTriangle size={16} strokeWidth={1.75} aria-hidden="true" />
              <span>
                {isPledge
                  ? "Exceeds wallet SPL receipt balance."
                  : "Exceeds pledged CollateralExt balance."}
              </span>
            </div>
          )}

          {extNotice && (
            <div className="collateral-jito-strip" role="status">
              <ShieldCheck size={14} className="tone-zenith" aria-hidden="true" />
              <span>{extNotice}</span>
            </div>
          )}

          {submitError && (
            <div className="space-alert" role="alert">
              <AlertTriangle size={16} strokeWidth={1.75} aria-hidden="true" />
              <span>{submitError}</span>
            </div>
          )}

          <button
            type="submit"
            className={`btn btn-lg collateral-submit-btn ${
              extAction === "unpledge" || extAction === "seize" ? "btn-nadir" : "btn-noon"
            }`}
            disabled={
              submitting ||
              stage3.submitting ||
              extBusy ||
              !activeExtAsset ||
              ((extAction === "pledge" || extAction === "unpledge") &&
                (extParsedAmount === null || extParsedAmount <= 0n || extExceedsBalance))
            }
          >
            <Lock size={15} aria-hidden="true" />
            <span>
              {stage3.submitting || extBusy
                ? "Updating CollateralExt..."
                : extAction === "pledge"
                  ? `Pledge ${activeExtAsset?.symbol ?? "SPL"} to Cross-Margin`
                  : extAction === "unpledge"
                    ? `Unpledge ${activeExtAsset?.symbol ?? "SPL"} to Wallet`
                    : extAction === "refresh"
                      ? `Refresh ${activeExtAsset?.symbol ?? "SPL"} Valuation`
                      : `Seize ${activeExtAsset?.symbol ?? "SPL"} Deficit`}
            </span>
          </button>

          {effectiveXray && activeExtAsset && (
            <div className="xray-block">
              op=0x4B:{extAction === "pledge" ? 0 : extAction === "unpledge" ? 1 : extAction === "refresh" ? 2 : 3}{" "}
              {"\u00B7"} source_kind={activeExtAsset.sourceKind} {"\u00B7"} haircut=
              {activeExtAsset.haircutBps}bps {"\u00B7"} mint={activeExtAsset.receiptMint.slice(0, 8)}
            </div>
          )}
        </form>
      ) : (
      <>
      <form className="collateral-form" onSubmit={(e) => void handleSubmit(e)}>
        {/* Subaccount Selector */}
        <div className="collateral-field">
          <div className="collateral-field-head">
            <span>Account</span>
          </div>
          <div className="input-box">
            <select
              aria-label="Margin subaccount"
              value={draftSubaccountId}
              disabled={!onChangeSubaccount}
              onChange={(e) => handleSelectSubaccount(Number(e.target.value))}
            >
              {subaccountOptions.map((id) => (
                <option key={id} value={id}>
                  {id === 0 ? "Main Account (Cross-Margin)" : `Subaccount #${id} (Isolated)`}
                </option>
              ))}
              {nextFreeSubaccountId !== null && (
                <option value={nextFreeSubaccountId}>
                  {`+ New subaccount (#${nextFreeSubaccountId})`}
                </option>
              )}
            </select>
          </div>
          {isNewDraftSubaccount && (
            <span className="space-meta">
              Auto-allocates Subaccount #{draftSubaccountId} PDA on your first Devnet deposit
            </span>
          )}
        </div>

        {/* Deposit / Withdraw Switch */}
        <div className="space-seg-group space-seg-group-stretch" role="group" aria-label="Transfer direction">
          <button
            type="button"
            className={`space-seg-btn ${effectiveIsDeposit ? "is-zenith" : ""}`}
            aria-pressed={effectiveIsDeposit}
            onClick={() => setIsDeposit(true)}
          >
            Deposit
          </button>
          <button
            type="button"
            className={`space-seg-btn ${!effectiveIsDeposit ? "is-nadir" : ""}`}
            aria-pressed={!effectiveIsDeposit}
            disabled={isNewDraftSubaccount}
            onClick={() => setIsDeposit(false)}
          >
            Withdraw
          </button>
        </div>

        {/* Asset Selector */}
        <div className="space-seg-group space-seg-group-stretch" role="group" aria-label="Collateral asset">
          {([0, 1, 2] as const).map((id) => (
            <button
              key={id}
              type="button"
              className={`space-seg-btn ${assetId === id ? "is-active" : ""}`}
              aria-pressed={assetId === id}
              onClick={() => {
                setAssetId(id);
                setAmountStr(ASSET_META[id].defaultInput);
              }}
            >
              {ASSET_META[id].label}
            </button>
          ))}
        </div>

        {/* Current Balances */}
        <div className="space-well kv-list">
          <div className="kv-row">
            <span className="kv-k">USDC balance</span>
            <Num value={formatUsd(displayUsdcMicro)} />
          </div>
          <div className="kv-row">
            <span className="kv-k">SOL balance</span>
            <Num value={formatLamports(displaySolLamports)} unit="SOL" />
          </div>
          <div className="kv-row">
            <span className="kv-k">JitoSOL balance</span>
            <Num value={formatLamports(displayJitosolLamports)} unit="JitoSOL" />
          </div>
        </div>

        {/* Honest JitoSOL Collateral Strip */}
        <div className="collateral-jito-strip">
          <span className="space-meta">JitoSOL collateral</span>
          <div className="space-row-group">
            <span className="num">{jitoStrip.text}</span>
            {jitoStrip.source === "onchain-accrual" && jitoStrip.apyText && (
              <span className="chip chip-o1">APY</span>
            )}
          </div>
        </div>

        {/* Exact Decimal Input */}
        <div className="collateral-field">
          <div className="collateral-field-head">
            <span>Amount</span>
            {!effectiveIsDeposit && maxAvailableRaw !== null && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setAmountStr(formatMaxCollateralInput(maxAvailableRaw, assetId))}
              >
                Max
              </button>
            )}
          </div>
          <div className="input-box">
            <input
              type="text"
              inputMode="decimal"
              aria-label={`Amount in ${meta.label}`}
              value={amountStr}
              onChange={(e) => setAmountStr(e.target.value)}
              placeholder="0.00"
            />
            <span className="input-suffix">{meta.label}</span>
          </div>
        </div>

        {!effectiveIsDeposit && activeCooldownMarket && (
          <div className="collateral-cooldown-warn" role="status">
            <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>
              Higher margin temporarily required due to sharp price movement
              {activeCooldownMarket.anomalyCooldown?.liveCooldownRemS
                ? ` (${activeCooldownMarket.anomalyCooldown.liveCooldownRemS}s on ${activeCooldownMarket.symbol})`
                : ` on ${activeCooldownMarket.symbol}`}
              .
            </span>
          </div>
        )}

        {isInvalidInput && (
          <div className="space-alert" role="alert">
            <AlertTriangle size={16} strokeWidth={1.75} aria-hidden="true" />
            <span>Enter a valid amount (up to {meta.decimals} decimals).</span>
          </div>
        )}

        {exceedsWithdraw && (
          <div className="space-alert" role="alert">
            <AlertTriangle size={16} strokeWidth={1.75} aria-hidden="true" />
            <span>Exceeds available margin balance.</span>
          </div>
        )}

        {submitError && (
          <div className="space-alert" role="alert">
            <AlertTriangle size={16} strokeWidth={1.75} aria-hidden="true" />
            <span>{submitError}</span>
          </div>
        )}

        <button
          type={walletConnected ? "submit" : "button"}
          className={`btn btn-lg collateral-submit-btn ${effectiveIsDeposit ? "btn-noon" : "btn-nadir"}`}
          disabled={walletConnected ? !canSubmit : submitting}
          onClick={!walletConnected && onConnectWallet ? () => void onConnectWallet() : undefined}
        >
          {submitting
            ? "Confirming on Devnet..."
            : !walletConnected
              ? `Connect Wallet to ${effectiveIsDeposit ? "Deposit" : "Withdraw"}`
              : `${effectiveIsDeposit ? "Deposit" : "Withdraw"} ${meta.label}`}
        </button>
      </form>

      {onFaucetTopUp && (
        <div className="space-well kv-list">
          <div className="kv-row">
            <div>
              <div className="pane-heading">Solana Devnet Faucet</div>
              <div className="space-meta">
                Mint 10,000 Devnet Test USDC + 2 Test JitoSOL to your wallet ATA.
              </div>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={faucetBusy || (!walletConnected && !onConnectWallet)}
              onClick={() => {
                if (!walletConnected && onConnectWallet) {
                  void onConnectWallet();
                } else {
                  void onFaucetTopUp();
                }
              }}
            >
              <Sparkles size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>
                {faucetBusy
                  ? "Minting..."
                  : walletConnected
                    ? "Mint Test Tokens"
                    : "Connect Wallet"}
              </span>
            </button>
          </div>
          <div className="kv-row">
            <a
              href="https://faucet.solana.com"
              target="_blank"
              rel="noopener noreferrer"
              className="doc-footer-link"
            >
              <span>Need Devnet SOL for gas?</span>
              <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
            </a>
            {lastFaucetSolscanUrl && (
              <a
                href={lastFaucetSolscanUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="doc-footer-link"
              >
                <span>Last mint on Solscan</span>
                <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
              </a>
            )}
          </div>
        </div>
      )}

      {effectiveXray && (
        <div className="xray-block">
          op=0x42 {"\u00B7"} sub={draftSubaccountId} {"\u00B7"} asset={assetId} {"\u00B7"} raw=
          {parsedAmount !== null ? parsedAmount.toString() : EM_DASH}
        </div>
      )}
      </>
      )}
    </>
  );

  if (!isBrowser) {
    return (
      <div role="dialog" aria-label="Collateral" className="collateral-modal-content">
        {modalBody}
      </div>
    );
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-dialog-overlay" />
        <Dialog.Content className="collateral-modal-content" aria-describedby={undefined}>
          {modalBody}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
