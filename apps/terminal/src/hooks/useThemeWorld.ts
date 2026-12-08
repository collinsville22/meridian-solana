import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "wouter";
import { telemetryStore } from "../engine/telemetryStore";

export type ThemeTime = "noon" | "midnight";
export type ThemeOverride = "auto" | ThemeTime;
export type SignalMode = "observatory" | "classic" | "cvd";

const STORAGE_THEME_KEY = "meridian:theme-override";
const STORAGE_SIGNALS_KEY = "meridian:signals";
const STORAGE_CVD_KEY = "meridian:cvd";

function readInitialThemeOverride(): ThemeOverride {
  if (typeof window === "undefined") return "auto";
  try {
    const raw = window.localStorage.getItem(STORAGE_THEME_KEY);
    if (raw === "noon" || raw === "midnight") return raw;
  } catch {
    // ignore storage restrictions
  }
  return "auto";
}

function readInitialSignalMode(): SignalMode {
  if (typeof window === "undefined") return "observatory";
  try {
    const cvd = window.localStorage.getItem(STORAGE_CVD_KEY) ?? window.localStorage.getItem("meridian_cvd");
    if (cvd === "true" || cvd === "1") return "cvd";
    const sig = window.localStorage.getItem(STORAGE_SIGNALS_KEY);
    if (sig === "classic") return "classic";
  } catch {
    // ignore storage restrictions
  }
  return "observatory";
}

/**
 * Derive world default time from URL path:
 * Tactile Obsidian (`midnight`) is the default across all MERIDIAN routes unless
 * overridden to Gallery Stone (`noon`).
 */
export function defaultTimeForPath(_pathname: string): ThemeTime {
  return "midnight";
}

export interface ThemeWorldState {
  themeOverride: ThemeOverride;
  effectiveTime: ThemeTime;
  signalMode: SignalMode;
  isCvd: boolean;
  setThemeOverride: (next: ThemeOverride) => void;
  toggleTime: () => void;
  setSignalMode: (next: SignalMode) => void;
}

/**
 * Manages MERIDIAN V3's dual-world Noon & Midnight theme + Observatory / Classic / CVD signal modes.
 * Persists user preference to localStorage, syncs `document.documentElement.dataset`,
 * and bumps `telemetryStore.bumpThemeEpoch()` so canvases & charts re-theme instantaneously.
 */
export function useThemeWorld(): ThemeWorldState {
  const router = useRouter();
  const safeRouter =
    typeof globalThis.location === "undefined" && router.ssrPath === undefined
      ? { ...router, ssrPath: "/predict" }
      : router;
  const [location] = safeRouter.hook(safeRouter);
  const [themeOverride, setThemeOverrideState] = useState<ThemeOverride>(readInitialThemeOverride);
  const [signalMode, setSignalModeState] = useState<SignalMode>(readInitialSignalMode);

  const effectiveTime: ThemeTime = useMemo(
    () => (themeOverride === "auto" ? defaultTimeForPath(location) : themeOverride),
    [themeOverride, location]
  );

  const setThemeOverride = useCallback((next: ThemeOverride) => {
    setThemeOverrideState(next);
    if (typeof window !== "undefined") {
      try {
        if (next === "auto") {
          window.localStorage.removeItem(STORAGE_THEME_KEY);
        } else {
          window.localStorage.setItem(STORAGE_THEME_KEY, next);
        }
      } catch {
        // ignore storage errors
      }
    }
  }, []);

  const toggleTime = useCallback(() => {
    setThemeOverride(effectiveTime === "midnight" ? "noon" : "midnight");
  }, [effectiveTime, setThemeOverride]);

  const setSignalMode = useCallback((next: SignalMode) => {
    setSignalModeState(next);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(STORAGE_SIGNALS_KEY, next === "classic" ? "classic" : "observatory");
        window.localStorage.setItem(STORAGE_CVD_KEY, next === "cvd" ? "true" : "false");
        window.localStorage.setItem("meridian_cvd", next === "cvd" ? "1" : "0");
      } catch {
        // ignore storage errors
      }
    }
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    root.dataset.time = effectiveTime;
    root.dataset.signals = signalMode === "classic" ? "classic" : "observatory";
    root.dataset.cvd = signalMode === "cvd" ? "true" : "false";
    telemetryStore.bumpThemeEpoch();
  }, [effectiveTime, signalMode]);

  return {
    themeOverride,
    effectiveTime,
    signalMode,
    isCvd: signalMode === "cvd",
    setThemeOverride,
    toggleTime,
    setSignalMode,
  };
}
