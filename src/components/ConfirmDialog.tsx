import { useEffect, useId, useRef } from "react";
import { SpinnerIcon } from "./Icons";

export interface DialogAction {
  label: string;
  variant: "primary" | "danger" | "secondary" | "ghost";
  onClick: () => void;
  disabled?: boolean;
}

interface ConfirmDialogProps {
  isOpen: boolean;
  title: string;
  description: string;
  actions: DialogAction[];
  onClose: () => void;
  isLoading?: boolean;
}

const VARIANT_CLASSES: Record<DialogAction["variant"], string> = {
  primary: "bg-accent text-accent-fg shadow-sm hover:opacity-90",
  danger: "bg-danger text-white shadow-sm hover:opacity-90 dark:text-accent-fg",
  secondary: "border border-border bg-elevated text-fg hover:bg-hover",
  ghost: "text-fg-secondary hover:bg-hover hover:text-fg",
};

/** 桌面端可访问确认弹窗（替代 browser confirm/alert）。 */
export function ConfirmDialog({
  isOpen,
  title,
  description,
  actions,
  onClose,
  isLoading = false,
}: ConfirmDialogProps): JSX.Element | null {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const container = dialogRef.current;
    if (container) {
      const firstButton = container.querySelector<HTMLButtonElement>("button:not(:disabled)");
      firstButton?.focus();
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isLoading) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      previousFocus?.focus();
    };
  }, [isOpen, isLoading, onClose]);

  if (!isOpen) {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        className="absolute inset-0 bg-black/40 backdrop-blur-[1px]"
        onClick={isLoading ? undefined : onClose}
      />
      <div
        ref={dialogRef}
        className="relative z-10 max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto rounded-xl border border-border bg-elevated p-6 shadow-lg"
      >
        <h2 id={titleId} className="text-base font-semibold leading-snug tracking-tight text-fg">
          {title}
        </h2>
        <p className="mt-2.5 whitespace-pre-wrap text-sm leading-relaxed text-fg-secondary">{description}</p>
        <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              disabled={isLoading || action.disabled}
              onClick={action.onClick}
              className={`inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-50 ${VARIANT_CLASSES[action.variant]}`}
            >
              {isLoading && (action.variant === "primary" || action.variant === "danger") ? (
                <SpinnerIcon size={14} />
              ) : null}
              {action.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
