import crypto from "node:crypto";

import { WebSocket, type RawData } from "ws";
import type { ClientChannel } from "ssh2";

import type { GatewayConfig } from "./config";
import type { LayoutStore } from "./layout-store";
import type { HostConnection } from "./ssh-connection";
import {
  CLOSE_SESSION_ENDED,
  ClientMsgSchema,
  type ClientMsg,
  type ServerMsg,
  type ServerErrorScope,
  type WindowInfo,
  encodeOutputFrame,
  isValidName,
  reconcileLayout,
} from "./protocol";
import {
  tmux,
  ownsSession,
  isViewerSession,
  nextSessionName,
  parseSessions,
  parseWindows,
  VIEWER_PREFIX,
} from "./tmux";
import { heartbeat } from "./heartbeat";
import { getMachine, MACHINE_RE } from "./vm-proxy";
import { log } from "./log";

// One authenticated WebSocket: dispatches the client's control messages against the user's
// tmux (via the shared HostConnection) and streams attached panes back as binary frames.
// Kept apart from the HTTP/bootstrap code in terminal-gateway.ts so it can be unit-tested.

interface Pane {
  stream: ClientChannel;
  viewer: string;
  session: string;
  windowId: string;
}

export class GatewayConnection {
  private panes = new Map<string, Pane>();
  private polls = new Map<string, { timer: ReturnType<typeof setInterval>; last: string }>();
  private readonly user: string;
  private readonly prefix: string;
  private readonly offConnClose: () => void;
  private readonly stopHeartbeat: () => void;
  private closed = false;
  /** Tail of the control-message queue (see enqueue). */
  private queue: Promise<void> = Promise.resolve();
  /** Keystrokes waiting in the queue, per pane (see input). */
  private queuedInput = new Map<string, number>();

  constructor(
    private ws: WebSocket,
    private conn: HostConnection,
    private cfg: GatewayConfig,
    private layout: LayoutStore,
    private touch: () => void,
  ) {
    this.user = conn.username;
    this.prefix = cfg.sessionPrefix;
    // The login ended (sign-out, idle/TTL expiry, SSH connection lost): tell the client, so it
    // returns to /login instead of showing frozen panes on a socket that still looks open.
    this.offConnClose = conn.onClose(() => {
      this.cleanup();
      ws.close(CLOSE_SESSION_ENDED, "session ended");
    });
    this.stopHeartbeat = heartbeat(ws, () => this.touch());
    ws.binaryType = "nodebuffer";
    ws.on("message", (data, isBinary) => this.onMessage(data, isBinary));
    ws.on("close", () => this.cleanup());
    ws.on("error", () => this.cleanup());
    // The first snapshot can fail (sshd MaxSessions reached, connection closing). Unhandled, the
    // rejection would crash the whole gateway, so report it like any other failed operation.
    void this.pushSessions().catch((e) => {
      log.warn("initial session list failed", { user: this.user, err: String(e) });
      this.err("tmux", "Could not list your workspaces on the host. Reload the page to try again.");
    });
  }

  private send(msg: ServerMsg) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private sendBinary(frame: Uint8Array) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(frame);
  }

  private err(scope: ServerErrorScope, message: string) {
    this.send({ type: "error", scope, message });
  }

  private owns(session: string): boolean {
    return ownsSession(session, this.user, this.prefix);
  }

  private onMessage(data: RawData, isBinary: boolean) {
    this.touch();
    if (isBinary) return; // client sends only JSON control frames
    let msg: ClientMsg;
    try {
      const parsed = ClientMsgSchema.safeParse(JSON.parse(data.toString("utf8")));
      if (!parsed.success) return this.err("protocol", "invalid message");
      msg = parsed.data;
    } catch {
      return this.err("protocol", "invalid json");
    }
    if (msg.type === "input") return this.input(msg.session, msg.windowId, msg.data);
    this.enqueue(msg.type, () => this.dispatch(msg));
  }

  // Control messages run strictly one at a time, in arrival order, so an attach, detach,
  // resize or kill for the same pane can't interleave (no leaked or doubled viewer, no lost
  // resize). tmux commands are serialized per SSH connection anyway, so this costs ~nothing.
  // Nothing runs once the socket is gone.
  private enqueue(what: string, job: () => Promise<void> | void) {
    this.queue = this.queue
      .then(() => (this.closed ? undefined : job()))
      .catch((e) => {
        log.warn("dispatch failed", { type: what, err: String(e) });
        this.err("tmux", "The host did not answer that. Try again.");
      });
  }

  // Keystrokes skip the queue (latency) once their pane is attached. Until then — typing right
  // after a split, or during a re-attach — they wait behind the attach instead of being
  // dropped, and later keystrokes queue behind them so their order is kept.
  private input(session: string, windowId: string, data: string) {
    const k = key(session, windowId);
    const pane = this.panes.get(k);
    if (pane && !this.queuedInput.has(k)) return void pane.stream.write(data);
    this.queuedInput.set(k, (this.queuedInput.get(k) ?? 0) + 1);
    this.enqueue("input", () => {
      const left = (this.queuedInput.get(k) ?? 1) - 1;
      if (left > 0) this.queuedInput.set(k, left);
      else this.queuedInput.delete(k);
      this.panes.get(k)?.stream.write(data);
    });
  }

  private async dispatch(msg: ClientMsg) {
    switch (msg.type) {
      case "listSessions":
        return this.pushSessions();
      case "attachPane":
        return this.attachPane(msg);
      case "detachPane":
        return this.detachPane(msg.session, msg.windowId);
      case "resize": {
        const pane = this.panes.get(key(msg.session, msg.windowId));
        if (pane) pane.stream.setWindow(msg.rows, msg.cols, 0, 0); // rows first (ssh2)
        return;
      }
      case "newSession":
        return this.newSession(msg.machine);
      case "killSession":
        return this.killSession(msg.session);
      case "newWindow":
        if (this.owns(msg.session) && (!msg.name || isValidName(msg.name))) {
          // Split: inherit the source window's live cwd. Looked up from tmux here (not sent
          // by the client), so only a window id crosses the wire. Unknown/empty -> default dir.
          const startDir = msg.cwdFromWindowId
            ? (await this.getWindows(msg.session)).find((w) => w.id === msg.cwdFromWindowId)?.cwd
            : undefined;
          const res = await this.conn.exec(tmux.newWindow(msg.session, msg.name, startDir));
          const windowId = res.stdout.trim().split("\n")[0] ?? "";
          // Echo the new id BEFORE the windows snapshot so a split can place it
          // (otherwise reconcile would append it as its own tab).
          if (windowId)
            this.send({
              type: "windowCreated",
              session: msg.session,
              windowId,
              requestId: msg.requestId,
            });
          await this.pushWindows(msg.session);
          await this.pushSessions();
        }
        return;
      case "killWindow":
        return this.killWindow(msg.session, msg.windowId);
      case "getLayout":
        return this.sendLayout(msg.session);
      case "saveLayout":
        if (this.owns(msg.session))
          await this.layout.setWorkspace(this.user, msg.session, msg.layout);
        return;
    }
  }

  private async getWindows(session: string): Promise<WindowInfo[]> {
    const out = await this.conn.exec(tmux.listWindows(session));
    return parseWindows(out.stdout);
  }

  private async pushSessions() {
    const out = await this.conn.exec(tmux.listSessions());
    let sessions = parseSessions(out.stdout).filter(
      (s) => this.owns(s.name) && !isViewerSession(s.name),
    );
    if (sessions.length === 0) {
      // First login: give the user a workspace, like `ssh in -> a shell`.
      const name = nextSessionName([], this.user, this.prefix);
      await this.conn.exec(tmux.newSession(name));
      const out2 = await this.conn.exec(tmux.listSessions());
      sessions = parseSessions(out2.stdout).filter(
        (s) => this.owns(s.name) && !isViewerSession(s.name),
      );
    }
    this.send({ type: "sessions", sessions });
  }

  private async pushWindows(session: string) {
    if (!this.owns(session)) return;
    const windows = await this.getWindows(session);
    this.send({ type: "windows", session, windows });
  }

  /**
   * The client named a window that is not there (any more): it ended by itself, or the page
   * holds an old list. Not an error to show. Send the lists as they are, and the page follows.
   * An empty window list means the whole workspace is gone, which the session list says.
   */
  private async pushGone(session: string, windows: WindowInfo[]) {
    if (windows.length > 0) this.send({ type: "windows", session, windows });
    await this.pushSessions();
  }

  private async sendLayout(session: string) {
    if (!this.owns(session)) return;
    const saved = await this.layout.getWorkspace(this.user, session);
    const windows = await this.getWindows(session);
    this.send({ type: "layout", session, layout: reconcileLayout(saved, windows) });
  }

  private async attachPane(msg: Extract<ClientMsg, { type: "attachPane" }>) {
    if (!this.owns(msg.session) || !isValidName(msg.windowId))
      return this.err("protocol", "bad target");
    const k = key(msg.session, msg.windowId);
    if (this.panes.has(k)) return;
    if (this.panes.size >= this.cfg.maxPanesPerUser)
      return this.err("limit", `You have ${this.panes.size} panes open, the most allowed.`);

    const windows = await this.getWindows(msg.session);
    const win = windows.find((w) => w.id === msg.windowId);
    if (!win) return this.pushGone(msg.session, windows);
    if (this.closed) return; // the socket closed meanwhile

    const viewer = VIEWER_PREFIX + crypto.randomBytes(6).toString("hex");
    let stream: ClientChannel;
    try {
      stream = await this.conn.openViewer(msg.session, viewer, win.index, {
        cols: msg.cols,
        rows: msg.rows,
      });
    } catch (e) {
      this.killViewer(viewer); // the viewer may exist even though its channel didn't open
      return this.err("tmux", `Could not open the terminal: ${String(e)}. Try again.`);
    }
    if (this.closed) return this.dropStream(stream, viewer); // cleanup already ran: don't leak

    const pane: Pane = { stream, viewer, session: msg.session, windowId: msg.windowId };
    this.panes.set(k, pane);
    // A detached or replaced stream lingers until its channel closes; it must not touch the
    // pane's current state (no stray output into a re-mounted xterm, no spurious paneExit).
    const current = () => this.panes.get(k) === pane;
    stream.on("data", (d: Buffer) => {
      if (current())
        this.sendBinary(encodeOutputFrame(msg.session, msg.windowId, new Uint8Array(d)));
    });
    stream.stderr?.on("data", () => {});
    stream.on("close", () => {
      if (!current()) return; // detach/kill/cleanup already tore it down
      this.panes.delete(k);
      this.killViewer(viewer); // tmux reaps an attached viewer itself; this covers the rest
      this.stopPollIfIdle(msg.session);
      // Why it ended decides what the client hears. The window is still there (`C-b d` in it,
      // its viewer was killed): paneExit, and the client attaches again. The window is gone
      // (`exit` in its shell, its machine stopped): the lists as they are now, so the tab, or
      // the whole workspace with its last window, goes away. Queued like any control op, since
      // pushSessions can create a workspace (when none are left).
      this.enqueue("paneClosed", async () => {
        const now = await this.getWindows(msg.session);
        if (now.some((w) => w.id === msg.windowId)) {
          this.send({ type: "paneExit", session: msg.session, windowId: msg.windowId });
          return this.pushSessions();
        }
        await this.pushGone(msg.session, now);
      });
    });
    this.send({ type: "attached", session: msg.session, windowId: msg.windowId });
    this.startPoll(msg.session);
  }

  private detachPane(session: string, windowId: string) {
    const k = key(session, windowId);
    const pane = this.panes.get(k);
    if (!pane) return;
    this.panes.delete(k);
    this.dropStream(pane.stream, pane.viewer);
    this.stopPollIfIdle(session);
  }

  // Tear a pane's stream down. close(), not end(): ssh2 channels are half-open, so end() only
  // sends EOF and the remote `tmux attach` keeps the channel (and an sshd session) alive.
  private dropStream(stream: ClientChannel, viewer: string) {
    try {
      stream.close();
    } catch {
      /* already closed */
    }
    this.killViewer(viewer);
  }

  private async killSession(session: string) {
    if (!this.owns(session)) return this.err("protocol", "not your session");
    for (const [k, p] of this.panes) {
      if (p.session === session) {
        this.panes.delete(k);
        this.dropStream(p.stream, p.viewer);
      }
    }
    await this.conn.exec(tmux.killSession(session));
    await this.layout.removeWorkspace(this.user, session);
    this.stopPollIfIdle(session);
    await this.pushSessions();
  }

  private async killWindow(session: string, windowId: string) {
    if (!this.owns(session)) return this.err("protocol", "not your session");
    const windows = await this.getWindows(session);
    if (!windows.some((w) => w.id === windowId)) return this.pushGone(session, windows);
    this.detachPane(session, windowId);
    await this.conn.exec(tmux.killWindow(windowId));
    await this.pushWindows(session);
    await this.pushSessions();
  }

  private async newSession(machine?: string) {
    const out = await this.conn.exec(tmux.listSessions());
    const owned = parseSessions(out.stdout).filter(
      (s) => this.owns(s.name) && !isViewerSession(s.name),
    );
    if (owned.length >= this.cfg.maxWorkspacesPerUser)
      return this.err("limit", `You have ${owned.length} workspaces, the most allowed.`);
    if (machine !== undefined) {
      // Ask first, so a stopped machine gives a reason instead of a workspace that dies at once.
      if (!MACHINE_RE.test(machine)) return this.err("protocol", "bad machine name");
      const info = await getMachine(this.conn, this.cfg, machine).catch(() => null);
      if (!info) return this.err("machine", `There is no machine called ${machine}.`);
      if (info.state !== "running")
        return this.err("machine", `${machine} is ${info.state}. Start it, then try again.`);
    }
    const name = nextSessionName(
      owned.map((s) => s.name),
      this.user,
      this.prefix,
    );
    const made = await this.conn.exec(tmux.newSession(name, machine));
    if (made.code !== 0) this.err("tmux", `Could not open the workspace: ${made.stderr.trim()}.`);
    await this.pushSessions();
  }

  private killViewer(viewer: string) {
    void this.conn.exec(tmux.killSessionQuiet(viewer)).catch(() => {});
  }

  private startPoll(session: string) {
    if (this.polls.has(session)) return;
    const timer = setInterval(async () => {
      const entry = this.polls.get(session);
      if (!entry) return;
      try {
        const windows = await this.getWindows(session);
        const ser = JSON.stringify(windows);
        if (ser !== entry.last) {
          entry.last = ser;
          this.send({ type: "windows", session, windows });
        }
      } catch {
        /* transient; try again next tick */
      }
    }, this.cfg.listPollMs);
    this.polls.set(session, { timer, last: "" });
  }

  private stopPollIfIdle(session: string) {
    const stillUsed = [...this.panes.values()].some((p) => p.session === session);
    if (stillUsed) return;
    const entry = this.polls.get(session);
    if (entry) {
      clearInterval(entry.timer);
      this.polls.delete(session);
    }
  }

  private cleanup() {
    this.closed = true;
    this.offConnClose();
    this.stopHeartbeat();
    const panes = [...this.panes.values()];
    this.panes.clear(); // first, so each stream's close handler sees its pane is torn down
    for (const p of panes) this.dropStream(p.stream, p.viewer);
    this.queuedInput.clear();
    for (const e of this.polls.values()) clearInterval(e.timer);
    this.polls.clear();
  }
}

function key(session: string, windowId: string): string {
  return `${session}:${windowId}`;
}
