import type { ReactNode } from "react";
import { X } from "lucide-react";

interface Props {
  kind?: "error" | "info";
  children: ReactNode;
  /** Shows a close button. Leave out for a notice that stays until its cause is gone. */
  onDismiss?: () => void;
  className?: string;
}

/** A message placed next to what it is about. Errors are announced to screen readers at once. */
export function Notice({ kind = "error", children, onDismiss, className = "" }: Props) {
  const colors =
    kind === "error"
      ? "border-destructive/50 bg-destructive/10 text-foreground"
      : "border-border bg-card text-foreground";
  return (
    <div
      role={kind === "error" ? "alert" : "status"}
      className={`flex items-start gap-2 rounded-md border px-3 py-2 text-sm ${colors} ${className}`}
    >
      <div className="min-w-0 flex-1 break-words">{children}</div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="-my-0.5 rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X size={14} />
        </button>
      )}
    </div>
  );
}
