# Security policy

`web-terminal` is a **credential-handling network service**: the gateway authenticates a
user with their SSH username + password and opens a real SSH session (and tmux) on the
target host as that user. Treat any deployment as security-sensitive.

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

See [`deploy/README.md`](deploy/README.md) for the full production setup.

## Known limitations / non-goals

- **Password auth only** — no SSH keys, MFA, or keyboard-interactive.
- The easy `deploy/run-local.sh` path uses a **self-signed** cert for LAN access (browser
  warning), and until you enable production mode (`NODE_ENV=production` + a pinned
  `SSH_KNOWN_HOSTS` + `ALLOWED_ORIGIN` in `deploy/service.env` — see
  [`deploy/README.md`](deploy/README.md)) the gateway accepts **any** SSH host key and any
  browser origin — fine for evaluation, not production.
- The connection registry is **in-memory / single-instance** (no HA; a gateway restart
  drops sessions, though tmux on the host persists them).
