import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import type { AuthHandlerMiddleware, Client } from "ssh2";

import type { HostConnection } from "./ssh-connection";
import {
  concat,
  loginRequest,
  normalizePublicKeyLine,
  passkeyKeyBlob,
  signRequest,
  sshString,
} from "./ssh-key";

// Login with a passkey, checked by sshd (see ssh-key.ts for the idea). Two steps:
//   start(user, public key)  -> the bytes the passkey must sign, for this SSH session
//   finish(id, assertion)    -> the connection, once sshd has accepted the signature
// Between them the half-made SSH connection waits here while the person answers their
// passkey's prompt. It ends by itself when the SSH library's handshake timeout passes
// (PASSKEY_LOGIN_MS), which is also what clears a login nobody finishes.

/** How long a passkey login may take from start to finish. sshd's own limit is 120 s. */
export const PASSKEY_LOGIN_MS = 60_000;
/**
 * Logins in progress at once, over all users. Each is a connection sshd has not yet
 * authenticated, and sshd starts refusing new ones at 10 of those (MaxStartups).
 */
const MAX_IN_PROGRESS = 6;

const WEBAUTHN_SIG = "webauthn-sk-ecdsa-sha2-nistp256@openssh.com";

/** What the browser's WebAuthn call gives back (navigator.credentials.get). */
export interface Assertion {
  authenticatorData: Buffer;
  clientDataJSON: Buffer;
  /** ASN.1 DER, as WebAuthn gives an ECDSA signature. */
  signature: Buffer;
}

/** An unsigned big number as an SSH mpint: no leading zeros, and a zero byte if the top bit is set. */
function mpint(n: Buffer): Uint8Array {
  let i = 0;
  while (i < n.length - 1 && n[i] === 0) i += 1;
  const body = n.subarray(i);
  return sshString(body[0] & 0x80 ? concat(Uint8Array.of(0), body) : body);
}

/**
 * The signature sshd takes for a WebAuthn assertion (OpenSSH's PROTOCOL.u2f): the algorithm
 * name, the ECDSA signature, then the passkey's flags and counter, the page's origin, the
 * client data and any extension data, so that sshd can rebuild what the passkey signed.
 * null: the assertion is not shaped as WebAuthn says.
 */
export function webauthnSignature(a: Assertion): Uint8Array | null {
  // authenticatorData: hash of the rpId (32), flags (1), counter (4), then extensions.
  if (a.authenticatorData.length < 37) return null;
  let origin: unknown;
  try {
    origin = (JSON.parse(a.clientDataJSON.toString("utf8")) as { origin?: unknown }).origin;
  } catch {
    return null;
  }
  if (typeof origin !== "string") return null;
  // DER: SEQUENCE { INTEGER r, INTEGER s }, each well under 128 bytes long.
  const der = a.signature;
  if (der[0] !== 0x30 || der[2] !== 0x02) return null;
  const r = der.subarray(4, 4 + der[3]);
  const sAt = 4 + r.length;
  if (der[sAt] !== 0x02) return null;
  const s = der.subarray(sAt + 2, sAt + 2 + der[sAt + 1]);
  if (r.length === 0 || s.length === 0 || sAt + 2 + s.length !== der.length) return null;

  return concat(
    sshString(WEBAUTHN_SIG),
    sshString(concat(mpint(r), mpint(s))),
    a.authenticatorData.subarray(32, 37), // flags and counter, as they are
    sshString(origin),
    sshString(a.clientDataJSON),
    sshString(a.authenticatorData.subarray(37)),
  );
}

// The SSH library has no public way to send a login request it did not build, and it knows
// neither security keys nor WebAuthn signatures. So this one function reaches into it: the
// session id, and the packet writer its own login requests use. Checked by hand against ssh2
// 1.17 (lib/protocol/Protocol.js, authPK); if an upgrade moves these, logins fail with the
// error below and the passkey test in key-login.test.ts says so first.
interface SshInternals {
  _protocol?: {
    _kex?: { sessionID?: Buffer };
    _packetRW?: {
      write?: {
        alloc(n: number): Buffer;
        allocStart: number;
        finalize(p: Buffer): Buffer;
      };
    };
    _authsQueue?: string[];
  };
}
const { sendPacket } = createRequire(import.meta.url)("ssh2/lib/protocol/utils.js") as {
  sendPacket?: (protocol: unknown, packet: Buffer) => void;
};

function sshSession(client: Client) {
  const proto = (client as unknown as SshInternals)._protocol;
  const sessionId = proto?._kex?.sessionID;
  const write = proto?._packetRW?.write;
  const queue = proto?._authsQueue;
  if (!proto || !sessionId || !write || !queue || !sendPacket)
    throw new Error("the SSH library changed inside: passkey login needs a look (key-login.ts)");
  return {
    sessionId,
    send(payload: Uint8Array) {
      const packet = write.alloc(payload.length);
      packet.set(payload, write.allocStart);
      queue.push("publickey"); // so the library reads sshd's answer as one to a key login
      sendPacket(proto, write.finalize(packet));
    },
  };
}

/**
 * The login steps for a client that signs with a passkey: `sign` gets the sign request and
 * answers with the signature for sshd (webauthnSignature). Given to the SSH library as its
 * authHandler, which calls it for each next step.
 */
export function passkeyAuth(
  username: string,
  keyBlob: Uint8Array,
  sign: (data: Buffer) => Promise<Uint8Array>,
): (client: Client) => AuthHandlerMiddleware {
  return (client) => {
    let step = 0;
    const fail = (err: unknown) =>
      client.emit(
        "error",
        Object.assign(new Error(String(err)), { level: "client-authentication" }),
      );
    return (_left, _partial, next) => {
      step += 1;
      // First the method "none": it makes the library ready for an answer, and sshd says no.
      if (step === 1) return next("none");
      // A third call means sshd refused the signed request: nothing else to try.
      if (step > 2) return (next as unknown as (stop: false) => void)(false);
      try {
        const session = sshSession(client);
        const request = loginRequest(username, keyBlob);
        sign(Buffer.from(signRequest(session.sessionId, request)))
          .then((signature) => session.send(concat(request, sshString(signature))))
          .catch(fail);
      } catch (err) {
        fail(err);
      }
    };
  };
}

export class KeyLoginError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type PasskeyConnect = (
  username: string,
  keyBlob: Uint8Array,
  sign: (data: Buffer) => Promise<Uint8Array>,
) => Promise<HostConnection>;

export function createKeyLogins(connect: PasskeyConnect) {
  // Logins that have started and not yet settled, by login id.
  const live = new Map<
    string,
    { sign?: (signature: Uint8Array) => void; cancel: () => void; conn: Promise<HostConnection> }
  >();
  // The login in progress for each passkey: a new one takes the place of the old one, so a
  // prompt that was dismissed does not hold a connection to the host for a minute.
  const current = new Map<string, string>();

  return {
    /**
     * Begin a login with the passkey `passkeyId`, known to be this user's with this public
     * key. Resolves with what the passkey must sign; rejects with the connection's error when
     * the host cannot be reached.
     */
    start(
      passkeyId: string,
      username: string,
      publicKey: string,
    ): Promise<{ id: string; data: Buffer }> {
      const keyBlob = passkeyKeyBlob(normalizePublicKeyLine(publicKey) ?? "");
      if (!keyBlob) return Promise.reject(new KeyLoginError(400, "not a passkey's public key"));
      live.get(current.get(passkeyId) ?? "")?.cancel();
      if (live.size >= MAX_IN_PROGRESS)
        return Promise.reject(new KeyLoginError(429, "too many logins in progress"));

      return new Promise((resolve, reject) => {
        const id = crypto.randomBytes(18).toString("base64url");
        let asked = false;
        let refuse: ((err: Error) => void) | undefined;
        let cancelled = false;
        const entry: NonNullable<ReturnType<typeof live.get>> = {
          conn: undefined as unknown as Promise<HostConnection>, // set just below
          cancel: () => {
            cancelled = true;
            live.delete(id);
            refuse?.(new Error("replaced by a newer login"));
          },
        };
        const conn = connect(
          username,
          keyBlob,
          (data) =>
            new Promise<Uint8Array>((sign, no) => {
              // One login, one signature: a second request is not part of it.
              if (asked) return no(new Error("asked to sign twice"));
              if (cancelled) return no(new Error("replaced by a newer login"));
              asked = true;
              refuse = no;
              entry.sign = sign;
              resolve({ id, data });
            }),
        );
        entry.conn = conn;
        live.set(id, entry);
        current.set(passkeyId, id);
        conn
          .then(
            (c) => {
              // The host let the user in before any signature (an empty password, say):
              // that is not a passkey login.
              if (asked) return;
              c.destroy();
              reject(new KeyLoginError(401, "the host did not ask for the passkey"));
            },
            (err: unknown) => {
              if (!asked) reject(err as Error);
            },
          )
          .finally(() => {
            live.delete(id);
            if (current.get(passkeyId) === id) current.delete(passkeyId);
          });
      });
    },

    /** Give the passkey's answer for a started login. Resolves with the connection. */
    finish(id: string, assertion: Assertion): Promise<HostConnection> {
      const entry = live.get(id);
      if (!entry?.sign)
        return Promise.reject(new KeyLoginError(401, "no such login, or it timed out"));
      const signature = webauthnSignature(assertion);
      if (!signature) return Promise.reject(new KeyLoginError(400, "not a passkey's answer"));
      const { sign } = entry;
      entry.sign = undefined; // one answer for each login
      sign(signature);
      return entry.conn;
    },
  };
}

/**
 * The command that adds a public key line to the user's authorized_keys, unless it is there.
 * null: not a public key line. The line comes back from normalizePublicKeyLine, whose
 * alphabet has no quote in it, so it is safe between single quotes.
 */
export function authorizeKeyCommand(publicKey: string): string | null {
  const line = normalizePublicKeyLine(publicKey);
  if (!line) return null;
  const file = "~/.ssh/authorized_keys";
  return (
    `umask 077 && mkdir -p ~/.ssh && touch ${file} && ` +
    // Compare without the comment, so the same key is not added again under another name:
    // a whole key at the start of a line, so not a commented-out line or part of a longer
    // key. The key's alphabet has nothing that means more than itself to grep but ".".
    `{ grep -q -- '^${line.split(" ").slice(0, 2).join(" ")}\\( \\|$\\)' ${file} || ` +
    // A file that does not end in a newline would glue the new line to its last one.
    `{ [ -z "$(tail -c1 ${file})" ] || echo >> ${file}; printf '%s\\n' '${line}' >> ${file}; }; }`
  );
}

/**
 * Which public key and user a passkey is for, kept by the gateway: one small file per passkey,
 * named by the hash of its id. A browser that has not used the passkey before asks here, since
 * a passkey gives out its public key only when it is made. Nothing in it is secret. sshd
 * decides with the user's authorized_keys, but the entry says which user a passkey logs in
 * as, so an entry is never handed to another user.
 */
export function createPasskeyBook(dir: string) {
  const file = (id: string) =>
    path.join(dir, `${crypto.createHash("sha256").update(id).digest("hex")}.json`);
  return {
    /** false: that passkey is another user's already, and stays theirs. */
    async remember(id: string, username: string, publicKey: string): Promise<boolean> {
      const known = await this.lookup(id);
      if (known && known.username !== username) return false;
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(file(id), JSON.stringify({ username, publicKey }), { mode: 0o600 });
      return true;
    },
    async lookup(id: string): Promise<{ username: string; publicKey: string } | null> {
      try {
        const entry = JSON.parse(await fs.readFile(file(id), "utf8")) as Record<string, unknown>;
        return typeof entry.username === "string" && typeof entry.publicKey === "string"
          ? { username: entry.username, publicKey: entry.publicKey }
          : null;
      } catch {
        return null;
      }
    },
  };
}
