import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import ssh2 from "ssh2";

import { authorizeKeyCommand, passkeyAuth, webauthnSignature } from "./key-login";
import { isLoginSignRequest, passkeyKeyBlob, passkeyPublicKeyLine } from "./ssh-key";

const { Client, Server } = ssh2;

const point = Uint8Array.from([4, ...crypto.randomBytes(64)]);
const line = passkeyPublicKeyLine(point, "term.example.com", "my phone");

test("a passkey's line holds its key and host name, and only that kind logs in", () => {
  assert.match(line, /^sk-ecdsa-sha2-nistp256@openssh\.com [A-Za-z0-9+/=]+ my-phone$/);
  const blob = Buffer.from(passkeyKeyBlob(line)!);
  assert.ok(blob.includes(Buffer.from(point)) && blob.includes("term.example.com"));
  assert.equal(
    passkeyKeyBlob(
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKWJBfg5mEKdq/H2nqTOaVMP11MZyPXcpp3KNY+Z3KDV",
    ),
    null,
  );
});

test("a pasted key cannot leave the quotes of the command that saves it", () => {
  assert.equal(authorizeKeyCommand("ssh-ed25519 AAAA' ; rm -rf ~ ; '"), null);
  // What is not a plain letter in the comment becomes a dash before the line is quoted.
  const command = authorizeKeyCommand(`${line.split(" ").slice(0, 2).join(" ")} $(id)\`id\`'"`);
  assert.match(command ?? "", / [A-Za-z0-9+/=]+ [-id]+' >> ~\/\.ssh\/authorized_keys; }; }$/);
});

test("a WebAuthn answer becomes the signature sshd reads", () => {
  const r = Buffer.concat([Buffer.from([0x00, 0x80]), crypto.randomBytes(31)]); // DER pads a high bit
  const s = crypto.randomBytes(32).fill(1, 0, 1);
  const der = Buffer.concat([
    Buffer.from([0x30, r.length + s.length + 4, 0x02, r.length]),
    r,
    Buffer.from([0x02, s.length]),
    s,
  ]);
  const clientDataJSON = Buffer.from(
    '{"type":"webauthn.get","challenge":"abc","origin":"https://term.example.com"}',
  );
  const authenticatorData = Buffer.concat([
    crypto.randomBytes(32),
    Buffer.from([0x1d, 0, 0, 0, 7]),
  ]);
  const sig = Buffer.from(
    webauthnSignature({ authenticatorData, clientDataJSON, signature: der })!,
  );
  const str = (b: Buffer | string) =>
    Buffer.concat([Buffer.from([0, 0, 0, Buffer.byteLength(b)]), Buffer.from(b)]);
  const expected = Buffer.concat([
    str("webauthn-sk-ecdsa-sha2-nistp256@openssh.com"),
    str(Buffer.concat([str(r), str(s)])), // r keeps one zero byte: its top bit is set
    Buffer.from([0x1d, 0, 0, 0, 7]),
    str("https://term.example.com"),
    str(clientDataJSON),
    str(""),
  ]);
  assert.deepEqual(sig, expected);
  assert.equal(
    webauthnSignature({ authenticatorData, clientDataJSON, signature: Buffer.from("junk") }),
    null,
  );
});

// The one place that reaches inside the SSH library: this fails first if an upgrade moves things.
test("the passkey's login request reaches an SSH server as a signed key login", async () => {
  const hostKey = crypto
    .generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ format: "pem", type: "pkcs1" });
  const keyBlob = passkeyKeyBlob(line)!;
  let asked: Buffer | undefined;

  const seen = await new Promise<{ algo: string; key: Buffer; signature?: Buffer }>(
    (resolve, reject) => {
      const server = new Server({ hostKeys: [hostKey] }, (conn) => {
        conn.on("error", () => {});
        conn.on("authentication", (ctx) => {
          if (ctx.method !== "publickey") return ctx.reject(["publickey"]);
          resolve({ algo: ctx.key.algo, key: ctx.key.data, signature: ctx.signature });
          ctx.reject();
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const client = new Client();
        const steps = passkeyAuth("alice", keyBlob, (data) => {
          asked = data;
          return Promise.resolve(Uint8Array.from([1, 2, 3]));
        });
        client.on("error", (err) => (asked ? undefined : reject(err)));
        client.on("close", () => server.close());
        client.connect({
          host: "127.0.0.1",
          port: (server.address() as { port: number }).port,
          username: "alice",
          authHandler: steps(client),
        });
      });
    },
  );

  assert.ok(asked && isLoginSignRequest(asked, "alice", line));
  assert.equal(seen.algo, "sk-ecdsa-sha2-nistp256@openssh.com");
  assert.deepEqual(seen.key, Buffer.from(keyBlob));
  assert.deepEqual(seen.signature, Buffer.from([1, 2, 3]));
});
