import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { JSX, KeyboardEvent } from "react";
import { Link } from "wouter";

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: string;
  badge?: string | number;
  href?: string;
  ariaLabel?: string;
  testId?: string;
}

export interface SegmentedControlProps<T extends string = string> {
  options: readonly SegmentedOption<T>[];
  value: T | null;
  onChange?: (value: T) => void;
  ariaLabel: string;
  size?: "sm" | "md";
  variant?: "nav" | "tabs" | "pills";
  className?: string;
}

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface IndicatorBox {
  left: number;
  width: number;
  visible: boolean;
}

/**
 * V7 Sliding-Indicator Segmented Control.
 * Driven strictly by `ResizeObserver` + `transform: translate3d(x, 0, 0)` (0% idle CPU).
 * Supports wouter `<Link>` navigation when `option.href` is set, plus full keyboard tab navigation.
 */
export function SegmentedControl<T extends string = string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = "md",
  variant = "tabs",
  className,
}: SegmentedControlProps<T>): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const indicatorRef = useRef<HTMLSpanElement | null>(null);
  const itemRefs = useRef<Array<HTMLElement | null>>([]);
  const [hasIndicator, setHasIndicator] = useState(false);
  const [ready, setReady] = useState(false);

  const activeIndex = value === null ? -1 : options.findIndex((opt) => opt.value === value);

  const measure = useCallback(() => {
    const idx = value === null ? -1 : options.findIndex((opt) => opt.value === value);
    const el = idx >= 0 ? itemRefs.current[idx] : null;
    if (!el) {
      setHasIndicator(false);
      return;
    }
    const nextLeft = Math.round(el.offsetLeft);
    const nextWidth = Math.round(el.offsetWidth);
    const visible = nextWidth > 0;
    setHasIndicator(visible);
    if (visible && indicatorRef.current) {
      indicatorRef.current.style.width = `${nextWidth}px`;
      indicatorRef.current.style.transform = `translate3d(${nextLeft}px, 0, 0)`;
    }
  }, [options, value]);

  useIsomorphicLayoutEffect(() => {
    measure();
    if (!ready && typeof window !== "undefined") {
      const id = window.setTimeout(() => setReady(true), 20);
      return () => window.clearTimeout(id);
    }
    return undefined;
  }, [measure, ready, hasIndicator]);

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return undefined;
    const container = containerRef.current;
    if (!container) return undefined;
    const ro = new ResizeObserver(() => {
      measure();
    });
    ro.observe(container);
    for (const el of itemRefs.current) {
      if (el) ro.observe(el);
    }
    return () => ro.disconnect();
  }, [measure, options.length]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>, index: number) => {
      if (options.length === 0) return;
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (index + 1) % options.length;
      else if (e.key === "ArrowLeft") nextIdx = (index - 1 + options.length) % options.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = options.length - 1;
      if (nextIdx === -1) return;

      e.preventDefault();
      const target = options[nextIdx];
      if (!target) return;
      itemRefs.current[nextIdx]?.focus();
      onChange?.(target.value);
    },
    [onChange, options]
  );

  const setItemRef = (index: number) => (node: HTMLElement | null) => {
    itemRefs.current[index] = node;
  };

  const rootClass = className ? `segmented-control ${className}` : "segmented-control";

  const content = (
    <>
      {hasIndicator && (
        <span
          ref={indicatorRef}
          aria-hidden="true"
          className="segmented-indicator"
          data-ready={ready ? "true" : "false"}
        />
      )}
      {options.map((opt, idx) => {
        const isActive = idx === activeIndex;
        const badgeNode =
          opt.badge !== undefined && opt.badge !== "" ? (
            <span className="segmented-badge num">{opt.badge}</span>
          ) : null;

        if (opt.href) {
          return (
            <Link
              key={opt.value}
              href={opt.href}
              ref={setItemRef(idx)}
              className="segmented-item"
              data-active={isActive ? "true" : "false"}
              data-testid={opt.testId}
              aria-label={opt.ariaLabel}
              aria-current={variant === "nav" && isActive ? "page" : undefined}
              role={variant === "tabs" ? "tab" : undefined}
              aria-selected={variant === "tabs" ? isActive : undefined}
              onClick={() => onChange?.(opt.value)}
              onKeyDown={(e) => handleKeyDown(e, idx)}
            >
              <span>{opt.label}</span>
              {badgeNode}
            </Link>
          );
        }

        return (
          <button
            key={opt.value}
            type="button"
            ref={setItemRef(idx)}
            className="segmented-item"
            data-active={isActive ? "true" : "false"}
            data-testid={opt.testId}
            aria-label={opt.ariaLabel}
            role={variant === "tabs" ? "tab" : undefined}
            aria-selected={variant === "tabs" ? isActive : undefined}
            aria-pressed={variant !== "tabs" ? isActive : undefined}
            tabIndex={variant === "tabs" ? (isActive || activeIndex === -1 ? 0 : -1) : 0}
            onClick={() => onChange?.(opt.value)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
          >
            <span>{opt.label}</span>
            {badgeNode}
          </button>
        );
      })}
    </>
  );

  if (variant === "nav") {
    return (
      <nav
        ref={containerRef}
        className={rootClass}
        data-size={size}
        data-variant={variant}
        aria-label={ariaLabel}
      >
        {content}
      </nav>
    );
  }

  return (
    <div
      ref={containerRef}
      className={rootClass}
      data-size={size}
      data-variant={variant}
      role={variant === "tabs" ? "tablist" : "group"}
      aria-label={ariaLabel}
    >
      {content}
    </div>
  );
}
