import React, { useCallback, useEffect, useState } from "react";
import "../../styles/spaces.css";
import { ArrowLeft, ArrowRight, Moon, ShieldCheck, Sun, X } from "lucide-react";
import { Router, useLocation, useRouter } from "wouter";

export interface CoachTourProps {
  onJumpToProofs?: () => void;
  storageKey?: string;
  /** `"popover"` (default) floats cleanly with 0px layout theft; `"inline"` renders in flow. */
  variant?: "popover" | "inline";
}

const DEFAULT_STORAGE_KEY = "meridian_v3_coach_tour_dismissed";

interface TourStep {
  id: "predict" | "perps" | "proofs";
  title: string;
  body: string;
  actionLabel?: string;
}

const STEPS: readonly TourStep[] = [
  {
    id: "predict",
    title: "Prediction Markets",
    body: "Trade live Yes/No outcomes and multi-outcome markets with instant pricing and clear payouts.",
  },
  {
    id: "perps",
    title: "Perpetuals",
    body: "Trade perpetual futures, funding rate swaps, and formula perps with live order books and 2-leg hedges.",
  },
  {
    id: "proofs",
    title: "One Account, Devnet Proofs",
    body: "Use one cross-margin account across predictions and perpetuals, backed by live Solana Devnet on-chain verification & Solscan proofs.",
    actionLabel: "Open Proofs",
  },
];

function readDismissed(key: string): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return false;
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(key: string): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(key, "1");
    }
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function StepIcon({ id }: { id: TourStep["id"] }) {
  const iconProps = { size: 16, strokeWidth: 1.75, "aria-hidden": true as const };
  switch (id) {
    case "predict":
      return <Sun {...iconProps} />;
    case "perps":
      return <Moon {...iconProps} />;
    case "proofs":
      return <ShieldCheck {...iconProps} />;
  }
}

export const CoachTour: React.FC<CoachTourProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath="/predict">
        <CoachTourInner {...props} />
      </Router>
    );
  }
  return <CoachTourInner {...props} />;
};

const CoachTourInner: React.FC<CoachTourProps> = ({
  onJumpToProofs,
  storageKey = DEFAULT_STORAGE_KEY,
  variant = "popover",
}) => {
  const [, setLocation] = useLocation();
  const [dismissed, setDismissed] = useState<boolean>(() => readDismissed(storageKey));
  const [stepIdx, setStepIdx] = useState(0);

  useEffect(() => {
    setDismissed(readDismissed(storageKey));
  }, [storageKey]);

  const handleDismiss = useCallback(() => {
    writeDismissed(storageKey);
    setDismissed(true);
  }, [storageKey]);

  useEffect(() => {
    if (dismissed || typeof window === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (typeof document !== "undefined" && document.querySelector('[role="dialog"]')) {
        return;
      }
      handleDismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dismissed, handleDismiss]);

  if (dismissed) return null;

  const step = STEPS[stepIdx] ?? STEPS[0]!;
  const isLast = stepIdx >= STEPS.length - 1;

  const handleOpenProofs = () => {
    handleDismiss();
    setLocation("/proofs");
    onJumpToProofs?.();
  };

  return (
    <aside
      className={`coach-tour ${variant === "popover" ? "coach-tour-popover" : "coach-tour-inline"}`}
      role="region"
      aria-label="Meridian quick tour"
    >
      <div className="coach-tour-head">
        <div className="coach-tour-title-wrap">
          <span className="chip chip-noon num">
            {stepIdx + 1}/{STEPS.length}
          </span>
          <StepIcon id={step.id} />
          <span className="coach-tour-title">{step.title}</span>
        </div>

        <button
          type="button"
          className="btn btn-sm btn-ghost btn-icon"
          aria-label="Dismiss quick tour"
          onClick={handleDismiss}
        >
          <X size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      <p className="coach-tour-desc">{step.body}</p>

      <div className="coach-tour-foot">
        <div className="coach-tour-dots" aria-hidden="true">
          {STEPS.map((s, idx) => (
            <span
              key={s.id}
              className={`coach-tour-dot ${idx === stepIdx ? "is-active" : ""}`}
            />
          ))}
        </div>

        <div className="coach-tour-actions">
          {step.actionLabel && (
            <button
              type="button"
              className="btn btn-sm btn-o1-tint"
              onClick={handleOpenProofs}
            >
              <span>{step.actionLabel}</span>
              <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}

          {stepIdx > 0 && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setStepIdx((i) => Math.max(0, i - 1))}
            >
              <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Back</span>
            </button>
          )}

          {!isLast ? (
            <button
              type="button"
              className="btn btn-sm btn-noon"
              onClick={() => setStepIdx((i) => Math.min(STEPS.length - 1, i + 1))}
            >
              <span>Next</span>
              <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          ) : (
            <button type="button" className="btn btn-sm btn-noon" onClick={handleDismiss}>
              Got it
            </button>
          )}
        </div>
      </div>
    </aside>
  );
};
