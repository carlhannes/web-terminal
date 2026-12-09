import { z } from "zod";

// Shared WebSocket protocol + layout schema for the terminal gateway.
// PURE: only depends on `zod` and Web-standard APIs (TextEncoder/Decoder,
// Uint8Array) so it is safe to import from BOTH the Node gateway and the
// browser client — single source of truth for the wire format (DRY).

/** Allowed tmux session/window NAME chars (NOT used for the composite "session:windowId"). */
export const NAME_RE = /^[A-Za-z0-9_@%.-]{1,64}$/;

export function isValidName(n: string): boolean {
  return NAME_RE.test(n);
}

// ---------------------------------------------------------------------------
// Layout sidecar (best-effort web presentation persisted per user)
// ---------------------------------------------------------------------------

export type LayoutNode =
  | { kind: "leaf"; windowId: string }
  | {
      kind: "split";
      direction: "horizontal" | "vertical";
      sizes: [number, number];
      a: LayoutNode;
      b: LayoutNode;
    };

export const LayoutNodeSchema: z.ZodType<LayoutNode> = z.lazy(() =>
  z.union([
    z.object({ kind: z.literal("leaf"), windowId: z.string() }),
    z.object({
      kind: z.literal("split"),
      direction: z.enum(["horizontal", "vertical"]),
      sizes: z.tuple([z.number(), z.number()]),
      a: LayoutNodeSchema,
      b: LayoutNodeSchema,
    }),
  ]),
);

export const LayoutTabSchema = z.object({
  id: z.string(),
  /**
   * User's custom tab label (web-only, persisted here). When unset, the client shows a
   * live default derived from the active window's cwd (basename of #{pane_current_path}).
   * Older layouts persisted a `title` field instead; Zod strips it on read, so those tabs
   * fall back to the live default rather than showing a frozen name.
   */
  name: z.string().optional(),
  tree: LayoutNodeSchema,
  activeWindowId: z.string(),
});
export type LayoutTab = z.infer<typeof LayoutTabSchema>;

export const WorkspaceLayoutSchema = z.object({
  order: z.number(),
  tabs: z.array(LayoutTabSchema),
  /** Per-window zoom factor (1 = 100%); windowId -> zoom. Optional/back-compat. */
  windowZooms: z.record(z.string(), z.number()).optional(),
  /**
   * The machine's screens open as tabs after the terminals, in a workspace in a machine: their
   * ids ("console" is the machine's own screen). Web-only, like the rest of the layout.
   */
  screens: z
    .array(z.string().regex(/^[a-z0-9-]{1,32}$/))
    .max(16)
    .optional(),
});
export type WorkspaceLayout = z.infer<typeof WorkspaceLayoutSchema>;

export const UserLayoutSchema = z.object({
  version: z.literal(1),
  // Workspaces by session name. The key is `desktops`, their earlier name, because saved files have it.
  desktops: z.record(z.string(), WorkspaceLayoutSchema),
});
export type UserLayout = z.infer<typeof UserLayoutSchema>;

// Best-effort reconcile of a saved workspace layout against the live tmux windows.
// PURE — shared by the gateway (reconcile from disk on attach) and the client
// (merge live window changes into the in-memory arrangement). Single source of truth.
function pruneTree(node: LayoutNode, live: Set<string>): LayoutNode | null {
  if (node.kind === "leaf") return live.has(node.windowId) ? node : null;
  const a = pruneTree(node.a, live);
  const b = pruneTree(node.b, live);
  if (a && b) return { ...node, a, b };
  return a ?? b; // one side died -> collapse to the survivor
}

function leavesOf(node: LayoutNode, acc: string[] = []): string[] {
  if (node.kind === "leaf") acc.push(node.windowId);
  else {
    leavesOf(node.a, acc);
    leavesOf(node.b, acc);
  }
  return acc;
}

export function reconcileLayout(
  saved: WorkspaceLayout | undefined,
  windows: WindowInfo[],
  order = 0,
): WorkspaceLayout {
  // A tmux session always has >=1 window, so an empty list is a transient/stale snapshot
  // (e.g. right after a gateway restart). Pruning against it would wipe a saved split tree
  // we can't reconstruct, so keep `saved` untouched instead.
  if (windows.length === 0 && saved) return saved;
  const live = new Set(windows.map((w) => w.id));
  const referenced = new Set<string>();
  const tabs: LayoutTab[] = [];

  for (const tab of saved?.tabs ?? []) {
    const tree = pruneTree(tab.tree, live);
    if (!tree) continue;
    const leaves = leavesOf(tree);
    leaves.forEach((id) => referenced.add(id));
    const activeWindowId = leaves.includes(tab.activeWindowId) ? tab.activeWindowId : leaves[0];
    tabs.push({ ...tab, tree, activeWindowId });
  }

  // Append unknown live windows (sorted by tmux index) as plain single-leaf tabs.
  const orphans = windows.filter((w) => !referenced.has(w.id)).sort((a, b) => a.index - b.index);
  for (const w of orphans) {
    tabs.push({
      id: `tab-${w.id}`,
      tree: { kind: "leaf", windowId: w.id },
      activeWindowId: w.id,
    });
  }

  // Carry per-window zoom through, pruned to windows that still exist (so the map can't
  // accumulate orphans). Only attach the field when something survives.
  let windowZooms: Record<string, number> | undefined;
  if (saved?.windowZooms) {
    const kept = Object.entries(saved.windowZooms).filter(([id]) => live.has(id));
    if (kept.length) windowZooms = Object.fromEntries(kept);
  }

  return {
    order: saved?.order ?? order,
    tabs,
    ...(windowZooms ? { windowZooms } : {}),
    ...(saved?.screens?.length ? { screens: saved.screens } : {}),
  };
}

// ---------------------------------------------------------------------------
// tmux snapshot info (mirrors `tmux list-sessions` / `list-windows`)
// ---------------------------------------------------------------------------

export interface SessionInfo {
  id: string;
  name: string;
  windows: number;
  created: number;
  /** Set when the workspace lives in a virtual machine: every terminal in it is a login there. */
  machine?: string;
}

/**
 * A workspace's number: the trailing number of its session name ("web-alice-3" -> 3). Stable for
 * the workspace's whole life, unlike its position in the list, so its label and colour stay put
 * when another workspace is removed.
 */
export function workspaceNumber(session: string): number {
  return Number(/-(\d+)$/.exec(session)?.[1]) || 1;
}

export interface WindowInfo {
  id: string;
  index: number;
  name: string;
  /** Active pane's working directory (#{pane_current_path}); drives the live tab label. */
  cwd: string;
  active: boolean;
}

// ---------------------------------------------------------------------------
// Client -> server control messages (JSON text frames). Validated on the server.
// ---------------------------------------------------------------------------

const Dims = {
  cols: z.number().int().positive().max(2000),
  rows: z.number().int().positive().max(2000),
};

export const ClientMsgSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("attachPane"), session: z.string(), windowId: z.string(), ...Dims }),
  z.object({ type: z.literal("detachPane"), session: z.string(), windowId: z.string() }),
  z.object({
    type: z.literal("input"),
    session: z.string(),
    windowId: z.string(),
    data: z.string(),
  }),
  z.object({ type: z.literal("resize"), session: z.string(), windowId: z.string(), ...Dims }),
  z.object({ type: z.literal("listSessions") }),
  // `machine`: open the workspace in that virtual machine instead of on the host.
  z.object({ type: z.literal("newSession"), machine: z.string().optional() }),
  z.object({ type: z.literal("killSession"), session: z.string() }),
  z.object({
    type: z.literal("newWindow"),
    session: z.string(),
    name: z.string().optional(),
    requestId: z.string().optional(),
    // On a split, the window being split FROM: the server opens the new window in that
    // window's current directory (server-derived cwd, so the wire carries only an id).
    cwdFromWindowId: z.string().optional(),
  }),
  z.object({ type: z.literal("killWindow"), session: z.string(), windowId: z.string() }),
  z.object({ type: z.literal("getLayout"), session: z.string() }),
  z.object({ type: z.literal("saveLayout"), session: z.string(), layout: WorkspaceLayoutSchema }),
]);
export type ClientMsg = z.infer<typeof ClientMsgSchema>;

// ---------------------------------------------------------------------------
// Server -> client messages. JSON text frames + binary OUTPUT frames (below).
// ---------------------------------------------------------------------------

export type ServerErrorScope = "tmux" | "protocol" | "limit" | "machine";

export type ServerMsg =
  | { type: "sessions"; sessions: SessionInfo[] }
  | { type: "windows"; session: string; windows: WindowInfo[] }
  | { type: "layout"; session: string; layout: WorkspaceLayout | null }
  | { type: "windowCreated"; session: string; windowId: string; requestId?: string }
  | { type: "attached"; session: string; windowId: string }
  | { type: "paneExit"; session: string; windowId: string }
  | { type: "error"; scope: ServerErrorScope; message: string };

/**
 * WebSocket close code meaning "your login is gone": no/unknown session cookie, sign-out, idle
 * or TTL expiry, or the SSH connection ended. The client stops reconnecting and returns to
 * /login. An app-range code (4000–4999) because browsers hide a rejected handshake's HTTP
 * status: a 401 looks exactly like a network drop (1006).
 */
export const CLOSE_SESSION_ENDED = 4401;

/**
 * WebSocket close code of a machine's screen (`/vnc/<machine>`) that cannot be shown or went
 * away; the close reason says why (no such machine, no screen, not running).
 */
export const CLOSE_NO_SCREEN = 4404;

// ---------------------------------------------------------------------------
// Binary OUTPUT frame (server -> client only): raw PTY bytes tagged with the
// pane they belong to, so one WebSocket can multiplex many panes without a
// base64 tax on the hot path.  Layout: [0x01][u8 idLen][id="session:windowId"][payload]
// ---------------------------------------------------------------------------

export const OUTPUT_FRAME = 0x01;

export function encodeOutputFrame(
  session: string,
  windowId: string,
  payload: Uint8Array,
): Uint8Array {
  const idBytes = new TextEncoder().encode(`${session}:${windowId}`);
  if (idBytes.length > 255) throw new Error("pane id too long");
  const buf = new Uint8Array(2 + idBytes.length + payload.length);
  buf[0] = OUTPUT_FRAME;
  buf[1] = idBytes.length;
  buf.set(idBytes, 2);
  buf.set(payload, 2 + idBytes.length);
  return buf;
}

export interface OutputFrame {
  session: string;
  windowId: string;
  payload: Uint8Array;
}

export function decodeOutputFrame(data: Uint8Array): OutputFrame | null {
  if (data.length < 2 || data[0] !== OUTPUT_FRAME) return null;
  const idLen = data[1];
  if (data.length < 2 + idLen) return null;
  const id = new TextDecoder().decode(data.subarray(2, 2 + idLen));
  const sep = id.indexOf(":"); // session names never contain ':' (NAME_RE)
  if (sep < 0) return null;
  return {
    session: id.slice(0, sep),
    windowId: id.slice(sep + 1),
    payload: data.subarray(2 + idLen),
  };
}
