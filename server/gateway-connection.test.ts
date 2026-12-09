import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import type { ClientChannel } from "ssh2";
import type { WebSocket } from "ws";

import { GatewayConnection } from "./gateway-connection";
import { FakeHostConnection } from "./fake-host-connection";
import { CLOSE_SESSION_ENDED, decodeOutputFrame } from "./protocol";
import type { Dims, HostConnection } from "./ssh-connection";
import type { GatewayConfig } from "./config";
import type { LayoutStore } from "./layout-store";

// Lifecycle races of one gateway connection, made deterministic: openViewer can be held open
// (so messages land mid-attach, as with a real multi-round-trip attach) or made to fail.

/** Stand-in WebSocket: records what the gateway sends; tests push client messages in. */
class FakeWs extends EventEmitter {
  readyState = 1; // OPEN
  binaryType = "nodebuffer";
  json: { type: string }[] = [];
  output = ""; // decoded output frames
  closeCode: number | undefined;
  send(data: string | Uint8Array) {
    if (typeof data === "string") this.json.push(JSON.parse(data));
    else this.output += Buffer.from(decodeOutputFrame(data)?.payload ?? []).toString();
  }
  close(code?: number) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closeCode = code;
    this.emit("close");
  }
  ping() {}
  terminate() {
    this.close(1006);
  }
  deliver(msg: object) {
    this.emit("message", Buffer.from(JSON.stringify(msg)), false);
  }
}

/** The in-memory fake host, with a holdable/failable openViewer and a log of what happened. */
class TestHost implements HostConnection {
  readonly username = "alice";
  gate: Promise<void> = Promise.resolve();
  failNextOpen = false;
  streams: EventEmitter[] = [];
  closed = new Set<EventEmitter>();
  killed: string[] = [];
  resizes: number[][] = [];
  execs = 0;
  constructor(private inner: FakeHostConnection) {}
  exec(cmd: string) {
    this.execs++;
    const viewer = /kill-session -t '(_v-[0-9a-f]+)'/.exec(cmd)?.[1];
    if (viewer) this.killed.push(viewer);
    return this.inner.exec(cmd);
  }
  async openViewer(base: string, viewer: string, index: number, dims: Dims) {
    await this.gate;
    if (this.failNextOpen) {
      this.failNextOpen = false;
      throw new Error("(SSH) Channel open failure");
    }
    const s = await this.inner.openViewer(base, viewer, index, dims);
    const e = s as unknown as EventEmitter & { setWindow: (...a: number[]) => void };
    e.on("close", () => this.closed.add(e));
    e.setWindow = (...a) => void this.resizes.push(a);
    this.streams.push(e);
    return s as ClientChannel;
  }
  forward(port: number) {
    return this.inner.forward(port);
  }
  stream(command: string) {
    return this.inner.stream(command);
  }
  onClose(cb: () => void) {
    return this.inner.onClose(cb);
  }
  destroy() {
    this.inner.destroy();
  }
  live() {
    return this.streams.filter((s) => !this.closed.has(s));
  }
}

const tick = () => new Promise((r) => setImmediate(r));
async function until(fn: () => boolean, ms = 2000) {
  for (const t0 = Date.now(); !fn(); await tick())
    if (Date.now() - t0 > ms) throw new Error("timed out");
}
async function settle() {
  for (let i = 0; i < 20; i++) await tick();
}
function hold(host: TestHost): () => void {
  let release!: () => void;
  host.gate = new Promise((r) => (release = r));
  return release;
}

async function setup(cfg: Partial<GatewayConfig> = {}) {
  const host = new TestHost(await FakeHostConnection.connect("alice"));
  const ws = new FakeWs();
  const layout = {
    getWorkspace: async () => undefined,
    setWorkspace: async () => {},
    removeWorkspace: async () => {},
  } as unknown as LayoutStore;
  const config = {
    sessionPrefix: "web",
    maxPanesPerUser: 8,
    maxWorkspacesPerUser: 8,
    listPollMs: 60_000,
    vmApiPort: 8686,
    vmApiTokenFile: "/home/vms/api-token",
    ...cfg,
  } as GatewayConfig;
  new GatewayConnection(ws as unknown as WebSocket, host, config, layout, () => {});
  await until(() => ws.json.some((m) => m.type === "sessions")); // first workspace auto-created
  const pane = { session: "web-alice-1", windowId: "@0" }; // the fake's first window
  return {
    host,
    ws,
    attach: () => ws.deliver({ type: "attachPane", ...pane, cols: 80, rows: 24 }),
    detach: () => ws.deliver({ type: "detachPane", ...pane }),
    type: (data: string) => ws.deliver({ type: "input", ...pane, data }),
    resize: (cols: number, rows: number) => ws.deliver({ type: "resize", ...pane, cols, rows }),
  };
}

test("attach, detach, attach while the first is in flight leaves exactly one live stream", async (ctx) => {
  const t = await setup();
  ctx.after(() => t.ws.close());
  const release = hold(t.host);
  t.attach(); // StrictMode mount, or a split remounting the pane
  t.detach();
  t.attach();
  await settle();
  release();
  await until(() => t.host.streams.length === 2);
  await settle();
  assert.equal(t.host.live().length, 1, "no second tmux client streaming into the same pane");
  assert.equal(t.host.killed.length, 1, "the detached attempt's viewer was killed");
});

test("a replaced stream's late output and close don't touch the live pane", async (ctx) => {
  const t = await setup();
  ctx.after(() => t.ws.close());
  t.attach();
  await until(() => t.host.streams.length === 1);
  const old = t.host.streams[0];
  t.detach();
  t.attach();
  await until(() => t.host.streams.length === 2);
  await settle();
  t.ws.json.length = 0;
  t.ws.output = "";
  old.emit("data", Buffer.from("STALE")); // the old tmux client's exit output...
  old.emit("close"); // ...and its channel closing late
  await settle();
  assert.ok(!t.ws.output.includes("STALE"), "no stray output into the re-mounted pane");
  assert.ok(!t.ws.json.some((m) => m.type === "paneExit"), "no spurious paneExit");
  t.type("hi");
  await settle();
  assert.match(t.ws.output, /hi/, "input still reaches the live pane");
});

test("closing the socket mid-attach leaks no stream, viewer or poll", async () => {
  const t = await setup({ listPollMs: 10 });
  const release = hold(t.host);
  t.attach();
  await settle();
  t.ws.close(); // tab closed while the attach is in flight
  release();
  await until(() => t.host.streams.length === 1);
  await settle();
  assert.equal(t.host.live().length, 0, "the late stream was closed");
  assert.equal(t.host.killed.length, 1, "and its viewer killed");
  const execs = t.host.execs;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(t.host.execs, execs, "no window poll left running");
});

test("keystrokes typed during an in-flight attach arrive after it, in order", async (ctx) => {
  const t = await setup();
  ctx.after(() => t.ws.close());
  const release = hold(t.host);
  t.attach();
  t.type("ab"); // e.g. typing straight after a split
  t.type("cd");
  await settle();
  release();
  await until(() => t.host.streams.length === 1);
  t.type("ef"); // after the attach: must still land behind the queued keystrokes
  await until(() => t.ws.output.includes("ef"));
  const at = (s: string) => t.ws.output.indexOf(s);
  assert.ok(at("ab") >= 0 && at("ab") < at("cd") && at("cd") < at("ef"), t.ws.output);
});

test("a resize sent during an in-flight attach is applied once attached", async (ctx) => {
  const t = await setup();
  ctx.after(() => t.ws.close());
  const release = hold(t.host);
  t.attach();
  t.resize(120, 40);
  await settle();
  release();
  await until(() => t.host.resizes.length === 1);
  assert.deepEqual(t.host.resizes[0].slice(0, 2), [40, 120]); // ssh2: rows, cols
});

test("a failed channel open still kills the viewer it created", async (ctx) => {
  const t = await setup();
  ctx.after(() => t.ws.close());
  t.host.failNextOpen = true;
  t.attach();
  await until(() => t.ws.json.some((m) => m.type === "error"));
  assert.equal(t.host.killed.length, 1);
});

test("a terminal that is gone gives the lists as they are, not an error", async (ctx) => {
  const t = await setup();
  ctx.after(() => t.ws.close());
  const count = (type: string) => t.ws.json.filter((m) => m.type === type).length;

  // Its viewer ended but the window is there (`C-b d`): the client is told to attach again.
  t.attach();
  await until(() => t.host.live().length === 1);
  t.host.live()[0].emit("close");
  await until(() => count("paneExit") === 1);

  // Its shell was left, so the window is gone: the page gets the lists and drops the tab.
  t.attach();
  await until(() => t.host.live().length === 1);
  await t.host.exec("tmux kill-window -t '@0'");
  const lists = count("sessions");
  t.host.live()[0].emit("close");
  await until(() => count("sessions") > lists);
  assert.equal(count("paneExit"), 1);

  // A page that still shows it asks to attach or close it: the lists again, no error.
  t.attach();
  t.ws.deliver({ type: "killWindow", session: "web-alice-1", windowId: "@0" });
  await until(() => count("sessions") > lists + 2);
  assert.equal(count("error"), 0);
  assert.equal(t.host.live().length, 0);
});

test("the SSH connection ending closes the socket with 4401", async () => {
  const t = await setup();
  t.host.destroy(); // sign-out, idle/TTL expiry, or the host went away
  assert.equal(t.ws.closeCode, CLOSE_SESSION_ENDED);
});

test("a workspace in a virtual machine: opened when the machine runs, refused with the reason when not", async (ctx) => {
  const t = await setup();
  ctx.after(() => t.ws.close());
  const sessions = () =>
    (t.ws.json.filter((m) => m.type === "sessions").at(-1) as unknown as { sessions: object[] })
      .sessions;

  t.ws.deliver({ type: "newSession", machine: "dev" }); // the fake VM API's running machine
  await until(() => sessions().length === 2);
  assert.deepEqual(
    sessions().map((s) => (s as { name: string; machine?: string }).machine),
    [undefined, "dev"],
  );

  t.ws.deliver({ type: "newSession", machine: "trainer" }); // its stopped one
  await until(() => t.ws.json.some((m) => m.type === "error"));
  const error = t.ws.json.find((m) => m.type === "error") as unknown as { message: string };
  assert.match(error.message, /trainer is stopped/);
  assert.equal(sessions().length, 2);
});
