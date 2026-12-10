import { useId, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/Button";
import { Field, inputClass } from "@/components/ui/Field";
import { Notice } from "@/components/ui/Notice";
import { GPU_DRIVER_EXTRA, useVm, vmCall, type Gpus, type Machine } from "@/lib/vm";

import { Check } from "./Check";
import { ConfirmAction } from "./ConfirmAction";
import { Section } from "./Section";
import { useAction } from "./useAction";

interface Props {
  machine: Machine;
  onChanged: () => Promise<void>;
}

/**
 * What is seldom changed, in two groups: what can change any time, and what only while the
 * machine is stopped (a virtual machine's hardware is fixed while it runs).
 */
export function Settings({ machine: m, onChanged }: Props) {
  const anyTime = useId();
  const whileStopped = useId();
  const stopped = m.state === "stopped";
  const toggle = (what: "autostart" | "display") => async (on: boolean) => {
    await vmCall("POST", `/machines/${m.name}/${what}`, { state: on ? "on" : "off" });
    await onChanged();
  };
  return (
    <Section title="Settings">
      <div role="group" aria-labelledby={anyTime} className="flex flex-col gap-3">
        <h3 id={anyTime} className="font-medium">
          Any time
        </h3>
        <SavedCheck
          label="Starts when the host starts"
          checked={m.autostart}
          save={toggle("autostart")}
        />
        <Extras machine={m} onChanged={onChanged} />
      </div>
      <div
        role="group"
        aria-labelledby={whileStopped}
        className="flex flex-col gap-3 border-t border-border pt-4"
      >
        <h3 id={whileStopped} className="font-medium">
          Only while it is stopped
        </h3>
        {!stopped && (
          <p className="text-muted-foreground">
            {m.name} is {m.state}. Stop it with the buttons at the top to change these.
          </p>
        )}
        <SavedCheck
          label="Has a console (a screen to see it on)"
          checked={m.display !== null}
          blocked={stopped ? undefined : "Needs it stopped."}
          save={toggle("display")}
        />
        <GpuSettings machine={m} onChanged={onChanged} />
      </div>
    </Section>
  );
}

/** The host's extras: which the machine has, and installing one in it now. */
function Extras({ machine: m, onChanged }: Props) {
  const heading = useId();
  const all = useVm<Record<string, string>>("/opts");
  const { pending, error, run } = useAction();
  if (!all.data || Object.keys(all.data).length === 0) return null;
  const running = m.state === "running";
  // null or missing: the machine is older than the host's list of what it got.
  const known = m.opts ?? null;
  return (
    <div role="group" aria-labelledby={heading} className="flex flex-col gap-2">
      <h4 id={heading}>Extras</h4>
      {known === null && (
        <p className="text-muted-foreground">
          Which extras {m.name} got when it was made is not recorded.
        </p>
      )}
      <ul className="max-w-xl rounded-md border border-border px-3">
        {Object.entries(all.data).map(([key, text]) => (
          <li
            key={key}
            className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border py-2.5 first:border-t-0"
          >
            <p className="min-w-0 flex-1 basis-56">
              <span className="font-medium">{key}</span>
              <span className="block text-muted-foreground">{text}</span>
            </p>
            {known?.includes(key) ? (
              <span className="text-muted-foreground">Installed</span>
            ) : key === GPU_DRIVER_EXTRA && m.gpus.length === 0 ? (
              // Without a GPU in the machine the driver's install fails.
              <span className="text-muted-foreground">Add a GPU first, below</span>
            ) : (
              <Button
                busy={pending === key}
                disabled={pending !== null || !running}
                aria-label={`Install ${key} in ${m.name}`}
                onClick={() =>
                  void run(key, async () => {
                    await vmCall("POST", `/machines/${m.name}/opts`, { opt: key });
                    await onChanged();
                  })
                }
              >
                {pending === key ? "Installing…" : "Install"}
              </Button>
            )}
          </li>
        ))}
      </ul>
      <p role="status" className="text-muted-foreground">
        {pending
          ? `Installing ${pending} in ${m.name}. This takes some minutes.`
          : running
            ? ""
            : `Start ${m.name} to install extras.`}
      </p>
      {error && <Notice>{error}</Notice>}
    </div>
  );
}

interface SavedCheckProps {
  label: string;
  checked: boolean;
  /** Why it cannot be changed now. */
  blocked?: string;
  save: (on: boolean) => Promise<void>;
}

/** A checkbox that applies at once, and says that it was saved or why not. */
function SavedCheck({ label, checked, blocked, save }: SavedCheckProps) {
  const status = useId();
  const [saved, setSaved] = useState(false);
  const { pending, error, run } = useAction();
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-3">
        <Check
          label={label}
          // While it is being saved, show what was asked for.
          checked={pending ? pending === "on" : checked}
          disabled={blocked !== undefined}
          describedBy={status}
          onChange={(on) => {
            if (pending) return;
            setSaved(false);
            void run(on ? "on" : "off", () => save(on)).then(setSaved);
          }}
        />
        <span id={status} role="status" className="text-xs text-muted-foreground">
          {blocked ?? (pending ? "Saving…" : saved ? "Saved." : "")}
        </span>
      </div>
      {error && <Notice className="mb-2">{error}</Notice>}
    </div>
  );
}

/** "1 GPU of 8 GiB", "2 GPUs of 16 GiB", "2 GPUs: 8 GiB, 16 GiB". */
function showGpus(gibs: number[]) {
  const n = gibs.length === 1 ? "1 GPU" : `${gibs.length} GPUs`;
  return gibs.every((g) => g === gibs[0])
    ? `${n} of ${gibs[0]} GiB`
    : `${n}: ${gibs.map((g) => `${g} GiB`).join(", ")}`;
}

function GpuSettings({ machine: m, onChanged }: Props) {
  const heading = useId();
  const blocked = useId();
  const group = useRef<HTMLDivElement>(null);
  const gpus = useVm<Gpus>("/gpus");
  const extras = useVm<Record<string, string>>("/opts");
  const [vram, setVram] = useState("8");
  const [count, setCount] = useState("1");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const { pending, error, run } = useAction();
  const stopped = m.state === "stopped";
  // What it wants decides; a machine the host has not kept that for counts the slices it has.
  const gpuCount = m.gpus_wanted?.length ?? m.gpus.length;

  // A host without GPU slicing has no answer here: then there is nothing to offer.
  if (!gpus.data) return null;

  const changed = async () => {
    await Promise.all([onChanged(), gpus.reload()]);
  };
  // Only when the host has the driver as an extra and keeps the machine's list: an older machine
  // (opts not known) may have got its driver by hand.
  const needsDriver =
    gpuCount > 0 &&
    extras.data?.[GPU_DRIVER_EXTRA] !== undefined &&
    m.opts != null &&
    !m.opts.includes(GPU_DRIVER_EXTRA);

  function add(e: FormEvent) {
    e.preventDefault();
    void run("add", async () => {
      await vmCall("POST", `/machines/${m.name}/gpu-attach`, {
        vram: Number(vram),
        count: Number(count),
      });
      await changed();
    });
  }

  return (
    <div
      ref={group}
      tabIndex={-1}
      role="group"
      aria-labelledby={heading}
      className="flex flex-col gap-3"
    >
      <h4 id={heading}>GPUs</h4>
      <p>
        {gpuCount === 0 && "This machine has no GPU."}
        {gpuCount > 0 &&
          m.gpus_wanted &&
          `This machine gets ${showGpus(m.gpus_wanted)} each time it starts, if the cards have room then; stopped, it holds none. `}
        {gpuCount > 0 &&
          !m.gpus_wanted &&
          `This machine has ${gpuCount === 1 ? "1 GPU" : `${gpuCount} GPUs`}: `}
        {m.gpus.length > 0 && (!m.gpus_wanted || m.state === "running") && (
          <span className="font-mono text-xs">
            {m.gpus_wanted ? "Now: " : ""}
            {m.gpus.join(", ")}
          </span>
        )}
      </p>
      {needsDriver && (
        <p role="status">
          {m.name} cannot use {gpuCount === 1 ? "its GPU" : "its GPUs"} yet: the driver is not
          installed in it. {stopped ? `Start ${m.name}, then install` : "Install"} the extra{" "}
          <span className="font-medium">{GPU_DRIVER_EXTRA}</span> under Extras above.
        </p>
      )}
      <p className="text-muted-foreground">
        Free now on the host's cards, beside the running machines:{" "}
        {(
          gpus.data.cards ??
          Object.entries(gpus.data.free_gib).map(([card, gib]) => ({
            card,
            free_gib: gib,
            only_gib: null,
          }))
        )
          .map(
            (c) =>
              `${c.free_gib} GiB${c.only_gib && c.free_gib ? ` in ${c.only_gib} GiB slices` : ""} (${c.card})`,
          )
          .join(", ")}
        .
      </p>
      {!stopped && (
        <p id={blocked} className="sr-only">
          Needs it stopped.
        </p>
      )}
      <form onSubmit={add} className="flex flex-wrap items-end gap-3">
        <Field label="Memory per GPU">
          <select
            value={vram}
            disabled={!stopped}
            onChange={(e) => setVram(e.target.value)}
            className={inputClass}
          >
            <option value="4">4 GiB</option>
            <option value="8">8 GiB</option>
            <option value="16">16 GiB</option>
          </select>
        </Field>
        <Field label="Number of GPUs">
          <select
            value={count}
            disabled={!stopped}
            onChange={(e) => setCount(e.target.value)}
            className={inputClass}
          >
            <option value="1">1</option>
            <option value="2">2</option>
          </select>
        </Field>
        <Button
          type="submit"
          className="min-h-[42px]"
          busy={pending !== null}
          disabled={!stopped}
          aria-describedby={stopped ? undefined : blocked}
        >
          {pending ? "Adding…" : "Add GPU"}
        </Button>
      </form>
      {error && <Notice>{error}</Notice>}
      {gpuCount > 0 && (
        <Button
          variant="danger"
          className="self-start"
          disabled={!stopped}
          aria-describedby={stopped ? undefined : blocked}
          onClick={() => setConfirmRemove(true)}
        >
          Remove its GPUs…
        </Button>
      )}
      <ConfirmAction
        open={confirmRemove}
        title={`Remove the GPUs from ${m.name}?`}
        confirmLabel="Remove its GPUs"
        danger
        action={() => vmCall("POST", `/machines/${m.name}/gpu-detach`, {})}
        onClose={() => setConfirmRemove(false)}
        // The button goes with the GPUs: the group takes the focus.
        onDone={() => void changed().then(() => group.current?.focus())}
      >
        <p>
          {m.name} loses {gpuCount === 1 ? "its GPU" : `all ${gpuCount} of its GPUs`}. You can add
          GPUs again later.
        </p>
      </ConfirmAction>
    </div>
  );
}
