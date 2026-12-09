import { useRef, useState } from "react";
import { ExternalLink } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { vmCall, type Machine } from "@/lib/vm";

import { ConfirmAction } from "./ConfirmAction";
import { POWER, power, powerFor, type Power } from "./power";
import { useAction } from "./useAction";

interface Props {
  machine: Machine;
  onChanged: () => Promise<void>;
}

export function PowerControls({ machine: m, onChanged }: Props) {
  const { pending, error, run, clearError } = useAction<Power>();
  // A reboot leaves the state as it was, so it is said in words.
  const [rebooted, setRebooted] = useState(false);
  const [confirmForce, setConfirmForce] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const actions = powerFor(m.state);
  return (
    <div className="mt-3 flex flex-col gap-3">
      <div ref={row} className="flex flex-wrap items-center gap-2">
        {actions.map((action, i) => (
          <Button
            // By position, not by action: Stop turns into Start in place and keeps the focus.
            key={i}
            variant={i === 0 && m.state !== "running" ? "primary" : "default"}
            busy={pending === action}
            disabled={pending !== null}
            onClick={() => {
              setRebooted(false);
              void run(action, async () => {
                await power(m.name, action);
                await onChanged();
              }).then((ok) => setRebooted(ok && action === "reboot"));
            }}
          >
            {pending === action ? POWER[action].pending : POWER[action].label}
          </Button>
        ))}
        {m.state !== "stopped" && (
          <Button
            variant="danger"
            disabled={pending !== null}
            onClick={() => setConfirmForce(true)}
          >
            Force stop…
          </Button>
        )}
        {m.display && m.state === "running" && (
          <a
            href={`/machines/${m.name}/screen`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-9 items-center gap-1.5 px-1 text-sm font-medium underline underline-offset-4"
          >
            Open screen <ExternalLink size={14} aria-hidden />
            <span className="sr-only">(opens in a new tab)</span>
          </a>
        )}
        <span role="status" className="text-sm text-muted-foreground">
          {rebooted && `${m.name} was asked to reboot.`}
        </span>
      </div>
      {error && <Notice onDismiss={clearError}>{error}</Notice>}
      <ConfirmAction
        open={confirmForce}
        title={`Force stop ${m.name}?`}
        confirmLabel="Force stop"
        danger
        action={() => vmCall("POST", `/machines/${m.name}/stop`, { force: true })}
        onClose={() => setConfirmForce(false)}
        // "Force stop…" goes with the running machine: the first button (Start) takes the focus.
        onDone={() => void onChanged().then(() => row.current?.querySelector("button")?.focus())}
      >
        <p>This cuts its power. Unsaved work in the machine is lost.</p>
      </ConfirmAction>
    </div>
  );
}
