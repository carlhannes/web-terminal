<img width="1024" height="547" alt="image" src="https://github.com/user-attachments/assets/95d8e825-4f98-4762-bfa7-225c0d5082c3" />


# Web Terminal

A browser-based, **persistent** SSH terminal. You log in as an ordinary SSH user; your
terminals live in **tmux** on the host, so the same sessions are reachable from the web UI
**and** from a plain `ssh … tmux attach`. Workspaces map to tmux sessions and tabs to tmux
windows; the web split layout is a best-effort presentation persisted per user.

## Pieces

- **Web app** — TanStack Start + React + xterm.js (`src/`). Build/serve via Nitro
  (`npm run build` → `node .output/server/index.mjs`).
- **Terminal gateway** — a standalone Node service (`ws` + `ssh2` + tmux) in `server/`,
  separate from the web app. See **[`server/README.md`](server/README.md)**.
- **Deploy** — Podman/Docker containers + a Caddy reverse proxy + a one-command systemd boot installer. See
  **[`deploy/README.md`](deploy/README.md)**.

## Virtual machines (optional)

On a host that offers a VM API, the "new workspace" button also offers the host's running
machines (every tab of such a workspace is a login in the machine), a **Machines** page manages
them (create, power, GPUs, snapshots, backups), and a machine's console (its screen) opens
as a tab beside its terminals, like its graphical screens (desktops of their own in the machine,
which programs there, such as agents, can make for themselves). A host without the API shows none of this. See
**[`docs/virtual-machines.md`](docs/virtual-machines.md)**.

## Quick start (local eval, all in Podman/Docker)

```sh
deploy/run-local.sh                 # builds + starts the stack; gateway SSHes into THIS host
# open http://localhost:8080 and log in with a real host account
deploy/run-local.sh down            # tear it down
```

The target host must run `sshd`, have `tmux` installed, and allow **password** auth. Once
signed in, a user can make a **passkey** on the keys page and sign in with that from then on
(over HTTPS on a host name; see [SECURITY.md](SECURITY.md#passkey-login)).
The script serves loopback over plain HTTP and the LAN over **HTTPS** with a self-signed
cert (generated on first start; browsers warn once). Other machines use
`https://<host-ip>:8443`. Full details + the systemd boot installer in
[`deploy/README.md`](deploy/README.md).

## Development

```sh
npm run dev          # web app (Vite)
npm run gateway:dev  # terminal gateway (separate process; needs a real SSH host + tmux)
```

For full-stack/same-origin dev (mirrors prod), use `deploy/run-local.sh` (Caddy). For
**UI-only work without an SSH host**, run the real gateway with `MOCK_SSH=1` (only the
ssh2/host connection is faked) plus the matching frontend:

```sh
npm run gateway:mock # = MOCK_SSH=1 …terminal-gateway.ts (dev-only); log in with any creds
npm run dev:mock     # frontend pointed at the mock gateway on :8081 (no env vars to type)
```

Everything but the remote host is real (auth, protocol, tmux parsing, layout persistence),
so each pane is a fake shell that returns `command not found`. See
[`server/README.md`](server/README.md).

Checks: `npm run lint`, `npm run typecheck`, `npm run gateway:typecheck`, `npm run gateway:test`.

## Terminal keys & clipboard

- **Shift+Enter** inserts a newline (sends `LF`, like `Ctrl+J`) instead of submitting —
  handy in multi-line prompts (e.g. Claude Code). Plain **Enter** still submits.
- **Copy** works two ways: apps that use **OSC 52** (e.g. Claude Code, neovim) copy
  straight to your browser clipboard; for a manual selection, hold **Shift** while
  dragging (to bypass an app's mouse capture) then **Cmd+C** / **Ctrl+Shift+C**. Plain
  **Ctrl+C** is left untouched so it still sends `SIGINT`.
- Browser-clipboard writes need a **secure context** — i.e. HTTPS or `localhost`.
- **URLs are clickable** (web-links addon), and **inline images** (sixel / iTerm) render
  in-terminal (image addon).
- **Per-pane zoom**: a dropdown in each pane's controls scales it 50–150% (via xterm's
  font size, so text stays crisp and the grid reflows); the choice persists per window.
  (A CSS-scale alternative is documented in [`docs/zoom-css-scale-fallback.md`](docs/zoom-css-scale-fallback.md).)
