// Passkey login, the browser's half (the idea is in server/ssh-key.ts): make a passkey and
// have its public key saved on the host, and sign in by letting the passkey sign the SSH
// login that the gateway has started. The private key never leaves the passkey.
import {
  fromBase64,
  isLoginSignRequest,
  passkeyPublicKeyLine,
  toBase64,
} from "../../server/ssh-key";
import { gatewayHttpBase } from "./terminal-gateway";

/** WebAuthn needs HTTPS (or localhost) and a host name: not an IP address, not a certificate warning. */
export function passkeysAvailable(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && "PublicKeyCredential" in window;
}

/** A failure with words for the person. */
export class PasskeyError extends Error {}

// The passkey this browser used last: its id, user and public key. A passkey gives its public
// key only when it is made, so a browser that has none of this asks the gateway by the id.
const REMEMBERED = "web-terminal.passkey";
interface Remembered {
  id: string;
  username: string;
  publicKey: string;
}

function remembered(): Remembered | null {
  try {
    const v = JSON.parse(localStorage.getItem(REMEMBERED) ?? "null") as Partial<Remembered> | null;
    return v?.id && v.username && v.publicKey ? (v as Remembered) : null;
  } catch {
    return null;
  }
}

async function call(method: "GET" | "POST", path: string, body?: unknown) {
  let res: Response;
  try {
    res = await fetch(`${gatewayHttpBase()}${path}`, {
      method,
      credentials: "include",
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new PasskeyError("Could not reach the terminal gateway.");
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, string | undefined>;
  return { status: res.status, ok: res.ok, json };
}

const b64 = (data: ArrayBuffer) => toBase64(new Uint8Array(data));
const fromBase64Url = (s: string) => fromBase64(s.replace(/-/g, "+").replace(/_/g, "/"));

/** Ask a passkey to sign `challenge`: any passkey of this site, or the one with `id`. */
async function ask(challenge: Uint8Array, id?: string) {
  const allow = id ? fromBase64Url(id) : null;
  let got: Credential | null;
  try {
    got = await navigator.credentials.get({
      publicKey: {
        challenge: challenge as BufferSource,
        rpId: window.location.hostname,
        userVerification: "preferred",
        ...(allow ? { allowCredentials: [{ type: "public-key", id: allow as BufferSource }] } : {}),
      },
    });
  } catch {
    throw new PasskeyError("The passkey was not used (cancelled, or none for this site).");
  }
  const credential = got as PublicKeyCredential;
  return { id: credential.id, response: credential.response as AuthenticatorAssertionResponse };
}

/** The signed-in user's name, or null when nobody is signed in. */
export async function signedInUser(): Promise<string | null> {
  const res = await call("GET", "/auth/me");
  return res.ok ? (res.json.user ?? null) : null;
}

/** Save a public key line in the signed-in user's authorized_keys on the host. */
export async function authorizeKey(publicKey: string, passkeyId?: string): Promise<void> {
  const res = await call("POST", "/auth/keys", { publicKey, passkeyId });
  if (res.status === 400) throw new PasskeyError("That is not a public key line.");
  if (res.status === 401) throw new PasskeyError("You are signed out. Sign in and try again.");
  if (!res.ok) throw new PasskeyError(`The host did not save the key: ${res.json.error ?? ""}`);
}

/** The P-256 public key (0x04 x y) in what a new passkey returns. */
function publicPoint(response: AuthenticatorAttestationResponse): Uint8Array | null {
  // The plain way: the key as SubjectPublicKeyInfo, which for P-256 ends with the point.
  const spki = response.getPublicKey?.();
  if (spki && spki.byteLength >= 65) {
    const point = new Uint8Array(spki).slice(-65);
    if (point[0] === 4) return point;
  }
  // A passkey provider that leaves that out still gives the attestation object, with the key
  // as COSE: x under -2 and y under -3, each 32 bytes (CBOR: 21 58 20 x, 22 58 20 y).
  const cbor = new Uint8Array(response.attestationObject);
  for (let i = 0; i + 70 <= cbor.length; i += 1) {
    const x = cbor[i] === 0x21 && cbor[i + 1] === 0x58 && cbor[i + 2] === 0x20;
    const y = cbor[i + 35] === 0x22 && cbor[i + 36] === 0x58 && cbor[i + 37] === 0x20;
    if (x && y)
      return Uint8Array.of(4, ...cbor.slice(i + 3, i + 35), ...cbor.slice(i + 38, i + 70));
  }
  return null;
}

/**
 * Make a passkey for `username` on this site and save its public key on the host (the user
 * must be signed in). `name` tells this passkey's line apart from others in authorized_keys.
 */
export async function createPasskey(username: string, name: string): Promise<void> {
  let made: Credential | null;
  try {
    made = await navigator.credentials.create({
      publicKey: {
        rp: { name: "Web Terminal", id: window.location.hostname },
        // The same user id each time: a new passkey replaces the old one in its provider.
        user: { id: new TextEncoder().encode(username), name: username, displayName: username },
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        // ES256 only: the one kind of WebAuthn signature sshd reads.
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
      },
    });
  } catch {
    throw new PasskeyError("No passkey was made (cancelled, or not possible here).");
  }
  const credential = made as PublicKeyCredential;
  const point = publicPoint(credential.response as AuthenticatorAttestationResponse);
  const publicKey = point && passkeyPublicKeyLine(point, window.location.hostname, name);
  if (!publicKey) throw new PasskeyError("That passkey is of a kind the host cannot check.");
  await authorizeKey(publicKey, credential.id);
  localStorage.setItem(REMEMBERED, JSON.stringify({ id: credential.id, username, publicKey }));
}

/** Sign in with a passkey. Resolves when the gateway has set the session cookie. */
export async function signInWithPasskey(): Promise<void> {
  let known = remembered();
  if (!known) {
    // First time in this browser: one prompt to learn which passkey, then the gateway's book.
    const { id } = await ask(crypto.getRandomValues(new Uint8Array(32)));
    const found = await call("POST", "/auth/key/lookup", { id });
    if (found.status === 429) throw new PasskeyError("Too many attempts. Wait and try again.");
    if (!found.ok || !found.json.username || !found.json.publicKey)
      throw new PasskeyError(
        "That passkey is not set up here. Sign in with your password and add it under keys.",
      );
    known = { id, username: found.json.username, publicKey: found.json.publicKey };
  }

  const started = await call("POST", "/auth/key/start", {
    username: known.username,
    publicKey: known.publicKey,
  });
  if (started.status === 429) throw new PasskeyError("Too many attempts. Wait and try again.");
  if (started.status === 502) throw new PasskeyError("Can't reach the SSH host.");
  const data = fromBase64(started.json.data ?? "");
  if (!started.ok || !started.json.id || !data)
    throw new PasskeyError("The login could not be started.");
  // Sign only what this is: a login of this user with this passkey.
  if (!isLoginSignRequest(data, known.username, known.publicKey))
    throw new PasskeyError(
      "The gateway asked for something that is not a login. Nothing was signed.",
    );

  const { response } = await ask(data, known.id);
  const finished = await call("POST", "/auth/key/finish", {
    id: started.json.id,
    authenticatorData: b64(response.authenticatorData),
    clientDataJSON: b64(response.clientDataJSON),
    signature: b64(response.signature),
  });
  if (!finished.ok) {
    // The host no longer has this key, or the book changed: ask afresh next time.
    localStorage.removeItem(REMEMBERED);
    throw new PasskeyError(
      finished.json.reason === "bad-credentials"
        ? "The host did not accept that passkey. Is its key still in your authorized_keys?"
        : "The login did not finish (it may have taken too long). Try again.",
    );
  }
  localStorage.setItem(REMEMBERED, JSON.stringify(known));
}
