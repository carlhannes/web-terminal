import {
  type ClientMsg,
  type ServerMsg,
  type SessionInfo,
  type WindowInfo,
  type WorkspaceLayout,
  type ServerErrorScope,
  CLOSE_SESSION_ENDED,
  decodeOutputFrame,
} from "../../server/protocol";

// Single client-side owner of the gateway WebSocket (DRY). High-frequency terminal
// OUTPUT is delivered straight to xterm via per-pane subscriptions and NEVER goes
// through React state; only structural snapshots (sessions/windows/layout) and
// connection status do.

export type GatewayStatus = "connecting" | "open" | "reconnecting" | "closed" | "auth-error";

type OutputCb = (bytes: Uint8Array) => void;

function env(key: string): string | undefined {
  return (import.meta.env as Record<string, string | undefined>)[key];
}

/**
 * A gateway WebSocket URL: `/ws` (the terminals) by default, or another gateway path such as
 * a machine's screen. Same-origin by default (reverse proxy in prod); override via env.
 */
export function gatewayWsUrl(path = "/ws"): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const terminals = env("VITE_TERMINAL_GATEWAY_WS_URL") ?? `${proto}//${window.location.host}/ws`;
  return path === "/ws" ? terminals : terminals.replace(/\/ws$/, path);
}

/** Base URL for the auth HTTP endpoints (same-origin by default). */
export function gatewayHttpBase(): string {
  return env("VITE_TERMINAL_GATEWAY_HTTP_URL") ?? "";
}

/** A pane the UI has mounted, kept so it can be re-attached on a new socket. */
interface AttachedPane {
  session: string;
  windowId: string;
  cols: number;
  rows: number;
  /** When attachPane was last sent (guards paneExit re-attach loops). */
  attachedAt: number;
}

// paneExit re-attaches at most this often per pane, so a window that is really gone (attach
// fails or exits at once) can't loop.
const REATTACH_GUARD_MS = 5_000;

/** Same id the gateway tags output frames with ("session:windowId"). */
const paneKey = (session: string, windowId: string) => `${session}:${windowId}`;

export class TerminalGatewayClient {
  private ws: WebSocket | undefined;
  private stopped = false;
  private everOpened = false;
  private reconnectDelay = 500;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  private status: GatewayStatus = "closed";
  private statusSubs = new Set<(s: GatewayStatus) => void>();
  private sessionsSubs = new Set<(s: SessionInfo[]) => void>();
  private windowsSubs = new Set<(session: string, windows: WindowInfo[]) => void>();
  private layoutSubs = new Set<(session: string, layout: WorkspaceLayout) => void>();
  private windowCreatedSubs = new Set<
    (session: string, windowId: string, requestId?: string) => void
  >();
  private errorSubs = new Set<(scope: ServerErrorScope, message: string) => void>();
  private outputSubs = new Map<string, Set<OutputCb>>();
  private panes = new Map<string, AttachedPane>();

  private lastSessions: SessionInfo[] = [];

  constructor(private url: string = gatewayWsUrl()) {}

  // ---- lifecycle (reconnectable; safe under React StrictMode remount) ----

  connect(): void {
    this.stopped = false;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    )
      return;
    this.setStatus(this.everOpened ? "reconnecting" : "connecting");
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    // Every handler ignores a socket we've already replaced or dropped (e.g. StrictMode's
    // connect → disconnect → connect), so a stale close can't clobber the live socket.
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.everOpened = true;
      this.setStatus("open");
      this.send({ type: "listSessions" });
      // A new socket is a new gateway connection with no panes: re-attach every mounted pane
      // (tmux redraws it), including any attach requested while the socket was down.
      for (const p of this.panes.values()) this.sendAttach(p);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      // Reset the backoff on the first message, not on open: an unauthenticated socket opens
      // and is closed straight away, and that must keep backing off.
      this.reconnectDelay = 500;
      this.onMessage(ev);
    };
    ws.onclose = (ev) => {
      if (this.ws === ws) this.onClose(ev.code);
    };
    ws.onerror = () => {
      /* close handler does the work */
    };
  }

  disconnect(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const ws = this.ws;
    this.ws = undefined; // so its late onclose is ignored
    ws?.close();
    this.setStatus("closed");
  }

  private onClose(code: number): void {
    this.ws = undefined;
    // The gateway says the login is gone (no/expired cookie, sign-out, SSH session ended):
    // stop for good and let the app send the user to /login.
    if (code === CLOSE_SESSION_ENDED) {
      this.stopped = true;
      this.setStatus("auth-error");
      return;
    }
    // Anything else (network drop, gateway restarting, proxy reload): keep retrying.
    this.setStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 10_000);
  }

  // ---- inbound ----

  private onMessage(ev: MessageEvent): void {
    if (typeof ev.data === "string") {
      let msg: ServerMsg;
      try {
        msg = JSON.parse(ev.data) as ServerMsg;
      } catch {
        return;
      }
      switch (msg.type) {
        case "sessions":
          this.lastSessions = msg.sessions;
          this.sessionsSubs.forEach((cb) => cb(msg.sessions));
          break;
        case "windows":
          this.windowsSubs.forEach((cb) => cb(msg.session, msg.windows));
          break;
        case "layout":
          if (msg.layout)
            this.layoutSubs.forEach((cb) => cb(msg.session, msg.layout as WorkspaceLayout));
          break;
        case "windowCreated":
          this.windowCreatedSubs.forEach((cb) => cb(msg.session, msg.windowId, msg.requestId));
          break;
        case "error":
          console.warn(`[gateway:${msg.scope}] ${msg.message}`);
          this.errorSubs.forEach((cb) => cb(msg.scope, msg.message));
          break;
        case "paneExit": {
          // The pane's tmux client ended while it's still mounted here — e.g. `C-b d` inside it,
          // or its viewer was killed. Re-attach (rate-limited, see REATTACH_GUARD_MS).
          const p = this.panes.get(paneKey(msg.session, msg.windowId));
          if (p && Date.now() - p.attachedAt > REATTACH_GUARD_MS) this.sendAttach(p);
          break;
        }
        case "attached":
          break;
      }
      return;
    }
    // Binary OUTPUT frame. No subscriber means the pane was unmounted and its stream is being
    // torn down, so the bytes are dropped (replaying them into a later xterm would be garbage).
    const frame = decodeOutputFrame(new Uint8Array(ev.data as ArrayBuffer));
    if (!frame) return;
    this.outputSubs.get(paneKey(frame.session, frame.windowId))?.forEach((cb) => cb(frame.payload));
  }

  // ---- subscriptions ----

  onStatus(cb: (s: GatewayStatus) => void): () => void {
    this.statusSubs.add(cb);
    cb(this.status);
    return () => this.statusSubs.delete(cb);
  }

  onSessions(cb: (s: SessionInfo[]) => void): () => void {
    this.sessionsSubs.add(cb);
    if (this.lastSessions.length) cb(this.lastSessions);
    return () => this.sessionsSubs.delete(cb);
  }

  onWindows(cb: (session: string, windows: WindowInfo[]) => void): () => void {
    this.windowsSubs.add(cb);
    return () => this.windowsSubs.delete(cb);
  }

  onLayout(cb: (session: string, layout: WorkspaceLayout) => void): () => void {
    this.layoutSubs.add(cb);
    return () => this.layoutSubs.delete(cb);
  }

  onWindowCreated(cb: (session: string, windowId: string, requestId?: string) => void): () => void {
    this.windowCreatedSubs.add(cb);
    return () => this.windowCreatedSubs.delete(cb);
  }

  /** The gateway refused or failed something the user asked for. */
  onError(cb: (scope: ServerErrorScope, message: string) => void): () => void {
    this.errorSubs.add(cb);
    return () => this.errorSubs.delete(cb);
  }

  /** Subscribe a pane's xterm to its output stream. */
  subscribeOutput(session: string, windowId: string, cb: OutputCb): () => void {
    const key = paneKey(session, windowId);
    let subs = this.outputSubs.get(key);
    if (!subs) {
      subs = new Set();
      this.outputSubs.set(key, subs);
    }
    subs.add(cb);
    return () => {
      const set = this.outputSubs.get(key);
      set?.delete(cb);
      if (set && set.size === 0) this.outputSubs.delete(key);
    };
  }

  // ---- outbound ----

  private send(msg: ClientMsg): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /** Attach a mounted pane; it's remembered so every new socket re-attaches it. */
  attachPane(session: string, windowId: string, cols: number, rows: number): void {
    const pane: AttachedPane = { session, windowId, cols, rows, attachedAt: 0 };
    this.panes.set(paneKey(session, windowId), pane);
    this.sendAttach(pane);
  }
  detachPane(session: string, windowId: string): void {
    this.panes.delete(paneKey(session, windowId));
    this.send({ type: "detachPane", session, windowId });
  }
  sendInput(session: string, windowId: string, data: string): void {
    this.send({ type: "input", session, windowId, data });
  }
  sendResize(session: string, windowId: string, cols: number, rows: number): void {
    const pane = this.panes.get(paneKey(session, windowId));
    if (pane) Object.assign(pane, { cols, rows }); // a re-attach then uses the current size
    this.send({ type: "resize", session, windowId, cols, rows });
  }
  private sendAttach(pane: AttachedPane): void {
    pane.attachedAt = Date.now();
    const { session, windowId, cols, rows } = pane;
    this.send({ type: "attachPane", session, windowId, cols, rows });
  }
  getLayout(session: string): void {
    this.send({ type: "getLayout", session });
  }
  saveLayout(session: string, layout: WorkspaceLayout): void {
    this.send({ type: "saveLayout", session, layout });
  }
  /** A new workspace: on the host, or in the named virtual machine. */
  newSession(machine?: string): void {
    this.send({ type: "newSession", machine });
  }
  killSession(session: string): void {
    this.send({ type: "killSession", session });
  }
  newWindow(session: string, name?: string, requestId?: string, cwdFromWindowId?: string): void {
    this.send({ type: "newWindow", session, name, requestId, cwdFromWindowId });
  }
  killWindow(session: string, windowId: string): void {
    this.send({ type: "killWindow", session, windowId });
  }

  private setStatus(s: GatewayStatus): void {
    this.status = s;
    this.statusSubs.forEach((cb) => cb(s));
  }
}
