import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Duplex } from "node:stream";

import { handleVm } from "./vm-proxy";
import { FakeHostConnection } from "./fake-host-connection";
import type { GatewayConfig } from "./config";
import type { HostConnection } from "./ssh-connection";

// The proxy end to end: a real HTTP request in, through the fake host's "port forward", to the
// fake VM API (which refuses a request that carries a cookie or lacks the bearer token).

const cfg = {
  vmApiPort: 8686,
  vmApiTokenFile: "/home/vms/api-token",
  allowedOrigins: ["https://term.example"],
  isProduction: true,
} as GatewayConfig;

async function gateway(ctx: { after: (fn: () => void) => void }, host?: HostConnection) {
  const conn = host ?? (await FakeHostConnection.connect("alice"));
  const server = http.createServer(
    (req, res) => void handleVm(req, res, new URL(req.url ?? "/", "http://x").pathname, conn, cfg),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  ctx.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (path: string, init: RequestInit = {}) =>
    fetch(base + path, { ...init, headers: { cookie: "gw_sid=secret", ...init.headers } });
}

test("a request reaches the VM API with the host's token and without the browser's cookie", async (ctx) => {
  const call = await gateway(ctx);
  const res = await call("/vm/machines");
  assert.equal(res.status, 200);
  const { machines } = (await res.json()) as { machines: { name: string }[] };
  assert.ok(machines.some((m) => m.name === "dev"));
});

test("the API's own refusals pass through with their status and reason", async (ctx) => {
  const call = await gateway(ctx);
  const res = await call("/vm/machines", {
    method: "POST",
    headers: { origin: "https://term.example", "content-type": "application/json" },
    body: JSON.stringify({ name: "dev" }),
  });
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as { error: string }).error, /dev already exists/);
});

test("a state-changing request from another origin is refused before it reaches the API", async (ctx) => {
  const call = await gateway(ctx);
  const res = await call("/vm/machines/dev/stop", {
    method: "POST",
    headers: { origin: "https://evil.example" },
  });
  assert.equal(res.status, 403);
  const dev = (await (await call("/vm/machines/dev")).json()) as { state: string };
  assert.equal(dev.state, "running");
});

test("a login that cannot read the token file has no VM API: 404", async (ctx) => {
  const call = await gateway(ctx, await FakeHostConnection.connect("novm"));
  assert.equal((await call("/vm/machines")).status, 404);
});

test("a request the browser gives up on frees its forward without waiting for the API", async (ctx) => {
  const conn = await FakeHostConnection.connect("alice");
  // An API that accepts the connection, takes the request and never answers.
  let taken = () => {};
  const sent = new Promise<void>((resolve) => (taken = resolve));
  const forward = new Duplex({
    read() {},
    write(_chunk, _encoding, done) {
      taken();
      done();
    },
  });
  const closed = new Promise<void>((resolve) => forward.once("close", resolve));
  conn.forward = () => Promise.resolve(forward);
  const call = await gateway(ctx, conn);
  const browser = new AbortController();
  const asked = call("/vm/machines", { signal: browser.signal }).catch(() => "given up");
  await sent;
  browser.abort();
  assert.equal(await asked, "given up");
  await closed;
});
