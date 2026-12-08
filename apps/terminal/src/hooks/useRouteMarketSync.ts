import { useCallback, useEffect, useMemo } from "react";
import type { ExtendedMarketDto } from "../engine/apiTypes";
import {
  isPerpsMarket,
  marketToRoute,
  marketToSlug,
  resolvePerpsSlug,
  resolvePredictSlug,
} from "../utils/routes";

export type WorldId = "predict" | "perps";

const LAST_WORLD_STORAGE_KEY = "meridian:last-world";

export function readLastWorld(): WorldId {
  if (typeof window === "undefined") return "predict";
  try {
    const raw = window.localStorage.getItem(LAST_WORLD_STORAGE_KEY);
    if (raw === "perps") return "perps";
  } catch {
    // ignore storage restrictions
  }
  return "predict";
}

export function writeLastWorld(world: WorldId): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LAST_WORLD_STORAGE_KEY, world);
  } catch {
    // ignore storage restrictions
  }
}

const STATIC_LEGACY_ROUTES: Readonly<Record<string, string>> = {
  "1": "/perps/sol-perp",
  "sol-perp": "/perps/sol-perp",
  "2": "/perps/btc-perp",
  "btc-perp": "/perps/btc-perp",
  "3": "/predict/sol-close-24h",
  "sol-close-24h": "/predict/sol-close-24h",
  "4": "/predict/fomc-cut-25",
  "fomc-cut-25": "/predict/fomc-cut-25",
  "5": "/predict/sol-range?outcome=5",
  "sol-range": "/predict/sol-range?outcome=5",
  "6": "/predict/sol-range?outcome=6",
  "7": "/predict/sol-range?outcome=7",
  "8": "/perps/sol-fund-swap",
  "sol-fund-swap": "/perps/sol-fund-swap",
  "9": "/perps/sol-eth-1000",
  "sol-eth-1000": "/perps/sol-eth-1000",
  "10": "/perps/sol-x-p-fomc",
  "sol-x-p-fomc": "/perps/sol-x-p-fomc",
  "32769": "/perps/meme-perp",
  "meme-perp": "/perps/meme-perp",
};

function normalizeLegacyKey(raw: string): string {
  try {
    return decodeURIComponent(raw).trim().toLowerCase();
  } catch {
    return raw.trim().toLowerCase();
  }
}

/**
 * Resolve a legacy `/trade/:symbol` route into its V3 destination, returning `null`
 * while the market catalog is still hydrating for non-canonical / custom symbols.
 */
export function resolveLegacyTradeTarget(
  symbolParam: string | undefined,
  markets: readonly ExtendedMarketDto[],
  catalogReady = markets.length > 0
): string | null {
  if (!symbolParam) return "/perps/sol-perp";
  if (markets.length > 0) {
    const match =
      resolvePerpsSlug(symbolParam, markets) ?? resolvePredictSlug(symbolParam, markets);
    if (match) return marketToRoute(match);
    return STATIC_LEGACY_ROUTES[normalizeLegacyKey(symbolParam)] ?? "/perps/sol-perp";
  }
  const staticHit = STATIC_LEGACY_ROUTES[normalizeLegacyKey(symbolParam)];
  if (staticHit) return staticHit;
  return catalogReady ? "/perps/sol-perp" : null;
}

export function resolveLegacyTradeRedirect(
  symbolParam: string | undefined,
  markets: readonly ExtendedMarketDto[]
): string {
  return resolveLegacyTradeTarget(symbolParam, markets, true) ?? "/perps/sol-perp";
}

export function resolveRouteMarketId(
  pathname: string,
  search: string,
  markets: readonly ExtendedMarketDto[]
): number | null {
  if (markets.length === 0) return null;

  if (pathname.startsWith("/predict/")) {
    const slug = pathname.slice("/predict/".length).split("/")[0] ?? "";
    const outcomeParam = search ? new URLSearchParams(search).get("outcome") : null;
    const matched = resolvePredictSlug(slug, markets, outcomeParam);
    return matched ? matched.marketId : null;
  }

  if (pathname.startsWith("/perps/")) {
    const slug = pathname.slice("/perps/".length).split("/")[0] ?? "";
    const matched = resolvePerpsSlug(slug, markets);
    return matched ? matched.marketId : null;
  }

  return null;
}

/**
 * Synchronizes URL routes (`/predict/:slug`, `/perps/:symbol`) with workspace `activeMarketId`
 * and persists `meridian:last-world` (`"predict"` | `"perps"`) in `localStorage`.
 */
export function useRouteMarketSync(params: {
  location: string;
  search: string;
  markets: readonly ExtendedMarketDto[];
  activeMarket: ExtendedMarketDto | null;
  setActiveMarketId: (marketId: number) => void;
  setLocation: (to: string, opts?: { replace?: boolean }) => void;
}) {
  const { location, search, markets, activeMarket, setActiveMarketId, setLocation } = params;

  // Persist last-visited world ("predict" | "perps") for `/` landing redirect
  useEffect(() => {
    if (location === "/perps" || location.startsWith("/perps/")) {
      writeLastWorld("perps");
    } else if (location === "/predict" || location.startsWith("/predict/")) {
      writeLastWorld("predict");
    }
  }, [location]);

  const routeMarketId = useMemo(
    () => resolveRouteMarketId(location, search, markets),
    [location, search, markets]
  );

  // Keep workspace activeMarketId synchronized with `/predict/:slug` and `/perps/:symbol`
  useEffect(() => {
    if (routeMarketId !== null) {
      setActiveMarketId(routeMarketId);
    }
  }, [routeMarketId, setActiveMarketId]);

  const navigateToMarket = useCallback(
    (marketId: number) => {
      setActiveMarketId(marketId);
      const m = markets.find((x) => x.marketId === marketId);
      if (m) {
        setLocation(marketToRoute(m));
      }
    },
    [markets, setActiveMarketId, setLocation]
  );

  const defaultPerpSlug = useMemo(() => {
    if (activeMarket && isPerpsMarket(activeMarket)) {
      return marketToSlug(activeMarket);
    }
    const firstPerp = markets.find(isPerpsMarket);
    return firstPerp ? marketToSlug(firstPerp) : "sol-perp";
  }, [activeMarket, markets]);

  const highlightScenarioId = useMemo(() => {
    if (!search) return null;
    try {
      return new URLSearchParams(search).get("scenario");
    } catch {
      return null;
    }
  }, [search]);

  return {
    routeMarketId,
    navigateToMarket,
    defaultPerpSlug,
    highlightScenarioId,
  };
}
