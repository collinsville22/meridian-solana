import React, { useCallback, useMemo, useState } from "react";
import { ArrowLeft, X } from "lucide-react";
import { Link } from "wouter";
import "../../styles/perps.css";
import "./perpsContext.css";
import type {
  SimulateTxResponse,
  TradeFillDto,
  UserRestingOrderDto,
} from "@meridian/sdk/api-types";
import type {
  GlobalConfigAccount,
  MarginAccountData,
  MarketStateAccount,
} from "@meridian/sdk/codecs";
import type { ManageMicroSlabArgs } from "@meridian/sdk/instructions";
import type { ActivityEventDto, ExtendedMarginResponse, ExtendedMarketDto } from "../../engine/apiTypes";
import type { AtRiskAccountDto } from "../../engine/microSlabActions";
import { useDepthRail } from "../../hooks/useDepthRail";
import type { InspectorTab, LaunchMicroSlabPayload } from "../../hooks/useMeridianWorkspace";
import { q64MicroToUsd, safeBigInt } from "../../utils/numFormat";
import { isPerpsMarket, resolvePerpsSlug } from "../../utils/routes";
import type {
  AtomicPairSubmitPayload,
  SingleOrderSubmitPayload,
} from "../composer/composerHelpers";
import { OrderBookDom } from "./OrderBookDom";
import { EquationFormulaPopover } from "./EquationFormulaPopover";
import { PerpsAccountDock } from "./PerpsAccountDock";
import { PerpsCandleChart } from "./PerpsCandleChart";
import { PerpsContextStrip } from "./PerpsContextStrip";
import { PerpsMarketBar } from "./PerpsMarketBar";
import { LiveFairLaunchesStrip } from "../launch/LiveFairLaunchesStrip";
import { PlainGuideRail } from "../shared/PlainGuideRail";
import {
  PerpsOrderTicket,
  resolvePerpMarketSlippagePrice,
  type PerpsOrderSubMode,
} from "./PerpsOrderTicket";

export interface PerpsPageProps {
  /** Optional `/perps/:symbol` route param; falls back to `activeMarket` or first Perp market. */
  symbolSlug?: string;
  /** Optional URL query string (e.g. `mode=limit&rpi=1`); falls back to `window.location.search` in browser. */
  searchString?: string;
  activeMarket: ExtendedMarketDto | null;
  markets: readonly ExtendedMarketDto[];
  decodedMarkets?: readonly MarketStateAccount[];
  globalConfig?: GlobalConfigAccount | null;
  margin: ExtendedMarginResponse | null;
  decodedMargin?: MarginAccountData | null;
  rawMarketBytes: Uint8Array | null;
  rawSlabBytes: Uint8Array | null;
  baseGlobalTick: number;
  positionMarketIds?: ReadonlySet<number>;
  ownOrders: readonly UserRestingOrderDto[];
  fills: readonly TradeFillDto[];
  activityEvents?: readonly ActivityEventDto[];
  rpiOrderCount?: number;
  walletConnected: boolean;
  ownerPubkey?: string;
  gatewayUrl?: string;
  submitting: boolean;
  pendingSlot?: number | null;
  side: "BUY" | "SELL";
  onChangeSide: (side: "BUY" | "SELL") => void;
  priceInput: string;
  onChangePriceInput: (val: string) => void;
  simPreview?: SimulateTxResponse | null;
  onClearSimPreview?: () => void;
  onRequestSimulate?: (draft: SingleOrderSubmitPayload | AtomicPairSubmitPayload) => void;
  pairToggleSeq?: number;
  preferredPartnerId?: number | null;
  scrubHealthBps?: number | null;
  scrubShockBps?: number | null;
  estLiqPriceMicro?: bigint | null;
  crossMarginTogetherMicro?: bigint | null;
  crossMarginSeparateMicro?: bigint | null;
  xrayMode?: boolean;
  payoffOpen?: boolean;
  onTogglePayoff?: () => void;
  atRiskAccounts?: readonly AtRiskAccountDto[];
  onManageMicroSlab?: (
    marketId: number,
    action: ManageMicroSlabArgs["action"],
    opts?: {
      amountMicroUsdc?: bigint;
      primaryMargin?: string;
      victimMargin?: string;
      sourceMarketId?: number;
      anchorMarketId?: number;
      linkedEventMarketId?: number;
    }
  ) => Promise<void> | void;
  onSelectMarket: (marketId: number) => void;
  onNavigatePredict?: (route: string, linkedMarketId: number) => void;
  onArmAtomicHedge?: (linkedMarketId: number) => void;
  onSelectBookPrice: (priceDisplay: number, side: "BUY" | "SELL") => void;
  onScrubChange?: (shockBps: number | null) => void;
  onScrubRelease?: (shockBps: number) => Promise<void> | void;
  onRepriceOrder?: (order: UserRestingOrderDto, newTickIdx: number) => Promise<void> | void;
  onCancelOrder: (order: UserRestingOrderDto) => Promise<void>;
  onCancelLevels?: (side: "BUY" | "SELL", maxTickIdx?: number) => Promise<void> | void;
  onReduceOrderQty: (order: UserRestingOrderDto, newQtyLots: bigint) => Promise<void>;
  onReplaceQuotes?: () => Promise<void>;
  onClosePosition?: (marketId: number, currentBaseLots: bigint) => Promise<void> | void;
  onSubmitSingle: (payload: SingleOrderSubmitPayload, targetMarketId?: number) => Promise<void>;
  onSubmitAtomicPair: (payload: AtomicPairSubmitPayload) => Promise<void>;
  onOpenCreateMarket?: (world?: "predict" | "perps" | "all") => void;
  onLaunchMicroSlab?: (payload: LaunchMicroSlabPayload) => Promise<boolean>;
  onSettleContingentPerp?: (
    marketId: number | string,
    eventMarketId?: number,
    targetPerpMarketId?: number
  ) => Promise<void> | void;
  onOpenCollateral?: () => void;
  onOpenInspector?: (tab: InspectorTab) => void;
}

/**
 * MERIDIAN V3 Perps World (`/perps/:symbol`, Midnight Indigo-Ink Institutional Terminal).
 * Natural document vertical scroll (`max-w: 1600px`, `12px` gutters).
 *
 * Desktop Grid (`>= 1200px`):
 * - Left + Center (`minmax(0, 1fr)`):
 *   - Row 1 spanning Chart + Book: `64px` `PerpsMarketBar`
 *   - Row 2 left: `544px` `PerpsCandleChart` (`44px` toolbar + `500px` plot + optional `44px` `SpotStressBar`)
 *   - Row 2 right: `544px` `OrderBookDom` (`280px` at 1440 / `260px` at 1280, exact 9+9 22px rows)
 * - Right column spanning Rows 1–2: `344px` / `320px` Sticky `PerpsOrderTicket` (`top: 68px`)
 * - Row 3 below-the-fold full-width (peeking at Y≈700px on 1440×900): `PerpsAccountDock` (`min-height: 360px`, `48px` rows)
 */
export const PerpsPage: React.FC<PerpsPageProps> = ({
  symbolSlug,
  searchString: searchStringProp,
  activeMarket,
  markets,
  decodedMarkets = [],
  globalConfig = null,
  margin,
  decodedMargin = null,
  rawMarketBytes,
  rawSlabBytes,
  baseGlobalTick,
  positionMarketIds,
  ownOrders,
  fills,
  activityEvents = [],
  rpiOrderCount = 0,
  walletConnected,
  ownerPubkey,
  gatewayUrl,
  submitting,
  pendingSlot = null,
  side,
  onChangeSide,
  priceInput,
  onChangePriceInput,
  simPreview = null,
  onClearSimPreview,
  onRequestSimulate,
  pairToggleSeq = 0,
  preferredPartnerId = null,
  scrubHealthBps = null,
  scrubShockBps = null,
  estLiqPriceMicro = null,
  crossMarginTogetherMicro = null,
  crossMarginSeparateMicro = null,
  xrayMode = false,
  payoffOpen,
  onTogglePayoff,
  atRiskAccounts = [],
  onManageMicroSlab,
  onSelectMarket,
  onNavigatePredict,
  onArmAtomicHedge,
  onSelectBookPrice,
  onScrubChange,
  onScrubRelease,
  onRepriceOrder,
  onCancelOrder,
  onCancelLevels,
  onReduceOrderQty,
  onReplaceQuotes,
  onClosePosition,
  onSubmitSingle,
  onSubmitAtomicPair,
  onOpenCreateMarket,
  onLaunchMicroSlab,
  onSettleContingentPerp,
  onOpenCollateral,
  onOpenInspector,
}) => {
  const depthRail = useDepthRail();
  const isDesk = depthRail.hasProvider ? depthRail.isDesk || depthRail.isXray : false;
  const isXray = depthRail.hasProvider ? depthRail.isXray : xrayMode;
  const [bookSelectSeq, setBookSelectSeq] = useState(0);
  const [returnDismissed, setReturnDismissed] = useState(false);
  const searchString =
    searchStringProp ?? (typeof window !== "undefined" ? window.location.search : "");

  const { initialSubMode, initialRpi, initialArmHedge, fromSlug } = useMemo(() => {
    const params = new URLSearchParams(searchString);
    const modeParam = params.get("mode")?.trim().toLowerCase();
    const subMode: PerpsOrderSubMode | undefined =
      modeParam === "limit" || modeParam === "pegged" || modeParam === "market"
        ? modeParam
        : undefined;
    const rpiParam = params.get("rpi")?.trim().toLowerCase();
    const rpi: boolean | undefined =
      rpiParam === "1" || rpiParam === "true"
        ? true
        : rpiParam === "0" || rpiParam === "false"
          ? false
          : undefined;
    const armParam = params.get("arm")?.trim().toLowerCase();
    const armHedge = armParam === "hedge" || armParam === "1" || armParam === "true";
    const fromParam = params.get("from")?.trim() || null;
    return {
      initialSubMode: subMode,
      initialRpi: rpi,
      initialArmHedge: armHedge,
      fromSlug: fromParam,
    };
  }, [searchString]);

  const handleSelectBookPrice = useCallback(
    (priceDisplay: number, nextSide: "BUY" | "SELL") => {
      onSelectBookPrice(priceDisplay, nextSide);
      setBookSelectSeq((n) => n + 1);
    },
    [onSelectBookPrice]
  );

  const resolvedMarket = useMemo(() => {
    if (symbolSlug) {
      const bySlug = resolvePerpsSlug(symbolSlug, markets);
      if (bySlug) return bySlug;
    }
    if (activeMarket && isPerpsMarket(activeMarket)) {
      return activeMarket;
    }
    return markets.find(isPerpsMarket) ?? activeMarket ?? null;
  }, [symbolSlug, activeMarket, markets]);

  const handleClosePosition = useCallback(
    async (marketId: number, currentBaseLots: bigint) => {
      if (onClosePosition) {
        await onClosePosition(marketId, currentBaseLots);
        return;
      }
      if (currentBaseLots === 0n) return;
      const target = markets.find((m) => m.marketId === marketId);
      const closeSide: "BUY" | "SELL" = currentBaseLots > 0n ? "SELL" : "BUY";
      const absLots = currentBaseLots < 0n ? -currentBaseLots : currentBaseLots;
      const markUsd = target ? q64MicroToUsd(safeBigInt(target.markPriceQ64, 0n)) : 0;
      const limitPx = resolvePerpMarketSlippagePrice(closeSide, markUsd, markUsd);
      await onSubmitSingle(
        {
          mode: "market",
          side: closeSide,
          isNo: false,
          lots: absLots,
          priceValue: limitPx,
          pegOffsetBps: 0,
          floorBps: 0,
          tif: 1,
          isRpi: false,
        },
        marketId
      );
    },
    [onClosePosition, markets, onSubmitSingle]
  );

  const eqOp = resolvedMarket?.equation?.eqOp ?? (resolvedMarket?.fundingRate ? 5 : 0);
  const isEquationPerp = eqOp >= 1 && eqOp <= 5;
  const eqOpMeta = useMemo(() => {
    switch (eqOp) {
      case 1:
        return { code: "EQ_OP 1 · RATIO", label: "Ratio Equation", formula: "Feed A ÷ Feed B × 10^scale" };
      case 2:
        return { code: "EQ_OP 2 · SPREAD", label: "Spread Equation", formula: "(Feed A − Feed B + bias) × 10^scale" };
      case 3:
        return { code: "EQ_OP 3 · PRODUCT", label: "Product Equation", formula: "Feed A × Feed B × 10^scale" };
      case 4:
        return { code: "EQ_OP 4 · PROB_WEIGHTED", label: "Prob-Weighted Equation", formula: "Feed A × P(Event) × 10^scale" };
      case 5:
        return { code: "EQ_OP 5 · FUNDING_RATE_EMA", label: "Funding Rate Swap", formula: "Par + (Funding_EMA_APR / 100%) × Unit" };
      default:
        return null;
    }
  }, [eqOp]);

  return (
    <main className="perps-page" aria-label="Perpetuals institutional trading terminal">
      <h1 className="sr-only">
        {resolvedMarket
          ? `${resolvedMarket.title || resolvedMarket.symbol} perpetual market`
          : "Perpetuals and equations terminal"}
      </h1>
      {/* Optional Cross-World Return Ribbon when jumped from /predict/:slug?from=... */}
      {fromSlug && !returnDismissed && (
        <div className="perps-return-ribbon" role="status">
          <a
            href={`/predict/${encodeURIComponent(fromSlug)}`}
            className="perps-return-link"
            onClick={(e) => {
              if (onNavigatePredict) {
                e.preventDefault();
                onNavigatePredict(`/predict/${encodeURIComponent(fromSlug)}`, resolvedMarket?.linkedMarketId ?? 0);
              }
            }}
          >
            <ArrowLeft size={13} aria-hidden="true" />
            <span>{`From ${fromSlug} \u00B7 Cross-margin linked`}</span>
          </a>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            aria-label="Dismiss return banner"
            onClick={() => setReturnDismissed(true)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="perps-return-bar" role="navigation" aria-label="Back to all perpetuals">
        <Link href="/perps" className="perps-return-link">
          <ArrowLeft size={13} aria-hidden="true" />
          <span>All Perpetual Markets</span>
        </Link>
        {fromSlug && !returnDismissed && (
          <a
            href={`/predict/${encodeURIComponent(fromSlug)}`}
            className="perps-return-link"
            onClick={(e) => {
              if (onNavigatePredict) {
                e.preventDefault();
                onNavigatePredict(`/predict/${encodeURIComponent(fromSlug)}`, resolvedMarket?.linkedMarketId ?? 0);
              }
            }}
          >
            <ArrowLeft size={13} aria-hidden="true" />
            <span>{`From ${fromSlug} \u00B7 Cross-margin linked`}</span>
          </a>
        )}
      </div>

      {/* Row 1 Full-Width 100%: 64px Market Bar (spans above Chart + Book + Ticket, zero collision) */}
      <PerpsMarketBar
        market={resolvedMarket}
        markets={markets}
        globalConfig={globalConfig}
        margin={margin}
        positionMarketIds={positionMarketIds}
        scrubHealthBps={scrubHealthBps}
        scrubShockBps={scrubShockBps}
        estLiqPriceMicro={estLiqPriceMicro}
        submitting={submitting}
        xrayMode={isXray}
        onSelectMarket={onSelectMarket}
        onArmAtomicHedge={onArmAtomicHedge}
        onNavigatePredict={onNavigatePredict}
        onOpenInspector={onOpenInspector}
        onOpenCreateMarket={onOpenCreateMarket ? () => onOpenCreateMarket("perps") : undefined}
        onLaunchMicroSlab={onLaunchMicroSlab}
      />

      {/* Conditional Full-Width 36px Context Strip (ONLY on Isolated Community Markets, Contingent Perps, or active Volatility Cooldown) */}
      <PerpsContextStrip
        market={resolvedMarket}
        allMarkets={markets}
        margin={margin}
        atRiskAccounts={atRiskAccounts}
        submitting={submitting}
        xrayMode={isXray}
        onSettleContingentPerp={onSettleContingentPerp}
        onManageMicroSlab={onManageMicroSlab}
      />

      <LiveFairLaunchesStrip
        world="perps"
        xrayMode={isXray}
        ownerPubkey={ownerPubkey}
        gatewayUrl={gatewayUrl}
      />

      {/* Slim Equation Formula Strip for EQ_OP 1..5 (RATIO, SPREAD, PRODUCT, PROB_WEIGHTED, FUNDING_RATE_EMA) */}
      {isEquationPerp && resolvedMarket && eqOpMeta && (
        <div className="perps-formula-strip" aria-label="Equation perpetual definition">
          <div className="perps-formula-strip-left">
            <span className="pillar-pill" data-pillar="perps">
              {eqOpMeta.label}
            </span>
            {eqOp >= 1 && eqOp <= 4 ? (
              <EquationFormulaPopover
                market={resolvedMarket}
                markets={markets}
                onNavigatePredict={onNavigatePredict}
              />
            ) : (
              <span className="label-meta num">
                {resolvedMarket.fundingRate
                  ? `Par $${resolvedMarket.fundingRate.parUsd} · EMA ${(resolvedMarket.fundingRate.emaAprBps / 100).toFixed(1)}% APR`
                  : "Implied Funding APR"}
              </span>
            )}
            {isDesk && (
              <span className="perps-eq-tag num">
                {`${eqOpMeta.code} · ${eqOpMeta.formula}`}
              </span>
            )}
          </div>
          <span className="label-meta">
            {isXray
              ? `0x01 MarketEquationInitExt (8 B) · MarketState 1,024 B · Q64=${resolvedMarket.markPriceQ64.slice(0, 14)}…`
              : eqOp >= 1 && eqOp <= 4
                ? "Click formula to inspect live legs"
                : "Tracks hourly funding EMA"}
          </span>
        </div>
      )}

      {/* X-Ray Protocol Telemetry Strip on Perps */}
      {isXray && resolvedMarket && (
        <div className="perps-xray-strip mono" aria-label="X-Ray protocol internals">
          <span>
            {`Opcodes: 0x40 Hybrid (14B) · 0x30 Maker (23B) · 0x46 Pair (43B) · 0x44 Contingent · 0x47 MicroSlab`}
          </span>
          <span>
            {`POD: MarketState 1,024 B · OrderbookSlab 131,072 B · MarginAccount 1,280 B · PDA ${resolvedMarket.pubkey.slice(0, 10)}…`}
          </span>
        </div>
      )}

      {/* Upper Cockpit Grid: Left+Center ([Chart | Book]) + Right Sticky Ticket */}
      <div className="perps-top-grid">
        <div className="perps-main-column">
          {/* Row 2: 544px Chart Stage + 544px Quantized OrderBookDom */}
          <div className="perps-stage-row">
            <PerpsCandleChart
              market={resolvedMarket}
              allMarkets={markets}
              margin={margin}
              ownOrders={ownOrders}
              estLiqPriceMicro={estLiqPriceMicro}
              payoffOpen={payoffOpen}
              onTogglePayoff={onTogglePayoff}
              onNavigatePredict={onNavigatePredict}
              onScrubChange={onScrubChange}
              onScrubRelease={onScrubRelease}
              onRepriceOrder={onRepriceOrder}
            />

            <OrderBookDom
              market={resolvedMarket}
              rpiOrderCount={rpiOrderCount}
              ownOrders={ownOrders}
              fills={fills}
              xrayMode={isXray}
              onSelectPrice={handleSelectBookPrice}
              onCancelOrder={onCancelOrder}
              onCancelLevels={onCancelLevels}
            />
          </div>
        </div>

        {/* Right Column: Sticky Order Ticket (344px / 320px) + Mobile Bottom-Sheet */}
        <PerpsOrderTicket
          market={resolvedMarket}
          allMarkets={markets}
          decodedMarkets={decodedMarkets}
          globalConfig={globalConfig}
          margin={margin}
          decodedMargin={decodedMargin}
          rawMarketBytes={rawMarketBytes}
          rawSlabBytes={rawSlabBytes}
          baseGlobalTick={baseGlobalTick}
          walletConnected={walletConnected}
          submitting={submitting}
          pendingSlot={pendingSlot}
          side={side}
          onChangeSide={onChangeSide}
          priceInput={priceInput}
          onChangePriceInput={onChangePriceInput}
          simPreview={simPreview}
          onClearSimPreview={onClearSimPreview}
          onRequestSimulate={onRequestSimulate}
          pairToggleSeq={pairToggleSeq}
          preferredPartnerId={preferredPartnerId}
          bookSelectSeq={bookSelectSeq}
          estLiqPriceMicro={estLiqPriceMicro}
          onSubmitSingle={onSubmitSingle}
          onSubmitAtomicPair={onSubmitAtomicPair}
          onOpenCollateral={onOpenCollateral}
          xrayMode={isXray}
          initialSubMode={initialSubMode}
          initialRpi={initialRpi}
          initialArmHedge={initialArmHedge}
        />
      </div>

      {/* Compact Plain-English Explainer Rail (Collapsed by Default) */}
      <PlainGuideRail
        triggerLabel="How Perps & 1-click hedges work"
        headline={`Trade ${resolvedMarket?.symbol ?? "perpetuals"} with live on-chain orderbooks and built-in prediction hedging.`}
        steps={[
          {
            label: "Long or Short with one wallet",
            body: "Use USDC, SOL, JitoSOL, or Structured SPL receipts as margin to trade price moves without holding spot.",
          },
          {
            label: "Add a 1-click event hedge",
            body: "Pair your perp with a linked prediction outcome in one transaction to protect downside and cut margin up to 50%.",
          },
          {
            label: "Watch your liquidation line",
            body: "Drag the stress bar under the chart to preview PnL and keep your account health safely above liquidation.",
          },
        ]}
        note="Live perp prices also directly power Structured Notes on /structured and generate real fee yield for Earn Safety Vaults."
      />

      {/* Row 3 Below-the-Fold Full-Width Account Dock (min-height: 360px, 48px rows) */}
      <PerpsAccountDock
        markets={markets}
        activeMarket={activeMarket}
        gatewayUrl={gatewayUrl}
        ownerPubkey={ownerPubkey}
        margin={margin}
        globalConfig={globalConfig}
        ownOrders={ownOrders}
        fills={fills}
        activityEvents={activityEvents}
        submitting={submitting}
        xrayMode={isXray}
        crossMarginTogetherMicro={crossMarginTogetherMicro}
        crossMarginSeparateMicro={crossMarginSeparateMicro}
        onSelectMarket={onSelectMarket}
        onClosePosition={handleClosePosition}
        onCancelOrder={onCancelOrder}
        onReduceOrderQty={onReduceOrderQty}
        onReplaceQuotes={onReplaceQuotes}
        onOpenCollateral={onOpenCollateral}
        onManageMicroSlab={onManageMicroSlab}
        onSettleContingentPerp={onSettleContingentPerp}
        onOpenCreateMarket={onOpenCreateMarket}
      />
    </main>
  );
};
