import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";

export type DisclosureDepth = "simple" | "desk" | "xray";

const STORAGE_DEPTH_KEY = "meridian:depth-rail";
const DEPTH_ORDER: readonly DisclosureDepth[] = ["simple", "desk", "xray"];

function readInitialDepth(): DisclosureDepth {
  if (typeof window === "undefined") return "simple";
  try {
    const raw = window.localStorage.getItem(STORAGE_DEPTH_KEY);
    if (raw === "simple" || raw === "desk" || raw === "xray") {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return "simple";
}

function writeStoredDepth(depth: DisclosureDepth): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_DEPTH_KEY, depth);
  } catch {
    // ignore storage errors
  }
}

export interface DepthRailContextValue {
  hasProvider: boolean;
  depth: DisclosureDepth;
  setDepth: (next: DisclosureDepth) => void;
  cycleDepth: () => void;
  isSimple: boolean;
  isDesk: boolean;
  isXray: boolean;
  /** Backwards-compatible alias: `true` strictly when `depth === "xray"`. */
  xrayMode: boolean;
  setXrayMode: (next: boolean) => void;
}

const DEFAULT_VALUE: DepthRailContextValue = {
  hasProvider: false,
  depth: "simple",
  setDepth: () => {},
  cycleDepth: () => {},
  isSimple: true,
  isDesk: false,
  isXray: false,
  xrayMode: false,
  setXrayMode: () => {},
};

const DepthRailContext = createContext<DepthRailContextValue>(DEFAULT_VALUE);

export interface DepthRailProviderProps {
  children: React.ReactNode;
  /** Optional controlled depth value. */
  value?: DisclosureDepth;
  /** Optional controlled change callback. */
  onChange?: (next: DisclosureDepth) => void;
}

export const DepthRailProvider: React.FC<DepthRailProviderProps> = ({
  children,
  value,
  onChange,
}) => {
  const [internalDepth, setInternalDepth] = useState<DisclosureDepth>(readInitialDepth);
  const depth = value ?? internalDepth;

  const setDepth = useCallback(
    (next: DisclosureDepth) => {
      if (value === undefined) {
        setInternalDepth(next);
      }
      writeStoredDepth(next);
      onChange?.(next);
    },
    [onChange, value]
  );

  const cycleDepth = useCallback(() => {
    const idx = DEPTH_ORDER.indexOf(depth);
    const next = DEPTH_ORDER[(idx + 1) % DEPTH_ORDER.length] ?? "simple";
    setDepth(next);
  }, [depth, setDepth]);

  const setXrayMode = useCallback(
    (next: boolean) => {
      setDepth(next ? "xray" : "simple");
    },
    [setDepth]
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.depth = depth;
  }, [depth]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key !== "/") return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) {
        return;
      }
      e.preventDefault();
      cycleDepth();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cycleDepth]);

  const ctx = useMemo<DepthRailContextValue>(
    () => ({
      hasProvider: true,
      depth,
      setDepth,
      cycleDepth,
      isSimple: depth === "simple",
      isDesk: depth === "desk",
      isXray: depth === "xray",
      xrayMode: depth === "xray",
      setXrayMode,
    }),
    [cycleDepth, depth, setDepth, setXrayMode]
  );

  return React.createElement(DepthRailContext.Provider, { value: ctx }, children);
};

/**
 * Access the global 3-layer Depth Rail (`"simple" | "desk" | "xray"`).
 */
export function useDepthRail(): DepthRailContextValue {
  return useContext(DepthRailContext);
}
