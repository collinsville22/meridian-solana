import React, { useState } from "react";
import { ChevronDown, Info } from "lucide-react";

export interface PlainGuideStep {
  readonly label: string;
  readonly body: string;
}

export interface PlainGuideRailProps {
  /** Short trigger label shown when collapsed (e.g. "How this strategy works") */
  readonly triggerLabel?: string;
  /** Concise 1-line summary heading inside the expanded panel */
  readonly headline: string;
  /** Exactly 3 short, plain-English steps for average crypto users */
  readonly steps: readonly [PlainGuideStep, PlainGuideStep, PlainGuideStep];
  /** Optional concise footnote explaining risk or connection to Perps / Margin */
  readonly note?: string;
  readonly className?: string;
}

/**
 * Compact, collapsed-by-default plain-English explainer for average crypto users.
 * Keeps the main canvas clean while offering instant, jargon-free education on demand.
 */
export const PlainGuideRail: React.FC<PlainGuideRailProps> = ({
  triggerLabel = "How this works",
  headline,
  steps,
  note,
  className = "",
}) => {
  const [open, setOpen] = useState(false);

  return (
    <div className={`plain-guide ${open ? "is-open" : ""} ${className}`.trim()}>
      <button
        type="button"
        className="plain-guide-trigger"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Info size={13} strokeWidth={1.9} aria-hidden="true" />
        <span>{triggerLabel}</span>
        <ChevronDown
          size={13}
          strokeWidth={1.9}
          className={`plain-guide-chev ${open ? "is-open" : ""}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div className="plain-guide-drawer" role="region" aria-label={triggerLabel}>
          <div className="plain-guide-headline">{headline}</div>
          <div className="plain-guide-grid">
            {steps.map((step, idx) => (
              <div key={step.label} className="plain-guide-step">
                <div className="plain-guide-step-head">
                  <span className="plain-guide-idx num">{`0${idx + 1}`}</span>
                  <span className="plain-guide-label">{step.label}</span>
                </div>
                <p className="plain-guide-body">{step.body}</p>
              </div>
            ))}
          </div>
          {note && <div className="plain-guide-note">{note}</div>}
        </div>
      )}
    </div>
  );
};
