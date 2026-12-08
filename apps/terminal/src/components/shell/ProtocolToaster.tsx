import React, { useEffect, useRef } from "react";
import { Toaster, toast } from "sonner";
import type { ThemeTime } from "../../hooks/useThemeWorld";

export interface ProtocolToasterProps {
  /** Active effective theme world (`"noon"` -> light, `"midnight"` -> dark). */
  time: ThemeTime;
  /** Optional workspace notice string surfaced via `sonner` toast. */
  notice?: string | null;
  /** Callback fired once the notice toast has been triggered. */
  onNoticeShown?: () => void;
  /** Optional developer X-Ray telemetry mode for verbose receipt details. */
  xrayMode?: boolean;
}

export interface TxReceiptToastPayload {
  title: string;
  opcode: string;
  cu?: number;
  slot: number;
  driftMicro: string | number;
  signature: string;
  solscanUrl?: string;
  ok?: boolean;
  errorMsg?: string;
  xrayMode?: boolean;
}

let activeToasterXrayMode = false;

function truncateSig(sig: string): string {
  if (!sig) return "pending";
  if (sig.length <= 16) return sig;
  return `${sig.slice(0, 8)}\u2026${sig.slice(-6)}`;
}

function resolveDevnetSolscanUrl(signature: string, explicitUrl?: string): string | undefined {
  if (explicitUrl) return explicitUrl;
  if (signature && signature.length >= 32) {
    return `https://solscan.io/tx/${encodeURIComponent(signature)}?cluster=devnet`;
  }
  return undefined;
}

/**
 * Emit a crisp MERIDIAN protocol transaction receipt toast via `sonner`.
 */
export function notifyTxReceipt(payload: TxReceiptToastPayload): string | number {
  const {
    title,
    opcode,
    cu,
    slot,
    driftMicro,
    signature,
    solscanUrl,
    ok = true,
    errorMsg,
    xrayMode,
  } = payload;
  const showXray = xrayMode ?? activeToasterXrayMode;

  let parts: (string | null)[];
  if (showXray) {
    const cuPart =
      typeof cu === "number" && Number.isFinite(cu) && cu > 0
        ? cu >= 1_000
          ? `${Math.round(cu / 1_000)}k CU`
          : `${Math.round(cu)} CU`
        : null;
    const slotPart = Number.isFinite(slot) ? `Slot ${slot.toLocaleString("en-US")}` : null;
    parts = [
      opcode,
      cuPart,
      slotPart,
      `Drift ${driftMicro} \u00B5USDC`,
      truncateSig(signature),
    ];
  } else {
    const blockPart = Number.isFinite(slot) && slot > 0 ? `Slot ${slot.toLocaleString("en-US")}` : null;
    const sigPart = signature ? truncateSig(signature) : null;
    parts = [ok ? "Confirmed" : "Rejected", blockPart, sigPart];
  }

  const joined = parts.filter(Boolean).join(" \u00B7 ");
  const description = ok ? joined : errorMsg || joined;
  const explorerUrl = resolveDevnetSolscanUrl(signature, solscanUrl);
  const action = explorerUrl
    ? {
        label: "Solscan \u2197",
        onClick: () => {
          if (typeof window !== "undefined") {
            window.open(explorerUrl, "_blank", "noopener,noreferrer");
          }
        },
      }
    : undefined;

  if (!ok) {
    return toast.error(title, {
      description,
      action,
      className: "protocol-toast",
      duration: 6_000,
    });
  }

  return toast.success(title, {
    description,
    action,
    className: "protocol-toast",
    duration: 5_000,
  });
}

/**
 * Emit a crisp MERIDIAN protocol transaction error toast via `sonner`.
 */
export function notifyTxError(
  payload: Omit<TxReceiptToastPayload, "ok">
): string | number {
  return notifyTxReceipt({ ...payload, ok: false });
}

/**
 * Thin Noon/Midnight-synchronized Sonner `<Toaster />` host.
 */
export const ProtocolToaster: React.FC<ProtocolToasterProps> = ({
  time,
  notice,
  onNoticeShown,
  xrayMode = false,
}) => {
  const lastShownRef = useRef<string | null>(null);

  useEffect(() => {
    activeToasterXrayMode = xrayMode;
  }, [xrayMode]);

  useEffect(() => {
    const trimmed = notice?.trim() ?? "";
    if (!trimmed) {
      lastShownRef.current = null;
      return;
    }
    if (lastShownRef.current === trimmed) return;
    lastShownRef.current = trimmed;

    const displayNotice = xrayMode
      ? trimmed
      : trimmed
          .replace(/\b131\s*(?:KB|KiB)\b/gi, "zero-copy")
          .replace(/\s*\(\s*(?:512|1,?024|131,?072)\s*B\s*\)/gi, "")
          .replace(/\b512\s*B\b/gi, "on-chain")
          .trim();

    if (
      displayNotice.startsWith("Error") ||
      displayNotice.startsWith("Failed") ||
      displayNotice.startsWith("Cannot") ||
      displayNotice.startsWith("Self-liquidation")
    ) {
      toast.error(displayNotice, { className: "protocol-toast", duration: 6_000 });
    } else if (
      displayNotice.startsWith("Funded") ||
      displayNotice.startsWith("Minted") ||
      displayNotice.startsWith("Created") ||
      displayNotice.startsWith("Topped up") ||
      displayNotice.startsWith("Connected")
    ) {
      toast.success(displayNotice, { className: "protocol-toast", duration: 4_500 });
    } else {
      toast.info(displayNotice, { className: "protocol-toast", duration: 4_500 });
    }
    onNoticeShown?.();
  }, [notice, onNoticeShown, xrayMode]);

  return (
    <Toaster
      position="bottom-right"
      theme={time === "midnight" ? "dark" : "light"}
      expand={false}
      closeButton
      toastOptions={{
        className: "protocol-toast",
      }}
    />
  );
};
