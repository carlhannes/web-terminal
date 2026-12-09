import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { Box, ExternalLink, KeyRound, Monitor, Plus, X, LogOut, Pencil } from "lucide-react";

// Correlation id for newWindow requests. NOT crypto.randomUUID(): that is
// secure-context-only and is undefined over plain http://<LAN-IP>, which silently
// broke "new tab"/split while workspaces (which need no id) kept working.
let _reqSeq = 0;
const nextReqId = () => `r-${Date.now().toString(36)}-${(_reqSeq++).toString(36)}`;

import {
  type WorkspaceLayout,
  type LayoutPath,
  leafWindowIds,
  splitLeaf,
  setSizesAtPath,
  reconcileLayout,
} from "@/components/terminal/types";
import { PaneTree } from "@/components/terminal/PaneTree";
import { TerminalPane } from "@/components/terminal/TerminalPane";
import { MobileKeyBar } from "@/components/terminal/MobileKeyBar";
import { MobilePaneSwitcher } from "@/components/terminal/MobilePaneSwitcher";
import { WorkspaceRail } from "@/components/terminal/WorkspaceRail";
import { MachineDown } from "@/components/terminal/MachineDown";
import { WorkspacesContext } from "@/components/terminal/workspaces-context";
import { MachineScreen } from "@/components/machines/MachineScreen";
import { Menu, type MenuItem } from "@/components/ui/Menu";
import { colorForWorkspace } from "@/components/terminal/workspace-colors";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Notice } from "@/components/ui/Notice";
import type { SessionInfo } from "@/components/terminal/types";
import { useTerminalGateway } from "@/hooks/useTerminalGateway";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useViewportHeight } from "@/hooks/useViewportHeight";
import { signOut } from "@/lib/session";
import { screenTitle, useVm, vmCall, type Machine, type Screen } from "@/lib/vm";
import { workspaceNumber } from "../../../server/protocol";

type SplitIntent = {
  kind: "split";
  session: string;
  target: string;
  direction: "horizontal" | "vertical";
};
type TabIntent = { kind: "tab"; session: string };

/** Last path segment of an absolute path (e.g. "/home/alice/src" -> "src"). */
function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return "/";
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/**
 * Display label for a tab: the user's custom name if set, else the active window's cwd. In a
 * machine's workspace the host cannot see the shell's directory, so its tabs are numbered; the
 * machine's name is beside them.
 */
function tabLabel(
  tab: { name?: string; activeWindowId: string },
  cwdByWindowId: Record<string, string>,
  /** The tab's place in a machine's workspace, from 1; undefined on the host. */
  numberInMachine?: number,
): string {
  const custom = tab.name?.trim();
  if (custom) return custom;
  if (numberInMachine) return `Terminal ${numberInMachine}`;
  const cwd = cwdByWindowId[tab.activeWindowId];
  return (cwd && basename(cwd)) || "Terminal";
}

/** A screen tab's label: "Console", or the screen's name as the machine lists it. */
const screenLabel = (screen: string, list?: Screen[]) => {
  if (screen === "console") return "Console";
  const s = list?.find((x) => String(x.n) === screen);
  return s ? screenTitle(s) : `Screen ${screen}`;
};

interface Props {
  /**
   * Another page of the app (the machines), shown in place of the terminals. The terminals
   * stay mounted and attached under it, so coming back to them redraws nothing.
   */
  page?: ReactNode;
}

/**
 * The frame of the whole app: the rail of workspaces (and the way to the machines) on every
 * page, and beside it either the active workspace's tabs and terminals or `page`.
 */
export function Workspaces({ page }: Props) {
  const navigate = useNavigate();
  const { client, sessions, status } = useTerminalGateway();
  const isMobile = useIsMobile();
  const viewportHeight = useViewportHeight();

  const [layouts, setLayouts] = useState<Record<string, WorkspaceLayout>>({});
  const [activeSession, setActiveSession] = useState<string | null>(null);
  const [activeTabBySession, setActiveTabBySession] = useState<Record<string, string>>({});
  // The screen in front of the terminals, per workspace (none: the active terminal tab is).
  const [screenBySession, setScreenBySession] = useState<Record<string, string>>({});
  const [focusedWindowId, setFocusedWindowId] = useState<string | null>(null);
  // Live working directory per tmux window (windowId -> #{pane_current_path}); drives the
  // default tab label when the user hasn't set a custom name. Pushed by the windows poll.
  const [cwdByWindowId, setCwdByWindowId] = useState<Record<string, string>>({});
  // Inline tab rename: the tab currently being edited (null = none).
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  // Right-click tab context menu (viewport coords), or null when closed.
  const [tabMenu, setTabMenu] = useState<{ tabId: string; x: number; y: number } | null>(null);
  // Something the gateway refused or failed (too many workspaces, a stopped machine, …).
  const [problem, setProblem] = useState<string | null>(null);
  // A new workspace was asked for and has not appeared yet (a machine's takes a moment).
  const [adding, setAdding] = useState(false);
  // The workspace the user asked to close, while the question is open.
  const [closing, setClosing] = useState<SessionInfo | null>(null);
  // The host's machines, if it has a VM API for this login (else the menu offers none).
  const vm = useVm<{ machines: Machine[] }>("/machines", 10_000);
  const machines = vm.missing ? undefined : vm.data?.machines;

  const intents = useRef(new Map<string, SplitIntent | TabIntent>());
  const saveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const prevSessionNames = useRef<string[]>([]);
  const wantNewest = useRef(false);
  // A machine's terminals or console were asked for from its page; a workspace is on its way.
  const pendingOpen = useRef<{ machine: string; screen: string } | null>(null);
  // A screen to open as soon as its workspace's layout is there.
  const pendingScreen = useRef<{ session: string; screen: string } | null>(null);
  // Which tmux session each workspace name stood for, to notice when a name is used again.
  const knownSessions = useRef(new Map<string, string>());

  // ---- gateway subscriptions ----
  useEffect(() => {
    const offLayout = client.onLayout((session, layout) => {
      setLayouts((p) => ({ ...p, [session]: layout }));
    });
    const offWindows = client.onWindows((session, windows) => {
      setCwdByWindowId((prev) => {
        const next = { ...prev };
        for (const w of windows) next[w.id] = w.cwd;
        return next;
      });
      setLayouts((p) => {
        const cur = p[session];
        return { ...p, [session]: reconcileLayout(cur, windows, cur?.order ?? 0) };
      });
    });
    const offCreated = client.onWindowCreated((session, windowId, requestId) => {
      const intent = requestId ? intents.current.get(requestId) : undefined;
      if (requestId) intents.current.delete(requestId);
      if (intent?.kind === "split") {
        setLayouts((p) => {
          const cur = p[session];
          if (!cur) return p;
          const tabs = cur.tabs.map((tab) =>
            leafWindowIds(tab.tree).includes(intent.target)
              ? {
                  ...tab,
                  tree: splitLeaf(tab.tree, intent.target, windowId, intent.direction),
                  activeWindowId: windowId,
                }
              : tab,
          );
          return { ...p, [session]: { ...cur, tabs } };
        });
      } else {
        // a new tab: reconcile names orphan tabs `tab-<windowId>` deterministically
        setActiveTabBySession((p) => ({ ...p, [session]: `tab-${windowId}` }));
        setScreenBySession((p) => ({ ...p, [session]: "" }));
      }
      setFocusedWindowId(windowId);
    });
    const offError = client.onError((scope, message) => {
      setAdding(false);
      wantNewest.current = false;
      pendingOpen.current = null;
      // "protocol" errors are bugs of ours, not something the user can act on: console only.
      if (scope !== "protocol") setProblem(message);
    });
    return () => {
      offLayout();
      offWindows();
      offCreated();
      offError();
    };
  }, [client]);

  // A workspace that ended, or whose name now stands for a new tmux session (its last terminal
  // was left and the name was taken again): what the page knew of it describes windows that are
  // gone. Forget it, and the layout is loaded again for the one that is there now.
  useEffect(() => {
    const now = new Map(sessions.map((s) => [s.name, `${s.id}:${s.created}`]));
    const stale = [...knownSessions.current].filter(([name, was]) => now.get(name) !== was);
    knownSessions.current = now;
    if (stale.length === 0) return;
    const drop = <T,>(p: Record<string, T>) => {
      const next = { ...p };
      for (const [name] of stale) delete next[name];
      return next;
    };
    setLayouts(drop);
    setActiveTabBySession(drop);
    setScreenBySession(drop);
  }, [sessions]);

  // First/changed sessions: keep a valid active workspace.
  useEffect(() => {
    const names = sessions.map((s) => s.name);
    if (wantNewest.current) {
      const added = names.find((n) => !prevSessionNames.current.includes(n));
      if (added) {
        setActiveSession(added);
        wantNewest.current = false;
        setAdding(false);
        if (pendingOpen.current)
          pendingScreen.current = { session: added, screen: pendingOpen.current.screen };
        pendingOpen.current = null;
      }
    }
    prevSessionNames.current = names;
    if (sessions.length > 0) {
      setActiveSession((cur) => (cur && names.includes(cur) ? cur : sessions[0].name));
    } else {
      setActiveSession(null);
    }
  }, [sessions]);

  // A screen asked for before its workspace's layout was loaded: open it once it is.
  useEffect(() => {
    const want = pendingScreen.current;
    if (want && layouts[want.session]) {
      pendingScreen.current = null;
      openScreen(want.session, want.screen);
    }
  });

  // Load layout for the active workspace once.
  useEffect(() => {
    if (activeSession && !layouts[activeSession]) client.getLayout(activeSession);
  }, [activeSession, layouts, client]);

  // On reconnect (e.g. gateway restart), re-apply the disk-authoritative layout. The
  // in-memory split tree survives the reconnect but `onWindows` reconciles can flatten it
  // against a transient windows snapshot; re-fetching restores the saved splits. (Initial
  // connect — prev "connecting" — is handled by the load-once effect above, not here.)
  const prevStatus = useRef(status);
  useEffect(() => {
    const prev = prevStatus.current;
    prevStatus.current = status;
    if (status === "open" && (prev === "reconnecting" || prev === "closed") && activeSession) {
      client.getLayout(activeSession);
    }
  }, [status, activeSession, client]);

  // Persist layout changes for the active workspace (debounced; gateway also debounces disk).
  useEffect(() => {
    if (!activeSession) return;
    const layout = layouts[activeSession];
    if (!layout) return;
    const timers = saveTimers.current;
    const existing = timers.get(activeSession);
    if (existing) clearTimeout(existing);
    timers.set(
      activeSession,
      setTimeout(() => client.saveLayout(activeSession, layout), 800),
    );
  }, [activeSession, layouts, client]);

  // Auth expired / never authenticated -> back to login.
  useEffect(() => {
    if (status === "auth-error") window.location.href = "/login";
  }, [status]);

  // Escape closes the tab context menu (click-away is handled by its backdrop).
  useEffect(() => {
    if (!tabMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTabMenu(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tabMenu]);

  // ---- derived ----
  const activeWorkspace = sessions.find((s) => s.name === activeSession);
  const accent = colorForWorkspace(activeSession ?? "");
  const activeLayout = activeSession ? layouts[activeSession] : undefined;
  const zoomByWindowId = activeLayout?.windowZooms ?? {};
  const tabs = activeLayout?.tabs ?? [];
  const activeTabId = activeSession ? activeTabBySession[activeSession] : undefined;
  // The machine's screens open as tabs after the terminals (only in a workspace in a machine).
  const screens = activeWorkspace?.machine ? (activeLayout?.screens ?? []) : [];
  const activeScreen = screens.find((id) => id === screenBySession[activeSession ?? ""]);
  // The terminal tab in front, or the one that was when a screen took the front.
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const terminalsShown = page === undefined && activeScreen === undefined;

  // Mobile flattens the split tree to a single full-screen pane (the active leaf) plus a
  // switcher; the tree itself is never mutated, so the workspace split survives.
  const leaves = activeTab ? leafWindowIds(activeTab.tree) : [];
  const activeLeaf =
    focusedWindowId && leaves.includes(focusedWindowId)
      ? focusedWindowId
      : activeTab?.activeWindowId && leaves.includes(activeTab.activeWindowId)
        ? activeTab.activeWindowId
        : (leaves[0] ?? null);
  // Send raw bytes (from the mobile key bar) to the active pane.
  const sendKey = (data: string) => {
    if (activeSession && activeLeaf) client.sendInput(activeSession, activeLeaf, data);
  };

  // ---- operations ----
  function selectWorkspace(name: string) {
    setActiveSession(name);
    if (page) void navigate({ to: "/app" }); // from the machines, back to the terminals
  }
  /** A new workspace: on the host, or in a machine, then with one of its screens in front. */
  function addWorkspace(machine?: string, screen?: string) {
    setProblem(null);
    pendingOpen.current = screen && machine ? { machine, screen } : null;
    wantNewest.current = true;
    setAdding(true);
    client.newSession(machine);
  }
  function closeWorkspace(session: SessionInfo) {
    setClosing(null);
    client.killSession(session.name);
  }
  function selectTab(tabId: string) {
    if (!activeSession) return;
    setActiveTabBySession((p) => ({ ...p, [activeSession]: tabId }));
    setScreenBySession((p) => ({ ...p, [activeSession]: "" }));
  }
  function openScreen(session: string, screen: string) {
    setLayouts((p) => {
      const cur = p[session];
      if (!cur || cur.screens?.includes(screen)) return p;
      return { ...p, [session]: { ...cur, screens: [...(cur.screens ?? []), screen] } };
    });
    setScreenBySession((p) => ({ ...p, [session]: screen }));
  }
  function closeScreen(screen: string) {
    if (!activeSession) return;
    setLayouts((p) => {
      const cur = p[activeSession];
      if (!cur) return p;
      return {
        ...p,
        [activeSession]: { ...cur, screens: cur.screens?.filter((s) => s !== screen) },
      };
    });
    // Back to the terminal tab that was in front before it.
    if (activeScreen === screen) setScreenBySession((p) => ({ ...p, [activeSession]: "" }));
  }
  function openMachine(machine: string, what: "terminal" | string) {
    void navigate({ to: "/app" });
    const there = sessions.find((s) => s.machine === machine);
    if (!there) return addWorkspace(machine, what === "terminal" ? undefined : what);
    setActiveSession(there.name);
    if (what !== "terminal") pendingScreen.current = { session: there.name, screen: what };
    else setScreenBySession((p) => ({ ...p, [there.name]: "" }));
  }
  function addTab() {
    if (!activeSession) return;
    setProblem(null);
    const requestId = nextReqId();
    intents.current.set(requestId, { kind: "tab", session: activeSession });
    client.newWindow(activeSession, undefined, requestId);
  }
  function closeTab(tab: WorkspaceLayout["tabs"][number]) {
    if (!activeSession) return;
    // The last tab takes the workspace with it: the same question as the rail's close button.
    if (tabs.length === 1 && activeWorkspace) return setClosing(activeWorkspace);
    for (const windowId of leafWindowIds(tab.tree)) client.killWindow(activeSession, windowId);
  }
  function splitPane(windowId: string, direction: "horizontal" | "vertical") {
    if (!activeSession) return;
    setProblem(null);
    const requestId = nextReqId();
    intents.current.set(requestId, {
      kind: "split",
      session: activeSession,
      target: windowId,
      direction,
    });
    // The new pane (a tmux window) should open in the same cwd as the pane we split from.
    client.newWindow(activeSession, undefined, requestId, windowId);
  }
  function closePane(windowId: string) {
    if (activeSession) client.killWindow(activeSession, windowId);
  }
  function resizeSplit(path: LayoutPath, sizes: [number, number]) {
    if (!activeSession || !activeTab) return;
    setLayouts((p) => {
      const cur = p[activeSession];
      if (!cur) return p;
      const tabs2 = cur.tabs.map((t) =>
        t.id === activeTab.id ? { ...t, tree: setSizesAtPath(t.tree, path, sizes) } : t,
      );
      return { ...p, [activeSession]: { ...cur, tabs: tabs2 } };
    });
  }
  // Zoom is stored on the workspace layout (windowId -> factor), so it rides the existing
  // debounced saveLayout and persists per window.
  function setZoom(windowId: string, zoom: number) {
    if (!activeSession) return;
    setLayouts((p) => {
      const cur = p[activeSession];
      if (!cur) return p;
      return {
        ...p,
        [activeSession]: { ...cur, windowZooms: { ...cur.windowZooms, [windowId]: zoom } },
      };
    });
  }
  // Custom tab label (web-only). Stored on the layout tab so it rides the existing debounced
  // saveLayout, exactly like setZoom. Empty/whitespace clears it -> back to the live cwd default.
  function setTabName(tabId: string, name: string) {
    if (!activeSession) return;
    const trimmed = name.trim();
    setLayouts((p) => {
      const cur = p[activeSession];
      if (!cur) return p;
      const tabs = cur.tabs.map((t) => (t.id === tabId ? { ...t, name: trimmed || undefined } : t));
      return { ...p, [activeSession]: { ...cur, tabs } };
    });
  }
  function beginRename(tabId: string) {
    setTabMenu(null);
    setEditingTabId(tabId);
  }
  function logout() {
    client.disconnect();
    void signOut();
  }

  const connecting = status === "connecting" || status === "reconnecting";
  // The machine the active workspace is in, as the host describes it now.
  const machineHere = machines?.find((m) => m.name === activeWorkspace?.machine);
  // Its graphical screens (the extra "screens"): loaded when the tab bar's + opens.
  const machineScreens = useVm<Screen[]>(
    machineHere?.state === "running" && machineHere.ours
      ? `/machines/${machineHere.name}/screens`
      : null,
  );
  /** The + menu's part for the machine's screens: each one, and a new one. */
  const screenItems = (): MenuItem[] => {
    if (!machineHere?.ours || machineHere.state !== "running" || !activeSession) return [];
    const session = activeSession;
    if (!machineScreens.data)
      return [
        {
          label: "Screens",
          hint: machineScreens.error ?? "Loading the machine's screens…",
          disabled: true,
        },
      ];
    return [
      ...machineScreens.data.map((sc) => ({
        label: screenTitle(sc),
        hint: [sc.size, sc.by && `made by ${sc.by}`, screens.includes(String(sc.n)) && "open"]
          .filter(Boolean)
          .join(", "),
        onSelect: () => openScreen(session, String(sc.n)),
      })),
      {
        label: "New screen",
        hint: "A desktop of its own in the machine",
        onSelect: () =>
          void vmCall<Screen>("POST", `/machines/${machineHere.name}/screen-new`, {})
            .then((sc) => {
              void machineScreens.reload();
              openScreen(session, String(sc.n));
            })
            .catch((e: Error) => setProblem(`Could not make a screen: ${e.message}`)),
      },
    ];
  };
  const rail = (orientation: "vertical" | "horizontal") => (
    <WorkspaceRail
      orientation={orientation}
      sessions={sessions}
      activeSession={activeSession}
      onSelect={selectWorkspace}
      onAdd={addWorkspace}
      onRemove={setClosing}
      machines={machines}
      adding={adding}
      onMachines={page !== undefined}
      onNewMachine={() => void navigate({ to: "/machines", search: { new: true } })}
    />
  );

  return (
    <div
      className="app-shell flex h-svh w-full flex-col bg-background text-foreground"
      style={viewportHeight ? { height: `${viewportHeight}px` } : undefined}
    >
      {/* Mobile: the rail is a horizontal strip at the top. */}
      {isMobile && rail("horizontal")}

      <div className="flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1">
          {/* The terminals. Under a page they are hidden, not unmounted: hidden keeps their
              size, so the terminals stay attached and nothing is redrawn on the way back. */}
          <div
            className="absolute inset-0 flex flex-col"
            style={page ? { visibility: "hidden" } : undefined}
            inert={page !== undefined}
          >
            {/* Tab bar */}
            <div
              className="flex h-9 shrink-0 items-end gap-1 overflow-x-auto px-2 transition-colors"
              style={{ backgroundColor: accent }}
            >
              {/* Where this workspace's terminals run, when that is not the host itself: a label with
            the machine's state, and the way to its page. Not shaped like a tab. */}
              {activeWorkspace?.machine && (
                <Link
                  to="/machines/$name"
                  params={{ name: activeWorkspace.machine }}
                  title={`This workspace is in the machine ${activeWorkspace.machine}. Open its page.`}
                  className="mr-1 flex h-7 shrink-0 items-center gap-1.5 self-end border-r border-black/25 pr-3 font-mono text-xs font-semibold text-black hover:underline"
                >
                  <Box size={12} aria-hidden /> {activeWorkspace.machine}
                  {machines && (
                    <span className="font-sans font-normal text-black/70">
                      {machineHere ? machineHere.state : "gone"}
                    </span>
                  )}
                </Link>
              )}
              {tabs.map((t, i) => {
                const isActive = t.id === activeTab?.id && activeScreen === undefined;
                const editing = editingTabId === t.id;
                const label = tabLabel(
                  t,
                  cwdByWindowId,
                  activeWorkspace?.machine ? i + 1 : undefined,
                );
                return (
                  <div
                    key={t.id}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setEditingTabId(null);
                      setTabMenu({ tabId: t.id, x: e.clientX, y: e.clientY });
                    }}
                    className={`group relative flex h-7 shrink-0 items-center gap-2 whitespace-nowrap rounded-t-md px-3 text-xs transition-colors ${
                      isActive
                        ? "text-foreground"
                        : "bg-card/40 text-muted-foreground hover:bg-card/70 hover:text-foreground"
                    }`}
                    style={
                      isActive ? { backgroundColor: "#0a0a0a", marginBottom: "-1px" } : undefined
                    }
                  >
                    {editing ? (
                      <input
                        autoFocus
                        defaultValue={t.name ?? ""}
                        aria-label="Tab name"
                        placeholder={label}
                        onClick={(e) => e.stopPropagation()}
                        onFocus={(e) => e.currentTarget.select()}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            setTabName(t.id, e.currentTarget.value);
                            setEditingTabId(null);
                          } else if (e.key === "Escape") {
                            setEditingTabId(null);
                          }
                        }}
                        onBlur={(e) => {
                          setTabName(t.id, e.currentTarget.value);
                          setEditingTabId(null);
                        }}
                        // text-base = 16px: below 16px iOS Safari auto-zooms on input focus.
                        className="w-24 rounded bg-black/40 px-1 font-mono text-base text-foreground outline-none ring-1 ring-primary/60"
                      />
                    ) : (
                      // The stretched ::after makes the whole tab the button's hit area.
                      <button
                        type="button"
                        aria-current={isActive || undefined}
                        onClick={() => selectTab(t.id)}
                        onDoubleClick={() => beginRename(t.id)}
                        onKeyDown={(e) => e.key === "F2" && beginRename(t.id)}
                        title="Double-click or F2 to rename"
                        className="cursor-pointer font-mono after:absolute after:inset-0 after:content-['']"
                      >
                        {label}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeTab(t);
                      }}
                      className={`touch-visible relative z-10 rounded p-0.5 hover:bg-muted focus-visible:opacity-100 group-hover:opacity-100 ${isActive ? "" : "opacity-0"}`}
                      aria-label={`Close tab ${label}`}
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              })}
              {screens.map((id) => {
                const isActive = id === activeScreen;
                return (
                  <div
                    key={id}
                    className={`group relative flex h-7 shrink-0 items-center gap-2 whitespace-nowrap rounded-t-md px-3 text-xs transition-colors ${
                      isActive
                        ? "text-foreground"
                        : "bg-card/40 text-muted-foreground hover:bg-card/70 hover:text-foreground"
                    }`}
                    style={
                      isActive ? { backgroundColor: "#0a0a0a", marginBottom: "-1px" } : undefined
                    }
                  >
                    <button
                      type="button"
                      aria-current={isActive || undefined}
                      onClick={() => activeSession && openScreen(activeSession, id)}
                      className="flex cursor-pointer items-center gap-1.5 after:absolute after:inset-0 after:content-['']"
                    >
                      <Monitor size={12} aria-hidden /> {screenLabel(id, machineScreens.data)}
                    </button>
                    <button
                      type="button"
                      onClick={() => closeScreen(id)}
                      className={`touch-visible relative z-10 rounded p-0.5 hover:bg-muted focus-visible:opacity-100 group-hover:opacity-100 ${isActive ? "" : "opacity-0"}`}
                      aria-label={`Close tab ${screenLabel(id, machineScreens.data)}`}
                      title="Close the tab. The machine and its screen go on."
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              })}
              {activeWorkspace?.machine && machines ? (
                // In a machine: a terminal, or one of the machine's screens.
                <Menu
                  label="New tab"
                  title="New tab"
                  buttonClassName="ml-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-black/70 hover:bg-black/10 hover:text-black"
                  items={[
                    {
                      label: "Terminal",
                      hint: `A shell in ${activeWorkspace.machine}`,
                      onSelect: addTab,
                    },
                    machineHere?.display
                      ? {
                          label: "Console",
                          hint: screens.includes("console")
                            ? "Already open: go to it"
                            : "The machine's own screen: how it starts, its login",
                          onSelect: () => activeSession && openScreen(activeSession, "console"),
                        }
                      : {
                          label: "Console",
                          hint: "This machine has no console. Its settings can give it one while it is stopped.",
                          disabled: true,
                        },
                    { separator: true },
                    ...screenItems(),
                  ]}
                  onOpen={() => void machineScreens.reload()}
                >
                  <Plus size={14} />
                </Menu>
              ) : (
                <button
                  type="button"
                  onClick={addTab}
                  disabled={!activeSession}
                  className="ml-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-black/70 hover:bg-black/10 hover:text-black disabled:opacity-40"
                  aria-label="New tab"
                  title="New tab"
                >
                  <Plus size={14} />
                </button>
              )}
              <div className="ml-auto flex items-center gap-2 pr-1">
                {connecting && (
                  <span role="status" className="text-[11px] text-black/70">
                    {status}…
                  </span>
                )}
                <Keys className="text-black/70 hover:bg-black/10 hover:text-black" />
                <SignOut
                  onClick={logout}
                  className="text-black/70 hover:bg-black/10 hover:text-black"
                />
              </div>
            </div>

            {activeWorkspace?.machine && machines && (
              <MachineDown
                name={activeWorkspace.machine}
                machine={machineHere}
                onChanged={vm.reload}
              />
            )}
            <div className="relative min-h-0 flex-1">
              {problem && (
                <Notice
                  onDismiss={() => setProblem(null)}
                  className="absolute left-1/2 top-2 z-20 w-[min(32rem,calc(100%-1rem))] -translate-x-1/2 !bg-card shadow-lg"
                >
                  {problem}
                </Notice>
              )}
              {activeScreen && activeWorkspace?.machine && page === undefined && (
                // Mounted only while it is in front: a hidden screen would go on streaming.
                <div className="absolute inset-0 z-10">
                  <MachineScreen
                    key={`${activeSession}:${activeScreen}`}
                    name={activeWorkspace.machine}
                    screen={activeScreen}
                    trail={
                      <a
                        href={`/machines/${activeWorkspace.machine}/screen${activeScreen === "console" ? "" : `?n=${activeScreen}`}`}
                        target="_blank"
                        rel="noreferrer"
                        title="Open in a browser tab of its own"
                        aria-label="Open in a browser tab of its own"
                        className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <ExternalLink size={14} aria-hidden />
                      </a>
                    }
                  />
                </div>
              )}
              {activeTab && activeLeaf ? (
                isMobile ? (
                  // Mobile: ignore the split layout — show only the active leaf full-screen.
                  // Under a screen it is hidden like the wide screens' tabs, so it cannot take keys.
                  <div
                    className="h-full"
                    style={terminalsShown ? undefined : { visibility: "hidden" }}
                    inert={!terminalsShown}
                  >
                    <TerminalPane
                      key={activeLeaf}
                      client={client}
                      session={activeSession as string}
                      windowId={activeLeaf}
                      active
                      visible={terminalsShown}
                      status={status}
                      zoom={zoomByWindowId[activeLeaf] ?? 1}
                      onFocus={() => setFocusedWindowId(activeLeaf)}
                    />
                  </div>
                ) : (
                  // Wide screens: keep EVERY tab of the active workspace mounted and attached, showing
                  // only the active one. Hidden tabs use visibility:hidden (NOT display:none) so
                  // they keep their box size — xterm/FitAddon stay correctly sized, so switching
                  // back needs no re-attach and no tmux resize, hence no redraw flash.
                  tabs.map((tab) => {
                    const tabVisible = tab.id === activeTab.id && terminalsShown;
                    // Focused pane WITHIN this tab: the global focus only counts if it belongs to
                    // this tab; otherwise fall back to the tab's own remembered active window so the
                    // visible tab always has a pane to highlight + focus on switch.
                    const tabLeaves = leafWindowIds(tab.tree);
                    const focused =
                      tabVisible && focusedWindowId && tabLeaves.includes(focusedWindowId)
                        ? focusedWindowId
                        : tab.activeWindowId;
                    return (
                      <div
                        key={tab.id}
                        className="absolute inset-0"
                        style={{ visibility: tabVisible ? "visible" : "hidden" }}
                        aria-hidden={!tabVisible}
                      >
                        <PaneTree
                          node={tab.tree}
                          session={activeSession as string}
                          client={client}
                          status={status}
                          visible={tabVisible}
                          activeWindowId={focused}
                          zoomByWindowId={zoomByWindowId}
                          onFocus={setFocusedWindowId}
                          onSplit={splitPane}
                          onClose={closePane}
                          onResize={resizeSplit}
                          onZoomChange={setZoom}
                        />
                      </div>
                    );
                  })
                )
              ) : (
                <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                  {status === "open" ? "Starting your session…" : `${status}…`}
                </div>
              )}
            </div>

            {/* Mobile bottom stack: pane switcher (only when split) + accessory key bar. */}
            {isMobile && !activeScreen && leaves.length > 1 && (
              <MobilePaneSwitcher
                leaves={leaves}
                activeLeaf={activeLeaf}
                onSelect={setFocusedWindowId}
                onClose={closePane}
              />
            )}
            {isMobile && !activeScreen && (
              <MobileKeyBar
                onKey={sendKey}
                zoom={activeLeaf ? (zoomByWindowId[activeLeaf] ?? 1) : 1}
                onZoomChange={(z) => activeLeaf && setZoom(activeLeaf, z)}
              />
            )}
          </div>

          {page !== undefined && (
            <div className="absolute inset-0 flex flex-col">
              <div className="flex h-9 shrink-0 items-center border-b border-border bg-card px-3 text-sm">
                <Link
                  to="/machines"
                  className="flex items-center gap-1.5 font-medium hover:underline"
                >
                  <Box size={14} aria-hidden /> Machines
                </Link>
                <Keys className="ml-auto text-muted-foreground hover:bg-accent hover:text-foreground" />
                <SignOut
                  onClick={logout}
                  className="text-muted-foreground hover:bg-accent hover:text-foreground"
                />
              </div>
              <main className="min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto max-w-5xl px-4 py-6">
                  <WorkspacesContext.Provider value={{ sessions, openMachine }}>
                    {page}
                  </WorkspacesContext.Provider>
                </div>
              </main>
            </div>
          )}
        </div>
        {/* Wide screens: the rail is on the right. */}
        {!isMobile && rail("vertical")}
      </div>

      <ConfirmDialog
        open={closing !== null}
        title={closing ? `Close workspace ${workspaceNumber(closing.name)}?` : ""}
        confirmLabel="Close workspace"
        danger
        onConfirm={() => closing && closeWorkspace(closing)}
        onCancel={() => setClosing(null)}
      >
        {closing && (
          <p>
            {closing.windows === 1 ? "Its terminal ends" : `Its ${closing.windows} terminals end`},
            with everything running in {closing.windows === 1 ? "it" : "them"}.
            {closing.machine && ` The machine ${closing.machine} keeps running.`}
          </p>
        )}
      </ConfirmDialog>

      {/* Tab context menu (right-click). Backdrop closes it on any outside click. */}
      {tabMenu && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={() => setTabMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setTabMenu(null);
            }}
          />
          <div
            className="fixed z-50 min-w-32 overflow-hidden rounded-md border border-border bg-card py-1 text-xs shadow-lg"
            style={{ left: tabMenu.x, top: tabMenu.y }}
          >
            <button
              type="button"
              onClick={() => beginRename(tabMenu.tabId)}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-muted"
            >
              <Pencil size={12} /> Rename
            </button>
            <button
              type="button"
              onClick={() => {
                const tab = tabs.find((t) => t.id === tabMenu.tabId);
                setTabMenu(null);
                if (tab) closeTab(tab);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-red-400 hover:bg-muted"
            >
              <X size={12} /> Close
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** The keys page (a passkey to sign in with, SSH keys): words on a wide bar, the icon alone on a narrow one. */
function Keys({ className }: { className: string }) {
  return (
    <Link
      to="/keys"
      aria-label="Keys"
      title="Passkeys and SSH keys"
      className={`flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs ${className}`}
    >
      <KeyRound size={12} aria-hidden /> <span className="max-sm:hidden">Keys</span>
    </Link>
  );
}

/** Sign out: words on a wide bar, the icon alone on a narrow one. */
function SignOut({ onClick, className }: { onClick: () => void; className: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Sign out"
      title="Sign out"
      className={`flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs ${className}`}
    >
      <LogOut size={12} aria-hidden /> <span className="max-sm:hidden">Sign out</span>
    </button>
  );
}
