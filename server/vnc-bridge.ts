import { WebSocket } from "ws";
import type { Duplex } from "node:stream";

import type { GatewayConfig } from "./config";
import type { HostConnection } from "./ssh-connection";
import { CLOSE_NO_SCREEN, CLOSE_SESSION_ENDED } from "./protocol";
import { heartbeat } from "./heartbeat";
import { getMachine, MACHINE_RE } from "./vm-proxy";
import { log } from "./log";

// OPTIONAL: a machine's screens. `ws /vnc/<machine>` carries the raw VNC (RFB) byte stream
// between the browser's VNC client and the machine's console: QEMU's VNC server on the host's
// loopback, its port from the VM API. `ws /vnc/<machine>/<n>` carries screen n inside the
// machine: the host's `vm vnc <machine> <n>` connects its stdin and stdout to that screen's VNC
// server. The browser names only the machine and a number, and the bytes travel through the
// user's own SSH connection.

const MAX_WAITING_BYTES = 4 << 20;

/**
 * What a `/vnc/…` path asks for: a machine's console (`/vnc/<machine>`) or its screen 1 to 9
 * (`/vnc/<machine>/<n>`). Null for anything else. The parts become a host command, so this is
 * the gate.
 */
export function vncTarget(path: string): { machine: string; screen?: number } | null {
  const m = /^\/vnc\/([^/]+)(?:\/([1-9]))?$/.exec(path);
  if (!m || !MACHINE_RE.test(m[1])) return null;
  return m[2] ? { machine: m[1], screen: Number(m[2]) } : { machine: m[1] };
}

export async function bridgeVnc(
  ws: WebSocket,
  conn: HostConnection,
  cfg: GatewayConfig,
  name: string,
  /** A screen in the machine, 1 to 9; none: its console. Validated by the caller. */
  screenNumber: number | undefined,
  touch: () => void,
): Promise<void> {
  let target: Duplex | undefined;
  const stopHeartbeat = heartbeat(ws, touch);
  const offConnClose = conn.onClose(() => ws.close(CLOSE_SESSION_ENDED, "session ended"));
  ws.on("error", () => {}); // REQUIRED: an unhandled 'error' (bad frame) would kill the gateway
  ws.on("close", () => {
    stopHeartbeat();
    offConnClose();
    target?.destroy();
  });
  try {
    const got =
      screenNumber !== undefined
        ? await conn.stream(`vm vnc ${name} ${screenNumber}`)
        : await consoleOf(conn, cfg, name);
    if (typeof got === "string") return ws.close(CLOSE_NO_SCREEN, got);
    target = got;
  } catch (err) {
    log.warn("screen failed", { user: conn.username, machine: name, err: String(err) });
    return ws.close(CLOSE_NO_SCREEN, "cannot reach the screen");
  }
  if (ws.readyState !== WebSocket.OPEN) return void target.destroy();
  const screen = target;
  ws.on("message", (data) => {
    touch();
    screen.write(data as Buffer);
  });
  // A browser that reads slower than the screen changes must slow the screen down, not fill the
  // gateway's memory: stop reading while too much is waiting to be sent.
  screen.on("data", (d: Buffer) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(d, () => {
      if (ws.bufferedAmount < MAX_WAITING_BYTES) screen.resume();
    });
    if (ws.bufferedAmount >= MAX_WAITING_BYTES) screen.pause();
  });
  screen.on("error", () => ws.close(CLOSE_NO_SCREEN, "the screen went away"));
  screen.on("close", () => ws.close(CLOSE_NO_SCREEN, "the screen went away"));
}

/** The machine's console on the host's loopback, or why there is none. */
async function consoleOf(
  conn: HostConnection,
  cfg: GatewayConfig,
  name: string,
): Promise<Duplex | string> {
  const machine = await getMachine(conn, cfg, name);
  const port = machine?.display?.port;
  if (!machine) return "no such machine";
  if (machine.display == null) return "the machine has no screen";
  if (typeof port !== "number" || !Number.isInteger(port) || port < 5900 || port > 65535)
    return "the machine is not running";
  return conn.forward(port);
}
