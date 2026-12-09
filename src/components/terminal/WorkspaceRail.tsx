import { Link } from "@tanstack/react-router";
import { Box, Loader2, Plus, X } from "lucide-react";

import type { SessionInfo } from "@/components/terminal/types";
import { colorForWorkspace } from "@/components/terminal/workspace-colors";
import { Menu, type MenuItem } from "@/components/ui/Menu";
import type { Machine } from "@/lib/vm";
import { workspaceNumber } from "../../../server/protocol";

interface Props {
  /** "vertical" = the right rail on wide screens; "horizontal" = mobile strip above the tabs. */
  orientation: "vertical" | "horizontal";
  sessions: SessionInfo[];
  activeSession: string | null;
  onSelect: (name: string) => void;
  /** Open a workspace: on the host, or in the named machine. */
  onAdd: (machine?: string) => void;
  /** Ask to close a workspace (the page confirms first: it ends everything running in it). */
  onRemove: (session: SessionInfo) => void;
  /** The host's machines, when it has any to offer; undefined on a host without them. */
  machines?: Machine[];
  /** A new workspace has been asked for and is not there yet. */
  adding: boolean;
  /** The machines' pages are showing, not the terminals. */
  onMachines: boolean;
  /** Go and make a machine. */
  onNewMachine: () => void;
}

const square =
  "relative flex h-9 w-9 shrink-0 items-center justify-center rounded-md border transition-all";
const quiet = `${square} border-border text-muted-foreground hover:text-foreground disabled:opacity-40`;

/** Where a new workspace can live: the host, or a machine that is running. */
function placeItems(
  machines: Machine[],
  onAdd: Props["onAdd"],
  onNewMachine: Props["onNewMachine"],
): MenuItem[] {
  return [
    { label: "This host", hint: "A workspace on the server itself", onSelect: () => onAdd() },
    ...machines.map((m): MenuItem => {
      if (!m.ours)
        return { label: m.name, hint: "Made by another tool: no login from here", disabled: true };
      if (m.state !== "running")
        return {
          label: m.name,
          hint: `Machine, ${m.state}. Start it under Machines.`,
          disabled: true,
        };
      return { label: m.name, hint: "Machine, running", onSelect: () => onAdd(m.name) };
    }),
    { separator: true },
    { label: "New machine…", onSelect: onNewMachine },
  ];
}

// Workspace chooser, shared between the workspace right rail and the mobile top strip so the
// buttons stay a single source of truth.
export function WorkspaceRail({
  orientation,
  sessions,
  activeSession,
  onSelect,
  onAdd,
  onRemove,
  machines,
  adding,
  onMachines,
  onNewMachine,
}: Props) {
  const vertical = orientation === "vertical";
  // With machines the rail carries words too (their names, "Machines"), so it is a little wider.
  const container = vertical
    ? `flex ${machines ? "w-16" : "w-12"} shrink-0 flex-col items-center gap-1.5 overflow-y-auto border-l border-border bg-card py-2`
    : "flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border bg-card px-2 py-1.5";
  // A machine whose last backup failed: said here, since its own page is rarely open.
  const troubled = (machines ?? []).filter((m) => m.last?.backup?.ok === false).length;
  const active = sessions.find((d) => d.name === activeSession);
  const addIcon = adding ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />;

  return (
    <div className={container}>
      {sessions.map((d) => {
        const isActive = d.name === activeSession;
        const n = workspaceNumber(d.name);
        const c = colorForWorkspace(d.name);
        const where = d.machine ? ` in ${d.machine}` : "";
        return (
          <button
            key={d.name}
            type="button"
            onClick={() => onSelect(d.name)}
            // Middle-click: a shortcut for the close button below (same confirmation).
            onAuxClick={(e) => e.button === 1 && onRemove(d)}
            aria-label={`Workspace ${n}${where}`}
            // On the machines' pages no workspace is the current page; the active one keeps its colour.
            aria-current={(isActive && !onMachines) || undefined}
            title={`Workspace ${n}${where}`}
            className={`${square} font-mono text-sm font-semibold ${d.machine ? "h-auto min-h-9 w-auto min-w-9 max-w-14 flex-col px-1 py-0.5" : ""}`}
            style={
              isActive
                ? {
                    borderColor: c,
                    backgroundColor: `color-mix(in oklch, ${c} 22%, transparent)`,
                    color: c,
                    boxShadow: `inset 0 0 0 1px ${c}`,
                  }
                : { borderColor: "var(--color-border)", color: c, opacity: 0.55 }
            }
          >
            {n}
            {/* Which machine it is in, without hovering. */}
            {d.machine && (
              <span className="max-w-full truncate font-sans text-[10px] font-normal leading-tight">
                {d.machine}
              </span>
            )}
          </button>
        );
      })}
      {machines ? (
        <Menu
          label="New workspace"
          title="New workspace"
          items={placeItems(machines, onAdd, onNewMachine)}
          buttonClassName={`${quiet} border-dashed`}
        >
          {addIcon}
        </Menu>
      ) : (
        <button
          type="button"
          onClick={() => onAdd()}
          aria-label="New workspace"
          title="New workspace"
          aria-busy={adding || undefined}
          className={`${quiet} border-dashed`}
        >
          {addIcon}
        </button>
      )}
      <button
        type="button"
        onClick={() => active && onRemove(active)}
        disabled={!active}
        aria-label={active ? `Close workspace ${workspaceNumber(active.name)}…` : "Close workspace"}
        title={active ? `Close workspace ${workspaceNumber(active.name)}…` : undefined}
        className={`${quiet} border-transparent`}
      >
        <X size={16} />
      </button>
      {machines && (
        <Link
          to="/machines"
          aria-current={onMachines ? "page" : undefined}
          aria-label={
            troubled
              ? `Machines, ${troubled} ${troubled === 1 ? "needs" : "need"} attention`
              : undefined
          }
          title={troubled ? "A machine's last backup failed" : undefined}
          className={`relative flex shrink-0 flex-col items-center gap-0.5 rounded-md px-1.5 py-1 text-[10px] leading-tight hover:bg-accent hover:text-foreground ${
            vertical ? "mt-auto" : "ml-auto"
          } ${onMachines ? "bg-accent text-foreground" : "text-muted-foreground"}`}
        >
          <Box size={16} aria-hidden />
          Machines
          {troubled > 0 && (
            <span
              className="absolute right-1 top-0.5 h-2 w-2 rounded-full bg-amber-400"
              aria-hidden
            />
          )}
        </Link>
      )}
    </div>
  );
}
