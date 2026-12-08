import React, { Suspense, lazy } from "react";
import { useLocation } from "wouter";
import type { DemoAccountsDto } from "../../engine/apiTypes";
import type { CreateStudioTab, MeridianWorkspace } from "../../hooks/useMeridianWorkspace";
import type { ThemeWorldState } from "../../hooks/useThemeWorld";

const CommandPalette = lazy(() =>
  import("./CommandPalette").then((m) => ({ default: m.CommandPalette }))
);
const InspectorDrawer = lazy(() =>
  import("./InspectorDrawer").then((m) => ({ default: m.InspectorDrawer }))
);
const CollateralDrawer = lazy(() =>
  import("../composer/CollateralDrawer").then((m) => ({ default: m.CollateralDrawer }))
);
const CreateMarketStudio = lazy(() =>
  import("../create/CreateMarketStudio").then((m) => ({ default: m.CreateMarketStudio }))
);

export interface AppModalsProps {
  ws: MeridianWorkspace;
  themeWorld: ThemeWorldState;
}

/**
 * Lazy-loaded global overlay host (CoachTour, CommandPalette, CollateralDrawer, InspectorDrawer).
 */
export const AppModals: React.FC<AppModalsProps> = ({ ws, themeWorld }) => {
  const [location, setLocation] = useLocation();
  const demoAccounts =
    "demoAccounts" in ws
      ? ((ws as { demoAccounts?: DemoAccountsDto | null }).demoAccounts ?? null)
      : null;

  return (
    <Suspense fallback={null}>
      {ws.paletteOpen && (
        <CommandPalette
          open={ws.paletteOpen}
          onClose={() => ws.setPaletteOpen(false)}
          markets={ws.markets}
          activeMarketId={ws.activeMarketId}
          programId={ws.programId}
          solscanProgramUrl={ws.networkConfig.solscanProgramUrl}
          xrayMode={ws.xrayMode}
          themeOverride={themeWorld.themeOverride}
          signalMode={themeWorld.signalMode}
          onChangeThemeOverride={themeWorld.setThemeOverride}
          onChangeSignalMode={themeWorld.setSignalMode}
          onSelectMarket={ws.setActiveMarketId}
          onOpenDeposit={() => ws.setCollateralOpen(true)}
          onOpenCreateMarket={(world?: CreateStudioTab) => {
            const target =
              world ??
              (location.startsWith("/perps") || location.startsWith("/trade")
                ? "perps"
                : "predict");
            setLocation(target === "all" ? "/create" : `/create?tab=${encodeURIComponent(target)}`);
          }}
          onOpenInspector={() => ws.openInspector("market")}
          onOpenActivity={() => ws.openInspector("activity")}
          onToggleXray={ws.toggleXrayMode}
          onFaucetTopUp={ws.handleFaucetTopUp}
        />
      )}
      {ws.collateralOpen && (
        <CollateralDrawer
          open={ws.collateralOpen}
          onClose={() => ws.setCollateralOpen(false)}
          usdcMicro={BigInt(ws.margin?.usdcBalanceMicro ?? "0")}
          solLamports={BigInt(ws.margin?.solLamports ?? "0")}
          jitosolLamports={BigInt(ws.margin?.jitosolLamports ?? "0")}
          subaccountId={ws.activeSubaccountId}
          subaccounts={ws.subaccounts}
          onChangeSubaccount={ws.setActiveSubaccountId}
          markets={ws.markets}
          walletConnected={Boolean(ws.session.pubkey)}
          lastFaucetSolscanUrl={ws.lastFaucetSolscanUrl}
          submitting={ws.submitting}
          faucetBusy={ws.faucetBusy}
          onSubmitCollateral={ws.handleSubmitCollateral}
          onFaucetTopUp={ws.handleFaucetTopUp}
          onConnectWallet={() => ws.handleConnectExternalWallet()}
          xrayMode={ws.xrayMode}
          ownerPubkey={ws.session.pubkeyStr}
          gatewayUrl={ws.gatewayUrl}
          walletSigner={ws.walletSigner}
          printJitoYield={ws.activeMarket?.printJitoYield}
          spanJitoFallback={ws.margin?.span ?? null}
        />
      )}
      {ws.inspectorOpen && (
        <InspectorDrawer
          open={ws.inspectorOpen}
          tab={ws.inspectorTab}
          onChangeTab={ws.setInspectorTab}
          onClose={() => ws.setInspectorOpen(false)}
          market={ws.activeMarket}
          margin={ws.margin}
          dcr={ws.dcr}
          health={ws.health}
          receipts={ws.receipts}
          activityEvents={ws.activityEvents}
          xrayMode={ws.xrayMode}
          onToggleXray={ws.toggleXrayMode}
          programId={ws.programId}
          demoAccounts={demoAccounts}
        />
      )}
      {ws.createStudioOpen && (
        <CreateMarketStudio
          open={ws.createStudioOpen}
          initialTab={ws.createStudioInitialTab}
          initialType={ws.createStudioInitialType}
          markets={ws.markets}
          margin={ws.margin}
          walletPubkeyStr={ws.session.pubkeyStr}
          subaccountId={ws.activeSubaccountId}
          programId={ws.programId}
          usdcMintStr={ws.globalConfig?.usdcMint || demoAccounts?.usdcMint || null}
          xrayMode={ws.xrayMode}
          onClose={ws.closeCreateStudio}
          onOpenDeposit={() => ws.setCollateralOpen(true)}
          onGetNextMarketId={ws.handleGetNextMarketId}
          onGetWalletSolLamports={ws.handleGetWalletSolLamports}
          onDeployPermissionlessMarket={ws.handleCreateMarket}
          onRegisterMarketMetadata={ws.handleRegisterMarketMetadata}
          onInitHyperSimplexMarket={ws.handleInitHyperSimplexMarket}
          onInitCompactBinaryMarket={ws.handleInitCompactBinaryMarket}
          onDeploymentComplete={ws.handleCreateMarketComplete}
        />
      )}
    </Suspense>
  );
};
