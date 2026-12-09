import { Box, Loader2, Plus, X } from "lucide-react";

import type { SessionInfo } from "@/components/terminal/types";
import { colorForDesktop } from "@/components/terminal/desktop-colors";
import { Menu, type MenuItem } from "@/components/ui/Menu";
import type { Machine } from "@/lib/vm";
import { desktopNumber } from "../../../server/protocol";

interface Props {
  /** "vertical" = desktop right rail; "horizontal" = mobile strip above the tabs. */
  orientation: "vertical" | "horizontal";
  sessions: SessionInfo[];
  activeSession: string | null;
  onSelect: (name: string) => void;
  /** Open a desktop: on the host, or in the named machine. */
  onAdd: (machine?: string) => void;
  /** Ask to close a desktop (the page confirms first: it ends everything running in it). */
  onRemove: (session: SessionInfo) => void;
  /** The host's machines, when it has any to offer; undefined on a host without them. */
  machines?: Machine[];
  /** A new desktop has been asked for and is not there yet. */
  adding: boolean;
}

const square =
  "relative flex h-9 w-9 shrink-0 items-center justify-center rounded-md border transition-all";
const quiet = `${square} border-border text-muted-foreground hover:text-foreground disabled:opacity-40`;

/** Where a new desktop can live: the host, or a machine that is running. */
function placeItems(machines: Machine[], onAdd: Props["onAdd"]): MenuItem[] {
  return [
    { label: "This host", hint: "A desktop on the server itself", onSelect: () => onAdd() },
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
    { label: "Manage machines…", to: "/machines" },
  ];
}

// Desktop chooser, shared between the desktop right rail and the mobile top strip so the
// buttons stay a single source of truth.
export function DesktopSwitcher({
  orientation,
  sessions,
  activeSession,
  onSelect,
  onAdd,
  onRemove,
  machines,
  adding,
}: Props) {
  const container =
    orientation === "vertical"
      ? "flex w-12 shrink-0 flex-col items-center gap-1.5 border-l border-border bg-card py-2"
      : "flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border bg-card px-2 py-1.5";
  const active = sessions.find((d) => d.name === activeSession);
  const addIcon = adding ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />;

  return (
    <div className={container}>
      {sessions.map((d) => {
        const isActive = d.name === activeSession;
        const n = desktopNumber(d.name);
        const c = colorForDesktop(d.name);
        const where = d.machine ? ` in ${d.machine}` : "";
        return (
          <button
            key={d.name}
            type="button"
            onClick={() => onSelect(d.name)}
            // Middle-click: a shortcut for the close button below (same confirmation).
            onAuxClick={(e) => e.button === 1 && onRemove(d)}
            aria-label={`Desktop ${n}${where}`}
            aria-current={isActive || undefined}
            title={`Desktop ${n}${where}`}
            className={`${square} font-mono text-sm font-semibold`}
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
            {d.machine && <Box size={10} className="absolute bottom-0.5 right-0.5" aria-hidden />}
          </button>
        );
      })}
      {machines ? (
        <Menu
          label="New desktop"
          title="New desktop"
          items={placeItems(machines, onAdd)}
          buttonClassName={`${quiet} border-dashed`}
        >
          {addIcon}
        </Menu>
      ) : (
        <button
          type="button"
          onClick={() => onAdd()}
          aria-label="New desktop"
          title="New desktop"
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
        aria-label={active ? `Close desktop ${desktopNumber(active.name)}…` : "Close desktop"}
        title={active ? `Close desktop ${desktopNumber(active.name)}…` : undefined}
        className={`${quiet} border-transparent`}
      >
        <X size={16} />
      </button>
    </div>
  );
}
