import { useId, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/Button";
import { Field, inputClass } from "@/components/ui/Field";
import { Notice } from "@/components/ui/Notice";
import { GPU_DRIVER_EXTRA, useVm, vmCall } from "@/lib/vm";

import { Check } from "./Check";
import { NumberField } from "./NumberField";
import { useAction } from "./useAction";

const NAME_RULE = "Lowercase letters, digits and hyphens, starting with a letter.";

function nameProblem(name: string, taken: string[]): string | null {
  if (!name) return "Give the machine a name.";
  if (name.length > 32) return `A name is at most 32 characters; this one has ${name.length}.`;
  if (!/^[a-z][a-z0-9-]*$/.test(name)) return `Use ${NAME_RULE.toLowerCase()} For example dev-1.`;
  if (taken.includes(name)) return `There is already a machine called ${name}.`;
  return null;
}

interface Props {
  /** Names in use. */
  taken: string[];
  onCancel: () => void;
  onCreated: (name: string) => void;
}

export function NewMachineForm({ taken, onCancel, onCreated }: Props) {
  const heading = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const allExtras = useVm<Record<string, string>>("/opts");
  // A new machine has no GPU yet (one is added on its page, while it is stopped), so the GPU's
  // driver cannot be installed at its first boot: it is offered there, not here.
  const extras = {
    ...allExtras,
    data:
      allExtras.data &&
      Object.fromEntries(Object.entries(allExtras.data).filter(([k]) => k !== GPU_DRIVER_EXTRA)),
  };
  // The host's Ubuntu releases, its default first. A host without the list gets its default.
  const releases = useVm<string[]>("/releases");
  // The host's own defaults.
  const [form, setForm] = useState({
    name: "",
    cpus: "4",
    memory: "16",
    disk: "120",
    extras: [] as string[],
    release: "",
    keyboard: "",
    autostart: true,
  });
  const [nameError, setNameError] = useState<string | null>(null);
  const { pending, error, run } = useAction();
  const creating = pending !== null;

  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const name = form.name.trim();
    const problem = nameProblem(name, taken);
    setNameError(problem);
    if (problem) return nameInput.current?.focus();
    const created = await run("create", () =>
      vmCall("POST", "/machines", {
        name,
        cpus: Number(form.cpus),
        memory: `${form.memory}G`,
        disk: `${form.disk}G`,
        ...(form.extras.length ? { opt: form.extras.join(",") } : {}),
        ...(form.release ? { release: form.release } : {}),
        ...(form.keyboard.trim() ? { keyboard: form.keyboard.trim() } : {}),
        ...(form.autostart ? {} : { no_autostart: true }),
      }),
    );
    if (created) onCreated(name);
  }

  return (
    <section
      aria-labelledby={heading}
      className="mt-4 rounded-lg border border-border bg-card p-4 sm:p-5"
    >
      <h2 id={heading} className="text-base font-semibold">
        New machine
      </h2>
      <form onSubmit={onSubmit} className="mt-3 max-w-xl space-y-4">
        <fieldset disabled={creating} className="space-y-4">
          <Field
            label="Name"
            hint={nameError ? <span className="text-destructive">{nameError}</span> : NAME_RULE}
          >
            <input
              ref={nameInput}
              autoFocus
              value={form.name}
              onChange={(e) => {
                set("name", e.target.value);
                // Once flagged, follow the typing so the message goes away when it is fixed.
                if (nameError) setNameError(nameProblem(e.target.value, taken));
              }}
              onBlur={() => {
                const name = form.name.trim();
                set("name", name);
                if (name) setNameError(nameProblem(name, taken));
              }}
              aria-invalid={nameError ? true : undefined}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              className={`${inputClass} font-mono`}
            />
          </Field>
          <div className="grid grid-cols-3 gap-3">
            <NumberField label="CPUs" min={1} value={form.cpus} onChange={(v) => set("cpus", v)} />
            <NumberField
              label="Memory, GiB"
              min={1}
              value={form.memory}
              onChange={(v) => set("memory", v)}
            />
            <NumberField
              label="Disk, GiB"
              min={1}
              value={form.disk}
              onChange={(v) => set("disk", v)}
            />
          </div>
          {releases.data && releases.data.length > 1 && (
            <Field label="Ubuntu" className="max-w-40">
              <select
                value={form.release || releases.data[0]}
                onChange={(e) => set("release", e.target.value)}
                className={inputClass}
              >
                {releases.data.map((r, i) => (
                  <option key={r} value={r}>
                    {r}
                    {i === 0 ? " (newest)" : ""}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field
            label="Keyboard layout"
            hint="The keyboard you will use its console and screens from, like se, us or de-nodeadkeys. Empty: the host's default."
            className="max-w-sm"
          >
            <input
              value={form.keyboard}
              onChange={(e) => set("keyboard", e.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              className={`${inputClass} font-mono`}
            />
          </Field>
          {extras.data && Object.keys(extras.data).length > 0 && (
            <fieldset>
              <legend className="mb-1 text-xs font-medium text-muted-foreground">
                Extras, installed in the first minutes (also later, on the machine's page)
              </legend>
              {Object.entries(extras.data).map(([key, description]) => (
                <Check
                  key={key}
                  label={key}
                  hint={description}
                  checked={form.extras.includes(key)}
                  onChange={(on) =>
                    set("extras", on ? [...form.extras, key] : form.extras.filter((k) => k !== key))
                  }
                />
              ))}
            </fieldset>
          )}
          {extras.error && !extras.data && (
            <p className="text-xs text-muted-foreground">
              The list of extras to install could not be loaded. {extras.error}
            </p>
          )}
          <div>
            <Check
              label="Start it when the host starts"
              checked={form.autostart}
              onChange={(on) => set("autostart", on)}
            />
          </div>
        </fieldset>
        {creating && <Notice kind="info">Creating {form.name}. This takes a minute or two.</Notice>}
        {error && <Notice>{error}</Notice>}
        <div className="flex gap-2">
          <Button type="submit" variant="primary" busy={creating}>
            {creating ? "Creating…" : "Create machine"}
          </Button>
          <Button onClick={onCancel} disabled={creating}>
            Cancel
          </Button>
        </div>
      </form>
    </section>
  );
}
