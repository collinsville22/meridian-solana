import React, { useEffect, useState } from "react";
import "../../styles/spaces.css";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowRight, ExternalLink, Eye, ShieldCheck, X } from "lucide-react";
import { Router, useLocation, useRouter } from "wouter";
import type { ActivityEventDto, ActivitySignerRole } from "@meridian/sdk/api-types";
import { shouldTriggerDcrCircuitBreaker } from "@meridian/sdk/math";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import { resolveNetworkConfig, solscanTxUrl } from "../../config/networks";
import type {
  DcrExplorerDto,
  DemoAccountsDto,
  ExtendedHealthDto,
  ExtendedMarginResponse,
  ExtendedMarketDto,
  TxReceiptItem,
} from "../../engine/apiTypes";
import type { InspectorTab } from "../../hooks/useMeridianWorkspace";
import {
  EM_DASH,
  formatBpsPct,
  formatClockHms,
  formatHealthMultiple,
  formatUsd,
  safeBigInt,
} from "../../utils/numFormat";
import { Num } from "../ui/Num";

export type ExtendedInspectorTab = InspectorTab | "activity" | "xray";

export type InspectorTabChangeHandler =
  | ((tab: InspectorTab) => void)
  | ((tab: ExtendedInspectorTab) => void);

export interface InspectorDrawerProps {
  open: boolean;
  tab: ExtendedInspectorTab;
  onChangeTab: InspectorTabChangeHandler;
  onClose: () => void;
  market: ExtendedMarketDto | null;
  margin: ExtendedMarginResponse | null;
  dcr: DcrExplorerDto | null;
  /** Optional live gateway solvency & health telemetry. */
  health?: ExtendedHealthDto | null;
  receipts: readonly TxReceiptItem[];
  /** Live protocol activity feed (`GET /api/activity` + WS `activity`). */
  activityEvents?: readonly ActivityEventDto[];
  xrayMode: boolean;
  onToggleXray: () => void;
  /** Optional active Solana program ID displayed in the X-Ray tab. */
  programId?: string;
  /** Optional protocol global accounts & mint PDAs surfaced in the X-Ray tab. */
  demoAccounts?: DemoAccountsDto | null;
  /** Optional callback triggered alongside wouter navigation to `/proofs`. */
  onOpenProofs?: () => void;
}

export function activityRoleMeta(role: ActivitySignerRole): { label: string; className: string } {
  switch (role) {
    case "user":
      return { label: "You", className: "chip chip-noon" };
    case "keeper":
      return { label: "Keeper", className: "chip chip-o1" };
    case "mm":
      return { label: "Maker", className: "chip" };
    case "tee":
      return { label: "TEE", className: "chip chip-zenith" };
    case "admin":
      return { label: "Admin", className: "chip" };
    case "warmup":
    default:
      return { label: "Warmup", className: "chip" };
  }
}

export interface OpcodeReferenceItem {
  hex: string;
  tier: string;
  name: string;
}

export const MERIDIAN_OPCODE_REFERENCE: readonly OpcodeReferenceItem[] = [
  // Clearing Program (44 opcodes: 0x00..0x0C, 0x10..0x15, 0x20..0x25, 0x30..0x35, 0x40..0x4C)
  { hex: "0x00", tier: "T0", name: "InitGlobalConfig" },
  { hex: "0x01", tier: "T0", name: "InitMarketAndSlab" },
  { hex: "0x02", tier: "T0", name: "SyncPythLazerAndJito" },
  { hex: "0x03", tier: "T0", name: "SettleParametricMarket" },
  { hex: "0x04", tier: "T0", name: "UpdateGlobalConfig" },
  { hex: "0x05", tier: "T0", name: "InitOrFundLiquidityVault" },
  { hex: "0x06", tier: "T0", name: "InitHyperSimplexMarket" },
  { hex: "0x07", tier: "T0", name: "InitCompactBinaryMarket" },
  { hex: "0x08", tier: "T0", name: "ResolveOrEliminateHyperSimplex" },
  { hex: "0x09", tier: "T0", name: "CloseAccountRent" },
  { hex: "0x0A", tier: "T0", name: "InitOptionSeries" },
  { hex: "0x0B", tier: "T0", name: "InitTrancheVault" },
  { hex: "0x0C", tier: "T0", name: "InitRiskLedgerOrCluster" },
  { hex: "0x10", tier: "T1", name: "CancelOrder" },
  { hex: "0x11", tier: "T1", name: "CancelUpToTick" },
  { hex: "0x12", tier: "T1", name: "ReduceOrderQty" },
  { hex: "0x13", tier: "T1", name: "SweepEvictedOrphans" },
  { hex: "0x14", tier: "T1", name: "CancelCompactSlabOrder" },
  { hex: "0x15", tier: "T1", name: "MarkOrExpireOptionSeries" },
  { hex: "0x20", tier: "T2", name: "LiquidatePartialSpan" },
  { hex: "0x21", tier: "T2", name: "SubmitDcrFastTrack" },
  { hex: "0x22", tier: "T2", name: "ChallengeDcrProposal" },
  { hex: "0x23", tier: "T2", name: "FinalizeDcrResolution" },
  { hex: "0x24", tier: "T2", name: "LiquidateCollarStop" },
  { hex: "0x25", tier: "T2", name: "ExecuteSafetyWaterfall" },
  { hex: "0x30", tier: "T3", name: "PlaceMakerOrder" },
  { hex: "0x31", tier: "T3", name: "ProvidePmAmmLiquidity" },
  { hex: "0x32", tier: "T3", name: "OpenTranchedCollar" },
  { hex: "0x33", tier: "T3", name: "PlaceCompactSlabOrder" },
  { hex: "0x34", tier: "T3", name: "ManageHyperSimplexLiquidity" },
  { hex: "0x35", tier: "T3", name: "ManageTrancheVault" },
  { hex: "0x40", tier: "T4", name: "ExecuteHybridTrade" },
  { hex: "0x41", tier: "T4", name: "BatchUpdateMarket" },
  { hex: "0x42", tier: "T4", name: "DepositOrWithdrawMargin" },
  { hex: "0x43", tier: "T4", name: "RedeemResolvedOutcome" },
  { hex: "0x44", tier: "T4", name: "SettleContingentPerp" },
  { hex: "0x45", tier: "T4", name: "ConvertNegRiskSimplex" },
  { hex: "0x46", tier: "T4", name: "AtomicPairFlow" },
  { hex: "0x47", tier: "T4", name: "ManageMicroSlab" },
  { hex: "0x48", tier: "T4", name: "ExecuteHyperSimplexTrade" },
  { hex: "0x49", tier: "T4", name: "RedeemHyperSimplexPosition" },
  { hex: "0x4A", tier: "T4", name: "ExecuteCompactSlabTrade" },
  { hex: "0x4B", tier: "T4", name: "ManageCollateralExt" },
  { hex: "0x4C", tier: "T4", name: "TradeOrSettleOptionSeries" },
  // Structured Program (16 opcodes: 0x80..0x86, 0x88..0x90)
  { hex: "0x80", tier: "S0", name: "InitOpAmmPool" },
  { hex: "0x81", tier: "S0", name: "CreateStructuredSeries" },
  { hex: "0x82", tier: "S1", name: "MintStructuredNote" },
  { hex: "0x83", tier: "S2", name: "ObserveAutocallOrBreaker" },
  { hex: "0x84", tier: "S1", name: "RequestNoteExitNotice" },
  { hex: "0x85", tier: "S1", name: "RedeemStructuredNote" },
  { hex: "0x86", tier: "S0", name: "UpdateOpAmmPool" },
  { hex: "0x88", tier: "S0", name: "InitFairGenesisAuction" },
  { hex: "0x89", tier: "S1", name: "CommitGenesisBid" },
  { hex: "0x8A", tier: "S1", name: "CancelGenesisBid" },
  { hex: "0x8B", tier: "S2", name: "FinalizeP1VrfClose" },
  { hex: "0x8C", tier: "S2", name: "ChallengeTeeSettlement" },
  { hex: "0x8D", tier: "S2", name: "RevealAndClearGenesisBatch" },
  { hex: "0x8E", tier: "S2", name: "EarlySellGenesisAllocation" },
  { hex: "0x8F", tier: "S1", name: "ClaimVestedGenesisTokens" },
  { hex: "0x90", tier: "S2", name: "ClaimTeeBond" },
];

const GROUP_NAMES: Record<number, string> = {
  0: "SOL group",
  1: "BTC group",
  2: "ETH / Isolated",
};

const XRAY_NODE_LABELS = [
  "\u2212r",
  "\u2212r/2",
  "0",
  "+r/2",
  "+r",
  "K1\u2212",
  "K1+",
  "K2\u2212",
  "K2+",
];

const PLAIN_NODE_LABELS = [
  "\u2212Max",
  "\u2212Half",
  "Now",
  "+Half",
  "+Max",
  "Target 1\u2212",
  "Target 1+",
  "Target 2\u2212",
  "Target 2+",
];

const DRAWER_TABS: ReadonlyArray<ExtendedInspectorTab> = [
  "activity",
  "risk",
  "xray",
  "market",
  "resolution",
  "receipts",
];

function formatDurationHm(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  if (h > 0) return `${h}h${m}m`;
  return `${m}m`;
}

/**
 * Format compute unit estimates honestly (never rounding `< 500` CU down to `"0k CU"`).
 */
export function formatCuEstimate(cuEstimate: number): string {
  if (!Number.isFinite(cuEstimate) || cuEstimate <= 0) return "SVM";
  if (cuEstimate < 1_000) return `${Math.round(cuEstimate)} CU`;
  if (cuEstimate < 10_000) return `${(cuEstimate / 1_000).toFixed(1)}k CU`;
  return `${Math.round(cuEstimate / 1_000)}k CU`;
}

/**
 * MERIDIAN V3 Protocol Inspector slide-over drawer wrapped in `@radix-ui/react-dialog`
 * (`width: min(460px, 100vw)`, ZERO backdrop-filter blur).
 */
export const InspectorDrawer: React.FC<InspectorDrawerProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath="/predict">
        <InspectorDrawerInner {...props} />
      </Router>
    );
  }
  return <InspectorDrawerInner {...props} />;
};

const InspectorDrawerInner: React.FC<InspectorDrawerProps> = ({
  open,
  tab,
  onChangeTab,
  onClose,
  market,
  margin,
  dcr,
  health = null,
  receipts,
  activityEvents = [],
  xrayMode,
  onToggleXray,
  programId,
  demoAccounts = null,
  onOpenProofs,
}) => {
  const [, setLocation] = useLocation();
  const [clientSha256, setClientSha256] = useState<string>("");
  const [shaStatus, setShaStatus] = useState<"verifying" | "verified" | "mismatch" | "unavailable">(
    "verifying"
  );
  const resolvedProgramId = programId ?? resolveNetworkConfig("devnet").programId;

  useEffect(() => {
    if (!open || !dcr?.resolutionSpecCanonicalJson) {
      setClientSha256("");
      setShaStatus("verifying");
      return;
    }
    let cancelled = false;
    setShaStatus("verifying");
    void (async () => {
      try {
        if (typeof crypto === "undefined" || !crypto.subtle) {
          if (!cancelled) {
            setClientSha256("");
            setShaStatus("unavailable");
          }
          return;
        }
        const bytes = new TextEncoder().encode(dcr.resolutionSpecCanonicalJson!);
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        const hex = Array.from(new Uint8Array(digest))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        if (!cancelled) {
          setClientSha256(hex);
          const expected = (dcr.onChainSpecHashHex || "").toLowerCase();
          if (!expected) {
            setShaStatus("verifying");
          } else {
            setShaStatus(hex.toLowerCase() === expected ? "verified" : "mismatch");
          }
        }
      } catch {
        if (!cancelled) {
          setClientSha256("");
          setShaStatus("unavailable");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, dcr?.resolutionSpecCanonicalJson, dcr?.onChainSpecHashHex]);

  if (!open) return null;

  const cbArmed = dcr
    ? shouldTriggerDcrCircuitBreaker({
        proposedOutcomeBps: dcr.proposedOutcomeBps || 10_000,
        vwap300sBps: dcr.vwapPrice300sBps,
        currentOiLots: safeBigInt(dcr.openInterestLots),
        windowStartOiLots: safeBigInt(dcr.oiWindowStartLots),
        teeQuorumCount: Math.max(dcr.teeAttestationCount, 3),
      })
    : false;

  const micro = market?.microSlab;
  const nowS = Math.floor(Date.now() / 1000);
  const ckptWindowText = (() => {
    if (!micro) return "Syncing";
    if (micro.gradLastCkptTsS <= 0) return "Ready for initial check";
    const openAt = micro.gradLastCkptTsS + 3_600;
    const closeAt = micro.gradLastCkptTsS + 7_200;
    if (nowS < openAt) {
      return `opens in ${formatDurationHm(openAt - nowS)} \u00B7 closes in ${formatDurationHm(closeAt - nowS)}`;
    }
    if (nowS <= closeAt) {
      return `open now \u00B7 closes in ${formatDurationHm(closeAt - nowS)}`;
    }
    return "window elapsed (resets streak)";
  })();

  const maintHealthStr = margin
    ? formatHealthMultiple(
        Math.round(q64ToDisplayNumber(safeBigInt(margin.span.healthMaintQ64), 10_000n) * 10_000)
      )
    : "Syncing";
  const nodeLabels = xrayMode ? XRAY_NODE_LABELS : PLAIN_NODE_LABELS;
  const premiumRaw =
    market?.premiumBps !== undefined ? formatBpsPct(market.premiumBps, true, 2) : EM_DASH;
  const feeRaw = market ? formatBpsPct(market.ammDynamicFeeBps, false, 2) : EM_DASH;

  const handleJumpToProofs = () => {
    setLocation("/proofs");
    onOpenProofs?.();
    onClose();
  };

  const isBrowser = typeof document !== "undefined";

  const innerContent = (
    <>
      <div className="inspector-drawer-head">
        <div className="space-row-group">
          {isBrowser ? (
            <Dialog.Title className="pane-heading">Protocol Inspector</Dialog.Title>
          ) : (
            <h2 className="pane-heading">Protocol Inspector</h2>
          )}
          <button
            type="button"
            className={`btn btn-sm ${xrayMode ? "btn-o1-tint" : "btn-ghost"}`}
            aria-pressed={xrayMode}
            onClick={onToggleXray}
          >
            <Eye size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{xrayMode ? "X-Ray On (~)" : "X-Ray (~)"}</span>
          </button>
        </div>

        <button
          type="button"
          className="btn btn-ghost btn-icon"
          aria-label="Close protocol inspector"
          onClick={onClose}
        >
          <X size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      <div className="inspector-drawer-tabs" role="tablist" aria-label="Inspector sections">
        {DRAWER_TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            className={`inspector-tab-btn ${tab === t ? "is-active" : ""}`}
            onClick={() => (onChangeTab as (next: ExtendedInspectorTab) => void)(t)}
          >
            {t === "activity" ? (
              <>
                <span>Activity</span>
                <span className="inspector-tab-count num">{activityEvents.length}</span>
              </>
            ) : t === "risk" ? (
              "Margin Risk"
            ) : t === "xray" ? (
              "X-Ray"
            ) : t === "market" ? (
              "Market"
            ) : t === "resolution" ? (
              "Resolution"
            ) : (
              <>
                <span>Receipts</span>
                <span className="inspector-tab-count num">{receipts.length}</span>
              </>
            )}
          </button>
        ))}
      </div>

      <div className="inspector-drawer-body" role="tabpanel" aria-label={`${tab} inspector panel`}>
        {tab === "activity" && (
          <div className="kv-list">
            {health && (
              <div className="space-well kv-list" aria-label="Protocol health">
                <div className="pane-heading">Protocol Health</div>
                <div className="kv-row">
                  <span className="kv-k">AMM Pool Solvency</span>
                  <span
                    className={
                      health.pmAmmSolvencyOk === undefined
                        ? "tone-secondary"
                        : health.pmAmmSolvencyOk
                          ? "tone-zenith"
                          : "tone-nadir"
                    }
                  >
                    {health.pmAmmSolvencyOk === undefined
                      ? "Syncing"
                      : health.pmAmmSolvencyOk
                        ? "Verified"
                        : "Alert"}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-k">Order Book Health</span>
                  <span
                    className={
                      health.slabIntegrityOk === undefined
                        ? "tone-secondary"
                        : health.slabIntegrityOk
                          ? "tone-zenith"
                          : "tone-nadir"
                    }
                  >
                    {health.slabIntegrityOk === undefined
                      ? "Syncing"
                      : health.slabIntegrityOk
                        ? "Verified"
                        : "Alert"}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-k">User Balances Total</span>
                  <Num
                    value={
                      health.sumTraderUsdcMicro !== undefined
                        ? formatUsd(safeBigInt(health.sumTraderUsdcMicro), false, 0)
                        : EM_DASH
                    }
                    tone="secondary"
                  />
                </div>
                <div className="kv-row">
                  <span className="kv-k">Market Vaults Total</span>
                  <Num
                    value={
                      health.sumMarketVaultUsdcMicro !== undefined
                        ? formatUsd(safeBigInt(health.sumMarketVaultUsdcMicro), false, 0)
                        : EM_DASH
                    }
                    tone="secondary"
                  />
                </div>
                <div className="kv-row">
                  <span className="kv-k">Liquidity Vaults Total</span>
                  <Num
                    value={
                      health.sumLiquidityVaultUsdcMicro !== undefined
                        ? formatUsd(safeBigInt(health.sumLiquidityVaultUsdcMicro), false, 0)
                        : EM_DASH
                    }
                    tone="secondary"
                  />
                </div>
                {xrayMode && (
                  <div className="kv-row">
                    <span className="kv-k">Gateway RSS</span>
                    <Num
                      value={
                        Number.isFinite(health.rssMb) ? `${health.rssMb.toFixed(1)} MB` : EM_DASH
                      }
                      tone="secondary"
                    />
                  </div>
                )}
              </div>
            )}
            {activityEvents.length === 0 ? (
              <div className="space-well space-meta">
                Waiting for live protocol transactions and market updates.
              </div>
            ) : (
              activityEvents.slice(0, 50).map((ev) => {
                const role = activityRoleMeta(ev.signerRole);
                const driftOk = ev.driftMicroUsdc === "0";
                return (
                  <div key={`${ev.seq}-${ev.slot}`} className="activity-item">
                    <div className="activity-item-top">
                      <div className="space-row-group">
                        <span className={role.className}>{role.label}</span>
                        {xrayMode && <span className="mono space-meta">{ev.opcodeHex}</span>}
                        <span className="space-meta">{ev.marketSymbol}</span>
                      </div>
                      <span className="mono space-meta">{formatClockHms(ev.tsMs)}</span>
                    </div>

                    <div className="activity-item-summary">{ev.summary}</div>

                    <div className="activity-item-meta">
                      {xrayMode ? (
                        <>
                          <span>{formatCuEstimate(ev.cuEstimate)}</span>
                          <span>slot #{ev.slot}</span>
                          <span className={driftOk ? "tone-zenith" : "tone-nadir"}>
                            drift {ev.driftMicroUsdc} {"\u00B5"}USDC
                          </span>
                        </>
                      ) : (
                        <>
                          <span>Block #{ev.slot}</span>
                          <span className={driftOk ? "tone-zenith" : "tone-nadir"}>
                            {driftOk ? "Vaults balanced" : "Vault alert"}
                          </span>
                        </>
                      )}
                    </div>

                    {xrayMode && (
                      <div className="xray-block">
                        <div>
                          seq={ev.seq} {"\u00B7"} op={ev.opcodeHex} ({ev.actionName}) {"\u00B7"}{" "}
                          mkt=#{ev.marketId} {"\u00B7"} cu={ev.cuEstimate}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}

        {tab === "risk" && (
          <>
            <div className="space-well kv-list">
              <div className="kv-row">
                <span className="kv-k">Collateral Value</span>
                <Num
                  value={
                    margin
                      ? formatUsd(safeBigInt(margin.span.weightedCollateralMaintMicro))
                      : "Syncing"
                  }
                />
              </div>
              <div className="kv-row">
                <span className="kv-k">Initial Margin</span>
                <Num
                  value={margin ? formatUsd(safeBigInt(margin.span.totalInitReqMicro)) : "Syncing"}
                  tone="secondary"
                />
              </div>
              <div className="kv-row">
                <span className="kv-k">Liquidation Margin</span>
                <Num
                  value={margin ? formatUsd(safeBigInt(margin.span.totalMaintReqMicro)) : "Syncing"}
                  tone="secondary"
                />
              </div>
              <div className="kv-row">
                <span className="kv-k">Margin Safety</span>
                <Num value={maintHealthStr === EM_DASH ? "Syncing" : maintHealthStr} />
              </div>
            </div>

            {(margin?.span.groups ?? []).length === 0 ? (
              <div className="space-well space-meta">No active cross-margin risk groups.</div>
            ) : (
              margin!.span.groups.map((g) => (
                <div className="kv-list" key={g.riskGroupId}>
                  <div className="kv-row">
                    <span className="pane-heading">
                      {GROUP_NAMES[g.riskGroupId] ?? `Group #${g.riskGroupId}`}
                    </span>
                    <span className="space-meta num">Worst {g.worstNodeLabel}</span>
                  </div>
                  <div className="span-node-grid">
                    {g.scenarioPnlNodesMicro.map((pnlStr, idx) => {
                      const pnl = safeBigInt(pnlStr);
                      return (
                        <div className="span-node-cell" key={idx}>
                          <span className="space-meta">{nodeLabels[idx] ?? `N${idx}`}</span>
                          <Num
                            value={formatUsd(pnl, true, 0)}
                            tone={pnl < 0n ? "no" : pnl > 0n ? "yes" : "secondary"}
                            condensed
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))
            )}

            {xrayMode && margin && (
              <div className="xray-block">
                <div>marginPda={margin.marginPubkey}</div>
                <div>healthInitQ64={margin.span.healthInitQ64}</div>
                <div>healthMaintQ64={margin.span.healthMaintQ64}</div>
                <div>anomalyMask={margin.anomalyProfitMask ?? 0}</div>
              </div>
            )}
          </>
        )}

        {tab === "xray" && (
          <>
            <div className="space-well kv-list">
              <div className="kv-row">
                <div>
                  <div className="pane-heading">X-Ray Telemetry Mode</div>
                  <div className="space-meta">
                    Reveal raw wire opcodes, PDAs, Q64.64 values, and compute units across spaces
                    (shortcut <span className="kbd">~</span>).
                  </div>
                </div>
                <button
                  type="button"
                  className={`btn btn-sm ${xrayMode ? "btn-noon" : ""}`}
                  aria-pressed={xrayMode}
                  onClick={onToggleXray}
                >
                  {xrayMode ? "Enabled" : "Enable"}
                </button>
              </div>
            </div>

            <div className="xray-block">
              <div>programId={resolvedProgramId}</div>
              <div>marketId={market ? market.marketId : "syncing"}</div>
              <div>marketPda={market?.pubkey ?? "syncing"}</div>
              <div>slabPda={market?.slabPubkey ?? "syncing"}</div>
              <div>usdcVaultPda={market?.usdcVaultPubkey ?? "syncing"}</div>
              <div>marginPda={margin?.marginPubkey ?? "syncing"}</div>
              {market && (
                <>
                  <div>markQ64={market.markPriceQ64}</div>
                  <div>indexQ64={market.indexPriceQ64}</div>
                </>
              )}
            </div>

            {demoAccounts && (
              <div className="xray-block">
                <div>globalConfig={demoAccounts.globalConfigPubkey || EM_DASH}</div>
                <div>usdcMint={demoAccounts.usdcMint || EM_DASH}</div>
                <div>jitosolMint={demoAccounts.jitosolMint || EM_DASH}</div>
                <div>insuranceVault={demoAccounts.insuranceVault || EM_DASH}</div>
                <div>solVault={demoAccounts.solVault || EM_DASH}</div>
                <div>jitosolVault={demoAccounts.jitosolVault || EM_DASH}</div>
                <div>backstopMlpVault={demoAccounts.backstopMlpVault || EM_DASH}</div>
                <div>juniorTailVault={demoAccounts.juniorTailVault || EM_DASH}</div>
              </div>
            )}

            <div className="kv-list">
              <div className="kv-row">
                <span className="pane-heading">60 On-Chain Opcodes (Clearing + Structured)</span>
                <span className="chip mono">0x00{"\u2013"}0x90</span>
              </div>
              <div className="opcode-ref-grid">
                {MERIDIAN_OPCODE_REFERENCE.map((op) => (
                  <div key={op.hex} className="opcode-ref-row mono">
                    <span className="tone-noon">{op.hex}</span>
                    <span className="space-meta">{op.tier}</span>
                    <span>{op.name}</span>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}

        {tab === "market" && (
          <>
            <div className="space-well kv-list">
              <div className="kv-row">
                <span className="kv-k">Instrument</span>
                <span>{market?.symbol ?? "Syncing"}</span>
              </div>
              <div className="kv-row">
                <span className="kv-k">Premium (mark vs index)</span>
                <Num
                  value={premiumRaw === EM_DASH ? "Syncing" : premiumRaw}
                  tone={premiumRaw === EM_DASH ? "muted" : "secondary"}
                />
              </div>
              <div className="kv-row">
                <span className="kv-k">AMM dynamic fee</span>
                <Num
                  value={feeRaw === EM_DASH ? "Syncing" : feeRaw}
                  tone={feeRaw === EM_DASH ? "muted" : "secondary"}
                />
              </div>
              <div className="kv-row">
                <span className="kv-k">Effective depth</span>
                <Num
                  value={
                    market ? formatUsd(safeBigInt(market.dEffMicroUsdc), false, 0) : "Syncing"
                  }
                />
              </div>
              <div className="kv-row">
                <span className="kv-k">Open interest</span>
                <Num
                  value={
                    market
                      ? Number(safeBigInt(market.openInterestLots)).toLocaleString("en-US")
                      : "Syncing"
                  }
                  unit={market ? "LOTS" : undefined}
                />
              </div>
            </div>

            {micro?.isolated && (
              <div className="space-well kv-list">
                <div className="pane-heading">Pool Graduation Progress</div>
                <div className="kv-row">
                  <span className="kv-k">Hourly Checks</span>
                  <Num value={`${micro.gradCkptCount} / ${micro.gradMinCkpts || 73}`} />
                </div>
                <div className="kv-row">
                  <span className="kv-k">Next window</span>
                  <span className="num space-meta">{ckptWindowText}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-k">Trading Fees Earned</span>
                  <Num
                    value={`${formatUsd(safeBigInt(micro.cumRealFeesMicro))} / ${formatUsd(
                      safeBigInt(micro.gradMinRealFeesMicro, 2_500_000_000n)
                    )}`}
                  />
                </div>
                <div className="kv-row">
                  <span className="kv-k">Min Liquidity</span>
                  <Num
                    value={
                      micro.minDepthKusd === 65_535
                        ? "Syncing"
                        : `$${micro.minDepthKusd}k / $50k`
                    }
                  />
                </div>
                <div className="kv-row">
                  <span className="kv-k">Bad Debt</span>
                  <Num
                    value={formatUsd(safeBigInt(micro.uncoveredLossMicro))}
                    tone={safeBigInt(micro.uncoveredLossMicro) > 0n ? "no" : "yes"}
                  />
                </div>
              </div>
            )}

            {xrayMode && market && (
              <div className="xray-block">
                <div>
                  marketId={market.marketId} {"\u00B7"} kind={market.instrumentKind} {"\u00B7"}{" "}
                  grp={market.riskGroupId}
                </div>
                <div>market={market.pubkey}</div>
                <div>slab={market.slabPubkey}</div>
                <div>vault={market.usdcVaultPubkey}</div>
                <div>markQ64={market.markPriceQ64}</div>
                <div>indexQ64={market.indexPriceQ64}</div>
                {market.fundingRate && <div>d_gate={market.fundingRate.dGateMicroUsdc}</div>}
                {market.orPmAmm && (
                  <div>
                    sigma_rv={market.orPmAmm.sigmaBps}bps {"\u00B7"} orFlags=
                    {market.orPmAmm.orFlags}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {tab === "resolution" && (
          <>
            {dcr?.resolutionSpec ? (
              <div className="space-well kv-list">
                <div className="kv-row">
                  <span className="kv-k">Rules Hash</span>
                  <span
                    className={
                      shaStatus === "verified"
                        ? "tone-zenith"
                        : shaStatus === "mismatch"
                          ? "tone-nadir"
                          : "tone-secondary"
                    }
                  >
                    {shaStatus === "verified"
                      ? "SHA-256 verified"
                      : shaStatus === "mismatch"
                        ? "Hash mismatch"
                        : shaStatus === "unavailable"
                          ? "Crypto unavailable"
                          : "Verifying..."}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-k">Question</span>
                  <span>{dcr.resolutionSpec.question}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-k">Source selector</span>
                  <span className="mono space-meta">{dcr.resolutionSpec.selector}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-k">Quorum rule</span>
                  <span className="space-meta">{dcr.resolutionSpec.quorumRule}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-k">Price Manipulation Guard</span>
                  <span className={cbArmed ? "tone-nadir" : "tone-secondary"}>
                    {cbArmed ? "Anomaly freeze armed" : "Nominal"}
                  </span>
                </div>
              </div>
            ) : (
              <div className="space-well space-meta">
                Perpetual contracts settle continuously from Pyth Lazer spot ticks without a binary
                resolution rulebook.
              </div>
            )}

            <div className="kv-list">
              <div className="pane-heading">Oracle Signers (5 Nodes)</div>
              <div className="tee-slot-grid">
                {Array.from({ length: 5 }).map((_, idx) => {
                  const signed = ((dcr?.teeAttestationMask ?? 0) & (1 << idx)) !== 0;
                  const pk = dcr?.teeEnclaveSigners[idx];
                  return (
                    <div key={idx} className="span-node-cell">
                      <span className={signed ? "tone-zenith" : "space-meta"}>E{idx + 1}</span>
                      <span className="mono space-meta">
                        {signed ? "Signed" : pk ? `${pk.slice(0, 4)}..` : "Idle"}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {xrayMode && dcr && (
              <div className="xray-block">
                <div>onChainSha256=0x{dcr.onChainSpecHashHex}</div>
                <div>clientSha256=0x{clientSha256 || "syncing"}</div>
                <div>
                  dcrState={dcr.dcrState} {"\u00B7"} mask=0x{dcr.teeAttestationMask.toString(16)}
                </div>
              </div>
            )}
          </>
        )}

        {tab === "receipts" && (
          <div className="kv-list">
            {receipts.length === 0 ? (
              <div className="space-well space-meta">
                No user transactions submitted in this session yet.
              </div>
            ) : (
              receipts.map((r) => (
                <div className="space-well kv-list" key={r.id}>
                  <div className="kv-row">
                    <span className={r.ok ? "tone-zenith" : "tone-nadir"}>
                      {r.ok ? "Confirmed" : "Rejected"} {"\u00B7"} {r.label}
                    </span>
                    <span className="mono space-meta">
                      {`Slot ${r.slot.toLocaleString("en-US")}`}
                    </span>
                  </div>
                  {r.signature && (
                    <div className="kv-row">
                      <span className="mono space-meta">
                        {`${r.signature.slice(0, 8)}\u2026${r.signature.slice(-6)}`}
                      </span>
                      <a
                        href={r.solscanUrl ?? solscanTxUrl(r.signature)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="doc-footer-link"
                      >
                        <span>Solscan</span>
                        <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
                      </a>
                    </div>
                  )}
                  {r.errorMsg && <div className="tone-nadir space-meta">{r.errorMsg}</div>}
                  {xrayMode && (
                    <div className="xray-block">
                      <div>
                        op={r.opcodeHex} {"\u00B7"} T{r.aceTier ?? 4} {"\u00B7"} {r.byteLen}B{" "}
                        {"\u00B7"} CU={r.computeUnits ?? "n/a"} {"\u00B7"} drift={r.driftMicro}
                      </div>
                      {r.signature && <div>sig={r.signature}</div>}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {/* Proofs Quick Jump Footer */}
      <div className="inspector-drawer-footer">
        <span className="space-meta">Verify live Solana Devnet on-chain proofs</span>
        <button type="button" className="btn btn-sm btn-o1-tint" onClick={handleJumpToProofs}>
          <ShieldCheck size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>Open Proofs</span>
          <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </>
  );

  if (!isBrowser) {
    return (
      <div role="dialog" aria-label="Protocol Inspector" className="inspector-drawer-content">
        {innerContent}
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
        <Dialog.Content className="inspector-drawer-content" aria-describedby={undefined}>
          {innerContent}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
