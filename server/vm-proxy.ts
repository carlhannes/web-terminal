import http from "node:http";
import type net from "node:net";

import type { GatewayConfig } from "./config";
import type { HostConnection } from "./ssh-connection";
import { originAllowed, readBody, sendJson } from "./http-util";
import { sq } from "./tmux";
import { log } from "./log";

// OPTIONAL: virtual machines. When the host runs a VM API (a REST API on its loopback, guarded
// by a bearer token in a file that only VM administrators can read), the gateway passes
// `/vm/*` on to it. Everything travels through the signed-in user's own SSH connection: the
// token is read with their rights, and the API is reached by a port forward. So the host
// decides who may manage machines (whoever can read the token file), nothing new listens on
// the network, and a host without the API simply answers 404 here: the web app then hides
// its machine pages.

/** Machine names as they may appear in a URL or a tmux command (stricter hosts narrow it). */
export const MACHINE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export interface VmAnswer {
  status: number;
  body: Buffer;
}

// The token, per login. Kept in memory only, never sent to the browser. A failed read is
// remembered too (the login has no VM rights); a rejected token is read again.
const tokens = new WeakMap<HostConnection, Promise<string | null>>();

function tokenFor(conn: HostConnection, cfg: GatewayConfig): Promise<string | null> {
  let token = tokens.get(conn);
  if (!token) {
    token = conn.exec(`cat -- ${sq(cfg.vmApiTokenFile)} 2>/dev/null`).then(
      (r) => (r.code === 0 && r.stdout.trim()) || null,
      () => {
        tokens.delete(conn); // the connection hiccuped: ask again next time
        return null;
      },
    );
    tokens.set(conn, token);
  }
  return token;
}

const READ_TIMEOUT_MS = 30_000;

/**
 * One request to the host's VM API as this user. Resolves to null when the host has no VM API
 * for this login.
 */
export async function vmRequest(
  conn: HostConnection,
  cfg: GatewayConfig,
  method: string,
  path: string,
  body?: Buffer,
  /** Aborted when whoever asked has gone: the forward is then closed without waiting. */
  gone?: AbortSignal,
): Promise<VmAnswer | null> {
  const token = await tokenFor(conn, cfg);
  if (!token) return null;
  const socket = await conn.forward(cfg.vmApiPort);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<VmAnswer>((resolve, reject) => {
      // Headers are built from scratch: the browser's cookie must never reach the API.
      const headers: http.OutgoingHttpHeaders = {
        host: `127.0.0.1:${cfg.vmApiPort}`,
        authorization: `Bearer ${token}`,
        connection: "close",
      };
      if (body?.length) {
        headers["content-type"] = "application/json";
        headers["content-length"] = body.length;
      }
      const req = http.request(
        { createConnection: () => socket as net.Socket, method, path, headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", reject);
          res.on("end", () => {
            if (res.statusCode === 401) tokens.delete(conn);
            resolve({ status: res.statusCode ?? 502, body: Buffer.concat(chunks) });
          });
        },
      );
      req.on("error", reject);
      // A read is answered at once by a healthy API. Changes get no limit: creating a machine or
      // backing one up takes minutes.
      if (method === "GET")
        timer = setTimeout(
          () => req.destroy(new Error("the VM API did not answer")),
          READ_TIMEOUT_MS,
        );
      gone?.addEventListener("abort", () => req.destroy(new Error("the caller left")), {
        once: true,
      });
      req.end(body);
    });
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

/** A machine as the VM API describes it (the fields the gateway itself relies on). */
export interface MachineInfo {
  name: string;
  state: string;
  display?: { port: number | null } | null;
}

/** Look one machine up. Null: no VM API for this login, or no such machine. */
export async function getMachine(
  conn: HostConnection,
  cfg: GatewayConfig,
  name: string,
): Promise<MachineInfo | null> {
  if (!MACHINE_RE.test(name)) return null;
  const answer = await vmRequest(conn, cfg, "GET", `/machines/${name}`);
  if (!answer || answer.status !== 200) return null;
  return JSON.parse(answer.body.toString("utf8")) as MachineInfo;
}

const PATH_RE = /^(\/[A-Za-z0-9][A-Za-z0-9._-]*)*\/?$/;

/** `GET|POST|DELETE /vm/<path>` -> the VM API's `<path>`, answer passed back as it came. */
export async function handleVm(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  conn: HostConnection | undefined,
  cfg: GatewayConfig,
): Promise<void> {
  try {
    const method = req.method ?? "";
    if (!["GET", "POST", "DELETE"].includes(method))
      return sendJson(res, 405, { error: "method not allowed" });
    // The session cookie is sent to every port of this host name, so the Origin check is what
    // stops another site (or another service on this host) from acting as the user.
    if (method !== "GET" && !originAllowed(req.headers.origin, cfg))
      return sendJson(res, 403, { error: "forbidden origin" });
    if (!conn) return sendJson(res, 401, { error: "not signed in" });
    const path = pathname.slice("/vm".length) || "/";
    if (!PATH_RE.test(path)) return sendJson(res, 400, { error: "bad path" });
    const body = await readBody(req, 1 << 20);
    if (body.length && !/^application\/json\b/i.test(req.headers["content-type"] ?? ""))
      return sendJson(res, 415, { error: "send JSON" });
    // A browser that has left (a closed tab, a poll nobody waits for) frees its forward at once.
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const answer = await vmRequest(conn, cfg, method, path, body, gone.signal);
    if (!answer) return sendJson(res, 404, { error: "this host has no virtual machines" });
    // 401 here would read as "your login ended"; it means the gateway's token was refused.
    const status = answer.status === 401 ? 502 : answer.status;
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": answer.body.length,
    });
    res.end(answer.body);
  } catch (err) {
    log.warn("vm request failed", { user: conn?.username, err: String(err) });
    if (!res.headersSent)
      sendJson(res, 502, { error: "cannot reach the VM API on the host through SSH" });
  }
}
