import { ExternalLink } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { useWorkspaces } from "@/components/terminal/workspaces-context";
import type { Machine } from "@/lib/vm";

import { workspaceNumber } from "../../../server/protocol";

/** Where you work with the machine: its terminals and its console, beside the others. */
export function WorkRow({ machine: m }: { machine: Machine }) {
  const workspaces = useWorkspaces();
  if (m.state !== "running") return null;
  // A machine made by another tool has no login from here; its screen opens on its own tab.
  if (!m.ours || !workspaces)
    return m.display ? (
      <p className="mt-3 text-sm">
        <a
          href={`/machines/${m.name}/screen`}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1.5 font-medium underline underline-offset-4"
        >
          Open its screen <ExternalLink size={14} aria-hidden />
          <span className="sr-only">(opens in a new browser tab)</span>
        </a>
      </p>
    ) : null;

  const here = workspaces.sessions.filter((s) => s.machine === m.name);
  const where = here.map((s) => workspaceNumber(s.name)).join(", ");
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
      {here.length > 0 && (
        <span className="text-muted-foreground">
          In workspace{here.length > 1 ? "s" : ""} {where}:
        </span>
      )}
      <Button variant="primary" onClick={() => workspaces.openMachine(m.name, "terminal")}>
        {here.length > 0 ? "Go to its terminals" : "Open a terminal"}
      </Button>
      {m.display && (
        <Button onClick={() => workspaces.openMachine(m.name, "console")}>Open its console</Button>
      )}
    </div>
  );
}
