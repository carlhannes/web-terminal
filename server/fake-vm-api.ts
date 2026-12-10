/**
 * DEV-ONLY fake of a host's VM API, the counterpart of fake-host-connection.ts: with
 * MOCK_SSH=1 the machine pages run against it, through the REAL proxy (vm-proxy.ts). A real
 * HTTP server that never listens: FakeHostConnection.forward() hands it one end of an
 * in-memory stream pair, as the real host hands over a forwarded port. Machines live in
 * memory and are shared by every fake login.
 */
import http from "node:http";
import type { Duplex } from "node:stream";

export const FAKE_VM_TOKEN = "fake-token";

interface Snapshot {
  id: string;
  taken: number;
  label: string;
  kind: string;
  state: string;
  clean: boolean;
}
interface BackupPoint {
  backup: string;
  point: number;
  taken: number;
  full: boolean;
  size: number;
}
interface Machine {
  name: string;
  state: "running" | "stopped" | "paused";
  cpus: number;
  memory: number;
  disk: number;
  used: number;
  path: string;
  ip: string | null;
  autostart: boolean;
  ours: boolean;
  gpus: string[];
  gpus_wanted?: number[] | null;
  display: { port: number | null } | null;
  schedule?: Record<string, unknown>;
  last?: Record<string, unknown>;
  opts?: string[] | null;
  keyboard?: string | null;
  snapshots: Snapshot[];
  backups: BackupPoint[];
}

const GIB = 1024 ** 3;
const SCHEDULE = {
  snapshot_every: 0,
  snapshot_keep: 8,
  backup: false,
  full_day: "sun",
  keep_fulls: 8,
};
const now = () => Math.floor(Date.now() / 1000);
const stamp = (d = new Date()) =>
  d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

function machine(name: string, over: Partial<Machine> = {}): Machine {
  return {
    name,
    state: "running",
    cpus: 4,
    memory: 8 * GIB,
    disk: 40 * GIB,
    used: 6 * GIB,
    path: `/home/vms/${name}/disk.qcow2`,
    ip: "192.168.1.50",
    autostart: true,
    ours: true,
    gpus: [],
    display: null,
    schedule: { ...SCHEDULE },
    last: {},
    opts: [],
    snapshots: [],
    backups: [],
    ...over,
  };
}

const fakeScreens = new Map<
  string,
  { n: number; name: string; size: string; by: string; created: number; running: boolean }[]
>();

const machines = new Map<string, Machine>(
  [
    machine("dev", { display: { port: 5900 } }),
    machine("trainer", {
      state: "stopped",
      ip: null,
      cpus: 16,
      memory: 64 * GIB,
      gpus: ["0000:4b:00.4"],
      gpus_wanted: [8],
    }),
    machine("legacy", {
      ours: false,
      path: "/var/lib/libvirt/images/legacy.qcow2",
      autostart: false,
      // Another tool made it: no restore points (as on a real host).
      schedule: undefined,
      last: undefined,
      opts: undefined,
    }),
  ].map((m) => [m.name, m]),
);

class Fail extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** What the API shows of a machine: everything but the fake's own bookkeeping. */
function shown(m: Machine) {
  const { snapshots: _s, backups: _b, ...rest } = m;
  return rest;
}

function find(name: string): Machine {
  const m = machines.get(name);
  if (!m) throw new Fail(404, `there is no machine called ${name}`);
  return m;
}

function ours(name: string): Machine {
  const m = find(name);
  if (!m.ours) throw new Fail(409, `${name} was not created by vm, so vm cannot do that to it`);
  return m;
}

function stopped(name: string, what: string): Machine {
  const m = ours(name);
  if (m.state !== "stopped") throw new Fail(409, `${name} is ${m.state}: stop it, then ${what}`);
  return m;
}

function setState(m: Machine, state: Machine["state"]) {
  m.state = state;
  m.ip = state === "stopped" ? null : "192.168.1.50";
  if (m.display) m.display.port = state === "stopped" ? null : 5900;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Body = Record<string, unknown>;
type Route = [string, RegExp, (name: string, body: Body) => unknown];

const ROUTES: Route[] = [
  [
    "GET",
    /^\/machines$/,
    () => ({
      machines: [...machines.values()].map(shown),
      host: {
        cpus: 64,
        memory: 128 * GIB,
        memory_available: 96 * GIB,
        memory_given: 80 * GIB,
        disk: 1400 * GIB,
        disk_free: 1300 * GIB,
        disk_promised: 120 * GIB,
      },
    }),
  ],
  [
    "POST",
    /^\/machines$/,
    async (_n, body) => {
      const name = String(body.name ?? "");
      if (!/^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$/.test(name))
        throw new Fail(400, "a name is lowercase letters, digits and hyphens, like dev-1");
      if (machines.has(name)) throw new Fail(409, `${name} already exists`);
      await wait(3000); // the real thing takes a minute or two
      const m = machine(name, {
        cpus: Number(body.cpus) || 4,
        display: body.no_display ? null : { port: 5901 },
        keyboard: String(body.keyboard ?? "us"),
        opts: String(body.opt ?? "")
          .split(",")
          .filter(Boolean),
        autostart: !body.no_autostart,
      });
      if (body.no_start) setState(m, "stopped");
      machines.set(name, m);
      return shown(m);
    },
  ],
  ["GET", /^\/machines\/([^/]+)$/, (n) => shown(find(n))],
  [
    "DELETE",
    /^\/machines\/([^/]+)$/,
    (n) => {
      ours(n);
      machines.delete(n);
      return { deleted: n };
    },
  ],
  ["POST", /^\/machines\/([^/]+)\/start$/, (n) => (setState(find(n), "running"), shown(find(n)))],
  [
    "POST",
    /^\/machines\/([^/]+)\/stop$/,
    async (n) => {
      await wait(800);
      setState(find(n), "stopped");
      return shown(find(n));
    },
  ],
  ["POST", /^\/machines\/([^/]+)\/reboot$/, (n) => shown(find(n))],
  ["POST", /^\/machines\/([^/]+)\/pause$/, (n) => (setState(find(n), "paused"), shown(find(n)))],
  ["POST", /^\/machines\/([^/]+)\/resume$/, (n) => (setState(find(n), "running"), shown(find(n)))],
  [
    "POST",
    /^\/machines\/([^/]+)\/autostart$/,
    (n, body) => {
      find(n).autostart = body.state === "on";
      return shown(find(n));
    },
  ],
  [
    "POST",
    /^\/machines\/([^/]+)\/display$/,
    (n, body) => {
      stopped(n, "change its screen").display = body.state === "on" ? { port: null } : null;
      return shown(find(n));
    },
  ],
  [
    "GET",
    /^\/opts$/,
    () => ({
      docker: "Docker with compose and buildx, usable without sudo",
      screens:
        "Graphical screens for people and agents: `desk new` makes one, each a desktop of its own",
      nvidia: "NVIDIA driver for the machine's GPU slices (give it one first)",
    }),
  ],
  ["GET", /^\/releases$/, () => ["26.04", "24.04"]],
  // Screens in a machine: listed and made, but there is no picture to show (no fake VNC).
  [
    "GET",
    /^\/machines\/([^/]+)\/screens$/,
    (n) => (ours(n).state === "running" ? (fakeScreens.get(n) ?? []) : []),
  ],
  [
    "POST",
    /^\/machines\/([^/]+)\/screen-new$/,
    (n, body) => {
      const list = fakeScreens.get(n) ?? [];
      const free = [1, 2, 3, 4, 5, 6, 7, 8, 9].find((i) => !list.some((x) => x.n === i));
      if (!free) throw new Fail(400, "there are 9 screens, the most there can be");
      const made = {
        n: free,
        name: String(body.screen ?? `screen-${free}`),
        size: String(body.size ?? "1920x1080"),
        by: String(body.by ?? ""),
        created: Math.floor(Date.now() / 1000),
        running: true,
      };
      fakeScreens.set(n, [...list, made]);
      return made;
    },
  ],
  [
    "POST",
    /^\/machines\/([^/]+)\/screen-size$/,
    (n, body) => {
      const key = String(body.screen);
      const found = (fakeScreens.get(n) ?? []).find((x) => String(x.n) === key || x.name === key);
      if (!found) throw new Fail(400, `no screen ${key}`);
      if (!/^\d{3,4}x\d{3,4}$/.test(String(body.size)))
        throw new Fail(400, "a size is like 1920x1080");
      found.size = String(body.size);
      return found;
    },
  ],
  [
    "POST",
    /^\/machines\/([^/]+)\/screen-rm$/,
    (n, body) => {
      const key = String(body.screen);
      fakeScreens.set(
        n,
        (fakeScreens.get(n) ?? []).filter((x) => String(x.n) !== key && x.name !== key),
      );
      return { removed: key };
    },
  ],
  [
    "POST",
    /^\/machines\/([^/]+)\/opts$/,
    async (n, body) => {
      const m = ours(n);
      if (m.state !== "running") throw new Fail(409, `${n} has no address (stopped)`);
      await wait(2000); // the real thing takes minutes
      m.opts = [...new Set([...(m.opts ?? []), String(body.opt)])].sort();
      return shown(m);
    },
  ],
  [
    "GET",
    /^\/gpus$/,
    () => ({
      free_gib: { "0000:4b:00.0": 12, "0000:4c:00.0": 16 },
      cards: [
        { card: "0000:4b:00.0", free_gib: 12, only_gib: 4 },
        { card: "0000:4c:00.0", free_gib: 16, only_gib: null },
      ],
    }),
  ],
  [
    "POST",
    /^\/machines\/([^/]+)\/gpu-attach$/,
    (n, body) => {
      const m = stopped(n, "give it a GPU");
      const vram = Number(body.vram ?? 4);
      if (![4, 8, 16].includes(vram)) throw new Fail(400, "a card can be cut into: 4G, 8G, 16G");
      m.gpus_wanted = [...(m.gpus_wanted ?? []), ...Array(Number(body.count ?? 1)).fill(vram)];
      return shown(m);
    },
  ],
  [
    "POST",
    /^\/machines\/([^/]+)\/gpu-detach$/,
    (n) => {
      const m = stopped(n, "take its GPU away");
      m.gpus = [];
      m.gpus_wanted = [];
      return shown(find(n));
    },
  ],
  ["GET", /^\/machines\/([^/]+)\/snapshots$/, (n) => ours(n).snapshots],
  [
    "POST",
    /^\/machines\/([^/]+)\/snapshot$/,
    (n, body) => {
      const m = ours(n);
      if (m.snapshots.some((s) => s.id === stamp()))
        throw new Fail(409, `${n} already has a snapshot from this very second`);
      const snap = {
        id: stamp(),
        taken: now(),
        label: String(body.label ?? ""),
        kind: "manual",
        state: m.state,
        clean: true,
      };
      m.snapshots.push(snap);
      return snap;
    },
  ],
  [
    "POST",
    /^\/machines\/([^/]+)\/restore$/,
    (n, body) => {
      const m = stopped(n, "restore");
      if (!m.snapshots.some((s) => s.id === body.snapshot))
        throw new Fail(404, `${n} has no snapshot ${String(body.snapshot)}`);
      const saved = {
        id: stamp(),
        taken: now(),
        label: `before restoring the snapshot ${String(body.snapshot)}`,
        kind: "before-restore",
        state: "stopped",
        clean: true,
      };
      m.snapshots.push(saved);
      return { restored: body.snapshot, saved: saved.id };
    },
  ],
  [
    "POST",
    /^\/machines\/([^/]+)\/snapshot-delete$/,
    (n, body) => {
      const m = ours(n);
      m.snapshots = m.snapshots.filter((s) => s.id !== body.snapshot);
      return { deleted: body.snapshot };
    },
  ],
  ["GET", /^\/machines\/([^/]+)\/backups$/, (n) => ours(n).backups],
  [
    "POST",
    /^\/machines\/([^/]+)\/backup$/,
    async (n) => {
      const m = ours(n);
      await wait(1500);
      const last = m.backups.at(-1);
      const point = last
        ? { backup: last.backup, point: last.point + 1, taken: now(), full: false, size: 40 << 20 }
        : { backup: stamp(), point: 0, taken: now(), full: true, size: 3 * GIB };
      m.backups.push(point);
      m.last = { ...m.last, backup: { at: now(), ok: true } };
      return point;
    },
  ],
  [
    "POST",
    /^\/machines\/([^/]+)\/backup-restore$/,
    (n, body) => {
      const m = stopped(n, "backup-restore");
      if (!m.backups.some((b) => b.backup === body.backup))
        throw new Fail(404, `${n} has no such backup`);
      return { restored: `${String(body.backup)}.${String(body.until ?? 0)}`, saved: stamp() };
    },
  ],
  [
    "POST",
    /^\/machines\/([^/]+)\/schedule$/,
    (n, body) => {
      const m = ours(n);
      const { backup, ...rest } = body;
      m.schedule = {
        ...m.schedule,
        ...rest,
        ...(backup == null ? {} : { backup: backup === "on" }),
      };
      return shown(m);
    },
  ],
];

async function serve(req: http.IncomingMessage): Promise<[number, unknown]> {
  // A cookie here would mean the proxy leaks the browser's session to the API.
  if (req.headers.cookie) return [400, { error: "the gateway passed a cookie on" }];
  if (req.headers.authorization !== `Bearer ${FAKE_VM_TOKEN}`)
    return [401, { error: "send the header 'Authorization: Bearer TOKEN'" }];
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Body) : {};
  const path = (req.url ?? "/").replace(/\/$/, "") || "/";
  if (path === "/") return [200, ROUTES.map(([method, re]) => ({ method, path: re.source }))];
  for (const [method, re, answer] of ROUTES) {
    const match = method === req.method ? re.exec(path) : null;
    if (!match) continue;
    try {
      return [200, await answer(match[1] ?? "", body)];
    } catch (e) {
      if (e instanceof Fail) return [e.status, { error: e.message }];
      throw e;
    }
  }
  return [404, { error: `nothing answers ${req.method} ${path}` }];
}

const server = http.createServer((req, res) => {
  void serve(req)
    .catch((e): [number, unknown] => [500, { error: String(e) }])
    .then(([status, answer]) => {
      const text = JSON.stringify(answer);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
        connection: "close",
      });
      res.end(text);
    });
});

/** Serve one "forwarded connection" to the fake API. */
export function connectFakeVmApi(stream: Duplex): void {
  server.emit("connection", stream);
}
