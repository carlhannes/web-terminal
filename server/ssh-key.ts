// Shared by the browser and the gateway, like protocol.ts: the few pieces of the SSH wire
// format that passkey login needs. Plain Uint8Array and atob/btoa only, so it runs in both.
//
// Passkey login in one paragraph: sshd itself checks the passkey. A passkey's public key goes
// into authorized_keys as an OpenSSH security-key line (sk-ecdsa-sha2-nistp256@openssh.com,
// with the site's host name as its "application"), and sshd accepts the signature a browser's
// WebAuthn makes over the login request. The gateway only carries bytes: it starts the SSH
// login, gives the browser the "sign request" (the SSH session id followed by the login
// request) to use as the WebAuthn challenge, and passes the answer on to sshd. It holds no
// key. See key-login.ts (gateway) and src/lib/passkey.ts (browser).

export const SK_ECDSA = "sk-ecdsa-sha2-nistp256@openssh.com";
const KEY_TYPES =
  "ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\\.com|sk-ecdsa-sha2-nistp256@openssh\\.com";
// One authorized_keys line: type, base64, and an optional comment from a plain alphabet.
// Strict on purpose: the gateway puts the line into a shell command on the host, inside
// single quotes, so nothing that could end the quoting may pass.
const LINE = new RegExp(
  `^(${KEY_TYPES}) ([A-Za-z0-9+/]{40,4096}={0,2})(?: ([A-Za-z0-9@._+:-]{1,64}))?$`,
);

const utf8 = new TextEncoder();
const text = new TextDecoder();

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromBase64(s: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** An SSH "string": a 4-byte big-endian length, then the bytes. */
export function sshString(bytes: Uint8Array | string): Uint8Array {
  const body = typeof bytes === "string" ? utf8.encode(bytes) : bytes;
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length);
  out.set(body, 4);
  return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Reads SSH strings and bytes off the front of `data`; each gives null past the end. */
function reader(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = 0;
  return {
    str(): Uint8Array | null {
      if (at + 4 > data.length) return null;
      const n = view.getUint32(at);
      if (at + 4 + n > data.length) return null;
      at += 4 + n;
      return data.subarray(at - n, at);
    },
    byte: (): number | null => (at < data.length ? data[at++] : null),
    done: () => at === data.length,
  };
}

const same = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * What a person pasted, as a line that is safe to store: the type and key as they are, the
 * comment cut down to the plain alphabet (a pasted comment is often `me@my laptop`).
 * null: not a public key line.
 */
export function normalizePublicKeyLine(input: string): string | null {
  const [type, key, ...rest] = input.trim().split(/\s+/);
  const comment = rest
    .join("-")
    .replace(/[^A-Za-z0-9@._+:-]/g, "-")
    .slice(0, 64);
  const line = [type, key, comment].filter(Boolean).join(" ");
  return LINE.test(line) ? line : null;
}

/**
 * The authorized_keys line for a passkey: its P-256 public key as the uncompressed point (65
 * bytes, 0x04 x y) and the host name it was made for (WebAuthn's rpId), which sshd compares
 * with what the passkey signed.
 */
export function passkeyPublicKeyLine(point: Uint8Array, rpId: string, comment = ""): string {
  const blob = concat(
    sshString(SK_ECDSA),
    sshString("nistp256"),
    sshString(point),
    sshString(rpId),
  );
  return normalizePublicKeyLine(`${SK_ECDSA} ${toBase64(blob)} ${comment}`) ?? "";
}

/** The key blob (as sshd sees it) of a passkey's line. null: another type, or not a key. */
export function passkeyKeyBlob(line: string): Uint8Array | null {
  const m = LINE.exec(line);
  if (!m || m[1] !== SK_ECDSA) return null;
  const blob = fromBase64(m[2]);
  if (!blob) return null;
  const r = reader(blob);
  const type = r.str();
  const curve = r.str();
  const point = r.str();
  const application = r.str();
  const ok =
    type !== null &&
    text.decode(type) === SK_ECDSA &&
    curve !== null &&
    text.decode(curve) === "nistp256" &&
    point?.length === 65 &&
    application !== null &&
    r.done();
  return ok ? blob : null;
}

/**
 * The login request sshd gets for `user` with the key `keyBlob`, without its signature (RFC
 * 4252, section 7): SSH_MSG_USERAUTH_REQUEST (50), user, service, "publickey", TRUE, algorithm,
 * key blob. The signature is made over signRequest() of it, and sent as one more string after it.
 */
export function loginRequest(user: string, keyBlob: Uint8Array): Uint8Array {
  return concat(
    Uint8Array.of(50),
    sshString(user),
    sshString("ssh-connection"),
    sshString("publickey"),
    Uint8Array.of(1),
    sshString(SK_ECDSA),
    sshString(keyBlob),
  );
}

/** The bytes to sign for a login request: the SSH session id, then the request. */
export function signRequest(sessionId: Uint8Array, request: Uint8Array): Uint8Array {
  return concat(sshString(sessionId), request);
}

/**
 * True when `data` is a sign request for exactly this and nothing more: an SSH login of
 * `user` with the passkey of `line`. The browser checks it before it asks the passkey.
 */
export function isLoginSignRequest(data: Uint8Array, user: string, line: string): boolean {
  const keyBlob = passkeyKeyBlob(line);
  const r = reader(data);
  const sessionId = r.str();
  if (!keyBlob || !sessionId) return false;
  return same(data.subarray(4 + sessionId.length), loginRequest(user, keyBlob));
}
