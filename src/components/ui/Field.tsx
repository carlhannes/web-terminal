import type { ReactNode } from "react";

interface Props {
  label: string;
  /** Help that is always visible under the control (what a value means, its unit). */
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}

/** A labelled form control: the label wraps the control, so a click on it focuses the control. */
export function Field({ label, hint, children, className = "" }: Props) {
  return (
    <label className={`block ${className}`}>
      <span className="mb-1 block text-xs font-medium text-muted-foreground">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

/** Shared look of text inputs and selects. text-base (16px): smaller makes iOS zoom on focus. */
export const inputClass =
  "w-full rounded-md border border-input bg-background px-3 py-2 text-base text-foreground outline-none focus:border-ring disabled:opacity-50";
