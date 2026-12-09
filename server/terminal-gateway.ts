import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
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
import { originAllowed, readBody, sendJson } from "./http-util";
import { handleVm } from "./vm-proxy";
import { bridgeVnc, vncTarget } from "./vnc-bridge";
import {
  KeyLoginError,
  PASSKEY_LOGIN_MS,
  authorizeKeyCommand,
  createKeyLogins,
  createPasskeyBook,
  passkeyAuth,
} from "./key-login";
import { loginRequest, normalizePublicKeyLine, passkeyKeyBlob, signRequest } from "./ssh-key";
import { log } from "./log";

// ----------------------------- helpers -----------------------------

// DEV/MOCK ONLY: when the fake host is active, allow the dev frontend (served on another
// port, e.g. :3000) to hit /auth and /vm cross-origin with credentials — the Vite dev proxy
// does not forward them. Gated by cfg.mockSsh (false in production), so the real auth path is
// untouched. Reflects the allowed Origin (required with credentials; `*` is rejected).
function applyMockCors(req: http.IncomingMessage, res: http.ServerResponse, cfg: GatewayConfig) {
  if (!cfg.mockSsh) return;
  const origin = req.headers.origin;
  if (origin && originAllowed(origin, cfg)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
  }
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
      const isVm = url.pathname === "/vm" || url.pathname.startsWith("/vm/");
      // Dev/mock CORS preflight for cross-origin /auth and /vm (no-op unless cfg.mockSsh).
      if (cfg.mockSsh && req.method === "OPTIONS" && (isVm || url.pathname.startsWith("/auth"))) {
        applyMockCors(req, res, cfg);
        res.writeHead(204);
        return void res.end();
      }
      if (isVm) {
        applyMockCors(req, res, cfg); // dev/mock only; no-op otherwise
        const sid = parseCookies(req.headers.cookie).gw_sid;
        return void handleVm(req, res, url.pathname, sid ? registry.get(sid) : undefined, cfg);
      }
      if (req.method === "POST" && url.pathname === "/auth") return void handleAuth(req, res);
      if (req.method === "GET" && url.pathname === "/auth/me") return void handleMe(req, res);
      if (req.method === "POST" && url.pathname === "/auth/key/start")
        return void handleKeyStart(req, res);
      if (req.method === "POST" && url.pathname === "/auth/key/finish")
        return void handleKeyFinish(req, res);
      if (req.method === "POST" && url.pathname === "/auth/keys")
        return void handleAuthorizeKey(req, res);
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
      const body = JSON.parse((await readBody(req)).toString("utf8")) as {
        username?: unknown;
        password?: unknown;
      };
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
        : await UserConnection.connect(username, { password }, cfg, hostVerifier);
      signedIn(res, conn, "password");
    } catch (err) {
      authFailed(res, err, username, ip);
    }
  }

  function signedIn(res: http.ServerResponse, conn: HostConnection, how: "password" | "passkey") {
    const sid = registry.add(conn);
    res.setHeader("Set-Cookie", cookieString(sid, cfg));
    log.info("auth ok", { user: conn.username, how });
    sendJson(res, 200, { ok: true, user: conn.username });
  }

  function authFailed(res: http.ServerResponse, err: unknown, username: string, ip: string) {
    if (err instanceof KeyLoginError) return sendJson(res, err.status, { error: err.message });
    // Report the real cause (never the password): a reboot that breaks container->host
    // networking otherwise looks identical to a wrong password. `reason` is host-level
    // (reachable? key trusted?), not a per-username oracle, so surfacing it is safe.
    const { reason, detail } = classifyConnectError(err);
    log.warn("auth failed", { user: username, ip, reason, detail });
    if (reason === "host-unreachable")
      return sendJson(res, 502, { error: "host unreachable", reason });
    sendJson(res, 401, { error: "authentication failed", reason });
  }

  // ---- passkey login (key-login.ts): sshd checks the passkey, the gateway carries bytes ----

  const passkeyBook = createPasskeyBook(path.join(cfg.layoutDir, "passkeys"));
  const keyLogins = createKeyLogins(async (username, keyBlob, sign) => {
    if (!cfg.mockSsh)
      return UserConnection.connect(
        username,
        { steps: passkeyAuth(username, keyBlob, sign), timeoutMs: PASSKEY_LOGIN_MS },
        cfg,
        hostVerifier,
      );
    // Dev: no sshd to ask, so ask for the same signature here, and take any answer.
    await sign(Buffer.from(signRequest(crypto.randomBytes(32), loginRequest(username, keyBlob))));
    return (await import("./fake-host-connection")).FakeHostConnection.connect(username);
  });

  async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    try {
      const body: unknown = JSON.parse((await readBody(req)).toString("utf8"));
      return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const bytes = (v: unknown) => Buffer.from(str(v), "base64");

  /** The request's JSON body, once its origin is allowed; undefined when it was answered. */
  async function fromAllowedOrigin(req: http.IncomingMessage, res: http.ServerResponse) {
    applyMockCors(req, res, cfg); // dev/mock only; no-op otherwise
    if (originAllowed(req.headers.origin, cfg)) return readJson(req);
    sendJson(res, 403, { error: "forbidden origin" });
    return undefined;
  }

  // Who is signed in, for pages that need the name (a passkey is made for a user).
  function handleMe(req: http.IncomingMessage, res: http.ServerResponse) {
    applyMockCors(req, res, cfg);
    const sid = parseCookies(req.headers.cookie).gw_sid;
    const conn = sid ? registry.get(sid) : undefined;
    if (!conn) return sendJson(res, 401, { error: "not signed in" });
    sendJson(res, 200, { user: conn.username });
  }

  // Start a login with a passkey this gateway knows (the book says whose it is and with
  // which key). An unknown id costs nothing: no connection to the host is made for it.
  async function handleKeyStart(req: http.IncomingMessage, res: http.ServerResponse) {
    const body = await fromAllowedOrigin(req, res);
    if (!body) return;
    const passkey = str(body.passkey);
    const entry = passkey && (await passkeyBook.lookup(passkey));
    if (!entry) return sendJson(res, 404, { error: "this passkey is not set up here" });
    // Each start is a connection to sshd, and sshd shuts out an address that opens many
    // without logging in: the gateway's, so everybody. Counted for each passkey.
    if (!rateLimiter.allow(`passkey|${passkey}`))
      return sendJson(res, 429, { error: "too many attempts" });
    try {
      const { id, data } = await keyLogins.start(passkey, entry.username, entry.publicKey);
      sendJson(res, 200, { id, data: data.toString("base64"), ...entry });
    } catch (err) {
      authFailed(res, err, entry.username, req.socket.remoteAddress ?? "?");
    }
  }

  async function handleKeyFinish(req: http.IncomingMessage, res: http.ServerResponse) {
    const body = await fromAllowedOrigin(req, res);
    if (!body) return;
    // sshd checks that the answer is for this site's name, which a page on a host below it
    // may use too. The page that asked the passkey is in the signed answer: only ours.
    const clientDataJSON = bytes(body.clientDataJSON);
    let asker: unknown;
    try {
      asker = (JSON.parse(clientDataJSON.toString("utf8")) as { origin?: unknown }).origin;
    } catch {
      // not JSON: no origin, refused below or by finish
    }
    if (!originAllowed(typeof asker === "string" ? asker : undefined, cfg))
      return sendJson(res, 403, { error: "the passkey was asked by another site" });
    try {
      const conn = await keyLogins.finish(str(body.id), {
        authenticatorData: bytes(body.authenticatorData),
        clientDataJSON,
        signature: bytes(body.signature),
      });
      signedIn(res, conn, "passkey");
    } catch (err) {
      authFailed(res, err, "?", req.socket.remoteAddress ?? "?");
    }
  }

  // Add a public key to the signed-in user's authorized_keys: the key of a passkey made in
  // the browser (with its id, so other browsers can find it), or any key the user pastes
  // (their computer's, to log in with ssh).
  async function handleAuthorizeKey(req: http.IncomingMessage, res: http.ServerResponse) {
    const body = await fromAllowedOrigin(req, res);
    if (!body) return;
    const sid = parseCookies(req.headers.cookie).gw_sid;
    const conn = sid ? registry.get(sid) : undefined;
    if (!conn) return sendJson(res, 401, { error: "not signed in" });
    const publicKey = normalizePublicKeyLine(str(body.publicKey));
    const command = publicKey && authorizeKeyCommand(publicKey);
    if (!publicKey || !command) return sendJson(res, 400, { error: "not a public key" });
    const passkeyId = str(body.passkeyId);
    if (passkeyId && !passkeyKeyBlob(publicKey))
      return sendJson(res, 400, { error: "not a passkey's public key" });
    try {
      // The book first: a passkey that is another user's is not added to this one's keys.
      if (passkeyId && !(await passkeyBook.remember(passkeyId, conn.username, publicKey)))
        return sendJson(res, 409, { error: "that passkey is set up for another user" });
      const done = cfg.mockSsh ? { code: 0, stderr: "" } : await conn.exec(command);
      if (done.code !== 0)
        return sendJson(res, 500, { error: done.stderr.trim() || "could not save the key" });
      log.info("key authorized", { user: conn.username, passkey: Boolean(passkeyId) });
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 500, { error: String(err) });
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
      // `/ws`: the terminals. `/vnc/<machine>`: that machine's console, `/vnc/<machine>/<n>` its
      // screen n (optional, vnc-bridge.ts).
      const vnc = vncTarget(url.pathname);
      if (url.pathname !== "/ws" && !vnc) return void socket.destroy();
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
        const touch = () => registry.touch(sid);
        if (vnc) void bridgeVnc(ws, conn, cfg, vnc.machine, vnc.screen, touch);
        else new GatewayConnection(ws, conn, cfg, layoutStore, touch);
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
