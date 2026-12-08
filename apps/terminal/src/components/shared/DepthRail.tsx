import React from "react";
import { ScanLine, SlidersHorizontal, Sparkles } from "lucide-react";
import { useDepthRail, type DisclosureDepth } from "../../hooks/useDepthRail";

export interface DepthRailProps {
  className?: string;
}

interface DepthOption {
  value: DisclosureDepth;
  label: string;
  hint: string;
}

const DEPTH_OPTIONS: readonly DepthOption[] = [
  { value: "simple", label: "Simple", hint: "Plain outcomes, zero jargon" },
  { value: "desk", label: "Desk", hint: "Orderbook, math & scenario stress" },
  { value: "xray", label: "X-Ray", hint: "Opcodes, PDAs, VRF & drift" },
];

function DepthIcon({ value }: { value: DisclosureDepth }) {
  const props = { size: 15, strokeWidth: 1.75, "aria-hidden": true as const };
  switch (value) {
    case "simple":
      return <Sparkles {...props} />;
    case "desk":
      return <SlidersHorizontal {...props} />;
    case "xray":
      return <ScanLine {...props} />;
  }
}

/**
 * Floating Right-Edge 3-Layer Depth Rail (`Simple` / `Desk` / `X-Ray`).
 * Cycles on `Ctrl+/`, persists in localStorage, and synchronizes `xrayMode = depth === "xray"`.
 */
export const DepthRail: React.FC<DepthRailProps> = ({ className }) => {
  const { depth, setDepth } = useDepthRail();

  return (
    <aside
      className={className ? `depth-rail ${className}` : "depth-rail"}
      aria-label="Disclosure depth"
      data-testid="depth-rail"
    >
      <div role="group" aria-label="View depth selector">
        {DEPTH_OPTIONS.map((opt) => {
          const active = depth === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              className="depth-rail-btn"
              data-depth-option={opt.value}
              data-active={active ? "true" : "false"}
              aria-pressed={active}
              title={`${opt.label}: ${opt.hint} (Ctrl+/)`}
              onClick={() => setDepth(opt.value)}
            >
              <DepthIcon value={opt.value} />
              <span>{opt.label}</span>
            </button>
          );
        })}
      </div>
    </aside>
  );
};
