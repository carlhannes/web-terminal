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

// Heartbeat period. Browsers answer WebSocket pings automatically, so a pong means a live tab.
const HEARTBEAT_MS = 30_000;

export class GatewayConnection {
  private panes = new Map<string, Pane>();
  private polls = new Map<string, { timer: ReturnType<typeof setInterval>; last: string }>();
  private readonly user: string;
  private readonly prefix: string;
  private readonly offConnClose: () => void;
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private alive = true;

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
    // Each pong keeps the session's idle timer alive (idle = no open tab, not "no typing");
    // a missed one reaps a dead connection (sleep, NAT drop) and the pane channels it holds.
    this.heartbeat = setInterval(() => {
      if (!this.alive) return void ws.terminate();
      this.alive = false;
      ws.ping();
    }, HEARTBEAT_MS);
    ws.on("pong", () => {
      this.alive = true;
      this.touch();
    });
    ws.binaryType = "nodebuffer";
    ws.on("message", (data, isBinary) => void this.onMessage(data, isBinary));
    ws.on("close", () => this.cleanup());
    ws.on("error", () => this.cleanup());
    // The first snapshot can fail (sshd MaxSessions reached, connection closing). Unhandled, the
    // rejection would crash the whole gateway, so report it like any other failed operation.
    void this.pushSessions().catch((e) => {
      log.warn("initial session list failed", { user: this.user, err: String(e) });
      this.err("tmux", "operation failed");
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

  private async onMessage(data: RawData, isBinary: boolean) {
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
    try {
      await this.dispatch(msg);
    } catch (e) {
      log.warn("dispatch failed", { type: msg.type, err: String(e) });
      this.err("tmux", "operation failed");
    }
  }

  private async dispatch(msg: ClientMsg) {
    switch (msg.type) {
      case "ping":
        return this.send({ type: "pong" });
      case "listSessions":
        return this.pushSessions();
      case "listWindows":
        if (this.owns(msg.session)) return this.pushWindows(msg.session);
        return;
      case "attachPane":
        return this.attachPane(msg);
      case "detachPane":
        return this.detachPane(msg.session, msg.windowId);
      case "input": {
        const pane = this.panes.get(key(msg.session, msg.windowId));
        if (pane) pane.stream.write(msg.data);
        return;
      }
      case "resize": {
        const pane = this.panes.get(key(msg.session, msg.windowId));
        if (pane) pane.stream.setWindow(msg.rows, msg.cols, 0, 0); // rows first (ssh2)
        return;
      }
      case "newSession":
        return this.newSession();
      case "killSession":
        return this.killSession(msg.session);
      case "renameSession":
        if (this.owns(msg.session) && isValidName(msg.name)) {
          await this.conn.exec(tmux.renameSession(msg.session, msg.name));
          await this.pushSessions();
        }
        return;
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
      case "renameWindow":
        return this.renameWindow(msg.session, msg.windowId, msg.name);
      case "getLayout":
        return this.sendLayout(msg.session);
      case "saveLayout":
        if (this.owns(msg.session))
          await this.layout.setDesktop(this.user, msg.session, msg.layout);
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
      // First login: give the user a desktop, like `ssh in -> a shell`.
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

  private async sendLayout(session: string) {
    if (!this.owns(session)) return;
    const saved = await this.layout.getDesktop(this.user, session);
    const windows = await this.getWindows(session);
    this.send({ type: "layout", session, layout: reconcileLayout(saved, windows) });
  }

  private async attachPane(msg: Extract<ClientMsg, { type: "attachPane" }>) {
    if (!this.owns(msg.session) || !isValidName(msg.windowId))
      return this.err("protocol", "bad target");
    const k = key(msg.session, msg.windowId);
    if (this.panes.has(k)) return;
    if (this.panes.size >= this.cfg.maxPanesPerUser)
      return this.err("limit", "too many open panes");

    const windows = await this.getWindows(msg.session);
    const win = windows.find((w) => w.id === msg.windowId);
    if (!win) return this.err("tmux", "window not found");

    const viewer = VIEWER_PREFIX + crypto.randomBytes(6).toString("hex");
    let stream: ClientChannel;
    try {
      stream = await this.conn.openViewer(msg.session, viewer, win.index, {
        cols: msg.cols,
        rows: msg.rows,
      });
    } catch (e) {
      return this.err("tmux", `attach failed: ${String(e)}`);
    }
    this.panes.set(k, { stream, viewer, session: msg.session, windowId: msg.windowId });
    stream.on("data", (d: Buffer) =>
      this.sendBinary(encodeOutputFrame(msg.session, msg.windowId, new Uint8Array(d))),
    );
    stream.stderr?.on("data", () => {});
    stream.on("close", () => {
      this.panes.delete(k);
      this.killViewer(viewer); // tmux reaps an attached viewer itself; this covers the rest
      this.send({ type: "paneExit", session: msg.session, windowId: msg.windowId });
      this.stopPollIfIdle(msg.session);
    });
    this.send({ type: "attached", session: msg.session, windowId: msg.windowId });
    this.startPoll(msg.session);
  }

  private detachPane(session: string, windowId: string) {
    const k = key(session, windowId);
    const pane = this.panes.get(k);
    if (!pane) return;
    this.panes.delete(k);
    try {
      pane.stream.end();
    } catch {
      /* ignore */
    }
    this.killViewer(pane.viewer);
    this.stopPollIfIdle(session);
  }

  private async killSession(session: string) {
    if (!this.owns(session)) return this.err("protocol", "not your session");
    for (const [k, p] of this.panes) {
      if (p.session === session) {
        this.panes.delete(k);
        try {
          p.stream.end();
        } catch {
          /* ignore */
        }
        this.killViewer(p.viewer);
      }
    }
    await this.conn.exec(tmux.killSession(session));
    await this.layout.removeDesktop(this.user, session);
    this.stopPollIfIdle(session);
    await this.pushSessions();
  }

  private async killWindow(session: string, windowId: string) {
    if (!this.owns(session)) return this.err("protocol", "not your session");
    const windows = await this.getWindows(session);
    if (!windows.some((w) => w.id === windowId)) return this.err("tmux", "unknown window");
    this.detachPane(session, windowId);
    await this.conn.exec(tmux.killWindow(windowId));
    await this.pushWindows(session);
    await this.pushSessions();
  }

  private async renameWindow(session: string, windowId: string, name: string) {
    if (!this.owns(session) || !isValidName(name)) return this.err("protocol", "bad target");
    const windows = await this.getWindows(session);
    if (!windows.some((w) => w.id === windowId)) return this.err("tmux", "unknown window");
    await this.conn.exec(tmux.renameWindow(windowId, name));
    await this.pushWindows(session);
  }

  private async newSession() {
    const out = await this.conn.exec(tmux.listSessions());
    const owned = parseSessions(out.stdout).filter(
      (s) => this.owns(s.name) && !isViewerSession(s.name),
    );
    if (owned.length >= this.cfg.maxDesktopsPerUser) return this.err("limit", "too many desktops");
    const name = nextSessionName(
      owned.map((s) => s.name),
      this.user,
      this.prefix,
    );
    await this.conn.exec(tmux.newSession(name));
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
    this.offConnClose();
    clearInterval(this.heartbeat);
    for (const p of this.panes.values()) {
      try {
        p.stream.end();
      } catch {
        /* ignore */
      }
      this.killViewer(p.viewer);
    }
    this.panes.clear();
    for (const e of this.polls.values()) clearInterval(e.timer);
    this.polls.clear();
  }
}

function key(session: string, windowId: string): string {
  return `${session}:${windowId}`;
}
