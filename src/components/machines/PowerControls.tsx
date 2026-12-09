import { useRef, useState } from "react";

import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { useWorkspaces } from "@/components/terminal/workspaces-context";
import { vmCall, type Machine } from "@/lib/vm";

import { workspaceNumber } from "../../../server/protocol";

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
  // A stop or reboot that would cut off open workspaces, while the question is open.
  const [asking, setAsking] = useState<"stop" | "reboot" | null>(null);
  const row = useRef<HTMLDivElement>(null);
  const actions = powerFor(m.state);
  const open = (useWorkspaces()?.sessions ?? []).filter((s) => s.machine === m.name);
  const where =
    open.length === 0
      ? "its workspaces"
      : open.length === 1
        ? `workspace ${workspaceNumber(open[0].name)}`
        : `workspaces ${open.map((s) => workspaceNumber(s.name)).join(", ")}`;

  const act = (action: Power) => {
    setRebooted(false);
    void run(action, async () => {
      await power(m.name, action);
      await onChanged();
    }).then((ok) => setRebooted(ok && action === "reboot"));
  };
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
            onClick={() =>
              (action === "stop" || action === "reboot") && open.length > 0
                ? setAsking(action)
                : act(action)
            }
          >
            {pending === action ? POWER[action].pending : POWER[action].label}
          </Button>
        ))}
        {m.state !== "stopped" && (
          <Button
            // Apart from the others: it is not the usual way to stop.
            className="sm:ml-6"
            variant="danger"
            disabled={pending !== null}
            onClick={() => setConfirmForce(true)}
          >
            Force stop…
          </Button>
        )}
        <span role="status" className="text-sm text-muted-foreground">
          {rebooted && `${m.name} was asked to reboot.`}
        </span>
      </div>
      {error && <Notice onDismiss={clearError}>{error}</Notice>}
      <ConfirmAction
        open={asking !== null}
        title={`${asking === "reboot" ? "Reboot" : "Stop"} ${m.name}?`}
        confirmLabel={asking === "reboot" ? "Reboot" : "Stop"}
        action={async () => {
          if (asking) act(asking);
        }}
        onClose={() => setAsking(null)}
      >
        <p>
          The terminals in {where} lose their connection, and what runs in them ends. Once {m.name}{" "}
          runs again, Enter in a terminal connects it.
        </p>
      </ConfirmAction>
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
