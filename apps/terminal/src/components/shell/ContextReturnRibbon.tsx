import React, { useEffect, useMemo, useState } from "react";
import { ArrowLeft, X } from "lucide-react";
import { Link } from "wouter";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import { formatUsd } from "../../utils/numFormat";
import { marketToRoute, resolvePerpsSlug, resolvePredictSlug } from "../../utils/routes";

export interface ContextReturnRibbonProps {
  search: string;
  markets: readonly ExtendedMarketDto[];
  crossMarginSavedMicro?: bigint | null;
}

function humanizeSlug(slug: string): string {
  const clean = slug.trim();
  if (!clean) return "Previous Market";
  if (clean.includes("perp") || clean.includes("swap")) {
    return clean.toUpperCase();
  }
  return clean
    .split("-")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/**
 * Lightweight 36px dismissible cross-world return ribbon rendered when `?from=...`
 * is present in the URL (e.g. `?from=sol-perp&arm=hedge`), giving 1-click return
 * between Perps and Predict with zero layout bloat when absent.
 */
export const ContextReturnRibbon: React.FC<ContextReturnRibbonProps> = ({
  search,
  markets,
  crossMarginSavedMicro = null,
}) => {
  const [dismissed, setDismissed] = useState<boolean>(false);

  useEffect(() => {
    setDismissed(false);
  }, [search]);

  const parsed = useMemo(() => {
    if (!search) return null;
    try {
      const params = new URLSearchParams(search);
      const fromRaw = params.get("from")?.trim() ?? "";
      if (!fromRaw) return null;
      const arm = params.get("arm")?.trim() ?? "";
      const perpMkt = resolvePerpsSlug(fromRaw, markets);
      const predMkt = perpMkt ? undefined : resolvePredictSlug(fromRaw, markets);
      const matched = perpMkt ?? predMkt;
      const href = matched
        ? marketToRoute(matched)
        : fromRaw.includes("perp") || fromRaw.includes("swap")
          ? `/perps/${encodeURIComponent(fromRaw)}`
          : `/predict/${encodeURIComponent(fromRaw)}`;
      const label = matched ? matched.symbol || matched.title : humanizeSlug(fromRaw);
      return { href, label, arm };
    } catch {
      return null;
    }
  }, [search, markets]);

  if (!parsed || dismissed) return null;

  const hasSavings = crossMarginSavedMicro !== null && crossMarginSavedMicro > 0n;

  return (
    <div
      className="context-return-ribbon"
      role="region"
      aria-label="Cross-world navigation context"
    >
      <div className="context-return-inner">
        <div className="context-return-left">
          <Link href={parsed.href} className="context-return-link">
            <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{`Return to ${parsed.label}`}</span>
          </Link>
          <span className="context-return-sep" aria-hidden="true">{"\u00B7"}</span>
          <span className="context-return-meta">
            {parsed.arm === "hedge" ? "Cross-margin hedge armed" : "Cross-margin linked"}
          </span>
          {hasSavings && (
            <>
              <span className="context-return-sep" aria-hidden="true">{"\u00B7"}</span>
              <span className="context-return-save num">
                {`Saves ${formatUsd(crossMarginSavedMicro, false, 0)}`}
              </span>
            </>
          )}
        </div>

        <button
          type="button"
          className="context-return-dismiss"
          aria-label="Dismiss return ribbon"
          onClick={() => setDismissed(true)}
        >
          <X size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
