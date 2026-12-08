import React, { lazy } from "react";
import { Redirect, Route, Switch, useLocation } from "wouter";
import type { DemoAccountsDto } from "../../engine/apiTypes";
import type { MeridianWorkspace } from "../../hooks/useMeridianWorkspace";
import { resolveLegacyTradeTarget } from "../../hooks/useRouteMarketSync";

const LandingPage = lazy(() =>
  import("../landing/LandingPage").then((m) => ({ default: m.LandingPage }))
);
const PredictFeedPage = lazy(() =>
  import("../predict/PredictFeedPage").then((m) => ({ default: m.PredictFeedPage }))
);
const PredictEventPage = lazy(() =>
  import("../predict/PredictEventPage").then((m) => ({ default: m.PredictEventPage }))
);
const PerpsFeedPage = lazy(() =>
  import("../perps/PerpsFeedPage").then((m) => ({ default: m.PerpsFeedPage }))
);
const PerpsPage = lazy(() =>
  import("../perps/PerpsPage").then((m) => ({ default: m.PerpsPage }))
);
const StructuredPage = lazy(() =>
  import("../structured/StructuredPage").then((m) => ({ default: m.StructuredPage }))
);
const FairLaunchIndexPage = lazy(() =>
  import("../launch/FairLaunchIndexPage").then((m) => ({ default: m.FairLaunchIndexPage }))
);
const FairGenesisArena = lazy(() =>
  import("../launch/FairGenesisArena").then((m) => ({ default: m.FairGenesisArena }))
);
const PortfolioSpace = lazy(() =>
  import("../spaces/PortfolioSpace").then((m) => ({ default: m.PortfolioSpace }))
);
const EarnSpace = lazy(() =>
  import("../spaces/EarnSpace").then((m) => ({ default: m.EarnSpace }))
);
const ProofsSpace = lazy(() =>
  import("../spaces/ProofsSpace").then((m) => ({ default: m.ProofsSpace }))
);
const CreateMarketStudio = lazy(() =>
  import("../create/CreateMarketStudio").then((m) => ({ default: m.CreateMarketStudio }))
);

export interface AppRoutesProps {
  ws: MeridianWorkspace;
  search: string;
  routeMarketId: number | null;
  defaultPerpSlug: string;
  highlightScenarioId: string | null;
  walletConnected: boolean;
  isAdmin: boolean;
  navigateToMarket: (marketId: number) => void;
  onNavigatePredict: (route: string, marketId: number) => void;
  onOpenDeposit: () => void;
  onOpenCreatePredict: () => void;
  onOpenCreatePerps: () => void;
  onOpenProofs: (scenarioId?: string) => void;
}

export const AppRoutes: React.FC<AppRoutesProps> = ({
  ws,
  search,
  routeMarketId,
  defaultPerpSlug,
  highlightScenarioId,
  walletConnected,
  isAdmin,
  navigateToMarket,
  onNavigatePredict,
  onOpenDeposit,
  onOpenCreatePredict,
  onOpenCreatePerps,
  onOpenProofs,
}) => {
  const [, setLocation] = useLocation();
  const demoAccounts =
    "demoAccounts" in ws
      ? ((ws as { demoAccounts?: DemoAccountsDto | null }).demoAccounts ?? null)
      : null;

  return (
  <Switch>
    <Route path="/">{() => (
      <LandingPage
        markets={ws.markets}
        health={ws.health}
        wsConnected={ws.wsConnected}
        gatewayUrl={ws.gatewayUrl}
        networkConfig={ws.networkConfig}
        defaultPerpSlug={defaultPerpSlug}
        proofsPassedCount={ws.proofsPassedCount}
        proofsTotalCount={ws.proofsTotalCount}
        xrayMode={ws.xrayMode}
        crossMarginSeparateMicro={ws.crossMarginSeparateMicro}
        crossMarginTogetherMicro={ws.crossMarginTogetherMicro}
        onOpenCreateMarket={(tab, presetType) => {
          const q = new URLSearchParams();
          if (tab && tab !== "all") q.set("tab", tab);
          if (presetType) q.set("type", presetType);
          setLocation(q.toString() ? `/create?${q.toString()}` : "/create");
        }}
        onSelectMarket={ws.setActiveMarketId}
        onProofsSummary={ws.handleProofsSummary}
      />
    )}</Route>
    <Route path="/predict">{() => (
      <PredictFeedPage
        markets={ws.markets}
        hyperMarkets={ws.hyperMarkets}
        activityEvents={ws.activityEvents}
        recentFills={ws.fills}
        walletConnected={walletConnected}
        walletPubkeyStr={ws.session.pubkeyStr}
        gatewayUrl={ws.gatewayUrl}
        callerMarginPubkey={ws.margin?.marginPubkey}
        submitting={ws.submitting}
        rebalancingSimplex={ws.rebalancingSimplex}
        xrayMode={ws.xrayMode}
        onConfirmQuickBet={(id, payload) => ws.handleSubmitSingle(payload, id)}
        onExecuteHyperSimplexTrade={ws.handleExecuteHyperSimplexTrade}
        onRebalanceSimplex={ws.handleRebalanceSimplex}
        onOpenCreateMarket={onOpenCreatePredict}
      />
    )}</Route>
    <Route path="/predict/:slug">{(params) => (
      <PredictEventPage
        slug={params.slug}
        markets={ws.markets}
        gatewayUrl={ws.gatewayUrl}
        margin={ws.margin}
        dcr={ws.dcr}
        juniorTailVault={ws.juniorTailVault}
        activityEvents={ws.activityEvents}
        recentFills={ws.fills}
        simPreview={ws.simPreview}
        crossMarginTogetherMicro={ws.crossMarginTogetherMicro}
        crossMarginSeparateMicro={ws.crossMarginSeparateMicro}
        crossMarginSavedMicro={ws.crossMarginSavedMicro}
        walletConnected={walletConnected}
        submitting={ws.submitting}
        rebalancingSimplex={ws.rebalancingSimplex}
        xrayMode={ws.xrayMode}
        isAdmin={isAdmin}
        onSelectMarket={ws.setActiveMarketId}
        onSubmitOrder={(payload) => ws.handleSubmitSingle(payload, routeMarketId ?? undefined)}
        onSubmitAtomicPair={ws.handleSubmitAtomicPair}
        onSubmitRange={ws.handleSubmitRange}
        onRequestSimulate={(draft, mktId) =>
          ws.handleRequestSimulate(draft, mktId ?? routeMarketId ?? undefined)
        }
        onRebalanceSimplex={ws.handleRebalanceSimplex}
        onChallengeDcr={ws.handleChallengeDcr}
        onFinalizeDcr={ws.handleFinalizeDcr}
        onRedeemOutcome={ws.handleRedeemOutcome}
        onManageMicroSlab={ws.handleManageMicroSlab}
        onOpenDeposit={onOpenDeposit}
        hyperMarkets={ws.hyperMarkets}
        onExecuteHyperSimplexTrade={ws.handleExecuteHyperSimplexTrade}
        onRedeemHyperSimplex={ws.handleRedeemHyperSimplex}
        onManageHyperSimplexLp={ws.handleManageHyperSimplexLp}
        onResolveOrEliminateHyperSimplex={ws.resolveOrEliminateHyperSimplex}
      />
    )}</Route>
    <Route path="/perps">{() => (
      <PerpsFeedPage
        markets={ws.markets}
        walletPubkeyStr={ws.session.pubkeyStr}
        gatewayUrl={ws.gatewayUrl}
        xrayMode={ws.xrayMode}
        onSelectMarket={ws.setActiveMarketId}
        onOpenCreateMarket={onOpenCreatePerps}
      />
    )}</Route>
    <Route path="/perps/:symbol">{(params) => (
      <PerpsPage
        symbolSlug={params.symbol}
        searchString={search}
        activeMarket={ws.activeMarket}
        markets={ws.markets}
        decodedMarkets={ws.decodedMarkets}
        globalConfig={ws.globalConfig}
        margin={ws.margin}
        decodedMargin={ws.decodedMargin}
        rawMarketBytes={ws.rawMarketBytes}
        rawSlabBytes={ws.rawSlabBytes}
        baseGlobalTick={ws.baseGlobalTick}
        positionMarketIds={ws.positionMarketIds}
        ownOrders={ws.ownOrders}
        fills={ws.fills}
        activityEvents={ws.activityEvents}
        rpiOrderCount={ws.rpiOrderCount}
        walletConnected={walletConnected}
        ownerPubkey={ws.session.pubkeyStr}
        gatewayUrl={ws.gatewayUrl}
        submitting={ws.submitting}
        pendingSlot={ws.pendingSlot}
        side={ws.side}
        onChangeSide={ws.setSide}
        priceInput={ws.priceInput}
        onChangePriceInput={ws.setPriceInput}
        simPreview={ws.simPreview}
        onClearSimPreview={ws.handleClearSimPreview}
        onRequestSimulate={(draft) => ws.handleRequestSimulate(draft, routeMarketId ?? undefined)}
        pairToggleSeq={ws.pairToggleSeq}
        preferredPartnerId={ws.preferredPartnerId}
        scrubHealthBps={ws.scrubHealthBps}
        scrubShockBps={ws.scrubShockBps}
        estLiqPriceMicro={ws.estLiqPriceMicro}
        crossMarginTogetherMicro={ws.crossMarginTogetherMicro}
        crossMarginSeparateMicro={ws.crossMarginSeparateMicro}
        xrayMode={ws.xrayMode}
        payoffOpen={ws.payoffOpen}
        onTogglePayoff={ws.togglePayoff}
        atRiskAccounts={ws.atRiskAccounts}
        onManageMicroSlab={ws.handleManageMicroSlab}
        onSelectMarket={navigateToMarket}
        onNavigatePredict={onNavigatePredict}
        onArmAtomicHedge={ws.handleArmAtomicHedge}
        onSelectBookPrice={ws.handleSelectBookPrice}
        onScrubChange={ws.handleScrubChange}
        onScrubRelease={ws.handleScrubRelease}
        onRepriceOrder={ws.handleRepriceOrder}
        onCancelOrder={ws.handleCancelOrder}
        onCancelLevels={ws.handleCancelLevels}
        onReduceOrderQty={ws.handleReduceOrderQty}
        onReplaceQuotes={ws.handleReplaceQuotes}
        onSubmitSingle={(payload, targetId) =>
          ws.handleSubmitSingle(payload, targetId ?? routeMarketId ?? undefined)
        }
        onSubmitAtomicPair={ws.handleSubmitAtomicPair}
        onOpenCreateMarket={onOpenCreatePerps}
        onSettleContingentPerp={ws.handleSettleContingentPerp}
        onOpenCollateral={onOpenDeposit}
        onOpenInspector={ws.openInspector}
      />
    )}</Route>
    <Route path="/trade">{() => <Redirect to="/perps/sol-perp" replace />}</Route>
    <Route path="/trade/:symbol">{(params) => {
      const target = resolveLegacyTradeTarget(params.symbol, ws.markets, ws.health !== null);
      return target ? (
        <Redirect to={target} replace />
      ) : (
        <main className="app-route-loading label-meta">Loading workspace...</main>
      );
    }}</Route>
    <Route path="/structured">{() => (
      <StructuredPage
        markets={ws.markets}
        onSelectMarket={navigateToMarket}
        walletPubkeyStr={ws.session.pubkeyStr}
        usdcBalanceMicro={ws.margin?.usdcBalanceMicro}
        gatewayUrl={ws.gatewayUrl}
        walletSigner={ws.walletSigner}
        xrayMode={ws.xrayMode}
        onOpenDeposit={onOpenDeposit}
      />
    )}</Route>
    <Route path="/structured/:slug">{(params) => (
      <StructuredPage
        slug={params.slug}
        markets={ws.markets}
        onSelectMarket={navigateToMarket}
        walletPubkeyStr={ws.session.pubkeyStr}
        usdcBalanceMicro={ws.margin?.usdcBalanceMicro}
        gatewayUrl={ws.gatewayUrl}
        walletSigner={ws.walletSigner}
        xrayMode={ws.xrayMode}
        onOpenDeposit={onOpenDeposit}
      />
    )}</Route>
    <Route path="/launch">{() => (
      <FairLaunchIndexPage
        markets={ws.markets}
        onSelectMarket={navigateToMarket}
        xrayMode={ws.xrayMode}
        ownerPubkey={ws.session.pubkeyStr}
        gatewayUrl={ws.gatewayUrl}
        walletSigner={ws.walletSigner}
      />
    )}</Route>
    <Route path="/launch/:id">{(params) => (
      <FairGenesisArena
        auctionId={params.id}
        markets={ws.markets}
        onSelectMarket={navigateToMarket}
        xrayMode={ws.xrayMode}
        ownerPubkey={ws.session.pubkeyStr}
        gatewayUrl={ws.gatewayUrl}
        walletSigner={ws.walletSigner}
      />
    )}</Route>
    <Route path="/portfolio">{() => (
      <PortfolioSpace
        markets={ws.markets}
        decodedMarkets={ws.decodedMarkets}
        globalConfig={ws.globalConfig}
        subaccounts={ws.subaccounts}
        activeSubaccountId={ws.activeSubaccountId}
        margin={ws.margin}
        decodedMargin={ws.decodedMargin}
        lpPositions={ws.lpPositions}
        submitting={ws.submitting}
        xrayMode={ws.xrayMode}
        onChangeSubaccount={ws.setActiveSubaccountId}
        onOpenCollateral={onOpenDeposit}
        onManageMicroSlab={ws.handleManageMicroSlab}
        onChallengeDcr={ws.handleChallengeDcr}
        onFinalizeDcr={ws.handleFinalizeDcr}
        onLiquidateCollarStop={ws.handleLiquidateCollarStop}
        onPartialLiquidate={ws.handlePartialLiquidate}
        atRiskAccounts={ws.atRiskAccounts}
        onRedeemOutcome={ws.handleRedeemOutcome}
        onSettleContingentPerp={ws.handleSettleContingentPerp}
        onSelectMarket={ws.setActiveMarketId}
      />
    )}</Route>
    <Route path="/earn">{() => (
      <EarnSpace
        markets={ws.markets}
        hyperMarkets={ws.hyperMarkets}
        lpPositions={ws.lpPositions}
        vaults={ws.vaults}
        submitting={ws.submitting}
        xrayMode={ws.xrayMode}
        defaultTab="safety"
        ownerPubkey={ws.session.pubkeyStr}
        gatewayUrl={ws.gatewayUrl}
        walletSigner={ws.walletSigner}
        rpiOrderCountByMarket={ws.rpiOrderCountByMarket}
        onProvidePmAmmLp={ws.handleProvidePmAmmLp}
        onManageHyperSimplexLp={ws.handleManageHyperSimplexLp}
        onFundVault={ws.handleFundVault}
        onJumpToMarket={ws.setActiveMarketId}
        onOpenProofs={onOpenProofs}
      />
    )}</Route>
    <Route path="/proofs">{() => (
      <ProofsSpace
        gatewayUrl={ws.gatewayUrl}
        markets={ws.markets}
        xrayMode={ws.xrayMode}
        onJumpToMarket={ws.setActiveMarketId}
        onResultsSummary={ws.handleProofsSummary}
        highlightScenarioId={highlightScenarioId}
      />
    )}</Route>
    <Route path="/create">{() => (
      <CreateMarketStudio
        open={true}
        initialTab={ws.createStudioInitialTab ?? "all"}
        initialType={ws.createStudioInitialType}
        markets={ws.markets}
        margin={ws.margin}
        walletPubkeyStr={ws.session.pubkeyStr}
        subaccountId={ws.activeSubaccountId}
        programId={ws.programId}
        usdcMintStr={ws.globalConfig?.usdcMint || demoAccounts?.usdcMint || null}
        gatewayUrl={ws.gatewayUrl}
        xrayMode={ws.xrayMode}
        onClose={() => setLocation("/predict")}
        onOpenDeposit={onOpenDeposit}
        onGetNextMarketId={ws.handleGetNextMarketId}
        onGetWalletSolLamports={ws.handleGetWalletSolLamports}
        onDeployPermissionlessMarket={ws.handleCreateMarket}
        onRegisterMarketMetadata={ws.handleRegisterMarketMetadata}
        onInitHyperSimplexMarket={ws.handleInitHyperSimplexMarket}
        onInitCompactBinaryMarket={ws.handleInitCompactBinaryMarket}
        onDeploymentComplete={ws.handleCreateMarketComplete}
      />
    )}</Route>
    <Route>{() => <Redirect to="/predict" replace />}</Route>
  </Switch>
  );
};
