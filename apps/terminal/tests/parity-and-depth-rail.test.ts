import { describe, expect, test } from "bun:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
import {
  BROWSER_NAV_RISK_PRESETS,
  computeKaminoMarginfiBorrowPreview,
  computeNavOracleHaircutPreview,
  previewJupiterFourSurfaceRoute,
} from "@meridian/defi-adapters/browser-math";
import { DepthRailProvider, type DisclosureDepth } from "../src/hooks/useDepthRail";
import { LandingPage } from "../src/components/landing/LandingPage";
import { StructuredPage } from "../src/components/structured/StructuredPage";
import {
  PHASE1_CATALOG_PREVIEW,
  STRUCTURED_GOAL_TABS,
  computeStructuredPayoffCurve,
} from "../src/components/structured/structuredCatalog";
import { FairLaunchIndexPage } from "../src/components/launch/FairLaunchIndexPage";
import { FairGenesisArena } from "../src/components/launch/FairGenesisArena";
import { GraduationHud } from "../src/components/launch/GraduationHud";
import { EarnSpace, createInitialSafetyVaultFixtures } from "../src/components/spaces/EarnSpace";
import { ProofsSpace } from "../src/components/spaces/ProofsSpace";
import { PredictFeedPage } from "../src/components/predict/PredictFeedPage";
import { PredictEventPage } from "../src/components/predict/PredictEventPage";
import { StructuredNoteTicket } from "../src/components/structured/StructuredNoteTicket";
import { CollateralDrawer } from "../src/components/composer/CollateralDrawer";
import { SpectralRangeBar, type SpectralRangeSegment } from "../src/components/visuals/SpectralRangeBar";
import {
  OFFLINE_CHAOS_SCENARIOS,
  createOfflineDevnetProofs,
  createOfflineWorkspaceSnapshot,
  runOfflineChaosScenario,
} from "../src/engine/offlineWorkspaceFixtures";
import {
  GENESIS_TARGET_PERP,
  GENESIS_TARGET_PREDICTION,
  GENESIS_TARGET_SPOT,
  GENESIS_TARGET_STRUCTURED_NOTE,
  type GenesisPhase,
} from "../src/engine/stage3Types";
import {
  createInitialFairGenesisFixtures,
  GENESIS_PHASE_ABORTED,
  GENESIS_PHASE_INIT,
  GENESIS_PHASE_P1_CHALLENGE,
  GENESIS_PHASE_P1_OPEN,
  GENESIS_PHASE_P2_CCA,
  GENESIS_PHASE_SETTLED,
  GENESIS_PHASE_TEE_FALLBACK_REVEAL,
} from "../src/components/launch/launchData";
import {
  createInitialOfflineStore,
  createInitialStructuredSeries,
} from "../src/engine/stage3Fixtures";
import { resetStage3OfflineStore, submitStage3Action } from "../src/engine/stage3Client";

const OPCODE_HEX_RE = /\b0x[0-9a-fA-F]{2,}\b/g;
const DESK_BYTE_LEAK_RE = /\b(?:176B|131 KiB|9,264 B|184B)\b/;
const BYTE_LEAK_RE = /\b(?:176B|131 KiB|9,264 B|184B|64-State DP|slots|(?<!-)CCA(?!-)|TEE)\b/;

function renderWithDepth(depth: DisclosureDepth, ssrPath: string, node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      Router,
      { ssrPath },
      React.createElement(DepthRailProvider, { value: depth }, node)
    )
  );
}

describe("M6 Parity & Depth Rail: Simple / Desk / X-Ray Progressive Disclosure", () => {
  test("Simple mode hides opcodes (0x..), byte sizes, and .xray-block across core routes; X-Ray reveals full telemetry", () => {
    resetStage3OfflineStore();
    const snap = createOfflineWorkspaceSnapshot();
    const { auctions, receipts } = createInitialFairGenesisFixtures();
    const safetyFixtures = createInitialSafetyVaultFixtures();
    const noopAsync = async () => {};

    const renderLanding = (depth: DisclosureDepth) =>
      renderWithDepth(
        depth,
        "/",
        React.createElement(LandingPage, {
          markets: snap.markets,
          vaults: snap.vaults,
          health: snap.health,
          wsConnected: true,
          gatewayUrl: "http://127.0.0.1:4000",
          networkConfig: {
            mode: "devnet",
            label: "Solana Devnet",
            shortLabel: "Devnet",
            gatewayUrl: "http://127.0.0.1:4000",
            rpcUrl: "https://api.devnet.solana.com",
            programId: snap.demoAccounts.programId,
            lookupTableAddress: "8xLUT9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
            solscanProgramUrl: "https://solscan.io",
            solscanAltUrl: "https://solscan.io",
            devnetDeployed: true,
          },
          defaultPerpSlug: "sol-perp",
          proofsPassedCount: 7,
          proofsTotalCount: 7,
          hyperMarkets: snap.extras.hyperMarkets,
          totalEquityMicro: 25_000_000_000n,
          crossMarginSeparateMicro: 500_000_000n,
          crossMarginTogetherMicro: 310_000_000n,
          xrayMode: depth === "xray",
          onOpenCreateMarket: () => {},
          onSelectMarket: () => {},
        })
      );

    const landingSimple = renderLanding("simple");
    const landingDesk = renderLanding("desk");
    const landingXray = renderLanding("xray");
    expect(landingSimple.match(OPCODE_HEX_RE)).toBeNull();
    expect(landingSimple.replace(/<div class="sr-only"[\s\S]*?<\/div>/g, "")).not.toMatch(BYTE_LEAK_RE);
    expect(landingSimple).not.toContain("xray-block");
    expect(landingDesk).toContain("Hybrid CLOB + Binary Markets");
    expect(landingDesk).not.toMatch(DESK_BYTE_LEAK_RE);
    expect(landingXray).toContain("131 KiB Zero-Copy");
    expect(landingXray).toContain("0x00");
    expect(landingXray).toContain("0x48 LMSR + TEE");

    const structuredSimple = renderWithDepth(
      "simple",
      "/structured",
      React.createElement(StructuredPage, { slug: "shark-fin-sol", xrayMode: false })
    );
    const structuredXray = renderWithDepth(
      "xray",
      "/structured",
      React.createElement(StructuredPage, { slug: "shark-fin-sol", xrayMode: true })
    );
    expect(structuredSimple.match(OPCODE_HEX_RE)).toBeNull();
    expect(structuredSimple).not.toMatch(BYTE_LEAK_RE);
    expect(structuredSimple).not.toContain("xray-block");
    expect(structuredSimple.replace(/<[^>]+>/g, " ")).not.toContain("OptionSeriesState");
    expect(structuredXray).toContain("0x82");
    expect(structuredXray).toContain("0x83");
    expect(structuredXray).toContain("OptionSeriesState");

    const launchIndexSimple = renderWithDepth(
      "simple",
      "/launch",
      React.createElement(FairLaunchIndexPage, { xrayMode: false })
    );
    const launchIndexXray = renderWithDepth(
      "xray",
      "/launch",
      React.createElement(FairLaunchIndexPage, { xrayMode: true })
    );
    expect(launchIndexSimple.match(OPCODE_HEX_RE)).toBeNull();
    expect(launchIndexSimple).not.toMatch(BYTE_LEAK_RE);
    expect(launchIndexXray).toContain("VRF 176B Seal");

    for (const auctionSlug of ["fg-sol2-perp", "fg-jup-range", "fg-merd-spot"] as const) {
      for (const phase of [
        GENESIS_PHASE_P1_CHALLENGE,
        GENESIS_PHASE_P2_CCA,
        GENESIS_PHASE_SETTLED,
        GENESIS_PHASE_ABORTED,
      ] as const) {
        const arenaSimple = renderWithDepth(
          "simple",
          `/launch/${auctionSlug}`,
          React.createElement(FairGenesisArena, {
            auctionId: auctionSlug,
            xrayMode: false,
            initialAuctions: auctions,
            initialReceipts: receipts,
            initialPhaseOverride: phase,
          })
        );
        expect(arenaSimple.match(OPCODE_HEX_RE)).toBeNull();
        expect(arenaSimple).not.toMatch(BYTE_LEAK_RE);
      }
    }

    const proofsSimple = renderWithDepth(
      "simple",
      "/proofs",
      React.createElement(ProofsSpace, {
        gatewayUrl: "http://127.0.0.1:4000",
        markets: snap.markets,
        xrayMode: false,
      })
    );
    expect(proofsSimple.match(OPCODE_HEX_RE)).toBeNull();
    expect(proofsSimple).not.toMatch(BYTE_LEAK_RE);
    expect(proofsSimple).not.toContain("xray-block");

    const predictFeedSimple = renderWithDepth(
      "simple",
      "/predict",
      React.createElement(PredictFeedPage, {
        markets: snap.markets,
        hyperMarkets: snap.extras.hyperMarkets,
        activityEvents: snap.activityEvents,
        walletConnected: false,
        submitting: false,
        rebalancingSimplex: false,
        xrayMode: false,
        onConfirmQuickBet: noopAsync,
        onRebalanceSimplex: noopAsync,
      })
    );
    expect(predictFeedSimple.match(OPCODE_HEX_RE)).toBeNull();
    expect(predictFeedSimple).not.toMatch(BYTE_LEAK_RE);
    expect(predictFeedSimple).not.toContain("xray-block");

    const predictEventSimple = renderWithDepth(
      "simple",
      "/predict/sol-gt-185",
      React.createElement(PredictEventPage, {
        slug: "sol-gt-185",
        markets: snap.markets,
        margin: snap.margin,
        dcr: snap.dcrMarkets[0] ?? null,
        juniorTailVault: snap.vaults[0] ?? null,
        activityEvents: snap.activityEvents,
        hyperMarkets: snap.extras.hyperMarkets,
        walletConnected: false,
        submitting: false,
        rebalancingSimplex: false,
        xrayMode: false,
        onSelectMarket: () => {},
        onSubmitOrder: noopAsync,
        onSubmitAtomicPair: noopAsync,
        onRebalanceSimplex: noopAsync,
      })
    );
    expect(predictEventSimple.match(OPCODE_HEX_RE)).toBeNull();
    expect(predictEventSimple).not.toMatch(BYTE_LEAK_RE);
    expect(predictEventSimple).not.toContain("xray-block");

    const arenaXray = renderWithDepth(
      "xray",
      "/launch/fg-sol2-perp",
      React.createElement(FairGenesisArena, {
        auctionId: "fg-sol2-perp",
        xrayMode: true,
        initialAuctions: auctions,
        initialReceipts: receipts,
        initialPhaseOverride: GENESIS_PHASE_P1_CHALLENGE,
      })
    );
    expect(arenaXray).toContain("0x8C");
    expect(arenaXray).toContain("176B");

    const earnSimple = renderWithDepth(
      "simple",
      "/earn",
      React.createElement(EarnSpace, {
        markets: snap.markets,
        lpPositions: [],
        vaults: snap.vaults,
        submitting: false,
        xrayMode: false,
        defaultTab: "safety",
        trancheVaults: safetyFixtures.vaults,
        onProvidePmAmmLp: noopAsync,
        onFundVault: noopAsync,
      })
    );
    expect(earnSimple).not.toContain("xray-block");
    expect(earnSimple.match(OPCODE_HEX_RE)).toBeNull();
    expect(earnSimple).not.toMatch(BYTE_LEAK_RE);

    const earnSimpleCapInvalid = renderWithDepth(
      "simple",
      "/earn",
      React.createElement(EarnSpace, {
        markets: snap.markets,
        lpPositions: [],
        vaults: snap.vaults,
        submitting: false,
        xrayMode: false,
        defaultTab: "safety",
        trancheVaults: safetyFixtures.vaults.map((v, idx) =>
          idx === 1 ? { ...v, depositTvlCapMicro: undefined, capInvalid: true } : v
        ),
        onProvidePmAmmLp: noopAsync,
        onFundVault: noopAsync,
      })
    );
    expect(earnSimpleCapInvalid).toContain("Cap Invalid (Paused)");

    const earnXray = renderWithDepth(
      "xray",
      "/earn",
      React.createElement(EarnSpace, {
        markets: snap.markets,
        lpPositions: [],
        vaults: snap.vaults,
        submitting: false,
        xrayMode: true,
        defaultTab: "safety",
        trancheVaults: safetyFixtures.vaults,
        onProvidePmAmmLp: noopAsync,
        onFundVault: noopAsync,
      })
    );
    expect(earnXray).toContain("xray-block");
    expect(earnXray).toContain("0x4B CollateralExt");
    expect(earnXray).toContain("0x83");

    const hudSimple = renderWithDepth(
      "simple",
      "/launch/fg-sol2-perp",
      React.createElement(GraduationHud, {
        graduation: auctions[0]!.graduation,
        xrayMode: false,
      })
    );
    const hudXray = renderWithDepth(
      "xray",
      "/launch/fg-sol2-perp",
      React.createElement(GraduationHud, {
        graduation: auctions[0]!.graduation,
        xrayMode: true,
      })
    );
    expect(hudSimple.match(OPCODE_HEX_RE)).toBeNull();
    expect(hudXray).toContain("0.80");
  });
});

describe("M6 Parity: 14 Structured Templates, Options (0x4C/0x15), & 0x83 Observe", () => {
  test("Covers all 14 templates (0..=13), goal filter tabs, option strips, and offline 0x83 + option actions", async () => {
    resetStage3OfflineStore();
    const series = createInitialStructuredSeries();
    expect(series.length).toBe(14);
    const templateKinds = new Set(series.map((s) => s.templateKind));
    for (let k = 0; k <= 13; k += 1) {
      expect(templateKinds.has(k as never)).toBe(true);
    }

    expect(STRUCTURED_GOAL_TABS.map((t) => t.label)).toEqual([
      "All (14)",
      "Delta-Neutral",
      "Protected",
      "Covered",
      "Pro-Custom",
    ]);
    expect(PHASE1_CATALOG_PREVIEW.length).toBe(11);

    const simpleHtml = renderWithDepth(
      "simple",
      "/structured",
      React.createElement(StructuredPage, { slug: "mbasis-sol", xrayMode: false })
    );
    expect(simpleHtml).toContain("Option Series &amp; Volatility Legs");

    const html = renderWithDepth(
      "xray",
      "/structured",
      React.createElement(StructuredPage, { slug: "mbasis-sol", xrayMode: true })
    );
    expect(html).toContain("All 14 Templates Live (14 shown)");
    for (const s of series) {
      expect(html).toContain(s.institutionalName);
      const curve = computeStructuredPayoffCurve(s, 1_000, 12);
      expect(curve.length).toBe(13);
    }
    // OptionSeriesState (0x4C / 0x15) strip
    expect(html).toContain("Option Series (OptionSeriesState · 0x0A / 0x15 / 0x4C)");
    expect(html).toContain("Trade / Settle (0x4C)");
    expect(html).toContain("Mark / Expire (0x15)");
    expect(html).toContain("European");
    expect(html).toContain("Binary Digital");
    expect(html).toContain("Knock-In Barrier");

    const obsRes = await submitStage3Action(
      { kind: "observeAutocallOrBreaker", seriesId: 1, action: 1, fundingAprBps: -1200 },
      { preferOffline: true }
    );
    expect(obsRes.ok).toBe(true);
    expect(obsRes.opcodeHex).toBe("0x83");
    expect(obsRes.driftMicro).toBe("0");
  });

  test("StructuredNoteTicket open ExecutionSheet in Simple mode contains zero 184B or 64-State DP", async () => {
    const store = createInitialOfflineStore();
    const mbasis = store.structured.series[0]!;
    const act = (React as unknown as { act: (cb: () => void | Promise<void>) => Promise<void> }).act;
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevLoc = (globalThis as { location?: unknown }).location;
    const prevHist = (globalThis as { history?: unknown }).history;
    const prevNode = (globalThis as { Node?: unknown }).Node;
    const prevElem = (globalThis as { Element?: unknown }).Element;
    const prevHtmlElem = (globalThis as { HTMLElement?: unknown }).HTMLElement;
    const prevInputElem = (globalThis as { HTMLInputElement?: unknown }).HTMLInputElement;
    const prevSelectElem = (globalThis as { HTMLSelectElement?: unknown }).HTMLSelectElement;
    const prevTextareaElem = (globalThis as { HTMLTextAreaElement?: unknown }).HTMLTextAreaElement;
    const prevButtonElem = (globalThis as { HTMLButtonElement?: unknown }).HTMLButtonElement;
    const prevIframeElem = (globalThis as { HTMLIFrameElement?: unknown }).HTMLIFrameElement;
    const prevDialogElem = (globalThis as { HTMLDialogElement?: unknown }).HTMLDialogElement;
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

    class FakeNode {}
    class FakeElement extends FakeNode {}
    class FakeHTMLElement extends FakeElement {}
    class FakeHTMLInputElement extends FakeHTMLElement {}
    class FakeHTMLSelectElement extends FakeHTMLElement {}
    class FakeHTMLTextAreaElement extends FakeHTMLElement {}
    class FakeHTMLButtonElement extends FakeHTMLElement {}
    class FakeHTMLIFrameElement extends FakeHTMLElement {}
    class FakeHTMLDialogElement extends FakeHTMLElement {}

    type MinimalNode = FakeNode & {
      nodeType: number;
      nodeName: string;
      tagName?: string;
      parentNode: MinimalNode | null;
      childNodes: MinimalNode[];
      attributes: Map<string, string>;
      listeners: Map<string, Set<(e: unknown) => void>>;
      style: Record<string, string>;
      dataset: Record<string, string>;
      open?: boolean;
      value?: string;
      textContent: string;
      ownerDocument?: unknown;
      namespaceURI?: string;
      appendChild: (child: MinimalNode) => MinimalNode;
      insertBefore: (child: MinimalNode, ref: MinimalNode | null) => MinimalNode;
      removeChild: (child: MinimalNode) => MinimalNode;
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | null;
      removeAttribute: (k: string) => void;
      addEventListener: (t: string, fn: (e: unknown) => void) => void;
      removeEventListener: (t: string, fn: (e: unknown) => void) => void;
      dispatchEvent: (e: {
        type: string;
        bubbles?: boolean;
        preventDefault?: () => void;
        stopPropagation?: () => void;
        target?: unknown;
        currentTarget?: unknown;
      }) => boolean;
      showModal?: () => void;
      close?: () => void;
      focus?: () => void;
      querySelector?: (sel: string) => MinimalNode | null;
    };

    const serializeText = (node: MinimalNode): string => {
      if (node.nodeType === 3) return node.textContent;
      if (node.nodeType === 8) return "";
      if (node.childNodes.length === 0) return node.textContent;
      return node.childNodes.map(serializeText).join(" ");
    };

    const makeNode = (nodeType: number, nodeName: string, text = ""): MinimalNode => {
      const base =
        nodeType === 1
          ? nodeName === "DIALOG"
            ? new FakeHTMLDialogElement()
            : nodeName === "INPUT"
              ? new FakeHTMLInputElement()
              : nodeName === "SELECT"
                ? new FakeHTMLSelectElement()
                : nodeName === "TEXTAREA"
                  ? new FakeHTMLTextAreaElement()
                  : nodeName === "BUTTON"
                    ? new FakeHTMLButtonElement()
                    : new FakeHTMLElement()
          : new FakeNode();
      const n = Object.assign(base, {
        nodeType,
        nodeName,
        ...(nodeType === 1 ? { tagName: nodeName } : {}),
        parentNode: null as MinimalNode | null,
        childNodes: [] as MinimalNode[],
        attributes: new Map<string, string>(),
        listeners: new Map<string, Set<(e: unknown) => void>>(),
        style: {} as Record<string, string>,
        dataset: {} as Record<string, string>,
        textContent: text,
        appendChild(this: MinimalNode, child: MinimalNode) {
          if (child.parentNode) child.parentNode.removeChild(child);
          child.parentNode = this;
          this.childNodes.push(child);
          return child;
        },
        insertBefore(this: MinimalNode, child: MinimalNode, ref: MinimalNode | null) {
          if (child.parentNode) child.parentNode.removeChild(child);
          child.parentNode = this;
          const idx = ref ? this.childNodes.indexOf(ref) : -1;
          if (idx >= 0) this.childNodes.splice(idx, 0, child);
          else this.childNodes.push(child);
          return child;
        },
        removeChild(this: MinimalNode, child: MinimalNode) {
          const idx = this.childNodes.indexOf(child);
          if (idx >= 0) this.childNodes.splice(idx, 1);
          child.parentNode = null;
          return child;
        },
        setAttribute(this: MinimalNode, k: string, v: string) {
          this.attributes.set(k, String(v));
        },
        getAttribute(this: MinimalNode, k: string) {
          return this.attributes.get(k) ?? null;
        },
        removeAttribute(this: MinimalNode, k: string) {
          this.attributes.delete(k);
        },
        addEventListener(this: MinimalNode, t: string, fn: (e: unknown) => void) {
          let set = this.listeners.get(t);
          if (!set) {
            set = new Set();
            this.listeners.set(t, set);
          }
          set.add(fn);
        },
        removeEventListener(this: MinimalNode, t: string, fn: (e: unknown) => void) {
          this.listeners.get(t)?.delete(fn);
        },
        dispatchEvent(
          this: MinimalNode,
          evt: {
            type: string;
            bubbles?: boolean;
            preventDefault?: () => void;
            stopPropagation?: () => void;
            target?: unknown;
            currentTarget?: unknown;
          }
        ) {
          let stopped = false;
          const origStop = evt.stopPropagation;
          evt.stopPropagation = () => {
            stopped = true;
            origStop?.();
          };
          if (!evt.target) evt.target = this;
          let cur: MinimalNode | null = this;
          while (cur) {
            evt.currentTarget = cur;
            const set = cur.listeners.get(evt.type);
            if (set) {
              for (const fn of set) fn(evt);
            }
            if (stopped || evt.bubbles === false) break;
            cur = cur.parentNode;
          }
          return true;
        },
      }) as MinimalNode;
      if (nodeName === "SELECT") {
        Object.defineProperty(n, "options", {
          get() {
            return n.childNodes.filter((c) => c.tagName === "OPTION");
          },
        });
      }
      if (nodeName === "DIALOG") {
        n.open = false;
        n.showModal = () => {
          n.open = true;
        };
        n.close = () => {
          n.open = false;
        };
      }
      n.querySelector = (sel: string): MinimalNode | null => {
        const cls = sel.startsWith(".") ? sel.slice(1) : null;
        const testIdMatch = /^\[data-testid="([^"]+)"\]$/.exec(sel);
        const attrMatch = /^button\[type="([^"]+)"\]$/.exec(sel);
        const tag = cls || testIdMatch || attrMatch ? null : sel.toUpperCase();
        for (const ch of n.childNodes) {
          const classAttr = ch.attributes.get("class") ?? "";
          if (
            (cls && classAttr.split(/\s+/).includes(cls)) ||
            (testIdMatch && ch.attributes.get("data-testid") === testIdMatch[1]) ||
            (attrMatch && ch.tagName === "BUTTON" && ch.attributes.get("type") === attrMatch[1]) ||
            (tag && ch.tagName === tag)
          ) {
            return ch;
          }
          const deeper = ch.querySelector?.(sel) ?? null;
          if (deeper) return deeper;
        }
        return null;
      };
      return n;
    };

    const fakeDoc: {
      nodeType: number;
      documentElement: MinimalNode;
      body: MinimalNode;
      visibilityState: string;
      activeElement: null;
      defaultView: unknown;
      createElement: (tag: string) => MinimalNode;
      createElementNS: (_ns: string, tag: string) => MinimalNode;
      createTextNode: (text: string) => MinimalNode;
      createComment: (text: string) => MinimalNode;
      addEventListener: () => void;
      removeEventListener: () => void;
    } = {
      nodeType: 9,
      documentElement: makeNode(1, "HTML"),
      body: makeNode(1, "BODY"),
      visibilityState: "visible",
      activeElement: null,
      defaultView: null,
      createElement(tag: string) {
        const el = makeNode(1, tag.toUpperCase());
        el.ownerDocument = fakeDoc;
        return el;
      },
      createElementNS(_ns: string, tag: string) {
        const el = makeNode(1, tag.toUpperCase());
        el.ownerDocument = fakeDoc;
        return el;
      },
      createTextNode(text: string) {
        const t = makeNode(3, "#text", text);
        t.ownerDocument = fakeDoc;
        return t;
      },
      createComment(text: string) {
        const c = makeNode(8, "#comment", text);
        c.ownerDocument = fakeDoc;
        return c;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    const fakeWin = {
      document: fakeDoc,
      event: undefined,
      location: { pathname: "/predict/ecosystem-bracket-32", search: "", hash: "", href: "http://localhost/predict/ecosystem-bracket-32" },
      history: { state: null, replaceState() {}, pushState() {} },
      Node: FakeNode,
      Element: FakeElement,
      HTMLElement: FakeHTMLElement,
      HTMLInputElement: FakeHTMLInputElement,
      HTMLSelectElement: FakeHTMLSelectElement,
      HTMLTextAreaElement: FakeHTMLTextAreaElement,
      HTMLButtonElement: FakeHTMLButtonElement,
      HTMLIFrameElement: FakeHTMLIFrameElement,
      HTMLDialogElement: FakeHTMLDialogElement,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      addEventListener() {},
      removeEventListener() {},
      CSS: { supports: () => false },
    };
    fakeDoc.defaultView = fakeWin;
    fakeDoc.documentElement.ownerDocument = fakeDoc;
    fakeDoc.body.ownerDocument = fakeDoc;

    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as unknown as { Node: unknown }).Node = FakeNode;
    (globalThis as unknown as { Element: unknown }).Element = FakeElement;
    (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = FakeHTMLElement;
    (globalThis as unknown as { HTMLInputElement: unknown }).HTMLInputElement = FakeHTMLInputElement;
    (globalThis as unknown as { HTMLSelectElement: unknown }).HTMLSelectElement = FakeHTMLSelectElement;
    (globalThis as unknown as { HTMLTextAreaElement: unknown }).HTMLTextAreaElement = FakeHTMLTextAreaElement;
    (globalThis as unknown as { HTMLButtonElement: unknown }).HTMLButtonElement = FakeHTMLButtonElement;
    (globalThis as unknown as { HTMLIFrameElement: unknown }).HTMLIFrameElement = FakeHTMLIFrameElement;
    (globalThis as unknown as { HTMLDialogElement: unknown }).HTMLDialogElement = FakeHTMLDialogElement;
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    (globalThis as unknown as { window: unknown }).window = fakeWin;
    (globalThis as unknown as { location: unknown }).location = fakeWin.location;
    (globalThis as unknown as { history: unknown }).history = fakeWin.history;

    let root: ReturnType<typeof createRoot> | null = null;
    let predictRoot: ReturnType<typeof createRoot> | null = null;
    try {
      const container = fakeDoc.createElement("DIV");
      fakeDoc.body.appendChild(container);
      root = createRoot(container as unknown as Element);
      const mountedRoot = root;

      act(() => {
        mountedRoot.render(
          React.createElement(
            DepthRailProvider,
            { value: "simple" },
            React.createElement(StructuredNoteTicket, {
              series: mbasis,
              receipt: store.structured.receipts[0] ?? null,
              usdcBalanceMicro: 100_000_000_000n,
              depositUsd: 10_000,
              onChangeDepositUsd: () => {},
              rfqQuote: null,
              submitting: false,
              xrayMode: false,
              onSubmitAction: async () => ({
                ok: true,
                opcodeHex: "0x82",
                signature: "SimSig",
                slot: 1,
                cuEstimate: 145_000,
                driftMicro: "0",
                source: "offline-sim",
                summary: "Minted",
              }),
            })
          )
        );
      });

      const formNode = container.querySelector?.(".structured-ticket-form");
      expect(formNode).not.toBeNull();
      act(() => {
        const submitBtn = formNode?.querySelector?.("button[type=\"submit\"]") ?? null;
        if (submitBtn) {
          submitBtn.dispatchEvent({ type: "click", target: submitBtn, preventDefault: () => {} });
        }
        formNode?.dispatchEvent({ type: "submit", target: formNode, preventDefault: () => {} });
      });

      const dialogNode = container.querySelector?.("dialog");
      expect(dialogNode).not.toBeNull();
      const sheetText = dialogNode ? serializeText(dialogNode) : "";
      expect(sheetText).toContain("Execution Venue");
      expect(sheetText).toContain("Instant Pool Quote");
      expect(sheetText).not.toMatch(/\b(?:184B|64-State DP)\b/);
      expect(sheetText.match(OPCODE_HEX_RE)).toBeNull();

      act(() => {
        mountedRoot.unmount();
      });
      root = null;

      // Verify PredictEventPage in Desk mode on hm.eventId === 2 exposes all 6 0x08 mode buttons
      // and forwards eventId: 2 + marketId: "2" when clicked.
      const snap = createOfflineWorkspaceSnapshot();
      const capturedResolveCalls: Array<{
        eventId: number;
        marketId?: string | number;
        mode: number;
        outcomeIdx: number;
        winningOutcomeIdx?: number;
      }> = [];
      const predictDeskHtml = renderWithDepth(
        "desk",
        "/predict/ecosystem-bracket-32",
        React.createElement(PredictEventPage, {
          slug: "ecosystem-bracket-32",
          markets: snap.markets,
          margin: snap.margin,
          dcr: snap.dcrMarkets[0] ?? null,
          juniorTailVault: snap.vaults[0] ?? null,
          activityEvents: snap.activityEvents,
          hyperMarkets: snap.extras.hyperMarkets,
          walletConnected: true,
          submitting: false,
          rebalancingSimplex: false,
          xrayMode: false,
          onSelectMarket: () => {},
          onSubmitOrder: async () => {},
          onSubmitAtomicPair: async () => {},
          onRebalanceSimplex: async () => {},
          onResolveOrEliminateHyperSimplex: async (args) => {
            capturedResolveCalls.push(args);
          },
        })
      );
      for (let mode = 0; mode <= 5; mode += 1) {
        expect(predictDeskHtml).toContain(`data-testid="hyper-mode-${mode}-btn"`);
      }

      const predictContainer = fakeDoc.createElement("DIV");
      fakeDoc.body.appendChild(predictContainer);
      predictRoot = createRoot(predictContainer as unknown as Element);
      const mountedPredictRoot = predictRoot;
      act(() => {
        mountedPredictRoot.render(
          React.createElement(
            Router,
            { ssrPath: "/predict/ecosystem-bracket-32" },
            React.createElement(
              DepthRailProvider,
              { value: "desk" },
              React.createElement(PredictEventPage, {
                slug: "ecosystem-bracket-32",
                outcomeParam: "1",
                markets: snap.markets,
                margin: snap.margin,
                dcr: snap.dcrMarkets[0] ?? null,
                juniorTailVault: snap.vaults[0] ?? null,
                activityEvents: snap.activityEvents,
                hyperMarkets: snap.extras.hyperMarkets,
                walletConnected: true,
                submitting: false,
                rebalancingSimplex: false,
                xrayMode: false,
                onSelectMarket: () => {},
                onSubmitOrder: async () => {},
                onSubmitAtomicPair: async () => {},
                onRebalanceSimplex: async () => {},
                onResolveOrEliminateHyperSimplex: async (args) => {
                  capturedResolveCalls.push(args);
                },
              })
            )
          )
        );
      });

      const mode0Btn = predictContainer.querySelector?.('[data-testid="hyper-mode-0-btn"]');
      expect(mode0Btn).not.toBeNull();
      await act(async () => {
        mode0Btn?.dispatchEvent({ type: "click", target: mode0Btn, preventDefault: () => {} });
        await Promise.resolve();
      });
      expect(capturedResolveCalls.length).toBe(1);
      expect(capturedResolveCalls[0]?.eventId).toBe(2);
      expect((capturedResolveCalls[0] as { marketId?: string | number })?.marketId).toBe("2");
      expect(capturedResolveCalls[0]?.mode).toBe(0);

      act(() => {
        mountedPredictRoot.unmount();
      });
      predictRoot = null;
    } finally {
      if (root) {
        try {
          act(() => {
            root?.unmount();
          });
        } catch {
          // ignore cleanup errors on failed mount
        }
      }
      if (predictRoot) {
        try {
          act(() => {
            predictRoot?.unmount();
          });
        } catch {
          // ignore cleanup errors on failed mount
        }
      }
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      (globalThis as unknown as { Node: unknown }).Node = prevNode;
      (globalThis as unknown as { Element: unknown }).Element = prevElem;
      (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = prevHtmlElem;
      (globalThis as unknown as { HTMLInputElement: unknown }).HTMLInputElement = prevInputElem;
      (globalThis as unknown as { HTMLSelectElement: unknown }).HTMLSelectElement = prevSelectElem;
      (globalThis as unknown as { HTMLTextAreaElement: unknown }).HTMLTextAreaElement = prevTextareaElem;
      (globalThis as unknown as { HTMLButtonElement: unknown }).HTMLButtonElement = prevButtonElem;
      (globalThis as unknown as { HTMLIFrameElement: unknown }).HTMLIFrameElement = prevIframeElem;
      (globalThis as unknown as { HTMLDialogElement: unknown }).HTMLDialogElement = prevDialogElem;
      (globalThis as unknown as { document: unknown }).document = prevDoc;
      (globalThis as unknown as { window: unknown }).window = prevWin;
      (globalThis as unknown as { location: unknown }).location = prevLoc;
      (globalThis as unknown as { history: unknown }).history = prevHist;
    }
  });
});

describe("M6 Parity: All 4 Fair-Genesis TargetKinds & Phases 0..6", () => {
  test("Renders Spot (0), Perp (1), Prediction (2), StructuredNote (3) and Phases 0..6 cleanly", () => {
    const { auctions, receipts } = createInitialFairGenesisFixtures();
    const kinds = new Set(auctions.map((a) => a.targetKind));
    expect(kinds.has(GENESIS_TARGET_SPOT)).toBe(true);
    expect(kinds.has(GENESIS_TARGET_PERP)).toBe(true);
    expect(kinds.has(GENESIS_TARGET_PREDICTION)).toBe(true);
    expect(kinds.has(GENESIS_TARGET_STRUCTURED_NOTE)).toBe(true);

    const indexHtml = renderWithDepth(
      "desk",
      "/launch",
      React.createElement(FairLaunchIndexPage, { xrayMode: false })
    );
    expect(indexHtml).toContain("Spot Token");
    expect(indexHtml).toContain("Perpetual");
    expect(indexHtml).toContain("Prediction Market");
    expect(indexHtml).toContain("Structured Note");

    const allPhases: readonly GenesisPhase[] = [
      GENESIS_PHASE_INIT,
      GENESIS_PHASE_P1_OPEN,
      GENESIS_PHASE_P1_CHALLENGE,
      GENESIS_PHASE_P2_CCA,
      GENESIS_PHASE_SETTLED,
      GENESIS_PHASE_ABORTED,
      GENESIS_PHASE_TEE_FALLBACK_REVEAL,
    ];
    for (const phase of allPhases) {
      const phaseHtml = renderWithDepth(
        "desk",
        "/launch/fg-sol2-perp",
        React.createElement(FairGenesisArena, {
          auctionId: "fg-sol2-perp",
          xrayMode: false,
          initialAuctions: auctions,
          initialReceipts: receipts,
          initialPhaseOverride: phase,
        })
      );
      expect(phaseHtml).toContain("launch-arena-page");
      expect(phaseHtml).toContain("SOL2-PERP");
    }
  });
});

describe("M6 Parity: 4-Layer MTUVE, 0x4B CollateralExt & @meridian/defi-adapters/browser-math", () => {
  test("Verifies 4 MTUVE layers order, 0x4B CollateralExt, and pure-integer DeFi LTV & Jupiter route math", () => {
    const fixtures = createInitialSafetyVaultFixtures();
    const html = renderWithDepth(
      "xray",
      "/earn",
      React.createElement(EarnSpace, {
        markets: [],
        lpPositions: [],
        vaults: [],
        submitting: false,
        xrayMode: true,
        defaultTab: "safety",
        trancheVaults: fixtures.vaults,
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
      })
    );

    const ladderStart = html.indexOf('class="vault-ladder"');
    expect(ladderStart).toBeGreaterThan(-1);
    const ladderHtml = html.slice(ladderStart);
    const sitgIdx = ladderHtml.indexOf("SITG");
    const mtailIdx = ladderHtml.indexOf("mTAIL");
    const mlpIdx = ladderHtml.indexOf("mLP");
    const seniorIdx = ladderHtml.indexOf("mUSD-Senior");
    expect(sitgIdx).toBeGreaterThan(-1);
    expect(mtailIdx).toBeGreaterThan(sitgIdx);
    expect(mlpIdx).toBeGreaterThan(mtailIdx);
    expect(seniorIdx).toBeGreaterThan(mlpIdx);
    expect(html).toContain("Layer 0 · Protocol Buffer");
    expect(html).toContain("Layer 1 · First-Loss");
    expect(html).toContain("Layer 2 · Delta-Hedged");
    expect(html).toContain("Layer 3 · ADL-Exempt");

    // 0x4B CollateralExt drawer
    const drawerHtml = renderToStaticMarkup(
      React.createElement(CollateralDrawer, {
        open: true,
        onClose: () => {},
        usdcMicro: 5_000_000_000n,
        solLamports: 2_000_000_000n,
        jitosolLamports: 0n,
        subaccountId: 0,
        submitting: false,
        xrayMode: true,
        onSubmitCollateral: async () => {},
      })
    );
    expect(drawerHtml).toContain("SPL Vaults &amp; Notes (0x4B)");

    // @meridian/defi-adapters/browser-math LTV / haircut / Jupiter 4-surface checks
    expect(BROWSER_NAV_RISK_PRESETS["mUSD-Senior"].externalLtvBps).toBe(8_500);
    expect(BROWSER_NAV_RISK_PRESETS["mBASIS-SOL"].externalLtvBps).toBe(8_000);
    expect(BROWSER_NAV_RISK_PRESETS.mLP.externalLtvBps).toBe(6_000);
    expect(BROWSER_NAV_RISK_PRESETS.ETN.externalLtvBps).toBe(5_500);
    expect(BROWSER_NAV_RISK_PRESETS.mTAIL.externalLtvBps).toBe(0);

    const navPreview = computeNavOracleHaircutPreview({
      assetKind: "mUSD-Senior",
      sharesAtomic: 10_000_000_000n, // 10,000 shares @ $1.00
      navPerShareMicro: 1_000_000n,
      inStressMode: false,
    });
    expect(navPreview.collateralExtLtvBps).toBe(9_000);
    expect(navPreview.maxInternalMarginCreditMicro).toBe(9_000_000_000n);

    const borrowPreview = computeKaminoMarginfiBorrowPreview({
      protocol: "Kamino",
      collaterals: [
        {
          assetKind: "mUSD-Senior",
          sharesAtomic: 10_000_000_000n,
          navPerShareMicro: 1_000_000n,
        },
      ],
      existingDebtMicro: 4_500_000_000n,
      proposedBorrowMicro: 1_500_000_000n,
      inStressMode: false,
    });
    expect(borrowPreview.isBorrowAllowed).toBe(true);
    expect(borrowPreview.maxBorrowCapacityMicro).toBe(8_500_000_000n);
    expect(borrowPreview.remainingBorrowHeadroomMicro).toBe(2_500_000_000n);

    const jupRoute = previewJupiterFourSurfaceRoute({
      surface: "STRUCTURED_SERIES",
      amountInMicro: 2_500_000_000n,
      refUnitPriceMicro: 1_024_800n,
      surfaceDepthMicro: 12_840_000_000_000n,
      feeBps: 15,
      slippageBps: 50,
    });
    expect(jupRoute.netOutMicro).toBeGreaterThan(0n);
    expect(jupRoute.minOutMicro).toBeLessThanOrEqual(jupRoute.netOutMicro);
  });
});

describe("M6 Parity: 2..64 Hyper-Simplex & SpectralRangeBar SVG Proportional Bounds", () => {
  test("SpectralRangeBar lays out n = 2, 12, 32, 64 outcomes inside 600px viewBox with zero overflow or zenith/nadir leak", () => {
    for (const count of [2, 12, 32, 64] as const) {
      const segments: SpectralRangeSegment[] = Array.from({ length: count }, (_, idx) => ({
        id: `seg-${idx}`,
        label: `Outcome ${idx + 1}`,
        probability: 1 / count,
        liquidityUsd: 10_000 / count,
        colorIndex: idx,
        hasPosition: idx === 0,
      }));

      const simpleSvg = renderToStaticMarkup(
        React.createElement(SpectralRangeBar, {
          segments,
          xrayMode: false,
          onSelect: () => {},
        })
      );
      expect(simpleSvg).toContain(`${count} OUTCOMES`);
      expect(simpleSvg).toContain("Total 100.0%");
      expect(simpleSvg).not.toContain("--zenith");
      expect(simpleSvg).not.toContain("--nadir");

      const xraySvg = renderToStaticMarkup(
        React.createElement(SpectralRangeBar, {
          segments,
          xrayMode: true,
          onSelect: () => {},
        })
      );
      expect(xraySvg).toContain("{Σp = 100.0%}");

      // Parse segment fill <rect> geometry inside each <g class="v7-spectral-seg ...">
      const segRects = [
        ...simpleSvg.matchAll(/<g class="v7-spectral-seg[^"]*"[^>]*>[\s\S]*?<rect x="([^"]+)" y="[^"]+" width="([^"]+)"/g),
      ];
      expect(segRects.length).toBe(count);

      let prevRight = 5.5;
      for (const match of segRects) {
        const x = Number(match[1]);
        const w = Number(match[2]);
        expect(Number.isFinite(x)).toBe(true);
        expect(Number.isFinite(w)).toBe(true);
        expect(x).toBeGreaterThanOrEqual(6);
        expect(w).toBeGreaterThanOrEqual(1);
        expect(x).toBeGreaterThan(prevRight);
        expect(x + w).toBeLessThanOrEqual(596);
        prevRight = x + w - 0.01;
      }
    }
  });
});

describe("M6 Parity: 11-Scenario Chaos Bench & Deterministic Offline Workspace Snapshot", () => {
  test("createOfflineWorkspaceSnapshot hydrates deterministically and all 11 Chaos scenarios pass with 0 µUSDC drift", async () => {
    const snapA = createOfflineWorkspaceSnapshot();
    const snapB = createOfflineWorkspaceSnapshot();
    expect(snapA.markets.length).toBe(snapB.markets.length);
    expect(snapA.vaults.length).toBe(snapB.vaults.length);
    expect(snapA.health.conservationDriftMicro).toBe("0");
    expect(snapA.extras.hyperMarkets.some((h) => h.nOutcomes === 12)).toBe(true);
    expect(snapA.extras.hyperMarkets.some((h) => h.nOutcomes === 32)).toBe(true);
    expect(snapA.extras.optionSeries.length).toBe(3);

    const proofs = createOfflineDevnetProofs();
    expect(proofs.passedCount).toBe(7);
    expect(proofs.totalCount).toBe(7);
    expect(proofs.vaultDriftMicroUsdc).toBe("0");

    expect(OFFLINE_CHAOS_SCENARIOS.length).toBe(11);
    for (const sc of OFFLINE_CHAOS_SCENARIOS) {
      const res = await runOfflineChaosScenario(sc.id);
      expect(res.passed).toBe(true);
      expect(res.driftMicroUsdc).toBe("0");
      expect(res.vaultOk).toBe(true);
      expect(res.opcodesExecuted.length).toBeGreaterThan(0);
      expect(res.steps.length).toBeGreaterThan(0);
    }
  });
});
