const DOT: Record<string, string> = { running: "bg-emerald-400", paused: "bg-amber-400" };

/** A machine's state in words; the dot only repeats it. */
export function StateLabel({ state }: { state: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span
        aria-hidden
        className={`size-2 rounded-full ${DOT[state] ?? "bg-muted-foreground/60"}`}
      />
      {state.charAt(0).toUpperCase() + state.slice(1)}
    </span>
  );
}
