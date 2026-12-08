import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
import type { ActivityEventDto, UserLpPositionDto } from "@meridian/sdk/api-types";
import type {
  ExtendedMarginResponse,
  ExtendedMarketDto,
  VaultSummaryDto,
} from "../src/engine/apiTypes";
import {
  PortfolioSpace,
  base58First8LeU64,
  isMicroSlabCreator,
  type AtRiskAccountDto,
} from "../src/components/spaces/PortfolioSpace";
import {
  SpanStressCurveSvg,
  buildMonotoneCubicPath,
  buildSpanNodesFromGroup,
} from "../src/components/spaces/SpanStressCurveSvg";
import {
  EarnSpace,
  resolveLpWithdrawShares,
  resolveVaultExposureMarketLabel,
} from "../src/components/spaces/EarnSpace";
import { ProofsSpace } from "../src/components/spaces/ProofsSpace";
import {
  InspectorDrawer,
  MERIDIAN_OPCODE_REFERENCE,
  activityRoleMeta,
  formatCuEstimate,
} from "../src/components/shell/InspectorDrawer";
import {
  CollateralDrawer,
  formatMaxCollateralInput,
  isWithdrawExceedingBalance,
} from "../src/components/composer/CollateralDrawer";
import { CoachTour } from "../src/components/shell/CoachTour";

const ROOT = join(import.meta.dir, "..");
const Q64 = 1n << 64n;

function makeMarket(overrides: Partial<ExtendedMarketDto>): ExtendedMarketDto {
  return {
    marketId: 1,
    pubkey: "MktPk1111111111111111111111111111111111111",
    slabPubkey: "SlabPk111111111111111111111111111111111111",
    usdcVaultPubkey: "VaultPk11111111111111111111111111111111111",
    symbol: "SOL-PERP",
    title: "Solana Perpetual",
    instrumentKind: 0,
    riskGroupId: 0,
    marketStatus: 1,
    resolutionKind: 0,
    markPriceQ64: (185_000_000n * Q64).toString(),
    indexPriceQ64: (185_000_000n * Q64).toString(),
    parametricStrikeQ64: "0",
    expiryTsS: 0,
    ammScoreZQ64: "0",
    ammLEffQ64: (1_000n * Q64).toString(),
    ammL0Q64: (1_000n * Q64).toString(),
    ammDynamicFeeBps: 15,
    dEffMicroUsdc: "250000000000",
    openInterestLots: "4200",
    vaultConservationOk: true,
    totalVaultUsdcMicro: "500000000000",
    cashbackPoolMicroUsdc: "42500000",
    ...overrides,
  };
}

function makeMargin(overrides?: Partial<ExtendedMarginResponse>): ExtendedMarginResponse {
  return {
    marginPubkey: "MarginSelf11111111111111111111111111111111",
    owner: "OwnerSelf111111111111111111111111111111111",
    slot: 1420,
    usdcBalanceMicro: "25000000000",
    solLamports: "5000000000",
    jitosolLamports: "2500000000",
    lockedOrderUsdcMicro: "1500000000",
    openOrderCount: 2,
    perpPositions: [
      {
        slotIndex: 0,
        marketId: 1,
        riskGroupId: 0,
        baseLots: "-20",
        quoteEntryMicroUsdc: "0",
        entryMarkQ64: (184_000_000n * Q64).toString(),
        cachedMarkPriceQ64: (185_000_000n * Q64).toString(),
        lockedBidLots: "0",
        lockedAskLots: "0",
        realizedPnlMicro: "0",
        oiMultInitBps: 10_000,
        oiMultMaintBps: 10_000,
      },
    ],
    outcomePositions: [
      {
        slotIndex: 0,
        marketId: 3,
        riskGroupId: 0,
        yesLots: "120",
        noLots: "0",
        leverageMode: 1,
        collarFloorBps: 3_400,
        collarLiqBufferBps: 200,
        cachedMarkProbBps: 4_850,
      },
    ],
    span: {
      marginPubkey: "MarginSelf11111111111111111111111111111111",
      owner: "OwnerSelf111111111111111111111111111111111",
      slot: 1420,
      weightedCollateralInitMicro: "25000000000",
      weightedCollateralMaintMicro: "25000000000",
      jitosolApyBps: null,
      jitosolApySource: "fixture-no-accrual",
      unrealizedPnlMicro: "125000000",
      totalInitReqMicro: "420000000",
      totalMaintReqMicro: "250000000",
      healthInitQ64: ((25_000n * Q64) / 10_000n).toString(),
      healthMaintQ64: ((32_500n * Q64) / 10_000n).toString(),
      groups: [
        {
          riskGroupId: 0,
          spotPriceQ64: (185_000_000n * Q64).toString(),
          worstNodeLabel: "-r",
          scenarioPnlNodesMicro: [
            "-320000000",
            "-160000000",
            "0",
            "140000000",
            "260000000",
            "-210000000",
            "180000000",
            "-190000000",
            "210000000",
          ],
          oiMultiplierInitBps: 10_000,
          oiMultiplierMaintBps: 10_000,
          groupLossMaintMicro: "250000000",
        },
      ],
    },
    ...overrides,
  };
}

const perpMarket = makeMarket({
  marketId: 1,
  symbol: "SOL-PERP",
  title: "Solana Perpetual",
  instrumentKind: 0,
});

const binaryMarket = makeMarket({
  marketId: 3,
  symbol: "SOL-CLOSE-24H",
  title: "Will SOL close above target in 24h?",
  instrumentKind: 1,
  markPriceQ64: ((4_850n * Q64) / 10_000n).toString(),
  expiryTsS: Math.floor(Date.now() / 1000) + 86_400 * 2,
  ammLEffQ64: (750n * Q64).toString(),
  ammL0Q64: (1_000n * Q64).toString(),
  lpFeeApyBps: null,
  printJitoYield: {
    jitosolExchangeRateQ64: ((11_850n * Q64) / 10_000n).toString(),
    jitosolExchangeRateBps: 11_850,
    jitosolApyBps: null,
    jitosolApySource: "fixture-no-accrual",
    observationCount: 0,
    jitosolStakingApyBps: 0,
    baseMakerRebateBps: 0,
    effectiveRestingYieldApyBps: 0,
  },
});

const binaryWithObservedApy = makeMarket({
  marketId: 4,
  symbol: "FOMC-CUT-25",
  title: "Will the Fed cut rates by 25 bps?",
  instrumentKind: 1,
  markPriceQ64: ((6_200n * Q64) / 10_000n).toString(),
  expiryTsS: Math.floor(Date.now() / 1000) + 86_400 * 5,
  lpFeeApyBps: 1_240,
});

const sampleVaults: VaultSummaryDto[] = [
  {
    pubkey: "VaultBackstop11111111111111111111111111111",
    name: "Core Backstop Vault",
    vaultKind: 0,
    totalEquityMicroUsdc: "1200000000000",
    lockedExposureMicroUsdc: "180000000000",
    maxUtilizationBps: 7_500,
    maxSingleMarketCapBps: 3_000,
    maxGroupCapBps: 5_000,
    cooldownSeconds: 600,
    marketExposureMicroUsdc: ["0", "120000000000", "0", "60000000000"],
  },
];

describe("Stream V3-D: SpanStressCurveSvg (Noon & Midnight CSS tokens, Fritsch-Carlson path, >=12px text)", () => {
  test("renders monotone cubic path, zero hex literals, and >=12px SVG labels", () => {
    const margin = makeMargin();
    const separateNodes = [
      -420_000_000n,
      -210_000_000n,
      0n,
      0n,
      0n,
      -310_000_000n,
      0n,
      -290_000_000n,
      0n,
    ];
    const html = renderToStaticMarkup(
      React.createElement(SpanStressCurveSvg, {
        group: margin.span.groups[0],
        separatePnlNodesMicro: separateNodes,
        initialMarginMicro: 420_000_000n,
        maintMarginMicro: 250_000_000n,
        crossMarginSavedMicro: 140_000_000n,
        spotShockBps: 500,
        groupLabel: "SOL group",
      })
    );

    expect(html).toContain("<svg");
    expect(html).toMatch(/d="M [\d.-]+ [\d.-]+ C /);
    expect(html).toContain("var(--zenith)");
    expect(html).toContain("var(--nadir)");
    expect(html).toContain("var(--o1)");
    expect(html).toContain("var(--noon-focus)");
    expect(html).toContain("var(--warn)");
    expect(html).toContain("var(--fg-1)");
    expect(html).toContain("var(--fg-3)");
    expect(html).toContain("var(--surface-0)");
    expect(html).toContain("var(--surface-1)");
    expect(html).toContain("Cross-margin saves $140");
    // Foreground reference labels render AFTER the main curve path so fills/curve never occlude text
    const curveIdx = html.indexOf('stroke="var(--fg-1)"');
    const initLabelIdx = html.indexOf("Initial margin $420");
    const maintLabelIdx = html.indexOf("Liq Threshold $250");
    expect(curveIdx).toBeGreaterThan(-1);
    expect(initLabelIdx).toBeGreaterThan(curveIdx);
    expect(maintLabelIdx).toBeGreaterThan(curveIdx);
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(html).not.toMatch(/font-size="(?:[0-9]|1[01])"/i);
  });

  test("handles empty exposure, compact mode, and large savings badge width without overflow", () => {
    const emptyHtml = renderToStaticMarkup(
      React.createElement(SpanStressCurveSvg, { group: null, compact: true })
    );
    expect(emptyHtml).toContain("No active positions in this risk group");
    expect(emptyHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(buildMonotoneCubicPath([])).toBe("");
    expect(buildSpanNodesFromGroup(null).length).toBe(9);

    const largeSavingsHtml = renderToStaticMarkup(
      React.createElement(SpanStressCurveSvg, {
        group: makeMargin().span.groups[0],
        crossMarginSavedMicro: 1_250_000_000_000n,
      })
    );
    expect(largeSavingsHtml).toContain("Cross-margin saves $1,250,000");
    const rectMatch = largeSavingsHtml.match(/width="(\d+)" height="24" rx="4" fill="var\(--zenith-tint\)"/);
    expect(rectMatch).not.toBeNull();
    expect(Number(rectMatch![1])).toBeGreaterThan(226);
  });
});

describe("Stream V3-D: PortfolioSpace SSR & Risk Operations", () => {
  test("renders editorial Noon Vellum KPIs, RollingNum, continuous 6px health meter, 48px table, and 0x20 At-Risk monitor", () => {
    const atRisk: AtRiskAccountDto[] = [
      {
        marginPubkey: "OtherUnderwater1111111111111111111111111111",
        owner: "OtherOwner111111111111111111111111111111111",
        healthMaintBps: 9_200,
        equityMicroUsdc: "180000000",
        maintReqMicroUsdc: "200000000",
        breachedCollars: [
          {
            marketId: 3,
            symbol: "SOL-CLOSE-24H",
            slotIndex: 0,
            lots: "40",
            floorBps: 3_400,
            markProbBps: 3_500,
          },
        ],
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(PortfolioSpace, {
        markets: [perpMarket, binaryMarket],
        decodedMarkets: [],
        globalConfig: null,
        subaccounts: [],
        activeSubaccountId: 0,
        margin: makeMargin(),
        decodedMargin: null,
        lpPositions: [],
        vaults: sampleVaults,
        submitting: false,
        xrayMode: false,
        onChangeSubaccount: () => {},
        onOpenCollateral: () => {},
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
        onManageMicroSlab: async () => {},
        onChallengeDcr: async () => {},
        onFinalizeDcr: async () => {},
        onLiquidateCollarStop: async () => {},
        onRedeemOutcome: async () => {},
        onSettleContingentPerp: async () => {},
        onPartialLiquidate: async () => {},
        atRiskAccounts: atRisk,
      })
    );

    expect(html).toContain("Portfolio &amp; Risk");
    expect(html).toContain("btn-noon");
    expect(html).toContain("Deposit / Withdraw");
    expect(html).toContain("$25,125.00");
    expect(html).toContain("1 JitoSOL = 1.1850 SOL \u00B7 On-chain rate");
    expect(html).toContain("3.25\u00D7");
    expect(html).toContain('role="meter"');
    expect(html).toContain("space-table");
    expect(html).toContain("event-emblem");
    expect(html).toContain("v7-cad-blueprint");
    expect(html).toContain("Oracle &amp; Risk Settings");
    expect(html).not.toContain("ledger-scroll");
    expect(html).not.toContain("8.5%");
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    // V7 PortfolioSpace separates Keeper & Risk Settings onto the "keeper" tab
    const keeperHtml = renderToStaticMarkup(
      React.createElement(PortfolioSpace, {
        markets: [perpMarket, binaryMarket],
        decodedMarkets: [],
        globalConfig: null,
        subaccounts: [],
        activeSubaccountId: 0,
        margin: makeMargin(),
        decodedMargin: null,
        lpPositions: [],
        submitting: false,
        xrayMode: false,
        defaultTab: "keeper",
        onChangeSubaccount: () => {},
        onOpenCollateral: () => {},
        onManageMicroSlab: async () => {},
        onChallengeDcr: async () => {},
        onFinalizeDcr: async () => {},
        onLiquidateCollarStop: async () => {},
        onRedeemOutcome: async () => {},
        onSettleContingentPerp: async () => {},
        onPartialLiquidate: async () => {},
        atRiskAccounts: atRisk,
      })
    );
    expect(keeperHtml).toContain("Partial Liquidate");
    expect(keeperHtml).toContain("Trigger Stop SOL-CLOSE-24H");
    expect(keeperHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  test("handles warming null margin cleanly without NaN or crashes", () => {
    const html = renderToStaticMarkup(
      React.createElement(PortfolioSpace, {
        markets: [],
        decodedMarkets: [],
        globalConfig: null,
        subaccounts: [],
        activeSubaccountId: 0,
        margin: null,
        decodedMargin: null,
        lpPositions: [],
        vaults: [],
        submitting: false,
        xrayMode: false,
        onChangeSubaccount: () => {},
        onOpenCollateral: () => {},
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
        onManageMicroSlab: async () => {},
        onChallengeDcr: async () => {},
        onFinalizeDcr: async () => {},
        onLiquidateCollarStop: async () => {},
        onRedeemOutcome: async () => {},
        onSettleContingentPerp: async () => {},
      })
    );

    expect(html).toContain("Syncing");
    expect(html).toContain("No open perpetual or prediction positions");
    expect(html).not.toContain("NaN");
    expect(base58First8LeU64("11111111111111111111111111111111")).toBe(0n);
    expect(isMicroSlabCreator(null, "0x1")).toBe(false);
  });

  test("falls back to market mark when cachedMarkPriceQ64 is '0' and suppresses negative zero net equity", () => {
    const edgeMargin = makeMargin({
      perpPositions: [
        {
          slotIndex: 0,
          marketId: 1,
          riskGroupId: 0,
          baseLots: "10",
          quoteEntryMicroUsdc: "0",
          entryMarkQ64: (184_000_000n * Q64).toString(),
          cachedMarkPriceQ64: "0",
          lockedBidLots: "0",
          lockedAskLots: "0",
          realizedPnlMicro: "0",
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      span: {
        ...makeMargin().span,
        weightedCollateralMaintMicro: "0",
        unrealizedPnlMicro: "-1",
      },
    });
    const html = renderToStaticMarkup(
      React.createElement(PortfolioSpace, {
        markets: [perpMarket],
        decodedMarkets: [],
        globalConfig: null,
        subaccounts: [],
        activeSubaccountId: 0,
        margin: edgeMargin,
        decodedMargin: null,
        lpPositions: [],
        vaults: [],
        submitting: false,
        xrayMode: false,
        onChangeSubaccount: () => {},
        onOpenCollateral: () => {},
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
        onManageMicroSlab: async () => {},
        onChallengeDcr: async () => {},
        onFinalizeDcr: async () => {},
        onLiquidateCollarStop: async () => {},
        onRedeemOutcome: async () => {},
        onSettleContingentPerp: async () => {},
      })
    );

    expect(html).toContain("$185.00");
    expect(html).toContain("$0.00");
    expect(html).not.toContain("\u2212$0.00");
  });
});

describe("Stream V3-D: EarnSpace SSR (Honest Fee Rates & Protocol-Owned 0x05 Vaults)", () => {
  test("renders LuneGlyph, EventEmblem, honest Observing swap fees, observed APY, and non-withdrawable 0x05 copy", () => {
    const lpPositions: UserLpPositionDto[] = [
      {
        marketId: 3,
        ammShares: "250",
        shareOfPoolBps: 500,
        pendingUsdcMicro: "14500000",
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [perpMarket, binaryMarket, binaryWithObservedApy],
        lpPositions,
        vaults: sampleVaults,
        submitting: false,
        xrayMode: false,
        rpiOrderCountByMarket: { 1: 4, 3: 2 },
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
      })
    );

    expect(html).toContain("space-page-earn");
    expect(html).toContain("Earn &amp; Liquidity");
    expect(html).toContain("63\u00D7 Less LP Loss \u00B7 See Proof");
    expect(html).toContain("Prediction LP Pools");
    expect(html).toContain("lune-glyph");
    expect(html).toContain("event-emblem");
    expect(html).toContain("Tracking fees\u2026");
    expect(html).toContain("12.40%");
    expect(html).toContain("48.5% Yes");
    expect(html).toContain("Manage Liquidity");
    expect(html).toContain("earn-leff-svg");
    expect(html).not.toContain("ledger-scroll");
    expect(html).not.toMatch(/(?<!\d)8\.5%/);
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    // V7 EarnSpace risk-separates Retail Cashback (RPI) onto defaultTab="cashback"
    const cashbackHtml = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [perpMarket, binaryMarket, binaryWithObservedApy],
        lpPositions,
        vaults: sampleVaults,
        submitting: false,
        xrayMode: false,
        defaultTab: "cashback",
        rpiOrderCountByMarket: { 1: 4, 3: 2 },
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
      })
    );
    expect(cashbackHtml).toContain("Retail Fee Cashback");
    expect(cashbackHtml).toContain("Trade Protected Limits");
    expect(cashbackHtml).toContain("4 resting");
    expect(cashbackHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    // V7 EarnSpace risk-separates Protocol-Owned 0x05 Backstop Vaults onto defaultTab="backstop"
    const backstopHtml = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [perpMarket, binaryMarket, binaryWithObservedApy],
        lpPositions,
        vaults: sampleVaults,
        submitting: false,
        xrayMode: false,
        defaultTab: "backstop",
        rpiOrderCountByMarket: { 1: 4, 3: 2 },
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
      })
    );
    expect(backstopHtml).toContain(
      "Protocol-owned insurance pools that cover bad debt and boosted price floors."
    );
    expect(backstopHtml).toContain("Fund Vault");
    const vaultSection = backstopHtml.slice(backstopHtml.indexOf("vault-card"));
    expect(vaultSection).not.toContain("Withdraw");
    expect(backstopHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    expect(resolveVaultExposureMarketLabel(1, [perpMarket, binaryMarket])).toBe("SOL-PERP");
    expect(resolveVaultExposureMarketLabel(3, [perpMarket, binaryMarket])).toBe("SOL-CLOSE-24H");
    expect(resolveVaultExposureMarketLabel(19, [perpMarket, binaryMarket])).toBe("Market slot #19");
  });

  test("LP withdraw never silently drains ownShares on zero/empty/invalid/over-balance input and handles warming binaries honestly", () => {
    expect(resolveLpWithdrawShares("0", 100n).canWithdraw).toBe(false);
    expect(resolveLpWithdrawShares("", 100n).canWithdraw).toBe(false);
    expect(resolveLpWithdrawShares("abc", 100n)).toMatchObject({
      isInvalidInput: true,
      canWithdraw: false,
      withdrawAmount: 0n,
    });
    expect(resolveLpWithdrawShares("250", 100n)).toMatchObject({
      exceedsOwn: true,
      canWithdraw: false,
      withdrawAmount: 0n,
    });
    expect(resolveLpWithdrawShares("100", 100n)).toMatchObject({
      exceedsOwn: false,
      canWithdraw: true,
      withdrawAmount: 100n,
    });

    const warmingBinary = makeMarket({
      marketId: 9,
      symbol: "WARM-BIN",
      title: "Warming binary event",
      instrumentKind: 1,
      marketStatus: 1,
      markPriceQ64: "0",
    });
    const html = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [warmingBinary],
        lpPositions: [
          {
            marketId: 9,
            ammShares: "100",
            shareOfPoolBps: 200,
            pendingUsdcMicro: "0",
          },
        ],
        vaults: [],
        submitting: false,
        xrayMode: false,
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
      })
    );
    expect(html).toContain("Probability warming");
    expect(html).not.toContain("0.0% Yes");
    expect(html).toContain("Enter up to 100 shares (or click Max) to withdraw.");
    expect(html).toMatch(/disabled=""[^>]*>Withdraw Liquidity/);
  });
});

describe("Stream V3-D: ProofsSpace SSR", () => {
  test("renders Solar Noon Verify Live on Devnet CTA, 7 Devnet proof cards, 0 drift pill, and auto-expands highlightScenarioId and ?check= search", () => {
    const html = renderToStaticMarkup(
      React.createElement(ProofsSpace, {
        gatewayUrl: "http://127.0.0.1:4000",
        markets: [perpMarket, binaryMarket],
        xrayMode: true,
        highlightScenarioId: "executable-program",
      })
    );

    expect(html).toContain("space-page-proofs");
    expect(html).toContain("Solana Devnet Proofs");
    expect(html).toContain("btn-noon");
    expect(html).toContain("Verify Live on Devnet");
    expect(html).toContain("7 / 7 Verified (Sim)");
    expect(html).toContain("Solana Devnet");
    expect(html).toContain("Vault Diff: 0 \u00B5USDC");
    expect(html).toContain("Program on Solscan");
    expect(html).toContain("ALT on Solscan");
    expect(html).toContain("proof-ledger-link-cell");
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("check=executable-program");
    expect(html).toContain("cluster=devnet");
    expect(html).not.toContain("ledger-scroll");
    expect(html.replace(/Slot #[0-9,]+/g, "")).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const queryHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/proofs", ssrSearch: "check=spl-vault-custody" },
        React.createElement(ProofsSpace, {
          gatewayUrl: "http://127.0.0.1:4000",
          markets: [perpMarket, binaryMarket],
          xrayMode: true,
        })
      )
    );
    expect(queryHtml).toContain("check=spl-vault-custody");
  });
});

describe("Stream V3-D: InspectorDrawer, CollateralDrawer & CoachTour SSR", () => {
  const sampleActivity: ActivityEventDto[] = [
    {
      seq: 42,
      tsMs: 1_700_000_000_000,
      slot: 9812,
      marketId: 1,
      marketSymbol: "SOL-PERP",
      opcodeHex: "0x41",
      actionName: "BatchUpdateMarket",
      signerRole: "keeper",
      summary: "Keeper synced Pyth Lazer and cleared 2 RPI fills",
      cuEstimate: 38_000,
      driftMicroUsdc: "0",
    },
  ];

  test("InspectorDrawer renders Activity, Risk / SPAN, X-Ray (60 Clearing+Structured opcodes), honest CU formatting, and Proofs jump cleanly", () => {
    expect(MERIDIAN_OPCODE_REFERENCE.length).toBe(60);
    expect(activityRoleMeta("user").label).toBe("You");
    expect(activityRoleMeta("tee").label).toBe("TEE");
    expect(formatCuEstimate(0)).toBe("SVM");
    expect(formatCuEstimate(450)).toBe("450 CU");
    expect(formatCuEstimate(2_500)).toBe("2.5k CU");
    expect(formatCuEstimate(38_000)).toBe("38k CU");

    const actHtml = renderToStaticMarkup(
      React.createElement(InspectorDrawer, {
        open: true,
        tab: "activity",
        onChangeTab: () => {},
        onClose: () => {},
        market: perpMarket,
        margin: makeMargin(),
        dcr: null,
        receipts: [],
        activityEvents: sampleActivity,
        xrayMode: true,
        onToggleXray: () => {},
      })
    );
    expect(actHtml).toContain("inspector-drawer-content");
    expect(actHtml).toContain('role="tabpanel"');
    expect(actHtml).toContain("0x41");
    expect(actHtml).toContain("38k CU");
    expect(actHtml).toContain("slot #9812");
    expect(actHtml).toContain("drift 0 \u00B5USDC");
    expect(actHtml).toContain("Open Proofs");

    const riskHtml = renderToStaticMarkup(
      React.createElement(InspectorDrawer, {
        open: true,
        tab: "risk",
        onChangeTab: () => {},
        onClose: () => {},
        market: perpMarket,
        margin: makeMargin(),
        dcr: null,
        receipts: [],
        activityEvents: sampleActivity,
        xrayMode: false,
        onToggleXray: () => {},
      })
    );
    for (const lbl of ["\u2212Max", "\u2212Half", "+Half", "+Max", "Target 1\u2212", "Target 1+", "Target 2\u2212", "Target 2+"]) {
      expect(riskHtml).toContain(lbl);
    }

    const xrayHtml = renderToStaticMarkup(
      React.createElement(InspectorDrawer, {
        open: true,
        tab: "xray",
        onChangeTab: () => {},
        onClose: () => {},
        market: perpMarket,
        margin: makeMargin(),
        dcr: null,
        receipts: [],
        activityEvents: sampleActivity,
        xrayMode: true,
        onToggleXray: () => {},
      })
    );
    expect(xrayHtml).toContain("6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG");
    expect(xrayHtml).toContain("0x00");
    expect(xrayHtml).toContain("0x47");
    expect(xrayHtml).toContain("AtomicPairFlow");
    expect(xrayHtml).toContain("ManageMicroSlab");

    const closedHtml = renderToStaticMarkup(
      React.createElement(InspectorDrawer, {
        open: false,
        tab: "activity",
        onChangeTab: () => {},
        onClose: () => {},
        market: null,
        margin: null,
        dcr: null,
        receipts: [],
        xrayMode: false,
        onToggleXray: () => {},
      })
    );
    expect(closedHtml).toBe("");
  });

  test("CollateralDrawer renders centered modal, honest JitoSOL strip, negative-max clamp, form submit, and Solana Devnet faucet", () => {
    // Exact negative-max clamp verification
    expect(formatMaxCollateralInput(-5_000_000n, 0)).toBe("0");
    expect(formatMaxCollateralInput(-1n, 1)).toBe("0");
    expect(formatMaxCollateralInput(0n, 2)).toBe("0");
    expect(formatMaxCollateralInput(1_250_500n, 0)).toBe("1.2505");
    expect(formatMaxCollateralInput(2_500_000_000n, 1)).toBe("2.5");
    // Clicking Max on negative balance produces 0n and must NOT trigger false exceeds-balance alert
    expect(isWithdrawExceedingBalance(false, 0n, -5_000_000n)).toBe(false);
    expect(isWithdrawExceedingBalance(false, 1n, -5_000_000n)).toBe(true);
    expect(isWithdrawExceedingBalance(false, 100n, 100n)).toBe(false);
    expect(isWithdrawExceedingBalance(true, 999_999n, 100n)).toBe(false);

    const html = renderToStaticMarkup(
      React.createElement(CollateralDrawer, {
        open: true,
        onClose: () => {},
        usdcMicro: 25_000_000_000n,
        solLamports: 5_000_000_000n,
        jitosolLamports: 2_500_000_000n,
        subaccountId: 0,
        walletConnected: true,
        submitting: false,
        onSubmitCollateral: async () => {},
        onFaucetTopUp: async () => {},
        printJitoYield: binaryMarket.printJitoYield,
      })
    );
    expect(html).toContain("collateral-modal-content");
    expect(html).toContain("<form");
    expect(html).toContain("$25,000.00");
    expect(html).toContain("1 JitoSOL = 1.1850 SOL \u00B7 On-chain rate");
    expect(html).toContain("Solana Devnet Faucet");
    expect(html).toContain("Mint 10,000 Devnet Test USDC");
    expect(html).toContain("Mint Test Tokens");
    expect(html).toContain("btn-noon");
    expect(html).not.toContain("8.5%");
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const disconnectedHtml = renderToStaticMarkup(
      React.createElement(CollateralDrawer, {
        open: true,
        onClose: () => {},
        usdcMicro: 0n,
        solLamports: 0n,
        jitosolLamports: 0n,
        subaccountId: 0,
        walletConnected: false,
        submitting: false,
        onSubmitCollateral: async () => {},
        onFaucetTopUp: async () => {},
      })
    );
    expect(disconnectedHtml).toContain("Connect Wallet");
    expect(disconnectedHtml).not.toContain("Mint Test Tokens");

    const closedHtml = renderToStaticMarkup(
      React.createElement(CollateralDrawer, {
        open: false,
        onClose: () => {},
        usdcMicro: 0n,
        solLamports: 0n,
        jitosolLamports: 0n,
        subaccountId: 0,
        submitting: false,
        onSubmitCollateral: async () => {},
      })
    );
    expect(closedHtml).toBe("");
  });

  test("CoachTour renders floating popover with Noon/Midnight 3-step intro and Lucide icons", () => {
    const popoverHtml = renderToStaticMarkup(
      React.createElement(CoachTour, { variant: "popover" })
    );
    expect(popoverHtml).toContain("coach-tour-popover");
    expect(popoverHtml).toContain("Prediction Markets");
    expect(popoverHtml).toContain("1/3");
    expect(popoverHtml).toContain("<svg");
    expect(popoverHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const inlineHtml = renderToStaticMarkup(
      React.createElement(CoachTour, { variant: "inline" })
    );
    expect(inlineHtml).toContain("coach-tour-inline");
  });
});

describe("Stream V3-D: Static Hygiene Gate on All Owned Files", () => {
  const ownedFiles = [
    "src/styles/spaces.css",
    "src/components/spaces/PortfolioSpace.tsx",
    "src/components/spaces/SpanStressCurveSvg.tsx",
    "src/components/spaces/EarnSpace.tsx",
    "src/components/spaces/ProofsSpace.tsx",
    "src/components/shell/InspectorDrawer.tsx",
    "src/components/shell/CoachTour.tsx",
    "src/components/composer/CollateralDrawer.tsx",
  ];

  test("Zero hex literals, zero backdrop-filter blur, zero : any, zero hardcoded demo figures, zero inline color/fontFamily", () => {
    const hexRe = /#[0-9a-fA-F]{3,8}\b/;
    const blurRe = /backdrop-filter\s*:/i;
    const anyRe = /:\s*any\b|\bas\s+any\b/;
    const demoHardcodeRe = /\$200\b|\$196\b|8\.5%/;
    const inlineColorFontRe = /style=\{\{[^}]*\b(?:color|fontFamily)\b/;
    const forbiddenScrollRe = /height\s*:\s*100vh|ledger-scroll/i;

    for (const rel of ownedFiles) {
      const content = readFileSync(join(ROOT, rel), "utf8");
      expect(hexRe.test(content)).toBe(false);
      expect(blurRe.test(content)).toBe(false);
      expect(demoHardcodeRe.test(content)).toBe(false);
      expect(forbiddenScrollRe.test(content)).toBe(false);

      if (rel.endsWith(".tsx")) {
        expect(anyRe.test(content)).toBe(false);
        expect(inlineColorFontRe.test(content)).toBe(false);
      }
    }
  });

  test("spaces.css has zero pulsing/infinite animations, zero neon glow box-shadows, and WCAG-safe Noon hover tints", () => {
    const css = readFileSync(join(ROOT, "src/styles/spaces.css"), "utf8");
    expect(
      /@keyframes\s+pulse|pulse-dot|animation-iteration-count\s*:\s*infinite|box-shadow\s*:\s*0\s+0\s+\d+px/i.test(
        css
      )
    ).toBe(false);
    // Noon --warn hover tint must stay <= 10% over --surface-2 to clear 4.5:1 AA
    expect(css).toContain("color-mix(in oklab, var(--warn) 8%, var(--surface-2))");
    expect(css).not.toContain("color-mix(in oklab, var(--warn) 14%, var(--surface-2))");
  });

  test("Zero raw \\uXXXX escapes in JSX text nodes across all owned TSX files", () => {
    const stripStringsAndComments = (src: string): string =>
      src
        .replace(
          /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`/g,
          ""
        )
        .replace(/\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\\r\n])+\/[gimsuy]*/g, "");
    const rawUnicodeRe = /\\u[0-9a-fA-F]{4}/;
    for (const rel of ownedFiles) {
      if (!rel.endsWith(".tsx")) continue;
      const stripped = stripStringsAndComments(readFileSync(join(ROOT, rel), "utf8"));
      expect(rawUnicodeRe.test(stripped)).toBe(false);
    }
  });
});

describe("Stream V35-D: V3.5 Unboxed Headers, Paper-on-Vellum, Full-Width SPAN, Earn Ink & Proofs Hygiene", () => {
  test("spaces.css enforces unboxed canvas headers, Paper-on-Vellum cards, borderless wells, zero serif below 44px, auto-fit proof grid, and reduced-motion hover", () => {
    const css = readFileSync(join(ROOT, "src/styles/spaces.css"), "utf8");

    // Unboxed canvas page header
    expect(css).toMatch(/\.space-hero,\s*\.space-header\s*\{[^}]*background:\s*transparent;[^}]*border:\s*0;[^}]*box-shadow:\s*none;/s);
    expect(css).toMatch(/\.space-hero,\s*\.space-header\s*\{[^}]*padding:\s*4px 0 8px;/s);
    expect(css).not.toContain(".space-hero-graticule");

    // V7.2 Frontier-Lab Display Grotesque 38/42 page title and 16/24 lede with max-width 62ch (ZERO serif in spaces.css!)
    expect(css).toMatch(/\.space-title\s*\{[^}]*font-family:\s*var\(--font-sans\);[^}]*font-weight:\s*660;[^}]*font-size:\s*38px;[^}]*line-height:\s*42px;[^}]*letter-spacing:\s*-0\.04em;/s);
    expect(css).toMatch(/\.space-subtitle\s*\{[^}]*font-size:\s*16px;[^}]*line-height:\s*24px;[^}]*max-width:\s*62ch;/s);

    // ZERO literary serif anywhere in spaces.css
    const serifMatches = [...css.matchAll(/var\(--font-serif\)/g)];
    expect(serifMatches.length).toBe(0);
    expect(css).toMatch(/\.space-section-title\s*\{[^}]*font-family:\s*var\(--font-sans\);[^}]*font-weight:\s*600;[^}]*font-size:\s*20px;[^}]*line-height:\s*28px;[^}]*letter-spacing:\s*-0\.016em;/s);

    // V7.2 Architectural 1px solid var(--line-2) flat frames & borderless --surface-well inner blocks
    expect(css).toMatch(/\.proof-card\s*\{[^}]*border-radius:\s*var\(--r-card\);[^}]*background-color:\s*var\(--surface-2\);[^}]*border:\s*1px solid var\(--line-2\);[^}]*box-shadow:\s*none;/s);
    expect(css).toMatch(/\.space-well-grid-3\s*\{[^}]*border-radius:\s*var\(--r-well\);[^}]*background-color:\s*var\(--surface-well\);[^}]*border:\s*0;/s);

    // KPI baseline alignment & 6px continuous meter (no 24-dot health-meter)
    expect(css).toMatch(/\.space-kpi-head\s*\{[^}]*min-height:\s*28px;[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*space-between;/s);
    expect(css).toMatch(/\.meter-track\s*\{[^}]*height:\s*6px;/s);
    expect(css).toMatch(/\.meter-track-sm\s*\{[^}]*height:\s*5px;/s);
    expect(css).toMatch(/\.meter-fill-ink\s*\{[^}]*background-color:\s*var\(--fg-1\);/s);
    expect(css).not.toContain(".health-meter");
    expect(css).not.toContain(".health-seg");

    // Reduced-motion guarded hover lift, auto-fit proofs grid, solid ink CTA
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{[^}]*transform:\s*translateY\(-1px\);/s);
    expect(css).toMatch(/\.proof-grid\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(340px,\s*1fr\)\);/s);
    expect(css).toMatch(/\.btn-ink\s*\{[^}]*height:\s*var\(--h-md\);[^}]*background-color:\s*var\(--fg-1\);[^}]*color:\s*var\(--surface-2\);[^}]*box-shadow:\s*var\(--elev-cta\);/s);

    // Zero wdth rules and zero font-weight jumps on active segmented tabs
    expect(css).not.toMatch(/wdth/i);
    expect(css).not.toMatch(/\.space-seg-btn\.is-(?:active|zenith|nadir)\s*\{[^}]*font-weight\s*:/s);

    // Zero serif below 44px even at <= 640px mobile breakpoint
    expect(css).toMatch(/@media\s*\(max-width:\s*640px\)[\s\S]*\.space-title[\s\S]*font-family:\s*var\(--font-sans\);[\s\S]*font-size:\s*32px;/);
    // KPI baseline lock & form row input/button height parity & right-aligned proofs footer actions
    expect(css).toMatch(/\.space-kpi-head\s*\{[^}]*flex-wrap:\s*nowrap;/s);
    expect(css).toMatch(/\.kpi-num\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*min-height:\s*44px;/s);
    expect(css).toMatch(/\.vault-fund-row\s+\.btn[\s\S]*height:\s*var\(--ctl-lg\);/);
    expect(css).toMatch(/\.proof-card-footer-actions\s*\{[^}]*margin-left:\s*auto;/s);
  });

  test("SpanStressCurveSvg uses full-width 1080 SSR viewBox, ResizeObserver, --surface-2 pills, and safe left/right bounds for worstCallout", () => {
    const src = readFileSync(join(ROOT, "src/components/spaces/SpanStressCurveSvg.tsx"), "utf8");
    expect(src).toContain("ResizeObserver");

    // Left-edge worst node (-r, index 0)
    const leftWorstHtml = renderToStaticMarkup(
      React.createElement(SpanStressCurveSvg, {
        group: {
          ...makeMargin().span.groups[0]!,
          scenarioPnlNodesMicro: [
            "-498000000",
            "-210000000",
            "0",
            "120000000",
            "240000000",
            "-110000000",
            "130000000",
            "-90000000",
            "160000000",
          ],
        },
        initialMarginMicro: 420_000_000n,
        maintMarginMicro: 250_000_000n,
      })
    );
    expect(leftWorstHtml).toContain('viewBox="0 0 1080 296"');
    expect(leftWorstHtml).toContain('fill="var(--surface-2)"');
    expect(leftWorstHtml).toContain("Worst \u2212$498 at \u2212Max");
    // Check pill width >= 156 and x >= pad.left (74)
    const leftPillMatch = leftWorstHtml.match(
      /<rect x="([\d.]+)" y="[\d.]+" width="(\d+)" height="18" rx="4" fill="var\(--surface-2\)" class="span-pill-bg"><\/rect><text[^>]*>Worst \u2212\$498 at \u2212Max<\/text>/
    );
    expect(leftPillMatch).not.toBeNull();
    expect(Number(leftPillMatch![1])).toBeGreaterThanOrEqual(78);
    expect(Number(leftPillMatch![2])).toBeGreaterThanOrEqual(156);

    // Right-edge worst node (Target 2+, index 8) must stay strictly inside right plot bound (1080 - 24 = 1056)
    const rightWorstHtml = renderToStaticMarkup(
      React.createElement(SpanStressCurveSvg, {
        group: {
          ...makeMargin().span.groups[0]!,
          scenarioPnlNodesMicro: [
            "120000000",
            "80000000",
            "0",
            "-40000000",
            "-80000000",
            "100000000",
            "-120000000",
            "90000000",
            "-645000000",
          ],
        },
      })
    );
    const rightPillMatch = rightWorstHtml.match(
      /<rect x="([\d.]+)" y="[\d.]+" width="(\d+)" height="18" rx="4" fill="var\(--surface-2\)" class="span-pill-bg"><\/rect><text[^>]*>Worst \u2212\$645 at Target 2\+<\/text>/
    );
    expect(rightPillMatch).not.toBeNull();
    const rx = Number(rightPillMatch![1]);
    const rw = Number(rightPillMatch![2]);
    expect(rw).toBeGreaterThanOrEqual(156);
    expect(rx + rw).toBeLessThanOrEqual(1056);

    // Top-edge worst node (-Max near top with tiny init margin) must flip below initLabelY instead of overlapping
    const topCollisionHtml = renderToStaticMarkup(
      React.createElement(SpanStressCurveSvg, {
        group: {
          ...makeMargin().span.groups[0]!,
          scenarioPnlNodesMicro: [
            "-10000000",
            "0",
            "0",
            "0",
            "0",
            "0",
            "0",
            "0",
            "0",
          ],
        },
        initialMarginMicro: 10_000_000n,
      })
    );
    const initYMatch = topCollisionHtml.match(/<text[^>]*y="([\d.]+)"[^>]*>Initial margin \$10<\/text>/);
    const worstYMatch = topCollisionHtml.match(/<text[^>]*y="([\d.]+)"[^>]*>Worst \u2212\$10 at \u2212Max<\/text>/);
    expect(initYMatch).not.toBeNull();
    expect(worstYMatch).not.toBeNull();
    expect(Math.abs(Number(worstYMatch![1]) - Number(initYMatch![1]))).toBeGreaterThanOrEqual(18);
  });

  test("PortfolioSpace uses continuous 6px meter-track for Account Health and omits hero graticule", () => {
    const html = renderToStaticMarkup(
      React.createElement(PortfolioSpace, {
        markets: [perpMarket, binaryMarket],
        decodedMarkets: [],
        globalConfig: null,
        subaccounts: [],
        activeSubaccountId: 0,
        margin: makeMargin(),
        decodedMargin: null,
        lpPositions: [],
        vaults: sampleVaults,
        submitting: false,
        xrayMode: false,
        onChangeSubaccount: () => {},
        onOpenCollateral: () => {},
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
        onManageMicroSlab: async () => {},
        onChallengeDcr: async () => {},
        onFinalizeDcr: async () => {},
        onLiquidateCollarStop: async () => {},
        onRedeemOutcome: async () => {},
        onSettleContingentPerp: async () => {},
      })
    );
    expect(html).toContain('class="meter-track" role="meter"');
    expect(html).not.toContain("health-meter");
    expect(html).not.toContain("health-seg");
    expect(html).not.toContain("space-hero-graticule");
  });

  test("EarnSpace uses tonal Proof #1 CTA with zenith shield, inline SVG risk-reduction gauge, collapsed Manage Liquidity drawer, well preset chips, and solid ink CTA", () => {
    const html = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [perpMarket, binaryMarket, binaryWithObservedApy],
        lpPositions: [],
        vaults: sampleVaults,
        submitting: false,
        xrayMode: false,
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
      })
    );
    expect(html).toContain("btn btn-tonal");
    expect(html).toContain("tone-zenith");
    expect(html).not.toContain("btn-o1-tint");
    expect(html).not.toContain("chip-o1");
    expect(html).toContain('class="earn-leff-svg"');
    expect(html).toContain('fill="var(--fg-1)"');
    expect(html).toContain("Manage Liquidity");
    expect(html).toContain('class="v7-collapse" data-open="false"');
    expect(html).toContain("lp-preset-chip");
    expect(html).toContain("btn btn-ink");
    expect(html).not.toContain("space-hero-graticule");

    const backstopHtml = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [perpMarket, binaryMarket, binaryWithObservedApy],
        lpPositions: [],
        vaults: sampleVaults,
        submitting: false,
        xrayMode: false,
        defaultTab: "backstop",
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
      })
    );
    expect(backstopHtml).toContain("meter-svg");
    expect(backstopHtml).toContain('fill="var(--fg-1)"');
  });

  test("ProofsSpace renders Hero HalftoneSolvencySpecimen, 2 Swiss Specification Ledger tables, and tabular-nums hygiene", () => {
    const html = renderToStaticMarkup(
      React.createElement(ProofsSpace, {
        gatewayUrl: "http://127.0.0.1:4000",
        markets: [perpMarket, binaryMarket],
        xrayMode: true,
        highlightScenarioId: "executable-program",
      })
    );
    expect(html).not.toContain("space-hero-graticule");
    expect(html).toContain("v7-bayer-wrap");
    expect(html).toContain("v7-bayer-canvas");

    // Hero summary pills & ledger status cells stay InterVariable tabular-nums (.num, never .mono)
    const heroMatch = html.match(/<header class="space-hero proofs-hero-specimen">[\s\S]*?<\/header>/);
    expect(heroMatch).not.toBeNull();
    expect(heroMatch![0]).not.toMatch(/class="[^"]*\bchip\b[^"]*\bmono\b/);
    expect(html).not.toMatch(/class="[^"]*\bproof-ledger-status\b[^"]*\bmono\b/);
    expect(html).not.toMatch(/class="[^"]*\bmono\b[^"]*\bproof-ledger-status\b/);

    // 4 Swiss Specification Ledger tables (Protocol Proofs x2, Phase 2 Readiness, & 11-scenario Chaos Bench)
    const ledgerMatches = html.match(/class="proof-ledger"/g) ?? [];
    expect(ledgerMatches.length).toBe(4);
    expect(html).toContain("proof-ledger-toggle");
    expect(html).toContain("proof-ledger-status num");
    expect(html).toContain("Deterministic Fixture");
    expect(html).toContain("proof-ledger-link-cell");
    // X-ray block still exists when expanded
    expect(html).toContain("xray-block");
  });
});
