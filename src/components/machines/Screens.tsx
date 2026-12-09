import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { useWorkspaces } from "@/components/terminal/workspaces-context";
import { screenTitle, useVm, vmCall, type Machine, type Screen } from "@/lib/vm";

import { ConfirmAction } from "./ConfirmAction";
import { Section } from "./Section";
import { useAction } from "./useAction";

/**
 * The graphical screens in a running machine: desktops of their own, made here or by programs
 * in the machine (`desk new`). Each opens as a tab beside the machine's terminals.
 */
export function Screens({ machine: m }: { machine: Machine }) {
  const list = useVm<Screen[]>(`/machines/${m.name}/screens`, 10_000);
  const workspaces = useWorkspaces();
  const { pending, error, run } = useAction();
  const [removing, setRemoving] = useState<Screen | null>(null);

  // Without the extra the API says how to get it; the extras are under Settings.
  if (list.error && !list.data)
    return (
      <Section title="Screens">
        <p className="text-muted-foreground">
          Screens are desktops of their own in the machine, for you and for programs such as a
          browser run by an agent. They need the extra "screens" (under Settings).
        </p>
      </Section>
    );

  return (
    <Section title="Screens">
      <p className="max-w-prose text-muted-foreground">
        Desktops of their own in the machine, for you and for programs such as a browser run by an
        agent (which makes its own with <code>desk new</code> there). Each opens as a tab beside the
        machine's terminals.
      </p>
      {list.loading && <p className="text-muted-foreground">Loading the screens…</p>}
      {list.data && list.data.length === 0 && (
        <p className="text-muted-foreground">No screens yet.</p>
      )}
      {list.data && list.data.length > 0 && (
        <ul className="max-w-xl rounded-md border border-border px-3">
          {list.data.map((s) => (
            <li
              key={s.n}
              className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border py-2.5 first:border-t-0"
            >
              <p className="min-w-0 flex-1 basis-48">
                {screenTitle(s)}
                <span className="text-muted-foreground">
                  {" "}
                  · {s.size}
                  {s.by && `, made by ${s.by}`}
                  {!s.running && ", not running"}
                </span>
              </p>
              {workspaces && (
                <Button onClick={() => workspaces.openMachine(m.name, String(s.n))}>Open</Button>
              )}
              <Button
                variant="danger"
                aria-label={`Remove ${screenTitle(s)}`}
                onClick={() => setRemoving(s)}
              >
                Remove…
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div>
        <Button
          busy={pending !== null}
          onClick={() =>
            void run("new", async () => {
              const s = await vmCall<Screen>("POST", `/machines/${m.name}/screen-new`, {});
              await list.reload();
              workspaces?.openMachine(m.name, String(s.n));
            })
          }
        >
          {pending ? "Making a screen…" : "New screen"}
        </Button>
      </div>
      {error && <Notice>{error}</Notice>}
      <ConfirmAction
        open={removing !== null}
        title={`Remove ${removing ? screenTitle(removing) : ""} from ${m.name}?`}
        confirmLabel="Remove screen"
        danger
        action={() =>
          vmCall("POST", `/machines/${m.name}/screen-rm`, { screen: String(removing?.n) })
        }
        onClose={() => setRemoving(null)}
        onDone={() => void list.reload()}
      >
        <p>The programs on it end. Its tabs show that it is gone.</p>
      </ConfirmAction>
    </Section>
  );
}
