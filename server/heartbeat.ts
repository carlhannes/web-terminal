import type { WebSocket } from "ws";

// Heartbeat period. Browsers answer WebSocket pings automatically, so a pong means a live tab.
const HEARTBEAT_MS = 30_000;

/**
 * Ping the socket; `onPong` runs on each answer (it keeps the login's idle timer alive: idle
 * means "no open tab", not "no typing"). A missed pong terminates a dead connection (sleep,
 * NAT drop) so what it holds is released. Returns the function that stops the heartbeat.
 */
export function heartbeat(ws: WebSocket, onPong: () => void): () => void {
  let alive = true;
  const timer = setInterval(() => {
    if (!alive) return void ws.terminate();
    alive = false;
    ws.ping();
  }, HEARTBEAT_MS);
  ws.on("pong", () => {
    alive = true;
    onPong();
  });
  return () => clearInterval(timer);
}
