import { Notice } from "@/components/ui/Notice";
import { formatTime, type LastRun } from "@/lib/vm";

/** How the last scheduled snapshot or backup went. A failure stands out, with its reason. */
export function LastRunReport({ what, run }: { what: "snapshot" | "backup"; run?: LastRun }) {
  if (!run) return null;
  if (run.ok)
    return (
      <p className="text-muted-foreground">
        Last scheduled {what}: {formatTime(run.at)}.
      </p>
    );
  return (
    <Notice>
      The last scheduled {what} failed ({formatTime(run.at)}){run.error ? `: ${run.error}` : "."}
    </Notice>
  );
}
