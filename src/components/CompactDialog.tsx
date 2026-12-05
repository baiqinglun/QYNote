import { animate } from "motion";
import { prefersReducedMotion, workspaceEnter, workspaceExit } from "../lib/motionTiming";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { XIcon } from "./Icons";

interface CompactDialogProps {
  label: string;
  placement?: "left" | "right";
  variant?: "drawer" | "card";
  onDismiss: () => void;
  dismissRequested?: boolean;
  className?: string;
  children: ReactNode;
}

export function CompactDialog({ label, placement = "right", variant = "drawer", onDismiss, dismissRequested = false, className = "", children }: CompactDialogProps): JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  const [closing, setClosing] = useState(false);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  function requestDismiss() {
    if (prefersReducedMotion()) onDismiss();
    else setClosing(true);
  }

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useLayoutEffect(() => {
    if (!dismissRequested) return;
    if (prefersReducedMotion()) dismissRef.current();
    else setClosing(true);
  }, [dismissRequested]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || prefersReducedMotion()) return;
    const offset = variant === "card" ? "1rem" : placement === "left" ? "-100%" : "100%";
    const animation = closing
      ? animate(dialog, { opacity: 0, x: offset }, {
          ...workspaceExit,
          onComplete: () => dismissRef.current(),
        })
      : animate(dialog, { opacity: [0, 1], x: [offset, "0%"] }, workspaceEnter);
    return () => animation.stop();
  }, [closing, placement, variant]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      data-placement={placement}
      data-variant={variant}
      data-closing={closing}
      className={`compact-dialog border-border bg-elevated text-fg ${className}`}
      onCancel={(event) => {
        event.preventDefault();
        requestDismiss();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) requestDismiss();
      }}
    >
      <div className="flex max-h-full min-h-0 flex-col">
        <header className="flex shrink-0 items-center justify-between border-b border-border-subtle pl-4 pr-1">
          <h2 id={titleId} className="text-sm font-semibold">{label}</h2>
          <button type="button" className="compact-touch rounded-md hover:bg-hover" aria-label="关闭" onClick={requestDismiss}>
            <XIcon size={18} />
          </button>
        </header>
        <div className="compact-dialog-content min-h-0 flex-1 overflow-y-auto">{children}</div>
      </div>
    </dialog>
  );
}
