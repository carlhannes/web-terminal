import { useId, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/Button";
import { Field, inputClass } from "@/components/ui/Field";
import { Notice } from "@/components/ui/Notice";
import { formatTime, vmCall, type Machine, type Snapshot, type VmData } from "@/lib/vm";

import { ConfirmAction } from "./ConfirmAction";
import { LastRunReport } from "./LastRunReport";
import { Section } from "./Section";
import { useAction } from "./useAction";

/** How many are listed before "Show all". */
export const SHOWN = 5;

const KIND: Record<string, string> = {
  manual: "manual",
  scheduled: "scheduled",
  "before-restore": "kept before a restore",
};

interface Props {
  machine: Machine;
  snapshots: VmData<Snapshot[]>;
  /** A restore changed the machine's disk. */
  onRestored: () => Promise<void>;
}

export function Snapshots({ machine: m, snapshots, onRestored }: Props) {
  const blocked = useId();
  const list = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState("");
  const [restored, setRestored] = useState<string | null>(null);
  const { pending, error, run } = useAction();
  const stopped = m.state === "stopped";
  const [showAll, setShowAll] = useState(false);
  const newestFirst = [...(snapshots.data ?? [])].sort((a, b) => b.taken - a.taken);
  const shown = showAll ? newestFirst : newestFirst.slice(0, SHOWN);

  async function take(e: FormEvent) {
    e.preventDefault();
    const taken = await run("take", async () => {
      await vmCall(
        "POST",
        `/machines/${m.name}/snapshot`,
        note.trim() ? { label: note.trim() } : {},
      );
      await snapshots.reload();
    });
    if (taken) setNote("");
  }

  return (
    <Section title="Snapshots">
      <p className="max-w-prose text-muted-foreground">
        A snapshot is a quick copy of the disk on the same disks as the machine: it undoes mistakes,
        it does not survive a disk failure.
      </p>
      <LastRunReport what="snapshot" run={m.last?.snapshot} />
      <form onSubmit={take} className="flex flex-wrap items-end gap-2">
        <Field label="Note (optional)" className="min-w-0 flex-1 basis-56 sm:max-w-sm">
          <input value={note} onChange={(e) => setNote(e.target.value)} className={inputClass} />
        </Field>
        <Button type="submit" busy={pending !== null} className="min-h-[42px]">
          {pending ? "Taking snapshot…" : "Take snapshot"}
        </Button>
      </form>
      {error && <Notice>{error}</Notice>}
      {restored && (
        <Notice kind="info" onDismiss={() => setRestored(null)}>
          {restored}
        </Notice>
      )}
      <div ref={list} tabIndex={-1}>
        {snapshots.error && <Notice>The snapshots could not be loaded. {snapshots.error}</Notice>}
        {snapshots.loading && <p className="text-muted-foreground">Loading the snapshots…</p>}
        {snapshots.data && newestFirst.length === 0 && (
          <p className="text-muted-foreground">No snapshots yet.</p>
        )}
        {newestFirst.length > 0 && !stopped && (
          <p id={blocked} className="mb-2 text-muted-foreground">
            Stop the machine to restore a snapshot.
          </p>
        )}
        <ul>
          {shown.map((s) => (
            <SnapshotRow
              key={s.id}
              name={m.name}
              snapshot={s}
              blocked={stopped ? undefined : blocked}
              onRestored={async () => {
                await Promise.all([snapshots.reload(), onRestored()]);
                setRestored(
                  `${m.name} has the disk from ${formatTime(s.taken)} again. The disk it had until now is kept as a snapshot.`,
                );
              }}
              // The row goes, and its button with it: the list takes the focus.
              onDeleted={() => void snapshots.reload().then(() => list.current?.focus())}
            />
          ))}
        </ul>
        {shown.length < newestFirst.length && (
          <Button className="mt-2" onClick={() => setShowAll(true)}>
            Show all {newestFirst.length}
          </Button>
        )}
      </div>
    </Section>
  );
}

interface RowProps {
  name: string;
  snapshot: Snapshot;
  /** id of the text that says why a restore is not possible now. */
  blocked?: string;
  onRestored: () => Promise<void>;
  onDeleted: () => void;
}

function SnapshotRow({ name, snapshot: s, blocked, onRestored, onDeleted }: RowProps) {
  const [ask, setAsk] = useState<"restore" | "delete" | null>(null);
  const when = formatTime(s.taken);
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border py-2.5">
      <div className="min-w-0 flex-1 basis-56">
        <p>
          {when} <span className="text-muted-foreground">· {KIND[s.kind] ?? s.kind}</span>
        </p>
        {s.label && <p className="break-words text-muted-foreground">{s.label}</p>}
      </div>
      <div className="flex gap-2">
        <Button
          disabled={blocked !== undefined}
          aria-describedby={blocked}
          aria-label={`Restore the snapshot from ${when}`}
          onClick={() => setAsk("restore")}
        >
          Restore…
        </Button>
        <Button
          variant="danger"
          aria-label={`Delete the snapshot from ${when}`}
          onClick={() => setAsk("delete")}
        >
          Delete…
        </Button>
      </div>
      <ConfirmAction
        open={ask === "restore"}
        title={`Restore ${name} to the snapshot from ${when}?`}
        confirmLabel="Restore"
        action={async () => {
          await vmCall("POST", `/machines/${name}/restore`, { snapshot: s.id });
          await onRestored();
        }}
        onClose={() => setAsk(null)}
      >
        <p>
          {name} gets the disk it had then. The disk as it is now is first kept as a new snapshot.
        </p>
      </ConfirmAction>
      <ConfirmAction
        open={ask === "delete"}
        title={`Delete the snapshot from ${when}?`}
        confirmLabel="Delete snapshot"
        danger
        action={() => vmCall("POST", `/machines/${name}/snapshot-delete`, { snapshot: s.id })}
        onClose={() => setAsk(null)}
        onDone={onDeleted}
      >
        <p>It cannot be brought back. The machine's disk stays as it is.</p>
      </ConfirmAction>
    </li>
  );
}
