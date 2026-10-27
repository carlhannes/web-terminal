import type { GatewayConfig } from "./config";

// PURE auth-cookie helpers (unit-tested). The gateway reads exactly one cookie, `gw_sid`: an
// opaque hex session id (see Registry.add) mapping to a live ssh2 connection.

/**
 * Parse a Cookie header into name -> value. Never throws. Values are deliberately NOT
 * percent-decoded: the only cookie we read (gw_sid) is hex, and the header also carries every
 * OTHER cookie on this host (cookies are shared across ports) — decoding one with a malformed
 * escape like "%" threw a URIError that crashed the gateway on /auth/logout and broke the WS
 * upgrade.
 */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

type CookieConfig = Pick<GatewayConfig, "cookieSecure" | "sessionTtlMs">;

export function cookieString(sid: string, cfg: CookieConfig): string {
  // Max-Age mirrors the server-side absolute TTL (SESSION_TTL_MS) — one source of truth.
  const maxAge = Math.floor(cfg.sessionTtlMs / 1000);
  const parts = [`gw_sid=${sid}`, "HttpOnly", "Path=/", "SameSite=Strict", `Max-Age=${maxAge}`];
  if (cfg.cookieSecure) parts.push("Secure");
  return parts.join("; ");
}

export function clearCookieString(cfg: Pick<CookieConfig, "cookieSecure">): string {
  const parts = ["gw_sid=", "HttpOnly", "Path=/", "SameSite=Strict", "Max-Age=0"];
  if (cfg.cookieSecure) parts.push("Secure");
  return parts.join("; ");
}
