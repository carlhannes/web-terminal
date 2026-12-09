import { useId, useState } from "react";

import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { formatBytes, formatTime, useVm, vmCall, type BackupPoint, type Machine } from "@/lib/vm";

import { ConfirmAction } from "./ConfirmAction";
import { LastRunReport } from "./LastRunReport";
import { Section } from "./Section";
import { SHOWN } from "./Snapshots";
import { useAction } from "./useAction";

/** The points of each chain together, newest first (the chains too). */
function byChain(points: BackupPoint[]): BackupPoint[][] {
  const chains = new Map<string, BackupPoint[]>();
  for (const p of [...points].sort((a, b) => b.taken - a.taken || b.point - a.point))
    chains.set(p.backup, [...(chains.get(p.backup) ?? []), p]);
  return [...chains.values()];
}

interface Props {
  machine: Machine;
  /** A backup was made, or a restore changed the disk and left a snapshot of the old one. */
  onChanged: () => Promise<void>;
}

export function Backups({ machine: m, onChanged }: Props) {
  const blocked = useId();
  const backups = useVm<BackupPoint[]>(`/machines/${m.name}/backups`);
  const [restored, setRestored] = useState<string | null>(null);
  const { pending, error, run } = useAction();
  const stopped = m.state === "stopped";
  const [showAll, setShowAll] = useState(false);
  const all = byChain(backups.data ?? []);
  const total = all.flat().length;
  // The newest points, still grouped by their chain.
  const chains = showAll ? all : byChain(all.flat().slice(0, SHOWN));

  return (
    <Section title="Backups">
      <p className="max-w-prose text-muted-foreground">
        Backups are copies on a separate disk, so they survive a failure of the machine's disks.
        Each group is a full copy and the later copies of what changed since.
      </p>
      <LastRunReport what="backup" run={m.last?.backup} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          busy={pending !== null}
          onClick={() =>
            void run("backup", async () => {
              await vmCall("POST", `/machines/${m.name}/backup`);
              await Promise.all([backups.reload(), onChanged()]);
            })
          }
        >
          {pending ? "Backing up…" : "Back up now"}
        </Button>
        {pending && (
          <span role="status" className="text-muted-foreground">
            This can take minutes.
          </span>
        )}
      </div>
      {error && <Notice>{error}</Notice>}
      {restored && (
        <Notice kind="info" onDismiss={() => setRestored(null)}>
          {restored}
        </Notice>
      )}
      {backups.error && <Notice>The backups could not be loaded. {backups.error}</Notice>}
      {backups.loading && <p className="text-muted-foreground">Loading the backups…</p>}
      {backups.data && chains.length === 0 && (
        <p className="text-muted-foreground">No backups yet.</p>
      )}
      {total > 0 && !stopped && (
        <p id={blocked} className="text-muted-foreground">
          Stop the machine to restore a backup.
        </p>
      )}
      {chains.map((points) => (
        <ul key={points[0].backup} className="rounded-md border border-border px-3">
          {points.map((p) => (
            <BackupRow
              key={p.point}
              name={m.name}
              point={p}
              blocked={stopped ? undefined : blocked}
              onRestored={async () => {
                await onChanged();
                setRestored(
                  `${m.name} has the disk from ${formatTime(p.taken)} again. The disk it had until now is kept as a snapshot.`,
                );
              }}
            />
          ))}
        </ul>
      ))}
      {!showAll && total > SHOWN && (
        <Button className="self-start" onClick={() => setShowAll(true)}>
          Show all {total}
        </Button>
      )}
    </Section>
  );
}

interface RowProps {
  name: string;
  point: BackupPoint;
  /** id of the text that says why a restore is not possible now. */
  blocked?: string;
  onRestored: () => Promise<void>;
}

function BackupRow({ name, point: p, blocked, onRestored }: RowProps) {
  const [ask, setAsk] = useState(false);
  const when = formatTime(p.taken);
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border py-2.5 first:border-t-0">
      <p className="min-w-0 flex-1 basis-56">
        {when}{" "}
        <span className="text-muted-foreground">
          · {p.full ? "full copy" : "what changed"}, {formatBytes(p.size)}
        </span>
      </p>
      <Button
        disabled={blocked !== undefined}
        aria-describedby={blocked}
        aria-label={`Restore the backup from ${when}`}
        onClick={() => setAsk(true)}
      >
        Restore…
      </Button>
      <ConfirmAction
        open={ask}
        title={`Restore ${name} to the backup from ${when}?`}
        confirmLabel="Restore"
        action={async () => {
          await vmCall("POST", `/machines/${name}/backup-restore`, {
            backup: p.backup,
            until: p.point,
          });
          await onRestored();
        }}
        onClose={() => setAsk(false)}
      >
        <p>
          {name} gets the disk it had then. The disk as it is now is first kept as a new snapshot.
        </p>
      </ConfirmAction>
    </li>
  );
}
