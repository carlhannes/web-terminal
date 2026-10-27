import http from "node:http";
import { readFileSync } from "node:fs";

import { WebSocketServer } from "ws";
import type { ConnectConfig } from "ssh2";

import { getGatewayConfig, type GatewayConfig } from "./config";
import { parseCookies, cookieString, clearCookieString } from "./cookies";
import { Registry, RateLimiter } from "./registry";
import { LayoutStore } from "./layout-store";
import { UserConnection, classifyConnectError, type HostConnection } from "./ssh-connection";
import { GatewayConnection } from "./gateway-connection";
import { CLOSE_SESSION_ENDED } from "./protocol";
import { log } from "./log";

// ----------------------------- helpers -----------------------------

function originAllowed(origin: string | undefined, cfg: GatewayConfig): boolean {
  if (cfg.allowedOrigins.length === 0) return !cfg.isProduction; // dev: allow; prod: must configure
  return origin != null && cfg.allowedOrigins.includes(origin);
}

// DEV/MOCK ONLY: when the fake host is active, allow the dev frontend (served on another
// port, e.g. :3000) to hit /auth cross-origin with credentials — the Vite dev proxy does
// not forward /auth. Gated by cfg.mockSsh (false in production), so the real auth path is
// untouched. Reflects the allowed Origin (required with credentials; `*` is rejected).
function applyMockCors(req: http.IncomingMessage, res: http.ServerResponse, cfg: GatewayConfig) {
  if (!cfg.mockSsh) return;
  const origin = req.headers.origin;
  if (origin && originAllowed(origin, cfg)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

function readBody(req: http.IncomingMessage, limit = 16 * 1024): Promise<string> {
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
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Build an ssh2 hostVerifier from a known_hosts file (pinning). Fail closed in prod.
function buildHostVerifier(cfg: GatewayConfig): ConnectConfig["hostVerifier"] {
  if (!cfg.knownHostsPath) {
    if (cfg.isProduction)
      throw new Error("SSH_KNOWN_HOSTS is required in production (host-key pinning)");
    log.warn("SSH_KNOWN_HOSTS not set — accepting ANY host key. DEV ONLY.");
    return () => true;
  }
  const keys = loadKnownHostKeys(cfg.knownHostsPath, cfg.sshHost, cfg.sshPort);
  if (keys.length === 0) {
    log.warn("No matching known_hosts entry for host; all connections will be rejected", {
      host: cfg.sshHost,
      port: cfg.sshPort,
    });
  }
  return (key: Buffer) => keys.some((k) => k.equals(key));
}

function loadKnownHostKeys(path: string, host: string, port: number): Buffer[] {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (err) {
    log.warn("could not read known_hosts", { path, err: String(err) });
    return [];
  }
  const targets = new Set([host, `[${host}]:${port}`]);
  const out: Buffer[] = [];
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    // [marker] hosts keytype base64 [comment]
    const offset = parts[0]?.startsWith("@") ? 1 : 0;
    const hosts = parts[offset];
    const base64 = parts[offset + 2];
    if (!hosts || !base64) continue;
    if (hosts.startsWith("|")) continue; // hashed host entry — cannot match without salt; skip
    const matches = hosts.split(",").some((h) => targets.has(h));
    if (!matches) continue;
    try {
      out.push(Buffer.from(base64, "base64"));
    } catch {
      /* ignore malformed */
    }
  }
  return out;
}

// ----------------------------- bootstrap -----------------------------

function main() {
  const cfg = getGatewayConfig();
  const hostVerifier = buildHostVerifier(cfg); // throws in prod if no known_hosts
  const registry = new Registry(cfg);
  const rateLimiter = new RateLimiter(cfg.authRateMax, cfg.authRateWindowMs);
  const layoutStore = new LayoutStore(cfg.layoutDir);
  const wss = new WebSocketServer({ noServer: true });

  const server = http.createServer((req, res) => {
    // Contain synchronous throws (e.g. `new URL` on a malformed request target): uncaught here,
    // they would kill the whole gateway — every user's session — not just this request.
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      // Dev/mock CORS preflight for cross-origin /auth (no-op unless cfg.mockSsh).
      if (cfg.mockSsh && req.method === "OPTIONS" && url.pathname.startsWith("/auth")) {
        applyMockCors(req, res, cfg);
        res.writeHead(204);
        return void res.end();
      }
      if (req.method === "POST" && url.pathname === "/auth") return void handleAuth(req, res);
      if (req.method === "POST" && url.pathname === "/auth/logout")
        return void handleLogout(req, res);
      if (req.method === "GET" && url.pathname === "/healthz")
        return sendJson(res, 200, { ok: true });
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      log.warn("bad request", { err: String(err) });
      if (!res.headersSent) sendJson(res, 400, { error: "bad request" });
    }
  });

  async function handleAuth(req: http.IncomingMessage, res: http.ServerResponse) {
    applyMockCors(req, res, cfg); // dev/mock only; no-op otherwise
    if (!originAllowed(req.headers.origin, cfg))
      return sendJson(res, 403, { error: "forbidden origin" });
    let username = "";
    let password = "";
    try {
      const body = JSON.parse(await readBody(req)) as { username?: unknown; password?: unknown };
      username = typeof body.username === "string" ? body.username : "";
      password = typeof body.password === "string" ? body.password : "";
    } catch {
      return sendJson(res, 400, { error: "bad request" });
    }
    if (!username || !password) return sendJson(res, 400, { error: "missing credentials" });
    // Real usernames are short (Linux: ≤32 chars); cap it so junk can't bloat rate-limit keys.
    if (username.length > 256) return sendJson(res, 400, { error: "bad request" });

    const ip = req.socket.remoteAddress ?? "?";
    if (!rateLimiter.allow(`${ip}|${username}`))
      return sendJson(res, 429, { error: "too many attempts" });

    try {
      // Dev: fake the host (no ssh2/tmux). Dynamically imported so it never loads in prod.
      const conn: HostConnection = cfg.mockSsh
        ? await (await import("./fake-host-connection")).FakeHostConnection.connect(username)
        : await UserConnection.connect(username, password, cfg, hostVerifier);
      const sid = registry.add(conn);
      res.setHeader("Set-Cookie", cookieString(sid, cfg));
      log.info("auth ok", { user: username });
      sendJson(res, 200, { ok: true, user: username });
    } catch (err) {
      // Report the real cause (never the password): a reboot that breaks container->host
      // networking otherwise looks identical to a wrong password. `reason` is host-level
      // (reachable? key trusted?), not a per-username oracle, so surfacing it is safe.
      const { reason, detail } = classifyConnectError(err);
      log.warn("auth failed", { user: username, ip, reason, detail });
      if (reason === "host-unreachable")
        return sendJson(res, 502, { error: "host unreachable", reason });
      sendJson(res, 401, { error: "authentication failed", reason });
    }
  }

  function handleLogout(req: http.IncomingMessage, res: http.ServerResponse) {
    const sid = parseCookies(req.headers.cookie).gw_sid;
    if (sid) registry.remove(sid);
    res.setHeader("Set-Cookie", clearCookieString(cfg));
    sendJson(res, 200, { ok: true });
  }

  server.on("upgrade", (req, socket, head) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/ws") return void socket.destroy();
      if (!originAllowed(req.headers.origin, cfg)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        return void socket.destroy();
      }
      const sid = parseCookies(req.headers.cookie).gw_sid;
      const conn = sid ? registry.get(sid) : undefined;
      if (!conn || !sid) {
        // Browsers hide a rejected handshake's HTTP status (a 401 looks like a network drop), so
        // complete the upgrade and close with a code the client acts on. The error listener is
        // REQUIRED: `ws` emits 'error' on a bad frame, and unhandled that kills the gateway.
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.on("error", () => {});
          ws.close(CLOSE_SESSION_ENDED, "unauthenticated");
        });
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        new GatewayConnection(ws, conn, cfg, layoutStore, () => registry.touch(sid));
      });
    } catch {
      socket.destroy();
    }
  });

  if (cfg.mockSsh)
    log.warn("MOCK_SSH active — faking the ssh2/host connection (dev UI testing only)", {});

  server.listen(cfg.gatewayPort, cfg.gatewayBind, () => {
    log.info("terminal gateway listening", {
      bind: cfg.gatewayBind,
      port: cfg.gatewayPort,
      sshHost: cfg.sshHost,
      sshPort: cfg.sshPort,
      production: cfg.isProduction,
    });
  });
}

main();
