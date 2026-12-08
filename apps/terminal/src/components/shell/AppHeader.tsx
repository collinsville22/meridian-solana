import React, { useMemo, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  Briefcase,
  Check,
  ChevronDown,
  Command as CommandIcon,
  Compass,
  Copy,
  ExternalLink,
  Layers,
  LogOut,
  Moon,
  ScanLine,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  TrendingUp,
  Wallet,
} from "lucide-react";
import { Link, Router, useLocation, useRouter } from "wouter";
import { solscanAccountUrl } from "../../config/networks";
import type { ExtendedHealthDto } from "../../engine/apiTypes";
import type { ExternalWalletChoice, WalletSessionSnapshot } from "../../engine/gatewayApi";
import { useDepthRail } from "../../hooks/useDepthRail";
import type { InspectorTab } from "../../hooks/useMeridianWorkspace";
import type { SignalMode, ThemeOverride, ThemeTime } from "../../hooks/useThemeWorld";
import { MeridianLogo } from "../brand/MeridianLogo";
import { SegmentedControl, type SegmentedOption } from "../shared/SegmentedControl";

export interface AppHeaderProps {
  /** Active Solana Devnet wallet session snapshot. */
  session: WalletSessionSnapshot;
  externalWallets: readonly ExternalWalletChoice[];
  faucetBusy: boolean;
  /** Live gateway health & websocket connectivity for the compact Live Slot dot. */
  health: ExtendedHealthDto | null;
  wsConnected: boolean;
  /** Theme & signal controls from `useThemeWorld()`. */
  effectiveTime: ThemeTime;
  themeOverride: ThemeOverride;
  signalMode: SignalMode;
  onToggleTime: () => void;
  onChangeThemeOverride: (next: ThemeOverride) => void;
  onChangeSignalMode: (next: SignalMode) => void;
  /** X-Ray telemetry toggle & modal triggers. */
  xrayMode: boolean;
  onToggleXray: () => void;
  onOpenDeposit: () => void;
  onOpenPalette: () => void;
  onOpenInspector: (tab?: InspectorTab) => void;
  /** Solana Devnet wallet & faucet actions. */
  onDetectExternalWallets: () => Promise<ExternalWalletChoice[]>;
  onConnectExternalWallet: (brandId?: "phantom" | "backpack" | "solflare") => Promise<void>;
  onDisconnectWallet?: () => Promise<void>;
  onFaucetTopUp?: () => Promise<void>;
  /** Default slug used by the Perps nav link (defaults to `"sol-perp"`). */
  defaultPerpSlug?: string;
}

type NavId = "predict" | "perps" | "structured" | "launch" | "earn" | "portfolio" | "proofs";
type PopoverSection = "wallet" | "display";

interface NavDef {
  id: NavId;
  label: string;
  href: string;
  match: (pathname: string) => boolean;
}

const MOBILE_NAV_IDS: readonly NavId[] = ["predict", "perps", "structured", "earn", "portfolio"];

function MobileNavIcon({ id }: { id: NavId }) {
  const props = { size: 20, strokeWidth: 1.75, "aria-hidden": true as const };
  switch (id) {
    case "predict":
      return <Compass {...props} />;
    case "perps":
      return <TrendingUp {...props} />;
    case "structured":
      return <SlidersHorizontal {...props} />;
    case "launch":
      return <Sparkles {...props} />;
    case "earn":
      return <Layers {...props} />;
    case "portfolio":
      return <Briefcase {...props} />;
    case "proofs":
      return <ShieldCheck {...props} />;
  }
}

function truncatePubkey(pk: string): string {
  if (!pk) return "";
  if (pk.length <= 12) return pk;
  return `${pk.slice(0, 4)}\u2026${pk.slice(-4)}`;
}

const POPOVER_TABS: readonly SegmentedOption<PopoverSection>[] = [
  { value: "wallet", label: "Wallet" },
  { value: "display", label: "Display" },
];

/**
 * MERIDIAN V7 Global Sticky Header (56px height <= 64px chrome budget)
 * with spring SegmentedControl nav, Command Pill, Live Slot dot, Deposit CTA,
 * and cleanly separated Wallet / Display popover + 56px Mobile Bottom Tab Bar.
 */
export const AppHeader: React.FC<AppHeaderProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath="/predict">
        <AppHeaderInner {...props} />
      </Router>
    );
  }
  return <AppHeaderInner {...props} />;
};

const AppHeaderInner: React.FC<AppHeaderProps> = ({
  session,
  externalWallets,
  faucetBusy,
  health,
  wsConnected,
  effectiveTime,
  themeOverride,
  signalMode,
  onToggleTime,
  onChangeThemeOverride,
  onChangeSignalMode,
  xrayMode,
  onToggleXray,
  onOpenDeposit,
  onOpenPalette,
  onOpenInspector,
  onDetectExternalWallets,
  onConnectExternalWallet,
  onDisconnectWallet,
  onFaucetTopUp,
  defaultPerpSlug = "sol-perp",
}) => {
  const [location, setLocation] = useLocation();
  const depthRail = useDepthRail();
  const isObsidian = effectiveTime === "midnight";
  const depthBadge = depthRail.hasProvider
    ? depthRail.depth === "simple"
      ? "Simple"
      : depthRail.depth === "desk"
        ? "Desk"
        : "X-Ray"
    : xrayMode
      ? "X-Ray"
      : "Simple";
  const [accountOpen, setAccountOpen] = useState(false);
  const [popoverTab, setPopoverTab] = useState<PopoverSection>("wallet");
  const [copiedAddr, setCopiedAddr] = useState(false);

  const navItems = useMemo<readonly NavDef[]>(
    () => [
      {
        id: "predict",
        label: "Predict",
        href: "/predict",
        match: (p) => p === "/predict" || p.startsWith("/predict/"),
      },
      {
        id: "perps",
        label: "Perps",
        href: `/perps/${defaultPerpSlug}`,
        match: (p) => p === "/perps" || p.startsWith("/perps/"),
      },
      {
        id: "structured",
        label: "Structured",
        href: "/structured",
        match: (p) => p === "/structured" || p.startsWith("/structured/"),
      },
      {
        id: "launch",
        label: "Launch",
        href: "/launch",
        match: (p) => p === "/launch" || p.startsWith("/launch/"),
      },
      {
        id: "earn",
        label: "Earn",
        href: "/earn",
        match: (p) => p === "/earn" || p.startsWith("/earn/"),
      },
      {
        id: "portfolio",
        label: "Portfolio",
        href: "/portfolio",
        match: (p) => p === "/portfolio" || p.startsWith("/portfolio/"),
      },
      {
        id: "proofs",
        label: "Proofs",
        href: "/proofs",
        match: (p) => p === "/proofs" || p.startsWith("/proofs/"),
      },
    ],
    [defaultPerpSlug]
  );

  const mobileNavItems = useMemo(
    () => navItems.filter((item) => MOBILE_NAV_IDS.includes(item.id)),
    [navItems]
  );

  const activeNavId: NavId | null = navItems.find((item) => item.match(location))?.id ?? null;
  const navOptions = useMemo<readonly SegmentedOption<NavId>[]>(
    () => navItems.map((item) => ({ value: item.id, label: item.label, href: item.href })),
    [navItems]
  );

  const showDeskOrXray = depthRail.hasProvider
    ? depthRail.depth === "desk" || depthRail.depth === "xray"
    : xrayMode;
  const isDriftAlert =
    health !== null && (!health.vaultConservationOk || health.conservationDriftMicro !== "0");
  const isOfflineSim = health?.rpcMode === "offline-sim";
  const slotLabel = showDeskOrXray
    ? health
      ? `Slot ${health.slot.toLocaleString("en-US")}`
      : "Syncing"
    : isOfflineSim
      ? "Simulated"
      : health
        ? "Live Ledger"
        : "Syncing";
  const compactStatus = !wsConnected
    ? isOfflineSim
      ? "Simulated"
      : "Offline"
    : isDriftAlert
      ? "Vault Alert"
      : health === null
        ? "Syncing"
        : "Live";
  const statusLabel = showDeskOrXray
    ? `${compactStatus} \u00B7 ${slotLabel}`
    : compactStatus;
  const statusTooltip = showDeskOrXray
    ? `Solana Devnet \u00B7 ${slotLabel} \u00B7 Open Protocol Inspector`
    : `${isOfflineSim ? "Simulated" : "Solana Devnet"} \u00B7 ${slotLabel} \u00B7 Open Protocol Inspector`;

  const isConnected = Boolean(session.pubkeyStr);
  const shortAddr = truncatePubkey(session.pubkeyStr);
  const triggerLabel = isConnected
    ? session.brandName
      ? `${session.brandName} ${shortAddr}`
      : shortAddr
    : "Connect Wallet";

  const handleAccountOpenChange = (next: boolean) => {
    setAccountOpen(next);
    if (next) {
      setCopiedAddr(false);
      void onDetectExternalWallets();
    }
  };

  const handleCopyAddress = () => {
    if (!session.pubkeyStr || typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(session.pubkeyStr).then(() => {
      setCopiedAddr(true);
      window.setTimeout(() => setCopiedAddr(false), 1_600);
    });
  };

  return (
    <>
      <header className="app-header">
        <div className="app-header-left">
          <Link
            href="/"
            className="app-header-brand"
            aria-label="Meridian Home"
            aria-current={location === "/" ? "page" : undefined}
          >
            <MeridianLogo size={24} showWordmark />
          </Link>
        </div>

        <SegmentedControl
          variant="nav"
          size="md"
          ariaLabel="Primary navigation"
          className="app-header-nav header-nav-seg"
          options={navOptions}
          value={activeNavId}
          onChange={(nextId) => {
            const target = navItems.find((i) => i.id === nextId);
            if (target) setLocation(target.href);
          }}
        />

        <div className="app-header-right">
          <button
            type="button"
            className="header-cmd-pill header-desktop-only"
            onClick={onOpenPalette}
            title="Search or Create (Cmd+K)"
          >
            <Search size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="header-cmd-text">
              Search<span className="header-cmd-extra">{" or Create\u2026"}</span>
            </span>
            <span className="kbd" aria-hidden="true">{"\u2318"}K</span>
          </button>

          <button
            type="button"
            className={`live-status-pill header-live-pill header-desktop-only ${isDriftAlert || !wsConnected ? "is-alert" : ""}`}
            onClick={() => onOpenInspector("activity")}
            title={statusTooltip}
          >
            <span
              className={`dot ${isDriftAlert || !wsConnected ? "dot-nadir" : "dot-zenith"}`}
              aria-hidden="true"
            />
            <span className="num">{statusLabel}</span>
          </button>

          <button
            type="button"
            className="btn btn-sm header-desktop-only header-account-btn header-theme-btn"
            aria-label={
              isObsidian
                ? "Obsidian — switch to Gallery Stone"
                : "Stone — switch to Tactile Obsidian"
            }
            title={isObsidian ? "Switch to Gallery Stone (Light)" : "Switch to Tactile Obsidian (Dark)"}
            onClick={onToggleTime}
          >
            {isObsidian ? (
              <Sun size={14} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Moon size={14} strokeWidth={1.75} aria-hidden="true" />
            )}
            <span className="header-theme-label">{isObsidian ? "Obsidian" : "Stone"}</span>
          </button>

          <button
            type="button"
            className={`btn btn-sm header-desktop-only header-depth-btn ${xrayMode ? "btn-zenith-tint" : "header-account-btn"}`}
            aria-pressed={xrayMode}
            aria-label={
              depthRail.hasProvider
                ? `${depthBadge} — cycle disclosure depth (Ctrl+/)`
                : `${depthBadge} — toggle Developer X-Ray Mode`
            }
            title="Cycle Disclosure Depth: Simple -> Desk -> X-Ray (Ctrl+/)"
            onClick={() => {
              if (depthRail.hasProvider) {
                depthRail.cycleDepth();
              } else {
                onToggleXray();
              }
            }}
          >
            <ScanLine size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{depthBadge}</span>
          </button>

          <button type="button" className="btn btn-sm btn-noon header-deposit-btn" onClick={onOpenDeposit}>
            Deposit
          </button>

          <Popover.Root open={accountOpen} onOpenChange={handleAccountOpenChange}>
            <Popover.Trigger asChild>
              <button
                type="button"
                className="btn btn-sm header-account-btn"
                aria-label={`${triggerLabel} — Solana Devnet wallet and display preferences`}
                title="Solana Devnet wallet and display preferences"
              >
                {!isConnected && <Wallet size={14} strokeWidth={1.75} aria-hidden="true" />}
                <span className="header-account-label">{triggerLabel}</span>
                <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                className="radix-popover-content"
                align="end"
                sideOffset={8}
              >
                <div className="popover-tabs">
                  <SegmentedControl
                    variant="pills"
                    size="sm"
                    ariaLabel="Account popover sections"
                    options={POPOVER_TABS}
                    value={popoverTab}
                    onChange={setPopoverTab}
                  />
                </div>

                {popoverTab === "wallet" ? (
                  <>
                    <div className="popover-section-label">
                      {isConnected ? `Wallet \u00B7 ${shortAddr}` : "Connect Solana Devnet Wallet"}
                    </div>

                    {isConnected ? (
                      <>
                        <button
                          type="button"
                          className="popover-item"
                          onClick={handleCopyAddress}
                        >
                          <span className="popover-item-label">
                            {copiedAddr ? (
                              <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                            ) : (
                              <Copy size={14} strokeWidth={1.75} aria-hidden="true" />
                            )}
                            <span>{copiedAddr ? "Copied Address" : "Copy Address"}</span>
                          </span>
                          <span className="popover-item-meta mono">{shortAddr}</span>
                        </button>

                        <a
                          href={solscanAccountUrl(session.pubkeyStr)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="popover-item"
                          onClick={() => setAccountOpen(false)}
                        >
                          <span className="popover-item-label">
                            <ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" />
                            <span>View on Solscan</span>
                          </span>
                          <span className="popover-item-meta">Devnet {"\u2197"}</span>
                        </a>

                        {onFaucetTopUp && (
                          <button
                            type="button"
                            className="popover-item"
                            disabled={faucetBusy}
                            onClick={() => {
                              setAccountOpen(false);
                              void onFaucetTopUp();
                            }}
                          >
                            <span className="popover-item-label">
                              <Sparkles size={14} strokeWidth={1.75} aria-hidden="true" />
                              <span>{faucetBusy ? "Minting Test USDC..." : "Get Test USDC"}</span>
                            </span>
                            <span className="popover-item-meta">Devnet Faucet</span>
                          </button>
                        )}

                        {onDisconnectWallet && (
                          <button
                            type="button"
                            className="popover-item"
                            onClick={() => {
                              setAccountOpen(false);
                              void onDisconnectWallet();
                            }}
                          >
                            <span className="popover-item-label">
                              <LogOut size={14} strokeWidth={1.75} aria-hidden="true" />
                              <span>Disconnect</span>
                            </span>
                            <span className="popover-item-meta">{session.brandName ?? "Wallet"}</span>
                          </button>
                        )}
                      </>
                    ) : externalWallets.length > 0 ? (
                      externalWallets.map((w) => (
                        <button
                          key={w.id}
                          type="button"
                          className="popover-item"
                          onClick={() => {
                            setAccountOpen(false);
                            void onConnectExternalWallet(w.id);
                          }}
                        >
                          <span className="popover-item-label">
                            <Wallet size={14} strokeWidth={1.75} aria-hidden="true" />
                            <span>Connect {w.name}</span>
                          </span>
                          <span className="popover-item-meta">Devnet</span>
                        </button>
                      ))
                    ) : (
                      <button
                        type="button"
                        className="popover-item"
                        onClick={() => {
                          setAccountOpen(false);
                          void onConnectExternalWallet();
                        }}
                      >
                        <span className="popover-item-label">
                          <Wallet size={14} strokeWidth={1.75} aria-hidden="true" />
                          <span>Connect Solana Wallet</span>
                        </span>
                        <span className="popover-item-meta">Phantom / Backpack / Solflare</span>
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <div className="popover-section-label">Theme</div>
                    <div className="popover-seg-row" role="group" aria-label="Theme preference">
                      {(["auto", "noon", "midnight"] as const).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          className={`popover-seg-btn ${themeOverride === mode ? "is-active" : ""}`}
                          aria-pressed={themeOverride === mode}
                          onClick={() => onChangeThemeOverride(mode)}
                        >
                          {mode === "auto" ? "Auto" : mode === "noon" ? "Light" : "Dark"}
                        </button>
                      ))}
                    </div>

                    <div className="popover-section-label">Chart Colors</div>
                    <div className="popover-seg-row" role="group" aria-label="Chart color palette">
                      {(["observatory", "classic", "cvd"] as const).map((sig) => (
                        <button
                          key={sig}
                          type="button"
                          className={`popover-seg-btn ${signalMode === sig ? "is-active" : ""}`}
                          aria-pressed={signalMode === sig}
                          onClick={() => onChangeSignalMode(sig)}
                        >
                          {sig === "observatory" ? "Default" : sig === "classic" ? "Classic" : "Colorblind"}
                        </button>
                      ))}
                    </div>

                    <div className="popover-divider" />

                    <button
                      type="button"
                      className="popover-item"
                      onClick={() => {
                        onToggleXray();
                        setAccountOpen(false);
                      }}
                    >
                      <span>Developer X-Ray</span>
                      <span className="popover-item-meta">
                        {xrayMode ? "On" : "Off"} <span className="kbd">Ctrl+/</span> <span className="kbd">~</span>
                      </span>
                    </button>

                    <button
                      type="button"
                      className="popover-item"
                      onClick={() => {
                        setAccountOpen(false);
                        onOpenPalette();
                      }}
                    >
                      <span className="popover-item-label">
                        <CommandIcon size={14} strokeWidth={1.75} aria-hidden="true" />
                        <span>Command Palette</span>
                      </span>
                      <span className="kbd">{"\u2318"}K</span>
                    </button>
                  </>
                )}
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        </div>
      </header>

      <nav className="mobile-tab-bar" aria-label="Mobile navigation">
        {mobileNavItems.map((item) => {
          const active = item.match(location);
          return (
            <Link
              key={`mob-${item.id}`}
              href={item.href}
              className={`mobile-tab-link ${active ? "is-active" : ""}`}
              aria-current={active ? "page" : undefined}
            >
              <MobileNavIcon id={item.id} />
              <span>{item.label}</span>
            </Link>
          );
        })}
      </nav>
    </>
  );
};
