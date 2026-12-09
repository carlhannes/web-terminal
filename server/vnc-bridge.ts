import { WebSocket } from "ws";
import type { Duplex } from "node:stream";

import type { GatewayConfig } from "./config";
import type { HostConnection } from "./ssh-connection";
import { CLOSE_NO_SCREEN, CLOSE_SESSION_ENDED } from "./protocol";
import { heartbeat } from "./heartbeat";
import { getMachine } from "./vm-proxy";
import { log } from "./log";

// OPTIONAL: a machine's screen. `ws /vnc/<machine>` carries the raw VNC (RFB) byte stream
// between the browser's VNC client and the machine's VNC server on the host's loopback. The
// browser names only the machine: the port comes from the VM API, the address is always the
// host's loopback, and the bytes travel through the user's own SSH connection.

const MAX_WAITING_BYTES = 4 << 20;

export async function bridgeVnc(
  ws: WebSocket,
  conn: HostConnection,
  cfg: GatewayConfig,
  name: string,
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
    const machine = await getMachine(conn, cfg, name);
    const port = machine?.display?.port;
    if (!machine) return ws.close(CLOSE_NO_SCREEN, "no such machine");
    if (machine.display == null) return ws.close(CLOSE_NO_SCREEN, "the machine has no screen");
    if (typeof port !== "number" || !Number.isInteger(port) || port < 5900 || port > 65535)
      return ws.close(CLOSE_NO_SCREEN, "the machine is not running");
    target = await conn.forward(port);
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
