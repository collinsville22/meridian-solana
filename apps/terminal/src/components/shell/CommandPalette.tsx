import React, { useMemo } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Command } from "cmdk";
import {
  Activity,
  ArrowRight,
  ExternalLink,
  Eye,
  Layers,
  Palette,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  SunMoon,
  TrendingUp,
  Wallet,
} from "lucide-react";
import { Router, useLocation, useRouter } from "wouter";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import { resolveNetworkConfig, solscanAccountUrl } from "../../config/networks";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import { MERIDIAN_HEDGE_EVENT } from "../../hooks/useGlobalShortcuts";
import type { SignalMode, ThemeOverride } from "../../hooks/useThemeWorld";
import {
  formatBpsPct,
  formatPredictQuote,
  formatPrice,
  q64MicroToUsd,
  safeBigInt,
} from "../../utils/numFormat";
import { isPerpsMarket, isPredictMarket, marketToRoute } from "../../utils/routes";
import { EventEmblem } from "../brand/EventEmblem";
import { LuneGlyph } from "../brand/LuneGlyph";

const MARKET_STATUS_RESOLVED = 3;

export type CommandPaletteSpaceId =
  | "predict"
  | "perps"
  | "trade"
  | "markets"
  | "portfolio"
  | "earn"
  | "proofs";

export type CommandPaletteSpaceHandler = (space: CommandPaletteSpaceId) => void;

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  markets: readonly ExtendedMarketDto[];
  activeMarketId: number;
  programId?: string;
  solscanProgramUrl?: string | null;
  xrayMode: boolean;
  /** Optional V3 theme & signal controls. */
  themeOverride?: ThemeOverride;
  signalMode?: SignalMode;
  onChangeThemeOverride?: (next: ThemeOverride) => void;
  onChangeSignalMode?: (next: SignalMode) => void;
  /** Legacy / workspace bridge props (optional for V3 route-driven callers). */
  cvdMode?: boolean;
  predictSpaceId?: CommandPaletteSpaceId;
  earnSpaceId?: CommandPaletteSpaceId;
  onSelectMarket?: (marketId: number) => void;
  onSelectSpace?: CommandPaletteSpaceHandler;
  onOpenDeposit: () => void;
  onOpenCreateMarket?: (world?: "predict" | "perps" | "all") => void;
  onOpenInspector: () => void;
  onOpenActivity?: () => void;
  onToggleXray: () => void;
  onToggleCvd?: () => void;
  onFaucetTopUp?: () => Promise<void>;
}

function formatPredictMarketBadge(m: ExtendedMarketDto): { prob: number; label: string } {
  const markQ64 = safeBigInt(m.markPriceQ64, 0n);
  if (markQ64 <= 0n && m.marketStatus !== MARKET_STATUS_RESOLVED) {
    return { prob: Number.NaN, label: "Syncing" };
  }
  const prob = q64ToDisplayNumber(markQ64, 10_000n);
  const bps = Math.round(prob * 10_000);
  const quote = formatPredictQuote(bps);
  return { prob, label: quote.cardChancePct };
}

function formatPerpsMarketPrice(m: ExtendedMarketDto): string {
  if (m.fundingRate) {
    if (!m.fundingRate.initialized && m.fundingRate.impliedAprBps === 0) {
      return "Syncing";
    }
    return formatBpsPct(m.fundingRate.impliedAprBps, true, 1);
  }
  const markQ64 = safeBigInt(m.markPriceQ64, 0n);
  const markUsd = q64MicroToUsd(markQ64);
  if (!Number.isFinite(markUsd) || markUsd <= 0) {
    return "Syncing";
  }
  return formatPrice(
    BigInt(Math.round(markUsd * 1_000_000)),
    m.tickSizeMicroUsdc ?? 10_000,
    false
  );
}

/**
 * MERIDIAN V7 Route-Aware Command Palette built on `cmdk` inside `@radix-ui/react-dialog`
 * with contextual top actions, always-reachable `+ Create Market`, and `wouter` navigation.
 */
export const CommandPalette: React.FC<CommandPaletteProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath="/predict">
        <CommandPaletteInner {...props} />
      </Router>
    );
  }
  return <CommandPaletteInner {...props} />;
};

const CommandPaletteInner: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  markets,
  activeMarketId,
  programId,
  solscanProgramUrl,
  xrayMode,
  themeOverride = "auto",
  signalMode,
  onChangeThemeOverride,
  onChangeSignalMode,
  cvdMode = false,
  predictSpaceId,
  earnSpaceId,
  onSelectMarket,
  onSelectSpace,
  onOpenDeposit,
  onOpenCreateMarket,
  onOpenInspector,
  onOpenActivity,
  onToggleXray,
  onToggleCvd,
  onFaucetTopUp,
}) => {
  const [location, setLocation] = useLocation();
  const net = useMemo(() => resolveNetworkConfig("devnet"), []);
  const resolvedProgramId = programId || net.programId;
  const resolvedSolscanUrl =
    solscanProgramUrl ?? net.solscanProgramUrl ?? solscanAccountUrl(resolvedProgramId);

  const { predictMarkets, perpsMarkets } = useMemo(() => {
    const predict: ExtendedMarketDto[] = [];
    const perps: ExtendedMarketDto[] = [];
    for (const m of markets) {
      if (isPredictMarket(m)) {
        predict.push(m);
      } else if (isPerpsMarket(m)) {
        perps.push(m);
      }
    }
    return { predictMarkets: predict, perpsMarkets: perps };
  }, [markets]);

  const isPerpsRoute =
    location === "/perps" ||
    location.startsWith("/perps/") ||
    location === "/trade" ||
    location.startsWith("/trade/");
  const isPredictRoute =
    location === "/predict" || location.startsWith("/predict/");
  const createWorld: "predict" | "perps" | "all" = isPerpsRoute
    ? "perps"
    : isPredictRoute
      ? "predict"
      : "all";
  const defaultPerpHref = perpsMarkets[0] ? marketToRoute(perpsMarkets[0]) : "/perps/sol-perp";
  const effectiveSignal: SignalMode = signalMode ?? (cvdMode ? "cvd" : "observatory");

  const navigateMarket = (m: ExtendedMarketDto) => {
    const route = marketToRoute(m);
    setLocation(route);
    onSelectMarket?.(m.marketId);
    onClose();
  };

  const navigateSpace = (href: string, legacySpace?: CommandPaletteSpaceId) => {
    setLocation(href);
    if (legacySpace && onSelectSpace) {
      (onSelectSpace as (space: CommandPaletteSpaceId) => void)(legacySpace);
    }
    onClose();
  };

  const triggerHedge = () => {
    onClose();
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(MERIDIAN_HEDGE_EVENT));
    }
  };

  const placeholder =
    markets.length > 0
      ? `Search all ${markets.length} markets, events, or actions...`
      : "Search markets, events, or actions...";

  const contextHeading = isPerpsRoute
    ? "Quick Actions \u00B7 Perps"
    : isPredictRoute
      ? "Quick Actions \u00B7 Predict"
      : "Quick Actions";

  const body = (
    <Command className="cmdk-root" label="Meridian Command Palette">
      <div className="cmdk-input-wrap">
        <Search size={16} strokeWidth={1.75} aria-hidden="true" />
        <Command.Input
          className="cmdk-input"
          placeholder={placeholder}
          aria-label="Search markets or actions"
          autoFocus
        />
        <span className="kbd">ESC</span>
      </div>

      <Command.List className="cmdk-list">
        <Command.Empty className="cmdk-empty">No matching markets or actions.</Command.Empty>

        {/* Route-Aware Contextual Top Group */}
        <Command.Group heading={contextHeading} className="cmdk-group">
          {isPerpsRoute ? (
            <>
              <Command.Item
                value="arm 2-leg hedge atomic pair cross margin perps"
                className="cmdk-item"
                onSelect={triggerHedge}
              >
                <span className="cmdk-item-main">
                  <Layers size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span className="cmdk-item-text">
                    <span className="cmdk-item-title">Arm 2-Leg Hedge</span>
                    <span className="cmdk-item-meta">
                      Pair active perpetual with a linked event in 1 transaction
                    </span>
                  </span>
                </span>
                <span className="kbd">H</span>
              </Command.Item>

              <Command.Item
                value="inspect risk margin span liquidation stress"
                className="cmdk-item"
                onSelect={() => {
                  onClose();
                  onOpenInspector();
                }}
              >
                <span className="cmdk-item-main">
                  <Activity size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span className="cmdk-item-text">
                    <span className="cmdk-item-title">Inspect Risk</span>
                    <span className="cmdk-item-meta">
                      Live margin health, stress nodes, and Devnet receipts
                    </span>
                  </span>
                </span>
                <span className="kbd">I</span>
              </Command.Item>

              {onOpenCreateMarket && (
                <Command.Item
                  value="create formula perp funding swap new market"
                  className="cmdk-item"
                  onSelect={() => {
                    onClose();
                    onOpenCreateMarket("perps");
                  }}
                >
                  <span className="cmdk-item-main">
                    <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
                    <span className="cmdk-item-text">
                      <span className="cmdk-item-title">+ Create Formula Perp or Market</span>
                      <span className="cmdk-item-meta">
                        Launch a ratio/spread perp, funding swap, or prediction market
                      </span>
                    </span>
                  </span>
                  <span className="kbd">C</span>
                </Command.Item>
              )}
            </>
          ) : isPredictRoute ? (
            <>
              {onOpenCreateMarket && (
                <Command.Item
                  value="create market launch studio prediction range crypto bet"
                  className="cmdk-item"
                  onSelect={() => {
                    onClose();
                    onOpenCreateMarket("predict");
                  }}
                >
                  <span className="cmdk-item-main">
                    <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
                    <span className="cmdk-item-text">
                      <span className="cmdk-item-title">+ Create Market</span>
                      <span className="cmdk-item-meta">
                        Launch a price bet, multi-range cluster, or community event
                      </span>
                    </span>
                  </span>
                  <span className="kbd">C</span>
                </Command.Item>
              )}

              <Command.Item
                value="jump to perps sol-perp btc-perp perpetuals"
                className="cmdk-item"
                onSelect={() => navigateSpace(defaultPerpHref, "perps")}
              >
                <span className="cmdk-item-main">
                  <TrendingUp size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span className="cmdk-item-text">
                    <span className="cmdk-item-title">Jump to Perps</span>
                    <span className="cmdk-item-meta">
                      Open institutional perpetuals, formula perps &amp; funding swaps
                    </span>
                  </span>
                </span>
                <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
              </Command.Item>
            </>
          ) : (
            <>
              {onOpenCreateMarket && (
                <Command.Item
                  value="create market launch studio new"
                  className="cmdk-item"
                  onSelect={() => {
                    onClose();
                    onOpenCreateMarket("all");
                  }}
                >
                  <span className="cmdk-item-main">
                    <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
                    <span className="cmdk-item-text">
                      <span className="cmdk-item-title">+ Create Market</span>
                      <span className="cmdk-item-meta">
                        Launch a prediction bet, range, perp, formula, or funding swap
                      </span>
                    </span>
                  </span>
                  <span className="kbd">C</span>
                </Command.Item>
              )}

              <Command.Item
                value="jump to perps perpetuals terminal"
                className="cmdk-item"
                onSelect={() => navigateSpace(defaultPerpHref, "perps")}
              >
                <span className="cmdk-item-main">
                  <TrendingUp size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span className="cmdk-item-text">
                    <span className="cmdk-item-title">Jump to Perps</span>
                    <span className="cmdk-item-meta">Trade perpetuals with shared cross-margin</span>
                  </span>
                </span>
                <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
              </Command.Item>
            </>
          )}
        </Command.Group>

        {predictMarkets.length > 0 && (
          <Command.Group heading="Prediction Events" className="cmdk-group">
            {predictMarkets.map((m) => {
              const badge = formatPredictMarketBadge(m);
              const isActive = m.marketId === activeMarketId;
              return (
                <Command.Item
                  key={`pred-${m.marketId}`}
                  value={`${m.symbol} ${m.title} #${m.marketId} predict binary event cluster`}
                  className="cmdk-item"
                  onSelect={() => navigateMarket(m)}
                >
                  <span className="cmdk-item-main">
                    <EventEmblem market={m} size={28} />
                    <span className="cmdk-item-text">
                      <span className="cmdk-item-title">{m.title || m.symbol}</span>
                      <span className="cmdk-item-meta">
                        {m.symbol}
                        {isActive ? " \u00B7 Active" : ""}
                      </span>
                    </span>
                  </span>
                  <span className="cmdk-item-right">
                    {Number.isFinite(badge.prob) && <LuneGlyph p={badge.prob} size={20} />}
                    <span className={`num ${badge.label === "Syncing" ? "tone-muted" : ""}`}>
                      {badge.label}
                    </span>
                  </span>
                </Command.Item>
              );
            })}
          </Command.Group>
        )}

        {perpsMarkets.length > 0 && (
          <Command.Group heading="Perpetuals & Swaps" className="cmdk-group">
            {perpsMarkets.map((m) => {
              const priceStr = formatPerpsMarketPrice(m);
              const isActive = m.marketId === activeMarketId;
              const tag = m.fundingRate
                ? "Funding Swap"
                : m.equation
                  ? "Formula Perp"
                  : m.microSlab?.isolated
                    ? "Community Perp"
                    : "Perp";
              return (
                <Command.Item
                  key={`perp-${m.marketId}`}
                  value={`${m.symbol} ${m.title} #${m.marketId} ${tag} perps swap`}
                  className="cmdk-item"
                  onSelect={() => navigateMarket(m)}
                >
                  <span className="cmdk-item-main">
                    <EventEmblem market={m} size={28} />
                    <span className="cmdk-item-text">
                      <span className="cmdk-item-title">{m.symbol}</span>
                      <span className="cmdk-item-meta">
                        {m.title}
                        {isActive ? " \u00B7 Active" : ""}
                      </span>
                    </span>
                  </span>
                  <span className="cmdk-item-right">
                    <span className="chip">{tag}</span>
                    <span className={`num ${priceStr === "Syncing" ? "tone-muted" : ""}`}>
                      {priceStr}
                    </span>
                  </span>
                </Command.Item>
              );
            })}
          </Command.Group>
        )}

        <Command.Group heading="Actions & Solana Devnet" className="cmdk-group">
          {onOpenCreateMarket && (
            <Command.Item
              value="create new market launch studio prediction perp formula funding swap community event"
              className="cmdk-item"
              onSelect={() => {
                onClose();
                onOpenCreateMarket(createWorld);
              }}
            >
              <span className="cmdk-item-main">
                <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
                <span className="cmdk-item-text">
                  <span className="cmdk-item-title">+ Create Market</span>
                  <span className="cmdk-item-meta">
                    Launch a prediction bet, range, perp, formula, or funding swap on Devnet
                  </span>
                </span>
              </span>
              <span className="kbd">C</span>
            </Command.Item>
          )}

          <Command.Item
            value="deposit withdraw collateral usdc sol jitosol margin"
            className="cmdk-item"
            onSelect={() => {
              onClose();
              onOpenDeposit();
            }}
          >
            <span className="cmdk-item-main">
              <Wallet size={16} strokeWidth={1.75} aria-hidden="true" />
              <span className="cmdk-item-text">
                <span className="cmdk-item-title">Deposit or withdraw collateral</span>
                <span className="cmdk-item-meta">Manage USDC, SOL, and JitoSOL margin on Devnet</span>
              </span>
            </span>
            <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
          </Command.Item>

          {onFaucetTopUp && (
            <Command.Item
              value="mint devnet test usdc jitosol faucet tokens"
              className="cmdk-item"
              onSelect={() => {
                onClose();
                void onFaucetTopUp();
              }}
            >
              <span className="cmdk-item-main">
                <Sparkles size={16} strokeWidth={1.75} aria-hidden="true" />
                <span className="cmdk-item-text">
                  <span className="cmdk-item-title">Mint Devnet Test USDC</span>
                  <span className="cmdk-item-meta">
                    Mint 10,000 Test USDC + 2 Test JitoSOL to your connected wallet ATA
                  </span>
                </span>
              </span>
            </Command.Item>
          )}

          <Command.Item
            value="view program on solscan devnet explorer account"
            className="cmdk-item"
            onSelect={() => {
              onClose();
              if (typeof window !== "undefined") {
                window.open(resolvedSolscanUrl, "_blank", "noopener,noreferrer");
              }
            }}
          >
            <span className="cmdk-item-main">
              <ExternalLink size={16} strokeWidth={1.75} aria-hidden="true" />
              <span className="cmdk-item-text">
                <span className="cmdk-item-title">View Program on Solscan (Devnet)</span>
                <span className="cmdk-item-meta mono">
                  {`${resolvedProgramId.slice(0, 8)}\u2026${resolvedProgramId.slice(-6)}`}
                </span>
              </span>
            </span>
            <ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" />
          </Command.Item>

          <Command.Item
            value="go to predict discovery feed events yes no"
            className="cmdk-item"
            onSelect={() => navigateSpace("/predict", predictSpaceId ?? "predict")}
          >
            <span className="cmdk-item-main">
              <Sparkles size={16} strokeWidth={1.75} aria-hidden="true" />
              <span className="cmdk-item-text">
                <span className="cmdk-item-title">Go to Predict</span>
                <span className="cmdk-item-meta">Browse live Yes/No prediction markets</span>
              </span>
            </span>
          </Command.Item>

          <Command.Item
            value="go to portfolio span stress positions margin balances"
            className="cmdk-item"
            onSelect={() => navigateSpace("/portfolio", "portfolio")}
          >
            <span className="cmdk-item-main">
              <ArrowRight size={16} strokeWidth={1.75} aria-hidden="true" />
              <span className="cmdk-item-text">
                <span className="cmdk-item-title">Go to Portfolio</span>
                <span className="cmdk-item-meta">
                  Balances, risk simulator, subaccounts &amp; liquidations
                </span>
              </span>
            </span>
          </Command.Item>

          <Command.Item
            value="go to earn amm liquidity vaults rpi cashback pools"
            className="cmdk-item"
            onSelect={() => navigateSpace("/earn", earnSpaceId ?? "earn")}
          >
            <span className="cmdk-item-main">
              <ArrowRight size={16} strokeWidth={1.75} aria-hidden="true" />
              <span className="cmdk-item-text">
                <span className="cmdk-item-title">Go to Earn</span>
                <span className="cmdk-item-meta">LP pools, insurance vaults &amp; fee cashback</span>
              </span>
            </span>
          </Command.Item>

          <Command.Item
            value="open protocol inspector telemetry margin risk receipts"
            className="cmdk-item"
            onSelect={() => {
              onClose();
              onOpenInspector();
            }}
          >
            <span className="cmdk-item-main">
              <Activity size={16} strokeWidth={1.75} aria-hidden="true" />
              <span className="cmdk-item-text">
                <span className="cmdk-item-title">Open Protocol Inspector</span>
                <span className="cmdk-item-meta">
                  Market stats, margin risk, resolution &amp; Devnet receipts
                </span>
              </span>
            </span>
            <span className="kbd">I</span>
          </Command.Item>

          {onOpenActivity && (
            <Command.Item
              value="open protocol activity feed live keeper maker oracle"
              className="cmdk-item"
              onSelect={() => {
                onClose();
                onOpenActivity();
              }}
            >
              <span className="cmdk-item-main">
                <Activity size={16} strokeWidth={1.75} aria-hidden="true" />
                <span className="cmdk-item-text">
                  <span className="cmdk-item-title">Open Protocol Activity Feed</span>
                  <span className="cmdk-item-meta">
                    Live keeper, market maker, oracle &amp; account transactions
                  </span>
                </span>
              </span>
            </Command.Item>
          )}

          {onChangeThemeOverride && (
            <Command.Item
              value="switch theme light dark auto noon midnight"
              className="cmdk-item"
              onSelect={() => {
                const next: ThemeOverride =
                  themeOverride === "auto"
                    ? "noon"
                    : themeOverride === "noon"
                      ? "midnight"
                      : "auto";
                onChangeThemeOverride(next);
                onClose();
              }}
            >
              <span className="cmdk-item-main">
                <SunMoon size={16} strokeWidth={1.75} aria-hidden="true" />
                <span className="cmdk-item-text">
                  <span className="cmdk-item-title">Switch Theme (Auto / Light / Dark)</span>
                  <span className="cmdk-item-meta">
                    Current:{" "}
                    {themeOverride === "auto"
                      ? "Auto"
                      : themeOverride === "noon"
                        ? "Light"
                        : "Dark"}
                  </span>
                </span>
              </span>
            </Command.Item>
          )}

          <Command.Item
            value="chart colors signals palette default classic colorblind cvd"
            className="cmdk-item"
            onSelect={() => {
              if (onChangeSignalMode) {
                const next: SignalMode =
                  effectiveSignal === "observatory"
                    ? "classic"
                    : effectiveSignal === "classic"
                      ? "cvd"
                      : "observatory";
                onChangeSignalMode(next);
              } else {
                onToggleCvd?.();
              }
              onClose();
            }}
          >
            <span className="cmdk-item-main">
              <Palette size={16} strokeWidth={1.75} aria-hidden="true" />
              <span className="cmdk-item-text">
                <span className="cmdk-item-title">
                  Switch Chart Colors (Default / Classic / Colorblind)
                </span>
                <span className="cmdk-item-meta">
                  Current:{" "}
                  {effectiveSignal === "observatory"
                    ? "Default"
                    : effectiveSignal === "classic"
                      ? "Classic"
                      : "Colorblind"}
                </span>
              </span>
            </span>
          </Command.Item>

          <Command.Item
            value="developer x-ray telemetry raw wire opcodes cu signatures"
            className="cmdk-item"
            onSelect={() => {
              onToggleXray();
              onClose();
            }}
          >
            <span className="cmdk-item-main">
              <Eye size={16} strokeWidth={1.75} aria-hidden="true" />
              <span className="cmdk-item-text">
                <span className="cmdk-item-title">
                  {xrayMode ? "Disable Developer X-Ray" : "Enable Developer X-Ray"}
                </span>
                <span className="cmdk-item-meta">Inspect raw opcodes, PDAs &amp; compute units</span>
              </span>
            </span>
            <span className="kbd">~</span>
          </Command.Item>
        </Command.Group>

        <Command.Group heading="Devnet Verification" className="cmdk-group">
          <Command.Item
            value="proofs solana devnet on-chain verification solscan alt slabs vaults"
            className="cmdk-item"
            onSelect={() => navigateSpace("/proofs", "proofs")}
          >
            <span className="cmdk-item-main">
              <ShieldCheck size={16} strokeWidth={1.75} aria-hidden="true" />
              <span className="cmdk-item-text">
                <span className="cmdk-item-title">Go to Live Devnet Proofs</span>
                <span className="cmdk-item-meta">
                  Verify executable program, ALT, {xrayMode ? "131 KB slabs" : "orderbook slabs"}, SPL custody vaults &amp; Pyth feeds
                </span>
              </span>
            </span>
          </Command.Item>
        </Command.Group>
      </Command.List>
    </Command>
  );

  if (!open) return null;

  if (typeof document === "undefined") {
    return (
      <div role="dialog" aria-label="Command palette" className="cmdk-dialog-content">
        {body}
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
        <Dialog.Content className="cmdk-dialog-content" aria-describedby={undefined}>
          <Dialog.Title className="sr-only">Command palette</Dialog.Title>
          {body}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
