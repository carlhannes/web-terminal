import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { POWER, power, powerFor, type Power } from "@/components/machines/power";
import { useAction } from "@/components/machines/useAction";
import type { Machine } from "@/lib/vm";

interface Props {
  /** The machine's name, as the workspace carries it. */
  name: string;
  /** What the host says about it now; undefined when it has no machine of that name. */
  machine: Machine | undefined;
  onChanged: () => Promise<void>;
}

const WHAT_IT_MEANS: Record<string, string> = {
  stopped: "Its terminals are not connected.",
  paused: "What you type waits until it runs again.",
};

/**
 * Shown over a workspace whose machine is not running: why its terminals do not answer, and the
 * way back. The terminals themselves stay (each offers to connect again), so nothing is lost.
 */
export function MachineDown({ name, machine, onChanged }: Props) {
  const { pending, error, run } = useAction<Power>();
  if (machine?.state === "running") return null;
  const action = machine ? powerFor(machine.state)[0] : null;
  return (
    <Notice kind="info" className="shrink-0 rounded-none border-x-0 border-t-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>
          {machine
            ? `${name} is ${machine.state}. ${WHAT_IT_MEANS[machine.state] ?? ""}`
            : `The machine ${name} no longer exists. Close this workspace when you are done with it.`}
        </span>
        {action && (
          <Button
            busy={pending !== null}
            onClick={() =>
              void run(action, async () => {
                await power(name, action);
                await onChanged();
              })
            }
          >
            {pending ? POWER[pending].pending : `${POWER[action].label} ${name}`}
          </Button>
        )}
      </div>
      {error && <p className="mt-1 text-destructive">{error}</p>}
    </Notice>
  );
}
