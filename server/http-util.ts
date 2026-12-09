import type http from "node:http";

import type { GatewayConfig } from "./config";

// Small HTTP helpers shared by the gateway's routes (auth, the VM API proxy).

/** Origin check for /auth, WebSocket upgrades and every state-changing request (anti-CSRF). */
export function originAllowed(origin: string | undefined, cfg: GatewayConfig): boolean {
  if (cfg.allowedOrigins.length === 0) return !cfg.isProduction; // dev: allow; prod: must configure
  return origin != null && cfg.allowedOrigins.includes(origin);
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

export function readBody(req: http.IncomingMessage, limit = 16 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
