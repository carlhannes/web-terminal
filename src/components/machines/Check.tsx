import type { ReactNode } from "react";

interface Props {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  /** id of visible text about the control: why it is disabled, or that it was saved. */
  describedBy?: string;
  onChange: (checked: boolean) => void;
}

/** A labelled checkbox; the whole row is the click target. */
export function Check({ label, hint, checked, disabled, describedBy, onChange }: Props) {
  return (
    <label
      className={`flex items-start gap-2.5 py-1 text-sm ${disabled ? "cursor-not-allowed" : "cursor-pointer"}`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-describedby={describedBy}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 size-4 shrink-0 accent-primary"
      />
      <span className={disabled ? "opacity-60" : undefined}>
        {label}
        {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
      </span>
    </label>
  );
}
