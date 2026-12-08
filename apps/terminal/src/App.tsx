import React, { Suspense, useCallback, useMemo } from "react";
import { useLocation, useSearch } from "wouter";
import { DepthRail } from "./components/shared/DepthRail";
import { AppHeader } from "./components/shell/AppHeader";
import { AppModals } from "./components/shell/AppModals";
import { AppRoutes } from "./components/shell/AppRoutes";
import { ContextReturnRibbon } from "./components/shell/ContextReturnRibbon";
import { DocumentFooter } from "./components/shell/DocumentFooter";
import { ProtocolToaster } from "./components/shell/ProtocolToaster";
import { DepthRailProvider } from "./hooks/useDepthRail";
import { useGlobalShortcuts } from "./hooks/useGlobalShortcuts";
import { MeridianExtrasProvider, useMeridianWorkspace } from "./hooks/useMeridianWorkspace";
import { useRouteMarketSync } from "./hooks/useRouteMarketSync";
import { useThemeWorld } from "./hooks/useThemeWorld";

const MeridianShell: React.FC = () => {
  const ws = useMeridianWorkspace();
  const themeWorld = useThemeWorld();
  const [location, setLocation] = useLocation();
  const search = useSearch();
  const { routeMarketId, navigateToMarket, defaultPerpSlug, highlightScenarioId } = useRouteMarketSync({
    location,
    search,
    markets: ws.markets,
    activeMarket: ws.activeMarket,
    setActiveMarketId: ws.setActiveMarketId,
    setLocation,
  });

  const openDeposit = useCallback(() => ws.setCollateralOpen(true), [ws.setCollateralOpen]);
  const openPalette = useCallback(() => ws.setPaletteOpen(true), [ws.setPaletteOpen]);
  const handleOpenProofs = useCallback(
    (id?: string) => setLocation(id ? `/proofs?check=${encodeURIComponent(id)}` : "/proofs"),
    [setLocation]
  );
  const handleNavigatePredict = useCallback(
    (route: string, id: number) => {
      ws.setActiveMarketId(id);
      setLocation(route);
    },
    [ws.setActiveMarketId, setLocation]
  );
  const openCreatePredict = useCallback(() => setLocation("/create?tab=predict"), [setLocation]);
  const openCreatePerps = useCallback(() => setLocation("/create?tab=perps"), [setLocation]);
  const openCreateContextual = useCallback(
    () =>
      setLocation(
        location.startsWith("/perps")
          ? "/create?tab=perps"
          : location === "/"
            ? "/create"
            : "/create?tab=predict"
      ),
    [setLocation, location]
  );
  const toggleInspector = useCallback(() => ws.openInspector("market"), [ws.openInspector]);
  const toggleHedge = useCallback(() => {
    const partnerId = ws.preferredPartnerId ?? ws.activeMarket?.linkedMarketId;
    if (location.startsWith("/perps") && typeof partnerId === "number") {
      ws.handleArmAtomicHedge(partnerId);
    }
  }, [location, ws.handleArmAtomicHedge, ws.preferredPartnerId, ws.activeMarket?.linkedMarketId]);

  useGlobalShortcuts({
    onToggleHedge: toggleHedge,
    onOpenCreate: openCreateContextual,
    onOpenInspector: toggleInspector,
    onToggleXray: ws.toggleXrayMode,
  });

  const walletConnected = Boolean(ws.session.pubkey);
  const adminPk = (ws as { demoAccounts?: { adminPubkey?: string } | null }).demoAccounts?.adminPubkey;
  const isAdmin = Boolean(ws.session.pubkeyStr && adminPk && ws.session.pubkeyStr === adminPk);
  const extrasValue = useMemo(
    () => ({
      ...ws.extras,
      runChaosScenario: ws.runChaosScenario,
      tradeOrSettleOptionSeries: ws.tradeOrSettleOptionSeries,
      markOrExpireOptionSeries: ws.markOrExpireOptionSeries,
      resolveOrEliminateHyperSimplex: ws.resolveOrEliminateHyperSimplex,
      settleContingentPerp: ws.settleContingentPerp,
    }),
    [
      ws.extras,
      ws.runChaosScenario,
      ws.tradeOrSettleOptionSeries,
      ws.markOrExpireOptionSeries,
      ws.resolveOrEliminateHyperSimplex,
      ws.settleContingentPerp,
    ]
  );

  return (
    <MeridianExtrasProvider value={extrasValue}>
      <div className="app-shell">
        <AppHeader
          session={ws.session}
          externalWallets={ws.externalWallets}
          faucetBusy={ws.faucetBusy}
          health={ws.health}
          wsConnected={ws.wsConnected}
          effectiveTime={themeWorld.effectiveTime}
          themeOverride={themeWorld.themeOverride}
          signalMode={themeWorld.signalMode}
          onToggleTime={themeWorld.toggleTime}
          onChangeThemeOverride={themeWorld.setThemeOverride}
          onChangeSignalMode={themeWorld.setSignalMode}
          xrayMode={ws.xrayMode}
          onToggleXray={ws.toggleXrayMode}
          onOpenDeposit={openDeposit}
          onOpenPalette={openPalette}
          onOpenInspector={ws.openInspector}
          onDetectExternalWallets={ws.handleDetectExternalWallets}
          onConnectExternalWallet={ws.handleConnectExternalWallet}
          onDisconnectWallet={ws.handleDisconnectWallet}
          onFaucetTopUp={ws.handleFaucetTopUp}
          defaultPerpSlug={defaultPerpSlug}
        />
        <ContextReturnRibbon
          search={search}
          markets={ws.markets}
          crossMarginSavedMicro={ws.crossMarginSavedMicro}
        />

        <div className="app-main">
          <Suspense fallback={<main className="app-route-loading label-meta">Loading workspace...</main>}>
            <AppRoutes
              ws={ws}
              search={search}
              routeMarketId={routeMarketId}
              defaultPerpSlug={defaultPerpSlug}
              highlightScenarioId={highlightScenarioId}
              walletConnected={walletConnected}
              isAdmin={isAdmin}
              navigateToMarket={navigateToMarket}
              onNavigatePredict={handleNavigatePredict}
              onOpenDeposit={openDeposit}
              onOpenCreatePredict={openCreatePredict}
              onOpenCreatePerps={openCreatePerps}
              onOpenProofs={handleOpenProofs}
            />
          </Suspense>
        </div>

        <DocumentFooter
          health={ws.health}
          wsConnected={ws.wsConnected}
          networkConfig={ws.networkConfig}
          activityEvents={ws.activityEvents}
          proofsPassedCount={ws.proofsPassedCount}
          proofsTotalCount={ws.proofsTotalCount}
          xrayMode={ws.xrayMode}
          onOpenActivity={() => ws.openInspector("activity")}
        />
        <ProtocolToaster
          time={themeWorld.effectiveTime}
          notice={ws.statusNotice}
          onNoticeShown={ws.clearStatusNotice}
          xrayMode={ws.xrayMode}
        />
        <AppModals ws={ws} themeWorld={themeWorld} />
        <DepthRail />
      </div>
    </MeridianExtrasProvider>
  );
};

export const App: React.FC = () => (
  <DepthRailProvider>
    <MeridianShell />
  </DepthRailProvider>
);
