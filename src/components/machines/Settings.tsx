import { useId, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/Button";
import { Field, inputClass } from "@/components/ui/Field";
import { Notice } from "@/components/ui/Notice";
import { useVm, vmCall, type Gpus, type Machine } from "@/lib/vm";

import { Check } from "./Check";
import { ConfirmAction } from "./ConfirmAction";
import { Section } from "./Section";
import { useAction } from "./useAction";

interface Props {
  machine: Machine;
  onChanged: () => Promise<void>;
}

/** What is seldom changed: start with the host, the screen, the GPUs. */
export function Settings({ machine: m, onChanged }: Props) {
  const stopped = m.state === "stopped";
  const toggle = (what: "autostart" | "display") => async (on: boolean) => {
    await vmCall("POST", `/machines/${m.name}/${what}`, { state: on ? "on" : "off" });
    await onChanged();
  };
  return (
    <Section title="Settings">
      <div>
        <SavedCheck
          label="Starts when the host starts"
          checked={m.autostart}
          save={toggle("autostart")}
        />
        <SavedCheck
          label="Has a screen"
          checked={m.display !== null}
          blocked={stopped ? undefined : "Stop the machine to change this."}
          save={toggle("display")}
        />
      </div>
      <GpuSettings machine={m} onChanged={onChanged} />
    </Section>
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

function GpuSettings({ machine: m, onChanged }: Props) {
  const heading = useId();
  const blocked = useId();
  const group = useRef<HTMLDivElement>(null);
  const gpus = useVm<Gpus>("/gpus");
  const [vram, setVram] = useState("8");
  const [count, setCount] = useState("1");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const { pending, error, run } = useAction();
  const stopped = m.state === "stopped";

  // A host without GPU slicing has no answer here: then there is nothing to offer.
  if (!gpus.data) return null;

  const changed = async () => {
    await Promise.all([onChanged(), gpus.reload()]);
  };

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
      className="flex flex-col gap-3 border-t border-border pt-4"
    >
      <h3 id={heading} className="font-medium">
        GPUs
      </h3>
      <p>
        {m.gpus.length === 0
          ? "This machine has no GPU."
          : `This machine has ${m.gpus.length === 1 ? "1 GPU" : `${m.gpus.length} GPUs`}: `}
        <span className="font-mono text-xs">{m.gpus.join(", ")}</span>
      </p>
      <p className="text-muted-foreground">
        Free memory on the host's cards:{" "}
        {Object.entries(gpus.data.free_gib)
          .map(([card, gib]) => `${gib} GiB (${card})`)
          .join(", ")}
        .
      </p>
      {!stopped && (
        <p id={blocked} className="text-muted-foreground">
          Stop the machine to change its GPUs.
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
      {m.gpus.length > 0 && (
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
          {m.name} loses {m.gpus.length === 1 ? "its GPU" : `all ${m.gpus.length} of its GPUs`}. You
          can add GPUs again later.
        </p>
      </ConfirmAction>
    </div>
  );
}
