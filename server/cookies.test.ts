import { test } from "node:test";
import assert from "node:assert/strict";

import { parseCookies, cookieString, clearCookieString } from "./cookies";

test("parseCookies reads name=value pairs", () => {
  assert.deepEqual(parseCookies("a=1; gw_sid=abc123; b = 2"), {
    a: "1",
    gw_sid: "abc123",
    b: "2",
  });
  assert.deepEqual(parseCookies("tok=x=y=="), { tok: "x=y==" }); // value keeps later '='
  assert.deepEqual(parseCookies("novalue; x=y"), { x: "y" });
  assert.deepEqual(parseCookies(undefined), {});
  assert.deepEqual(parseCookies(""), {});
});

test("parseCookies never throws on malformed percent-escapes (other apps' cookies)", () => {
  // Regression: decodeURIComponent("%") threw a URIError that crashed the gateway on
  // POST /auth/logout and broke the WS upgrade for anyone with such a cookie on the host.
  assert.deepEqual(parseCookies("gw_sid=%; pref=50%; x=%E0%A4%A"), {
    gw_sid: "%",
    pref: "50%",
    x: "%E0%A4%A",
  });
});

test("cookieString derives Max-Age from the session TTL and honours Secure", () => {
  const secure = cookieString("abc", { sessionTtlMs: 3_600_000, cookieSecure: true });
  assert.equal(secure, "gw_sid=abc; HttpOnly; Path=/; SameSite=Strict; Max-Age=3600; Secure");
  const plain = cookieString("abc", { sessionTtlMs: 12 * 60 * 60_000, cookieSecure: false });
  assert.equal(plain, "gw_sid=abc; HttpOnly; Path=/; SameSite=Strict; Max-Age=43200");
});

test("clearCookieString expires the cookie with the same attributes", () => {
  assert.equal(
    clearCookieString({ cookieSecure: true }),
    "gw_sid=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0; Secure",
  );
});
