import React from "react";
import { splitPipEmphasis } from "../../utils/numFormat";

export type NumTone =
  | "default"
  | "up"
  | "down"
  | "signal"
  | "yes"
  | "no"
  | "gold"
  | "ice"
  | "muted"
  | "secondary";

export interface NumProps {
  value: string;
  prev?: string | null;
  unit?: string;
  tone?: NumTone;
  condensed?: boolean;
  className?: string;
}

const TONE_CLASS: Record<NumTone, string> = {
  default: "",
  up: "tone-up",
  down: "tone-down",
  signal: "tone-signal",
  yes: "tone-yes",
  no: "tone-no",
  gold: "tone-gold",
  ice: "tone-ice",
  muted: "tone-muted",
  secondary: "tone-secondary",
};

/**
 * Tabular monospace numeral with pip-emphasis splitting:
 * unchanged leading digits sit in `--ink-2`, changed trailing digits step up to `--ink-1` (weight 500),
 * and optional units sit in `--ink-3`.
 */
export const Num: React.FC<NumProps> = ({
  value,
  prev,
  unit,
  tone = "default",
  condensed = false,
  className = "",
}) => {
  const classes = ["num", condensed ? "num-cond" : "", TONE_CLASS[tone], className]
    .filter(Boolean)
    .join(" ");

  const hasPipDiff = tone === "default" && prev !== undefined && prev !== null && prev !== value;
  const split = hasPipDiff ? splitPipEmphasis(value, prev) : null;

  return (
    <span className={classes}>
      {split && split.prefix.length > 0 ? (
        <>
          <span className="num-prefix">{split.prefix}</span>
          <span className="num-pip">{split.changed}</span>
        </>
      ) : (
        value
      )}
      {unit ? <span className="num-unit">{unit}</span> : null}
    </span>
  );
};
