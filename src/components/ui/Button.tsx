import type { ButtonHTMLAttributes } from "react";

type Variant = "default" | "primary" | "danger" | "ghost";

interface Props extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  /** The action is under way: the button ignores presses and announces it. Change the label too. */
  busy?: boolean;
}

const VARIANTS: Record<Variant, string> = {
  default: "border border-input bg-background text-foreground hover:bg-accent",
  primary: "bg-primary text-primary-foreground hover:bg-primary/90",
  danger: "border border-destructive/60 text-destructive hover:bg-destructive/15",
  ghost: "text-muted-foreground hover:bg-accent hover:text-foreground",
};

/**
 * The one button of the non-terminal pages. `type="button"` unless a form says otherwise. A busy
 * button keeps the keyboard focus (a disabled one would drop it to the top of the page) and
 * ignores presses.
 */
export function Button({ variant = "default", busy, className = "", onClick, ...rest }: Props) {
  return (
    <button
      type="button"
      {...rest}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      onClick={busy ? (e) => e.preventDefault() : onClick}
      className={`inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md px-3 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 ${VARIANTS[variant]} ${className}`}
    />
  );
}
