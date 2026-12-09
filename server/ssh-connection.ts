import type { Duplex } from "node:stream";

import { Client, type AuthHandlerMiddleware, type ClientChannel, type ConnectConfig } from "ssh2";

import type { GatewayConfig } from "./config";
import { tmux } from "./tmux";
import { log } from "./log";

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface Dims {
  cols: number;
  rows: number;
}

// The seam between the gateway and the remote host. The gateway and registry depend ONLY
// on this interface, so the real ssh2-backed `UserConnection` and a dev-only
// `FakeHostConnection` (tmux+shell emulated in memory) are interchangeable. This is what
// lets us run the entire real gateway in dev without an SSH host — see fake-host-connection.ts.
export interface HostConnection {
  readonly username: string;
  /** Run a tmux control command; returns its stdout/stderr/exit code. */
  exec(command: string): Promise<ExecResult>;
  /** Open the live pane stream (a ssh2 ClientChannel, or a fake that quacks like one). */
  openViewer(base: string, viewer: string, windowIndex: number, dims: Dims): Promise<ClientChannel>;
  /**
   * Open a byte stream to a TCP port on the host's own loopback (an SSH port forward). Only
   * ever the loopback: the port is the single thing a caller chooses. Needs sshd's
   * AllowTcpForwarding (the default).
   */
  forward(port: number): Promise<Duplex>;
  /**
   * Run a command on the host and return its stdin and stdout as one byte stream (its stderr is
   * dropped). For long-lived streams, so not in the queue of `exec`. The caller builds the
   * command from validated parts only.
   */
  stream(command: string): Promise<Duplex>;
  /** Call `cb` when the connection closes. Returns an unsubscribe function. */
  onClose(cb: () => void): () => void;
  destroy(): void;
}

// Coarse, safe-to-surface reason for a failed SSH connect. Without this, the auth
// catch site reports every failure identically, so a reboot that breaks container->host
// networking looks the same as a wrong password ("authentication failed").
export type AuthFailReason = "bad-credentials" | "host-unreachable" | "host-key" | "other";

// Classify an ssh2 connect/handshake failure. ssh2 tags errors with `level` (verified
// against ssh2/lib/client.js): bad creds => "client-authentication"; no TCP / no DNS /
// handshake timeout => "client-socket" / "client-dns" / "client-timeout"; host-key
// rejection => "handshake". `detail` (level/code/message) is for the server log only and
// never contains the password — ssh2 errors don't carry it.
export function classifyConnectError(err: unknown): { reason: AuthFailReason; detail: string } {
  const e = (err ?? {}) as { level?: unknown; code?: unknown; message?: unknown };
  const level = typeof e.level === "string" ? e.level : "";
  const code = typeof e.code === "string" ? e.code : "";
  const message = typeof e.message === "string" ? e.message : String(err);
  const detail = [level && `level=${level}`, code && `code=${code}`, message]
    .filter(Boolean)
    .join(" ");

  // Check auth first so a genuine bad password is never mis-tagged. NOTE: a host with
  // `PasswordAuthentication no` also lands here — the server log disambiguates; the
  // client message stays coarse (we never reveal whether the username exists).
  if (level === "client-authentication") return { reason: "bad-credentials", detail };
  if (level === "client-socket" || level === "client-dns" || level === "client-timeout")
    return { reason: "host-unreachable", detail };
  if (level === "handshake" || /host (verification|key)|hostkey|fingerprint/i.test(message))
    return { reason: "host-key", detail };
  return { reason: "other", detail };
}

/**
 * How to log in: the user's password, or login steps of the caller's own (a passkey, see
 * key-login.ts), which may take `timeoutMs` while a person answers a prompt.
 */
export type SshAuth =
  | { password: string }
  | { steps: (client: Client) => AuthHandlerMiddleware; timeoutMs: number };

// One ssh2 connection per authenticated user, reused for many channels:
// short-lived `exec` channels for tmux control ops (serialized) and one
// interactive shell channel per attached pane (the live stream).
export class UserConnection implements HostConnection {
  readonly createdAt = Date.now();
  private execQueue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private closeCbs = new Set<() => void>();
  private serverConfigured = false;

  private constructor(
    private client: Client,
    readonly username: string,
    private cfg: GatewayConfig,
  ) {
    client.on("close", () => this.handleClose());
    client.on("error", (err) => {
      log.warn("ssh connection error", { user: username, err: String(err) });
      this.handleClose();
    });
  }

  static connect(
    username: string,
    auth: SshAuth,
    cfg: GatewayConfig,
    hostVerifier: ConnectConfig["hostVerifier"],
  ): Promise<UserConnection> {
    return new Promise((resolve, reject) => {
      const client = new Client();
      let settled = false;
      client.on("ready", () => {
        if (settled) return;
        settled = true;
        resolve(new UserConnection(client, username, cfg));
      });
      client.on("error", (err) => {
        if (settled) return;
        settled = true;
        client.destroy(); // a login that failed keeps no connection to the host open
        reject(err);
      });
      // The host can also just hang up during a login (sshd's LoginGraceTime), with no error.
      client.on("close", () => {
        if (settled) return;
        settled = true;
        reject(new Error("the host closed the connection during the login"));
      });
      client.connect({
        host: cfg.sshHost,
        port: cfg.sshPort,
        username,
        ...("password" in auth
          ? { password: auth.password, readyTimeout: 15_000 }
          : { authHandler: auth.steps(client), readyTimeout: auth.timeoutMs }),
        keepaliveInterval: 15_000,
        keepaliveCountMax: 3,
        hostVerifier,
      });
    });
  }

  /** Run a tmux control command. Serialized so we never exceed a couple of channels for control ops. */
  exec(command: string): Promise<ExecResult> {
    const run = () =>
      new Promise<ExecResult>((resolve, reject) => {
        if (this.closed) return reject(new Error("connection closed"));
        this.client.exec(command, (err, stream) => {
          if (err) return reject(err);
          let stdout = "";
          let stderr = "";
          stream.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
          stream.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
          stream.on("close", (code: number | null) => resolve({ stdout, stderr, code: code ?? 0 }));
          stream.on("error", reject);
        });
      });
    const result = this.execQueue.then(run, run);
    this.execQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Open the live stream for a pane: create a (detached) grouped viewer session pinned
   * to `windowIndex`, then attach to it over an interactive shell channel. The gateway
   * kills the viewer when the pane closes (killViewer), and tmux reaps it itself if the
   * channel dies first (see tmux.viewerAttach); the real windows persist in the base session.
   */
  async openViewer(
    base: string,
    viewer: string,
    windowIndex: number,
    dims: Dims,
  ): Promise<ClientChannel> {
    // No "ensure session" here: the caller has just found the target window via list-windows
    // (so the tmux server exists), and re-creating a missing session would resurrect a workspace
    // that was killed while this attach was in flight.
    // Once per connection: clipboard passthrough + mouse-binding trims.
    if (!this.serverConfigured) {
      this.serverConfigured = true;
      await this.exec(tmux.configureServer()).catch((err) =>
        log.warn("configure server failed", { user: this.username, err: String(err) }),
      );
    }
    const created = await this.exec(tmux.viewerCreate(base, viewer, windowIndex));
    if (created.code !== 0) {
      throw new Error(`viewer create failed: ${created.stderr.trim() || created.stdout.trim()}`);
    }
    const stream = await this.openShell(dims);
    // `exec` replaces the login shell with tmux so the channel closes when tmux detaches.
    // Leading space keeps it out of the user's shell history when HISTCONTROL contains
    // `ignorespace`/`ignoreboth` (the common default); harmless otherwise.
    stream.write(` exec ${tmux.viewerAttach(viewer)}\n`);
    return stream;
  }

  private openShell(dims: Dims): Promise<ClientChannel> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("connection closed"));
      this.client.shell(
        { rows: dims.rows, cols: dims.cols, term: "xterm-256color" },
        (err, stream) => {
          if (err) reject(err);
          else resolve(stream);
        },
      );
    });
  }

  stream(command: string): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("connection closed"));
      this.client.exec(command, (err, channel) => {
        if (err) return reject(err);
        channel.stderr.resume(); // read and dropped, so that it cannot stall the channel
        resolve(channel);
      });
    });
  }

  forward(port: number): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("connection closed"));
      this.client.forwardOut("127.0.0.1", 0, "127.0.0.1", port, (err, stream) => {
        if (err) reject(err);
        else resolve(stream);
      });
    });
  }

  onClose(cb: () => void): () => void {
    this.closeCbs.add(cb);
    return () => this.closeCbs.delete(cb);
  }

  private handleClose() {
    if (this.closed) return;
    this.closed = true;
    for (const cb of this.closeCbs) {
      try {
        cb();
      } catch {
        /* ignore */
      }
    }
  }

  destroy(): void {
    if (this.closed) return;
    try {
      this.client.end();
    } catch {
      /* ignore */
    }
    this.handleClose();
  }
}
