import { useEffect } from "react";

export const MERIDIAN_HEDGE_EVENT = "meridian:toggle-hedge";

export interface GlobalShortcutsOptions {
  onToggleHedge?: () => void;
  onOpenCreate: () => void;
  onOpenInspector: () => void;
  onToggleXray: () => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === "undefined") return false;
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"], [role="textbox"]'));
}

function hasOpenModalDialog(): boolean {
  if (typeof document === "undefined") return false;
  return document.querySelector('[role="dialog"]') !== null;
}

/**
 * MERIDIAN V7 input- and modifier-guarded shortcuts:
 * `H` (hedge/toggle), `C` (create market), `I` (inspector drawer), `~` / `Ctrl+/` (X-Ray).
 * Attaches in capture phase and stops immediate propagation on handled keys so
 * legacy workspace bubble listeners never double-toggle.
 */
export function useGlobalShortcuts({
  onToggleHedge,
  onOpenCreate,
  onOpenInspector,
  onToggleXray,
}: GlobalShortcutsOptions): void {
  useEffect(() => {
    if (typeof window === "undefined") return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isEditableTarget(e.target) || hasOpenModalDialog()) return;

      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key === "/") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onToggleXray();
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "~" || (e.key === "`" && e.shiftKey)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onToggleXray();
        return;
      }

      if (e.shiftKey) return;
      const key = e.key.toLowerCase();

      if (key === "c") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onOpenCreate();
      } else if (key === "i") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onOpenInspector();
      } else if (key === "h") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onToggleHedge?.();
        window.dispatchEvent(new CustomEvent(MERIDIAN_HEDGE_EVENT));
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onToggleHedge, onOpenCreate, onOpenInspector, onToggleXray]);
}
