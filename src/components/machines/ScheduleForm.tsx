import { useState, type FormEvent } from "react";

import { Button } from "@/components/ui/Button";
import { Field, inputClass } from "@/components/ui/Field";
import { Notice } from "@/components/ui/Notice";
import { vmCall, type Machine, type Schedule } from "@/lib/vm";

import { Check } from "./Check";
import { NumberField } from "./NumberField";
import { Section } from "./Section";
import { useAction } from "./useAction";

const DAYS = {
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
  sun: "Sunday",
};

const legend = "mb-2 font-medium";

// Numbers are kept as typed, so a field can be emptied on the way to another value.
const toForm = (s: Schedule) => ({
  snapshot_every: String(s.snapshot_every),
  snapshot_keep: String(s.snapshot_keep),
  backup: s.backup,
  full_day: s.full_day,
  keep_fulls: String(s.keep_fulls),
});

/** The schedule in words, as it is saved. */
function scheduleInWords(s: Schedule): string[] {
  return [
    s.snapshot_every > 0
      ? `A snapshot every ${s.snapshot_every} ${s.snapshot_every === 1 ? "hour" : "hours"}; the newest ${s.snapshot_keep} are kept.`
      : "No scheduled snapshots.",
    s.backup
      ? `A backup every night: a full copy on ${DAYS[s.full_day as keyof typeof DAYS] ?? s.full_day}s, what changed on the other nights; ${s.keep_fulls} full ${s.keep_fulls === 1 ? "copy" : "copies"} kept.`
      : "No nightly backups.",
  ];
}

interface Props {
  name: string;
  schedule: Schedule;
  onChanged: () => Promise<void>;
}

/** The schedule as it is, and a form to change it behind a button. */
export function ScheduleForm({ name, schedule, onChanged }: Props) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(() => toForm(schedule));
  const [saved, setSaved] = useState(false);
  const { pending, error, run } = useAction();

  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => {
    setSaved(false);
    setForm((f) => ({ ...f, [key]: value }));
  };

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaved(
      await run("save", async () => {
        const machine = await vmCall<Machine>("POST", `/machines/${name}/schedule`, {
          snapshot_every: Number(form.snapshot_every),
          snapshot_keep: Number(form.snapshot_keep),
          backup: form.backup ? "on" : "off",
          full_day: form.full_day,
          keep_fulls: Number(form.keep_fulls),
        });
        if (machine.schedule) setForm(toForm(machine.schedule));
        await onChanged();
        setEditing(false);
      }),
    );
  }

  return (
    <Section title="Schedule">
      <div className="space-y-1">
        {scheduleInWords(schedule).map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
      {!editing && (
        <div className="flex items-center gap-3">
          <Button
            onClick={() => {
              setForm(toForm(schedule));
              setSaved(false);
              setEditing(true);
            }}
          >
            Change schedule
          </Button>
          <span role="status" className="text-muted-foreground">
            {saved && "Saved."}
          </span>
        </div>
      )}
      {editing && (
        <form onSubmit={save} className="space-y-4">
          <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
            <fieldset className="max-w-xs space-y-3">
              <legend className={legend}>Snapshots</legend>
              <NumberField
                label="Hours between snapshots"
                hint="0 = no scheduled snapshots"
                min={0}
                value={form.snapshot_every}
                onChange={(v) => set("snapshot_every", v)}
              />
              <NumberField
                label="Scheduled snapshots kept"
                hint="Older ones are deleted."
                min={1}
                value={form.snapshot_keep}
                onChange={(v) => set("snapshot_keep", v)}
              />
            </fieldset>
            <fieldset className="max-w-xs space-y-3">
              <legend className={legend}>Backups</legend>
              <Check
                label="Back up every night"
                checked={form.backup}
                onChange={(on) => set("backup", on)}
              />
              <Field label="Night of the full copy" hint="The other nights copy what changed.">
                <select
                  value={form.full_day}
                  onChange={(e) => set("full_day", e.target.value)}
                  className={inputClass}
                >
                  {Object.entries(DAYS).map(([key, day]) => (
                    <option key={key} value={key}>
                      {day}
                    </option>
                  ))}
                </select>
              </Field>
              <NumberField
                label="Full copies kept"
                hint="Each with the nights after it. Older ones are deleted."
                min={1}
                value={form.keep_fulls}
                onChange={(v) => set("keep_fulls", v)}
              />
            </fieldset>
          </div>
          {error && <Notice>{error}</Notice>}
          <div className="flex items-center gap-3">
            <Button type="submit" variant="primary" busy={pending !== null}>
              {pending ? "Saving…" : "Save schedule"}
            </Button>
            <Button onClick={() => setEditing(false)} disabled={pending !== null}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </Section>
  );
}
