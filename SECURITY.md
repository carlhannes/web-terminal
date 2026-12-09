# Security policy

`web-terminal` is a **credential-handling network service**: the gateway authenticates a
user with their SSH username + password, or with a passkey, and opens a real SSH session
(and tmux) on the target host as that user. Treat any deployment as security-sensitive.

## Reporting a vulnerability

Please report privately via **GitHub Security Advisories** ("Security" tab → "Report a
vulnerability") rather than a public issue. We'll acknowledge and work on a fix before any
public disclosure.

## Threat model (what the gateway does)

- It is a separate Node process (`server/`) that opens an `ssh2` connection per logged-in
  user and streams a tmux pane to the browser over a WebSocket.
- The SSH **password** is used only to establish the connection and is never stored or
  logged. The session is tracked by an opaque `HttpOnly; SameSite=Strict` cookie mapping to
  the live connection (an in-memory registry).

## Passkey login

A user who has signed in can make a passkey on the keys page and sign in with it from then
on. sshd checks it, as it checks any key:

- The passkey's public key is a line in the user's own `~/.ssh/authorized_keys` (an OpenSSH
  security key, `sk-ecdsa-sha2-nistp256@openssh.com`, bound to the site's host name). Removing
  the line ends that passkey's access. The gateway cannot let anyone in that sshd would not.
- The private key stays in the passkey (a phone, a computer, a password manager). The gateway
  starts the SSH login, gives the browser the login request to sign, and passes the answer to
  sshd. It never holds a key, and the page gives the passkey nothing to sign but a login of that
  user with that passkey (and, the first time in a browser, random bytes, to learn which
  passkey the person has).
- The gateway keeps one small file per passkey (in `passkeys/` beside the layouts) that says
  which user and public key a passkey id is for: a passkey gives out its public key only when
  it is made. Nothing in it is secret: whoever knows a passkey's id can read that user's name
  and public key from the gateway. An entry is written when a signed-in user makes the
  passkey, and is never handed to another user. Without the entry (a lost data folder) the
  passkey has to be made again.
- Adding a key (a passkey's, or a pasted public key for plain `ssh`) is a write to the user's
  `authorized_keys`, made over their own session. It needs the session cookie and, in
  production mode, an allowed `Origin`. The pasted line is checked against a strict pattern
  before it becomes part of the command.
- A login that has started holds an unauthenticated connection to sshd until the person has
  answered their passkey, at most a minute, and at most six at once for all users together
  (sshd starts refusing new connections at ten by default, `MaxStartups`). A login starts
  only for a passkey the gateway knows, and a new login with a passkey ends the one before it,
  so holding those six takes six known passkeys. A passkey's id is not secret, though: whoever
  has collected several can keep others from signing in with a passkey for as long as they
  keep at it. Password login is not affected. Starting logins is limited for each passkey, as
  wrong passwords are for each user.
- The answer a passkey signs names the page that asked for it. Besides what sshd checks (the
  site's name, the login itself), the gateway takes only answers asked for by an allowed
  `Origin`, so a page on a host below the site's name cannot pass one on.
- Passkeys need HTTPS on a host name (or `localhost`). A passkey made for one host name does
  not work on another.
- sshd asks for the passkey's "user present" by default. To also require its PIN or biometric
  check on the host's side, set `PubkeyAuthOptions verify-required` in `sshd_config`.

## Virtual machines (optional)

Only on a host that offers a VM API ([docs/virtual-machines.md](docs/virtual-machines.md)):

- The gateway reads the API's bearer token **as the signed-in user**, over their SSH
  connection, and keeps it in memory for that login. It is never sent to the browser. Who may
  manage machines is therefore decided on the host, by who can read the token file.
- Such a user is a full VM administrator through the web: every route of the API is passed
  on, including ones that run commands inside machines. That is the same power they have in a
  shell on the host; the web adds no rights and removes none.
- `/vm/*` writes and the `/vnc/*` upgrade are refused unless the `Origin` is allowed. The
  session cookie is sent to every port of the same host name, so this check is what stops
  another site, or another service on the host, from acting as the user. It is only enforced
  in **production mode** (`NODE_ENV=production` + `ALLOWED_ORIGIN`): run nothing else where
  VM features are in reach.
- The browser cannot choose what the gateway connects to: API paths are checked, the VNC
  target is the host's loopback and a port the API reports, and machine names are validated
  before they reach a tmux command.
- A machine's screen is a VNC server on the host's loopback, typically without a password:
  anyone with a shell on the host can reach it, with or without web-terminal. If the machine's
  console logs its user in by itself (so that the console is usable when the user has no
  password), that is a logged-in shell in the machine for anyone with a shell on the host.
- A machine's screens are VNC servers on the machine's own loopback, reached with the host's
  `vm vnc <machine> <n>`, which the gateway runs over the user's SSH connection. Only a validated
  machine name and a number from 1 to 9 go into that command (`vncTarget`). Whoever can log in to
  the machine can see and use its screens.
- The token goes to whatever listens on the API's port on the host's loopback. The port is an
  unprivileged one, so while the API is down another account on the host could listen there
  and receive it. Keep the API running (start it at boot, restart it on failure), or do not
  offer VM features on a host with accounts you do not trust.
- Needs sshd's `AllowTcpForwarding` (the default). A signed-in user can already forward
  ports with their own SSH client; the gateway forwards only to the host's loopback.

## Hardening checklist (production)

- **TLS everywhere** — terminate HTTPS/`wss` at the reverse proxy; set a real domain
  (`SITE_ADDRESS`) so Caddy provisions a trusted cert.
- **`SSH_KNOWN_HOSTS`** — pin the target host key (the gateway refuses to start in
  production without it).
- **`ALLOWED_ORIGIN`** — restrict the WebSocket/auth origin (anti-CSWSH).
- **`COOKIE_SECURE=true`** in production (HTTPS only).
- **Bind the gateway to `127.0.0.1`** behind the reverse proxy; never expose `:8081`
  directly.
- Keep auth **rate-limiting** on; watch logs for brute-force attempts.
- **sshd's own penalties** — OpenSSH 9.8 and later shuts out an address for a while after
  failed or abandoned logins from it (`PerSourcePenalties`, on by default). To sshd every web
  login comes from the gateway's address, so a dozen wrong passwords for made-up user names
  (the gateway's limit counts each name apart) stop all web logins for some seconds, up to
  minutes if kept up. To keep web login open, exempt the gateway in `sshd_config`:
  `PerSourcePenaltyExemptList 127.0.0.1` (or the address the gateway connects from). The
  gateway's own limit is then the only brake on guessing through it.

See [`deploy/README.md`](deploy/README.md) for the full production setup.

## Known limitations / non-goals

- **Password or passkey** — no login with an SSH key file, and no keyboard-interactive
  (one-time codes). The first sign-in is with the password, since that is where a passkey is
  made; a host without password login needs the passkey's line put in `authorized_keys` by
  other means.
- The easy `deploy/run-local.sh` path uses a **self-signed** cert for LAN access (browser
  warning), and until you enable production mode (`NODE_ENV=production` + a pinned
  `SSH_KNOWN_HOSTS` + `ALLOWED_ORIGIN` in `deploy/service.env` — see
  [`deploy/README.md`](deploy/README.md)) the gateway accepts **any** SSH host key and any
  browser origin — fine for evaluation, not production.
- The connection registry is **in-memory / single-instance** (no HA; a gateway restart
  drops sessions, though tmux on the host persists them).
