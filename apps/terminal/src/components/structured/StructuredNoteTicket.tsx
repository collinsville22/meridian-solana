import React, { useEffect, useMemo, useState } from "react";
import { ArrowRight, CheckCircle2, ChevronDown, ExternalLink, Lock, Radio, ShieldCheck, Zap } from "lucide-react";
import type {
  NoteReceiptDto,
  RfqQuoteResponse,
  Stage3ActionRequest,
  Stage3ActionResult,
  Stage3DataSource,
  StructuredSeriesDto,
} from "../../engine/stage3Types";
import {
  COLLATERAL_EXT_SENIOR_NOTE_HAIRCUT_BPS,
  COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL,
  SERIES_STATUS_LABELS,
  TEMPLATE_MBASIS_SOL,
} from "../../engine/stage3Types";
import { useDepthRail, type DisclosureDepth } from "../../hooks/useDepthRail";
import { formatCompactUsd, formatTimeUntil, formatUsd, parseDecimalToBigInt } from "../../utils/numFormat";
import { ExecutionSheet } from "../shared/ExecutionSheet";
import { SegmentedControl, type SegmentedOption } from "../shared/SegmentedControl";

/** Minimum remaining validity window (ms) before an RFQ quote is considered stale for `0x82`. */
export const RFQ_EXPIRY_SAFETY_BUFFER_MS = 2_000;
const MAX_VALID_RFQ_NONCE = 0xffff_ffff_ffff_fffen;
const MAX_RFQ_NONCE_JUMP = 1_000_000n;

/**
 * Guard against expired or mismatched `rfqQuote` on `0x82 MintStructuredNote`.
 * Returns `true` only when the quote is a live `MAKER_RFQ` matching `(seriesPubkey, shares)`
 * with at least `RFQ_EXPIRY_SAFETY_BUFFER_MS` of remaining validity.
 */
export function isUsableMakerRfqQuote(
  rfqQuote: RfqQuoteResponse | null | undefined,
  seriesPubkey: string,
  expectedSharesStr: string,
  nowMs: number = Date.now(),
  isLiveGateway: boolean = false,
  expectedPoolId?: number,
  poolNonceEpoch?: string
): rfqQuote is RfqQuoteResponse {
  if (
    !rfqQuote ||
    (isLiveGateway && rfqQuote.source === "offline-sim") ||
    rfqQuote.winningSource !== "MAKER_RFQ" ||
    rfqQuote.side !== 0 ||
    rfqQuote.seriesPubkey !== seriesPubkey ||
    rfqQuote.shares !== expectedSharesStr ||
    !Number.isFinite(rfqQuote.expiresAtMs) ||
    rfqQuote.expiresAtMs <= nowMs + RFQ_EXPIRY_SAFETY_BUFFER_MS
  ) {
    return false;
  }
  if (
    expectedPoolId !== undefined &&
    rfqQuote.poolId !== undefined &&
    rfqQuote.poolId !== expectedPoolId
  ) {
    return false;
  }
  let nonce: bigint;
  try {
    nonce = BigInt(rfqQuote.nonce);
  } catch {
    return false;
  }
  if (nonce < 1n || nonce > MAX_VALID_RFQ_NONCE) {
    return false;
  }
  if (poolNonceEpoch !== undefined) {
    try {
      const epoch = BigInt(poolNonceEpoch || "0");
      const maxAllowed =
        epoch + MAX_RFQ_NONCE_JUMP < MAX_VALID_RFQ_NONCE
          ? epoch + MAX_RFQ_NONCE_JUMP
          : MAX_VALID_RFQ_NONCE;
      if (epoch < 0n || nonce <= epoch || nonce > maxAllowed) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Tight slippage-guarded `maxTotalDebitMicro` for `0x82 MintStructuredNote`
 * (`principal + winningSpread + 1% buffer`, never loose `2x` default).
 */
export function computeTightMintMaxDebitMicro(params: {
  parsedUsdcMicro: bigint;
  estSharesMicro: bigint;
  navPerShareMicro: bigint;
  winningSpreadMicro: bigint;
  slippageBufferBps?: bigint;
}): bigint {
  const {
    parsedUsdcMicro,
    estSharesMicro,
    navPerShareMicro,
    winningSpreadMicro,
    slippageBufferBps = 100n,
  } = params;
  const principalMicro = (estSharesMicro * navPerShareMicro + 999_999n) / 1_000_000n;
  const baseDebitMicro = principalMicro > parsedUsdcMicro ? principalMicro : parsedUsdcMicro;
  const subtotal = baseDebitMicro + winningSpreadMicro;
  const buffer = (subtotal * slippageBufferBps + 9_999n) / 10_000n;
  return subtotal + buffer;
}

export interface OpAmmPoolCapInfo {
  capMicro: bigint;
  activeMicro: bigint;
  headroomMicro: bigint;
  utilPct: number;
  reached: boolean;
  poolUnavailableReason?: string;
}

export interface StructuredNoteTicketProps {
  series: StructuredSeriesDto;
  seriesSource?: Stage3DataSource;
  receipt: NoteReceiptDto | null;
  usdcBalanceMicro: bigint;
  depositUsd: number;
  onChangeDepositUsd: (nextUsd: number) => void;
  rfqQuote: RfqQuoteResponse | null;
  activePoolId?: number;
  activePoolNonceEpoch?: string;
  poolCapInfo?: OpAmmPoolCapInfo | null;
  submitting: boolean;
  xrayMode: boolean;
  observeSheetSignal?: number;
  onSubmitAction: (req: Stage3ActionRequest) => Promise<Stage3ActionResult>;
  onOpenDeposit?: () => void;
}

type TicketTab = "mint" | "redeem";
type SheetIntent = "mint" | "observe" | "notice" | "redeem" | "pledge";

const DEPOSIT_PRESETS = [
  { label: "25%", frac: 0.25 },
  { label: "50%", frac: 0.5 },
  { label: "MAX", frac: 1.0 },
] as const;

export const StructuredNoteTicket: React.FC<StructuredNoteTicketProps> = ({
  series,
  seriesSource = "offline-sim",
  receipt,
  usdcBalanceMicro,
  depositUsd,
  onChangeDepositUsd,
  rfqQuote,
  activePoolId,
  activePoolNonceEpoch,
  poolCapInfo = null,
  submitting,
  xrayMode,
  observeSheetSignal = 0,
  onSubmitAction,
  onOpenDeposit,
}) => {
  const depthRail = useDepthRail();
  const depth: DisclosureDepth = depthRail.hasProvider
    ? depthRail.depth
    : xrayMode
      ? "xray"
      : "simple";
  const isSimple = depth === "simple";
  const isDesk = depth === "desk" || depth === "xray";
  const isXray = depth === "xray";

  const isLiveGateway = seriesSource === "gateway";
  const [tab, setTab] = useState<TicketTab>("mint");
  const [amountInput, setAmountInput] = useState<string>(String(Math.round(depositUsd)));
  const [lastTxResult, setLastTxResult] = useState<Stage3ActionResult | null>(null);
  const [justMintedBanner, setJustMintedBanner] = useState<boolean>(false);
  const [sheetOpen, setSheetOpen] = useState<boolean>(false);
  const [sheetIntent, setSheetIntent] = useState<SheetIntent>("mint");
  const [sheetInstantExit, setSheetInstantExit] = useState<boolean>(true);
  const [observeFundingAprBps, setObserveFundingAprBps] = useState<number>(-5_500);
  const [detailsOpen, setDetailsOpen] = useState<boolean>(false);

  useEffect(() => {
    setJustMintedBanner(false);
    setLastTxResult(null);
    setSheetOpen(false);
  }, [series.seriesId]);

  useEffect(() => {
    if (observeSheetSignal > 0) {
      setSheetIntent("observe");
      setSheetOpen(true);
    }
  }, [observeSheetSignal]);

  const ticketTabs = useMemo<readonly SegmentedOption<TicketTab>[]>(
    () => [
      { value: "mint", label: isXray ? "Mint (0x82)" : "Mint Note" },
      { value: "redeem", label: "Exit / Redeem" },
    ],
    [isXray]
  );

  const parsedUsdcMicro = useMemo(() => parseDecimalToBigInt(amountInput, 6), [amountInput]);
  const navPerShareMicro = useMemo(() => {
    try {
      return BigInt(series.navPerShareMicro || "1000000");
    } catch {
      return 1_000_000n;
    }
  }, [series.navPerShareMicro]);

  const estSharesMicro = useMemo(() => {
    if (!parsedUsdcMicro || parsedUsdcMicro <= 0n || navPerShareMicro <= 0n) return 0n;
    return (parsedUsdcMicro * 1_000_000n) / navPerShareMicro;
  }, [parsedUsdcMicro, navPerShareMicro]);

  const estPrincipalMicro = useMemo(() => {
    if (estSharesMicro <= 0n || navPerShareMicro <= 0n) return 0n;
    return (estSharesMicro * navPerShareMicro + 999_999n) / 1_000_000n;
  }, [estSharesMicro, navPerShareMicro]);

  const poolUnavailableReason = poolCapInfo?.poolUnavailableReason;
  const poolCapReached = Boolean(poolCapInfo?.reached);
  const mintExceedsPoolCap = Boolean(
    poolCapInfo &&
      !poolUnavailableReason &&
      estPrincipalMicro > 0n &&
      estPrincipalMicro > poolCapInfo.headroomMicro
  );
  const mintBlockedByPoolCap = Boolean(poolUnavailableReason) || poolCapReached || mintExceedsPoolCap;

  const expectedSharesStr = estSharesMicro.toString();
  const activeQuote = useMemo(() => {
    if (
      rfqQuote &&
      rfqQuote.side === 0 &&
      rfqQuote.seriesPubkey === series.pubkey &&
      rfqQuote.shares === expectedSharesStr &&
      (activePoolId === undefined || rfqQuote.poolId === undefined || rfqQuote.poolId === activePoolId) &&
      Number.isFinite(rfqQuote.expiresAtMs) &&
      rfqQuote.expiresAtMs > Date.now() + RFQ_EXPIRY_SAFETY_BUFFER_MS
    ) {
      return rfqQuote;
    }
    return null;
  }, [rfqQuote, series.pubkey, expectedSharesStr, activePoolId]);

  const grossSpreadMicro = useMemo(() => {
    if (activeQuote) return BigInt(activeQuote.legByLegSpreadMicro);
    const notional = parsedUsdcMicro ?? 0n;
    return (notional * BigInt(Math.round(series.legByLegBps * 100))) / 1_000_000n;
  }, [activeQuote, parsedUsdcMicro, series.legByLegBps]);

  const opAmmSpreadMicro = useMemo(() => {
    if (activeQuote) return BigInt(activeQuote.opAmmSpreadMicro);
    const notional = parsedUsdcMicro ?? 0n;
    return (notional * BigInt(Math.round(series.bundledOpAmmBps * 100))) / 1_000_000n;
  }, [activeQuote, parsedUsdcMicro, series.bundledOpAmmBps]);

  const makerRfqSpreadMicro = useMemo(() => {
    if (activeQuote) return BigInt(activeQuote.quoteSpreadMicro);
    const notional = parsedUsdcMicro ?? 0n;
    const edge = series.templateKind === 0 ? 30 : 60;
    const bpsScaled = Math.max(100, Math.round(series.bundledOpAmmBps * 100) - edge);
    return (notional * BigInt(bpsScaled)) / 1_000_000n;
  }, [activeQuote, parsedUsdcMicro, series.bundledOpAmmBps, series.templateKind]);

  const winningSource = isUsableMakerRfqQuote(
    rfqQuote,
    series.pubkey,
    expectedSharesStr,
    Date.now(),
    isLiveGateway,
    activePoolId,
    activePoolNonceEpoch
  )
    ? "MAKER_RFQ"
    : "OP_AMM";

  const winningSpreadMicro = useMemo(() => {
    if (
      activeQuote &&
      winningSource === "MAKER_RFQ" &&
      (!isLiveGateway || activeQuote.source !== "offline-sim")
    ) {
      return BigInt(activeQuote.winningSpreadMicro);
    }
    return opAmmSpreadMicro;
  }, [activeQuote, winningSource, isLiveGateway, opAmmSpreadMicro]);

  const savingsMicro = grossSpreadMicro > winningSpreadMicro ? grossSpreadMicro - winningSpreadMicro : 0n;
  const savingsPct =
    grossSpreadMicro > 0n
      ? Math.round(Number((savingsMicro * 10_000n) / grossSpreadMicro) / 100)
      : 0;

  const notionalNum = Number(parsedUsdcMicro ?? 0n) / 1_000_000;
  const grossBps =
    notionalNum > 0
      ? ((Number(grossSpreadMicro) / 1_000_000 / notionalNum) * 10_000).toFixed(1)
      : series.legByLegBps.toFixed(1);
  const opAmmBps =
    notionalNum > 0
      ? ((Number(opAmmSpreadMicro) / 1_000_000 / notionalNum) * 10_000).toFixed(1)
      : series.bundledOpAmmBps.toFixed(1);
  const makerBps =
    notionalNum > 0
      ? ((Number(makerRfqSpreadMicro) / 1_000_000 / notionalNum) * 10_000).toFixed(1)
      : Math.max(1, series.bundledOpAmmBps - 0.3).toFixed(1);
  const winningBps = winningSource === "MAKER_RFQ" ? makerBps : opAmmBps;

  const activeSharesRaw = BigInt(receipt?.sharesActive || "0");
  const pledgedSharesRaw = BigInt(receipt?.sharesPledgedMargin || "0");
  const noticeSharesRaw = BigInt(receipt?.noticeShares || "0");
  const activeSharesHuman = Number(activeSharesRaw) / 1_000_000;
  const pledgedSharesHuman = Number(pledgedSharesRaw) / 1_000_000;
  const noteLtvBps = BigInt(10_000 - COLLATERAL_EXT_SENIOR_NOTE_HAIRCUT_BPS);
  const estPledgeValueMicro =
    (activeSharesRaw * navPerShareMicro * noteLtvBps) / (1_000_000n * 10_000n);

  const handleAmountChange = (nextStr: string) => {
    setAmountInput(nextStr);
    const parsed = parseDecimalToBigInt(nextStr, 6);
    if (parsed !== null && parsed > 0n) {
      onChangeDepositUsd(Number(parsed) / 1_000_000);
    }
  };

  const handlePreset = (frac: number) => {
    const availUsd = Math.max(1_000, Number(usdcBalanceMicro) / 1_000_000);
    const nextVal = Math.max(100, Math.round(availUsd * frac));
    setAmountInput(String(nextVal));
    onChangeDepositUsd(nextVal);
  };

  const executeMint = async () => {
    if (estSharesMicro <= 0n || submitting || mintBlockedByPoolCap) return;
    const usableRfq = isUsableMakerRfqQuote(
      rfqQuote,
      series.pubkey,
      expectedSharesStr,
      Date.now(),
      isLiveGateway,
      activePoolId,
      activePoolNonceEpoch
    )
      ? rfqQuote
      : null;
    const effectiveSpreadMicro = usableRfq
      ? BigInt(usableRfq.winningSpreadMicro)
      : opAmmSpreadMicro;
    const maxTotalDebitMicro = computeTightMintMaxDebitMicro({
      parsedUsdcMicro: parsedUsdcMicro ?? 0n,
      estSharesMicro,
      navPerShareMicro,
      winningSpreadMicro: effectiveSpreadMicro,
    });
    const res = await onSubmitAction({
      kind: "mintStructuredNote",
      seriesId: series.seriesId,
      ...(activePoolId !== undefined ? { poolId: activePoolId } : {}),
      amountRaw: expectedSharesStr,
      maxTotalDebitMicro: maxTotalDebitMicro.toString(),
      useRfq: Boolean(usableRfq),
      rfqQuote: usableRfq,
    });
    setLastTxResult(res);
    if (res.ok) {
      setJustMintedBanner(true);
      setSheetOpen(false);
    }
  };

  const executeObserve = async () => {
    if (submitting) return;
    const res = await onSubmitAction({
      kind: "observeAutocallOrBreaker",
      seriesId: series.seriesId,
      actionCode: series.templateKind === TEMPLATE_MBASIS_SOL ? 1 : 0,
      fundingAprBps: series.templateKind === TEMPLATE_MBASIS_SOL ? observeFundingAprBps : undefined,
    });
    setLastTxResult(res);
    if (res.ok) setSheetOpen(false);
  };

  const executeNotice = async () => {
    if (activeSharesRaw <= 0n || submitting) return;
    const res = await onSubmitAction({
      kind: "requestNoteExitNotice",
      seriesId: series.seriesId,
      amountRaw: activeSharesRaw.toString(),
    });
    setLastTxResult(res);
    if (res.ok) setSheetOpen(false);
  };

  const executeRedeem = async (instantExit: boolean) => {
    if (activeSharesRaw <= 0n || submitting) return;
    const res = await onSubmitAction({
      kind: "redeemStructuredNote",
      seriesId: series.seriesId,
      amountRaw: activeSharesRaw.toString(),
      instantExit,
    });
    setLastTxResult(res);
    if (res.ok) setSheetOpen(false);
  };

  const executePledge = async () => {
    if (activeSharesRaw <= 0n || submitting) return;
    const res = await onSubmitAction({
      kind: "pledgeCollateralExt",
      seriesId: series.seriesId,
      sourceKind: COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL,
      receiptMint: series.receiptMint,
      sourceStatePubkey: series.pubkey,
      amountRaw: activeSharesRaw.toString(),
    });
    setLastTxResult(res);
    if (res.ok) setSheetOpen(false);
  };

  const nowS = Math.floor(Date.now() / 1000);
  const noticeReady = Boolean(
    receipt && noticeSharesRaw > 0n && receipt.noticeUnlockTsS > 0 && nowS >= receipt.noticeUnlockTsS
  );
  const cancelFillPct = Math.min(100, Math.max(15, series.deltaCancelPct));

  const openSheet = (intent: SheetIntent, instant = false) => {
    setSheetIntent(intent);
    setSheetInstantExit(instant);
    setSheetOpen(true);
  };

  const sheetTitle =
    sheetIntent === "mint"
      ? `Mint ${series.title}`
      : sheetIntent === "observe"
        ? `Oracle Checkpoint · ${series.institutionalName}`
        : sheetIntent === "notice"
          ? `Queue 72h Free Exit · ${series.institutionalName}`
          : sheetIntent === "pledge"
            ? `Pledge ${series.institutionalName} as Margin`
            : `Redeem ${series.institutionalName}`;

  const sheetSubtitle =
    sheetIntent === "mint"
      ? `Settles in one atomic Classic SPL transaction using best execution across OP-AMM and Maker RFQ.`
      : sheetIntent === "observe"
        ? `Evaluate Pyth Lazer spot or 8h funding print against barrier and autocall thresholds (Status ${series.status}: ${SERIES_STATUS_LABELS[series.status]}).`
        : sheetIntent === "notice"
          ? `Lock in a 0.00% fee redemption slot after the 72-hour notice period completes.`
          : sheetIntent === "pledge"
            ? `Use your yield-bearing SPL receipt as cross-margin collateral without exiting your note.`
            : sheetInstantExit
              ? `Immediate redemption to USDC with ${(series.earlyExitFeeBps / 100).toFixed(2)}% instant exit fee.`
              : `Matured redemption releasing OP-AMM pool underwriting headroom cleanly.`;

  return (
    <aside className="structured-ticket" aria-label="Structured note execution ticket">
      <div className="structured-ticket-head">
        <SegmentedControl
          variant="pills"
          size="sm"
          ariaLabel="Structured ticket action"
          options={ticketTabs}
          value={tab}
          onChange={setTab}
        />
      </div>

      {(series.knockInTriggered ||
        series.knockOutTriggered ||
        series.dcrTriggered ||
        series.circuitBreakerTripped) && (
        <div className="structured-barrier-alert" role="status">
          <ShieldCheck size={14} aria-hidden="true" />
          <span>
            {series.circuitBreakerTripped
              ? "16h Negative Funding Breaker Active — series unwound into USDC"
              : series.knockOutTriggered
                ? "Knock-Out Barrier Triggered — KO rebate locked in USDC"
                : series.dcrTriggered
                  ? isDesk
                    ? "3-of-5 TEE DCR Credit Event Triggered — bounded settlement active"
                    : "Credit Protection Event Triggered — protected floor settlement active"
                  : "Knock-In Barrier Active — maturity tracks SOL spot minus coupon"}
          </span>
        </div>
      )}

      {tab === "mint" ? (
        <form
          className="structured-ticket-form"
          onSubmit={(e) => {
            e.preventDefault();
            openSheet("mint");
          }}
        >
          <div className="structured-input-group">
            <div className="structured-input-label-row">
              <label htmlFor="structured-deposit-input">Amount</label>
              <span className="label-meta num">
                Bal: {formatUsd(usdcBalanceMicro)}
                {onOpenDeposit && (
                  <>
                    {" \u00B7 "}
                    <button type="button" className="structured-inline-link" onClick={onOpenDeposit}>
                      Top up
                    </button>
                  </>
                )}
              </span>
            </div>
            <div className="input-box">
              <span className="structured-dollar-prefix" aria-hidden="true">
                $
              </span>
              <input
                id="structured-deposit-input"
                type="text"
                inputMode="decimal"
                aria-label="Deposit amount in USDC"
                value={amountInput}
                onChange={(e) => handleAmountChange(e.target.value)}
                placeholder="10000"
              />
            </div>
            <div className="structured-preset-row">
              {DEPOSIT_PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className="lp-preset-chip"
                  onClick={() => handlePreset(p.frac)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            {poolCapInfo && mintBlockedByPoolCap && (
              <div className="label-meta tone-nadir num" role="status">
                {poolUnavailableReason
                  ? `${poolUnavailableReason} — minting paused until an active funded OP-AMM pool is available.`
                  : poolCapReached
                    ? `OP-AMM pool TVL cap reached (${formatCompactUsd(poolCapInfo.capMicro, "$0")}) — new mints paused until cap raise${isXray ? " (0x86)" : ""}.`
                    : `Exceeds remaining OP-AMM pool cap headroom (${formatCompactUsd(poolCapInfo.headroomMicro, "$0")}).`}
              </div>
            )}
          </div>

          {/* Predict-Style Single-Line Collapsible Summary Well (Exact .ticket-towin-box Parity) */}
          <div className="structured-towin-box" role="region" aria-label="Net-risk execution proof">
            <div className="structured-towin-row">
              <span className="structured-towin-label">You save</span>
              <div className="structured-towin-right">
                <span className="structured-towin-amount num">{formatUsd(savingsMicro)}</span>
                <span className="structured-towin-pct num">-{savingsPct}%</span>
                <button
                  type="button"
                  className={`structured-details-toggle ${detailsOpen || isDesk ? "is-open" : ""}`}
                  aria-expanded={detailsOpen || isDesk}
                  aria-label="Toggle internal risk netting breakdown"
                  onClick={() => setDetailsOpen((o) => !o)}
                >
                  <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className={`structured-details-accordion ${detailsOpen || isDesk ? "is-open" : ""}`}>
              <div className="structured-details-inner">
                <div className="structured-meta-list">
                  <div className="net-risk-receipt-head">
                    <span className="label-caps">
                      {isXray ? "NET-RISK EXECUTION PROOF (0x82)" : "Internal Risk Netting"}
                    </span>
                    {isDesk && <span className="mono label-meta">64-State DP</span>}
                  </div>
                  <div className="net-risk-row">
                    <span className="net-risk-k">You save immediately</span>
                    <span className="num net-risk-net tone-zenith">
                      {formatUsd(savingsMicro)} ({savingsPct}% cheaper)
                    </span>
                  </div>
                  <div className="net-risk-row">
                    <span className="net-risk-k">Separate legs</span>
                    <span className="num net-risk-strike">
                      {isDesk ? `${grossBps} bps \u00B7 ` : ""}
                      {formatUsd(grossSpreadMicro)}
                    </span>
                  </div>
                  <div className="net-risk-row">
                    <span className="net-risk-k">MERIDIAN bundled</span>
                    <span className="num net-risk-net tone-zenith">
                      {isDesk ? `${winningBps} bps \u00B7 ` : ""}
                      {formatUsd(winningSpreadMicro)}
                    </span>
                  </div>
                  <div className="net-risk-cancel-bar" role="status">
                    <svg
                      className="net-risk-cancel-svg"
                      viewBox="0 0 100 24"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      <rect x="0" y="0" width={cancelFillPct} height="24" className="net-risk-cancel-fill-rect" />
                    </svg>
                    <span className="net-risk-cancel-text num">
                      {series.deltaCancelPct}% RISK CANCELLED INSIDE VAULT
                    </span>
                  </div>

                  {isDesk && (
                    <div className="best-exec-box">
                      <div className="best-exec-top">
                        <span className="best-exec-label">
                          <Zap size={13} aria-hidden="true" />
                          <span>Best Execution: min(MakerRFQ, OP-AMM)</span>
                        </span>
                        <span className="label-meta num tone-zenith">
                          {winningSource === "MAKER_RFQ" ? "Maker RFQ Won" : "OP-AMM Won"}
                        </span>
                      </div>
                      <div className="best-exec-compare">
                        <span className="num">
                          Maker RFQ: {makerBps} bps ({formatUsd(makerRfqSpreadMicro)})
                        </span>
                        <span className="num">
                          OP-AMM: {opAmmBps} bps ({formatUsd(opAmmSpreadMicro)})
                        </span>
                      </div>
                      {isXray && rfqQuote && (
                        <div className="xray-block">
                          Ed25519SigVerify (184B) {"\u00B7"} nonce {rfqQuote.nonce} {"\u00B7"} sig{" "}
                          {rfqQuote.signatureHex.slice(0, 12)}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {(activeSharesRaw > 0n || justMintedBanner) && (
            <div className="structured-superpower-row" role="region" aria-label="1-Click CollateralExt SPL pledge">
              {isDesk ? (
                <div className="structured-superpower-copy">
                  <span className="structured-superpower-title">
                    {isXray ? "Pledge SPL Margin (0x4B)" : "Use as Trading Collateral"}
                  </span>
                  <span className="structured-superpower-desc num">
                    pledge SPL receipt at {(Number(noteLtvBps) / 100).toFixed(0)}% LTV ({formatUsd(estPledgeValueMicro)})
                  </span>
                </div>
              ) : (
                <span className="structured-superpower-title num">
                  Collateral {"\u00B7"} {formatUsd(estPledgeValueMicro)} credit
                </span>
              )}
              <button
                type="button"
                className="btn btn-sm btn-ghost structured-pledge-inline-btn"
                disabled={submitting || activeSharesRaw <= 0n}
                onClick={() => openSheet("pledge")}
              >
                <span>Pledge</span>
                <ArrowRight size={13} aria-hidden="true" />
              </button>
            </div>
          )}

          <button
            type="submit"
            className="btn btn-lg btn-noon structured-mint-cta"
            disabled={submitting || estSharesMicro <= 0n || mintBlockedByPoolCap}
          >
            {submitting
              ? "Executing Atomic Tx..."
              : `Mint ${series.institutionalName}`}
          </button>

          <div className="structured-exit-rules num">
            {(Number(estSharesMicro) / 1_000_000).toLocaleString("en-US", {
              maximumFractionDigits: 2,
            })}{" "}
            shares {"\u00B7"} Free 72h exit {"\u00B7"} {(series.earlyExitFeeBps / 100).toFixed(2)}% instant
          </div>
        </form>
      ) : (
        <div className="structured-redeem-body">
          <div className="hairline-list">
            <div className="hairline-row structured-kv-row">
              <span className="kv-k">Wallet SPL Shares</span>
              <span className="num">
                {activeSharesHuman.toLocaleString("en-US", { maximumFractionDigits: 2 })}
              </span>
            </div>
            {isDesk && (
              <div className="hairline-row structured-kv-row">
                <span className="kv-k">
                  {isXray ? "Pledged to Margin (0x4B)" : "Pledged to Margin"}
                </span>
                <span className="num">
                  {pledgedSharesHuman.toLocaleString("en-US", { maximumFractionDigits: 2 })}
                </span>
              </div>
            )}
            <div className="hairline-row structured-kv-row">
              <span className="kv-k">72h Notice Queue</span>
              <span className="num">
                {noticeSharesRaw > 0n && receipt
                  ? `${(Number(noticeSharesRaw) / 1_000_000).toFixed(2)} \u00B7 ${
                      noticeReady ? "Ready" : formatTimeUntil(receipt.noticeUnlockTsS)
                    }`
                  : "None queued"}
              </span>
            </div>
          </div>

          <div className="structured-redeem-actions">
            <button
              type="button"
              className="btn btn-md"
              disabled={submitting || activeSharesRaw <= 0n}
              onClick={() => openSheet("notice")}
            >
              {isXray ? "Request 72h Free Notice (0x84)" : "Queue 72h Free Exit"}
            </button>
            <button
              type="button"
              className="btn btn-md btn-noon"
              disabled={submitting || activeSharesRaw <= 0n}
              onClick={() => openSheet("redeem", !noticeReady)}
            >
              {noticeReady
                ? isXray
                  ? "Redeem Settled 0% Fee (0x85)"
                  : "Redeem Settled (0% Fee)"
                : `Instant Exit (${(series.earlyExitFeeBps / 100).toFixed(2)}% fee)`}
            </button>
            <button
              type="button"
              className="btn btn-md btn-ghost"
              disabled={submitting}
              onClick={() => openSheet("observe")}
            >
              <Radio size={14} aria-hidden="true" />
              <span>{isXray ? "Pyth Lazer Observe (0x83)" : "Run Oracle Checkpoint"}</span>
            </button>
          </div>
        </div>
      )}

      <div className="structured-ticket-footer">
        <div className="structured-ticket-footer-line num">
          {series.institutionalName} {"\u00B7"}{" "}
          {isXray ? "Classic SPL · 0x82 / 0x84 / 0x85" : "Classic SPL Receipt"}
          {activeSharesRaw > 0n
            ? ` \u00B7 ${activeSharesHuman.toLocaleString("en-US", { maximumFractionDigits: 2 })} held`
            : ""}
        </div>
        <div className="structured-ticket-footer-line">
          <span>Jupiter SPL Compatible</span>
          <span aria-hidden="true">{" \u00B7 "}</span>
          <a
            href={series.solscanSeriesUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="structured-footer-link"
          >
            <span>Solscan</span>
            <ExternalLink size={11} aria-hidden="true" />
          </a>
        </div>
      </div>

      {lastTxResult && (
        <div className={`structured-tx-toast ${lastTxResult.ok ? "is-ok" : "is-err"}`} role="status">
          <ShieldCheck size={14} aria-hidden="true" />
          <div>
            <div>{lastTxResult.summary}</div>
            {isDesk && (
              <div className="mono label-meta">
                {isXray ? `${lastTxResult.opcodeHex} \u00B7 ` : ""}slot{" "}
                {lastTxResult.slot.toLocaleString("en-US")} {"\u00B7"} {lastTxResult.source}
              </div>
            )}
          </div>
        </div>
      )}

      <ExecutionSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        pillar="structured"
        badge={isXray ? (sheetIntent === "mint" ? "0x82 MintStructuredNote" : sheetIntent === "observe" ? "0x83 ObserveAutocallOrBreaker" : sheetIntent === "notice" ? "0x84 RequestNoteExitNotice" : sheetIntent === "pledge" ? "0x4B ManageCollateralExt" : "0x85 RedeemStructuredNote") : "Structured Yield"}
        title={sheetTitle}
        subtitle={sheetSubtitle}
        footer={
          <>
            <button
              type="button"
              className="btn btn-md"
              onClick={() => setSheetOpen(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-sheet-primary"
              disabled={submitting}
              onClick={() => {
                if (sheetIntent === "mint") void executeMint();
                else if (sheetIntent === "observe") void executeObserve();
                else if (sheetIntent === "notice") void executeNotice();
                else if (sheetIntent === "pledge") void executePledge();
                else void executeRedeem(sheetInstantExit);
              }}
            >
              {submitting
                ? "Confirming..."
                : sheetIntent === "mint"
                  ? `Confirm Mint ${formatUsd(parsedUsdcMicro ?? 0n)}`
                  : sheetIntent === "observe"
                    ? "Run Lazer Checkpoint"
                    : sheetIntent === "notice"
                      ? "Queue 72h Exit"
                      : sheetIntent === "pledge"
                        ? "Confirm Margin Pledge"
                        : sheetInstantExit
                          ? "Confirm Instant Exit"
                          : "Confirm Matured Redeem"}
            </button>
          </>
        }
      >
        <div className="sheet-structured-details">
          {sheetIntent === "mint" && (
            <div className="sheet-ledger">
              <div className="sheet-ledger-row">
                <span>Deposit Notional</span>
                <strong className="num">{formatUsd(parsedUsdcMicro ?? 0n)} USDC</strong>
              </div>
              <div className="sheet-ledger-row">
                <span>Estimated Receipt Shares</span>
                <strong className="num">
                  {(Number(estSharesMicro) / 1_000_000).toLocaleString("en-US", {
                    maximumFractionDigits: 2,
                  })}{" "}
                  {series.institutionalName}
                </strong>
              </div>
              <div className="sheet-ledger-row">
                <span>Execution Venue</span>
                <strong className="num">
                  {winningSource === "MAKER_RFQ"
                    ? isDesk
                      ? `184B Signed Maker RFQ (${makerBps} bps)`
                      : "Market Maker Quote"
                    : isDesk
                      ? `OP-AMM 64-State DP (${opAmmBps} bps)`
                      : "Instant Pool Quote"}
                </strong>
              </div>
              <div className="sheet-ledger-row">
                <span>Net-Risk Savings vs Separate Legs</span>
                <strong className="num">
                  {formatUsd(savingsMicro)} ({savingsPct}% saved)
                </strong>
              </div>
              {isXray && poolCapInfo && !poolCapInfo.poolUnavailableReason && (
                <div className="sheet-ledger-row">
                  <span>Pool TVL Cap Headroom</span>
                  <span className="mono">
                    {formatCompactUsd(poolCapInfo.headroomMicro, "$0")} remaining
                  </span>
                </div>
              )}
            </div>
          )}

          {sheetIntent === "observe" && (
            <div className="sheet-ledger">
              <div className="sheet-ledger-row">
                <span>Current Series Status</span>
                <strong className="num">
                  Status {series.status}: {SERIES_STATUS_LABELS[series.status]}
                </strong>
              </div>
              <div className="sheet-ledger-row">
                <span>Observation Checkpoint</span>
                <strong className="num">
                  {series.obsIndex} / {series.obsCount}
                </strong>
              </div>
              {series.templateKind === TEMPLATE_MBASIS_SOL && (
                <div className="sheet-field-group">
                  <label htmlFor="sheet-lazer-funding" className="sheet-field-label">
                    Simulated 8h Funding APR (bps) — Breaker trips after 2x below -5000 bps
                  </label>
                  <input
                    id="sheet-lazer-funding"
                    type="number"
                    className="sheet-input num"
                    value={observeFundingAprBps}
                    onChange={(e) => setObserveFundingAprBps(Number(e.target.value) || 0)}
                  />
                </div>
              )}
            </div>
          )}

          {(sheetIntent === "notice" || sheetIntent === "redeem" || sheetIntent === "pledge") && (
            <div className="sheet-ledger">
              <div className="sheet-ledger-row">
                <span>Active Receipt Balance</span>
                <strong className="num">
                  {activeSharesHuman.toLocaleString("en-US", { maximumFractionDigits: 2 })}{" "}
                  {series.institutionalName}
                </strong>
              </div>
              {sheetIntent === "redeem" && (
                <div className="sheet-ledger-row">
                  <span>Redemption Fee</span>
                  <strong className="num">
                    {sheetInstantExit ? `${(series.earlyExitFeeBps / 100).toFixed(2)}% instant` : "0.00% matured"}
                  </strong>
                </div>
              )}
              {sheetIntent === "pledge" && (
                <div className="sheet-ledger-row">
                  <span>Cross-Margin Credit (90% LTV)</span>
                  <strong className="num">{formatUsd(estPledgeValueMicro)}</strong>
                </div>
              )}
            </div>
          )}
        </div>
      </ExecutionSheet>
    </aside>
  );
};
