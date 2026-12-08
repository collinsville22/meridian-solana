import React, { useCallback, useEffect, useId, useRef } from "react";
import { X } from "lucide-react";

export type ExecutionSheetPillar =
  | "structured"
  | "launch"
  | "perps"
  | "predict"
  | "earn";

export interface ExecutionSheetProps {
  open: boolean;
  onClose: () => void;
  pillar: ExecutionSheetPillar;
  title: string;
  subtitle?: string;
  badge?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
}

let cachedSupportsDisplayTransition: boolean | undefined;

function supportsTopLayerExit(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (!window.CSS?.supports?.("overlay", "auto")) return false;
  if (cachedSupportsDisplayTransition !== undefined) return cachedSupportsDisplayTransition;
  if (!window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  void getComputedStyle(probe).display;
  probe.style.display = "none";
  cachedSupportsDisplayTransition = getComputedStyle(probe).display === "block";
  probe.remove();
  return cachedSupportsDisplayTransition;
}

/**
 * Tactile Full-Color Slide-Up Execution Sheet (`DESIGN.md` §1.5 & §2.3).
 * Uses native `<dialog>` top-layer semantics with `@starting-style` entrance,
 * calm backdrop dim (zero `backdrop-filter: blur`), `Escape` & outside click close,
 * and automatic focus return to the invoker.
 */
export const ExecutionSheet: React.FC<ExecutionSheetProps> = ({
  open,
  onClose,
  pillar,
  title,
  subtitle,
  badge,
  children,
  footer,
  className,
}) => {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedOutsideRef = useRef(false);
  const closingRef = useRef(false);

  const requestAnimatedClose = useCallback(() => {
    const dialog = dialogRef.current;
    if (!dialog || !dialog.open || closingRef.current) {
      onClose();
      return;
    }
    if (supportsTopLayerExit()) {
      dialog.close();
      onClose();
      return;
    }
    closingRef.current = true;
    dialog.setAttribute("data-closing", "");
    const animations =
      typeof dialog.getAnimations === "function"
        ? dialog.getAnimations({ subtree: true })
        : [];
    const finish = () => {
      closingRef.current = false;
      dialog.removeAttribute("data-closing");
      if (dialog.open) dialog.close();
      onClose();
    };
    if (animations.length > 0) {
      void Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise<void>((r) => window.setTimeout(r, 360)),
      ]).then(finish);
    } else {
      finish();
    }
  }, [onClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      closingRef.current = false;
      dialog.removeAttribute("data-closing");
      if (!dialog.open && typeof dialog.showModal === "function") {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handleCancel = (e: Event) => {
      e.preventDefault();
      requestAnimatedClose();
    };
    const handleClose = () => {
      dialog.returnValue = "";
    };
    dialog.addEventListener("cancel", handleCancel);
    dialog.addEventListener("close", handleClose);
    return () => {
      dialog.removeEventListener("cancel", handleCancel);
      dialog.removeEventListener("close", handleClose);
    };
  }, [requestAnimatedClose]);

  const isOutside = (e: React.PointerEvent<HTMLDialogElement>): boolean => {
    const dialog = dialogRef.current;
    if (!dialog) return false;
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  if (!open && typeof document === "undefined") {
    return null;
  }

  const sheetClass = className ? `execution-sheet ${className}` : "execution-sheet";

  const content = (
    <>
      <div className="execution-sheet-handle" aria-hidden="true" />
      <header className="execution-sheet-head">
        <div>
          {badge && <span className="chip">{badge}</span>}
          <h1 id={titleId} className="execution-sheet-title">
            {title}
          </h1>
          {subtitle && <p className="execution-sheet-subtitle">{subtitle}</p>}
        </div>
        <button
          type="button"
          className="execution-sheet-close"
          aria-label="Close execution sheet"
          onClick={requestAnimatedClose}
        >
          <X size={18} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </header>
      <div className="execution-sheet-body">{children}</div>
      {footer && <footer className="execution-sheet-foot">{footer}</footer>}
    </>
  );

  if (typeof document === "undefined") {
    return (
      <div
        className={sheetClass}
        data-pillar={pillar}
        role="dialog"
        aria-labelledby={titleId}
      >
        {content}
      </div>
    );
  }

  return (
    <dialog
      ref={dialogRef}
      className={sheetClass}
      data-pillar={pillar}
      aria-labelledby={titleId}
      onPointerDown={(e) => {
        pressedOutsideRef.current = isOutside(e);
      }}
      onPointerUp={(e) => {
        if (pressedOutsideRef.current && isOutside(e)) {
          requestAnimatedClose();
        }
        pressedOutsideRef.current = false;
      }}
    >
      {open ? content : null}
    </dialog>
  );
};
