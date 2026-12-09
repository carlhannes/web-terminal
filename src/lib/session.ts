import { gatewayHttpBase } from "@/lib/terminal-gateway";

/** End the login (the gateway drops the SSH connection) and go to the sign-in page. */
export async function signOut(): Promise<void> {
  try {
    await fetch(`${gatewayHttpBase()}/auth/logout`, { method: "POST", credentials: "include" });
  } catch {
    /* the gateway is unreachable: the cookie is useless anyway */
  }
  window.location.href = "/login";
}
