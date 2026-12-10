# Virtual machines (optional)

web-terminal is a terminal first. On a host that offers a **VM API**, it also lets a user:

- manage the host's virtual machines on a **Machines** page (create, start, stop, delete, GPUs,
  snapshots, backups and their schedule);
- open a **workspace in a machine**: the "new workspace" button asks where, and every tab and
  split of that workspace is a login in the machine;
- see a machine's **console** (its screen) as a tab beside its terminals: the tab bar's "+"
  in a workspace in a machine offers a terminal or the console, and the machine's page opens
  either. The console can also go to a browser tab of its own (`/machines/<name>/screen`), the
  only way for a machine made by another tool;
- use a machine's **screens**: graphical desktops of their own inside the machine, for the user and
  for programs such as a browser driven by an agent. Programs in the machine make them themselves
  (on the reference host: `desk new`), so they do not get in the user's way; the tab bar's "+" in
  a workspace in the machine lists them and makes new ones, and one becomes a tab only when it is
  chosen. Closing the tab closes only the view.

Nothing is configured to turn this on. The gateway looks for the API as each user: a host
without it (or a user without the rights) simply gets the plain terminal, and the pages and
menu entries do not appear.

## How it works

Everything goes through the signed-in user's own SSH connection.

| What | How |
| --- | --- |
| Is there a VM API for this user? | The gateway reads the API's token file as the user (`VM_API_TOKEN_FILE`, default `/home/vms/api-token`). Readable means yes. The host decides who that is with the file's permissions. |
| `GET/POST/DELETE /vm/<path>` | Passed to `http://127.0.0.1:<VM_API_PORT>/<path>` on the host (default 8686) through an SSH port forward, with `Authorization: Bearer <token>`. The answer's status and JSON body come back unchanged, with one exception: the API's 401 (the gateway's token was refused) is answered as 502, since 401 means "signed out" to the browser. A read (`GET`) that gets no answer in 30 seconds fails with 502; changes have no time limit, since creating or backing up a machine takes minutes. A request whose browser has left is dropped. The token stays in the gateway's memory. |
| A workspace in a machine | An ordinary tmux session on the host whose windows run `vm ssh <machine>` (the session's `default-command`), again while it ends with status 255 (no connection): the terminal then stays, says so and offers to try again, so a machine that stops does not take the workspace and its layout with it. Ownership, limits and layouts work as for any workspace, and the machine's login key never leaves the host. |
| `ws /vnc/<machine>/<n>` | Screen n (1 to 9) inside the machine: the gateway runs `vm vnc <machine> <n>` on the host over the user's SSH connection and bridges its stdin and stdout. The path is checked by `vncTarget` (`server/vnc-bridge.ts`) before it becomes that command. |
| `ws /vnc/<machine>` | The machine's VNC stream, drawn by noVNC (`src/components/machines/MachineScreen.tsx`), which connects only while its tab is in front. A screen's size is chosen beside it: Auto (the default) has noVNC ask the machine for the room the screen has, in CSS pixels, once a window has kept its size for a moment; a fixed size is set through `screen-size`. The choice is kept per screen in the browser. The console has no choice. Which screen tabs a workspace has open is saved with its layout (`screens`). The gateway asks the API for the machine's VNC port and forwards to it on the host's loopback. The browser names only the machine. |

Code: `server/vm-proxy.ts`, `server/vnc-bridge.ts`, `tmux.newSession` in `server/tmux.ts`;
pages in `src/routes/_shell.machines.*`, shown inside the app's frame. For development, `MOCK_SSH=1` includes a fake API
(`server/fake-vm-api.ts`); sign in as `novm` to see the app without it.

## What the host must provide

web-terminal does not ship the API. It expects this contract (the fake in
`server/fake-vm-api.ts` is a runnable reference):

- A JSON REST API on the host's loopback that requires the bearer token, with the routes below.
  Errors are `{ "error": "<reason>" }` with a 4xx/5xx status; the reason is shown to the user.
- A command `vm ssh <machine>` on the user's `PATH` that opens a shell in the machine, and ends
  with status 255 when it cannot connect (as `ssh` does).
- For a machine's screens: `vm vnc <machine> <n>` on the user's `PATH`, which connects its stdin
  and stdout to screen n's VNC server.
- sshd with `AllowTcpForwarding yes` (the default) for the port forwards.
- For screens: the machine's VNC server on the host's `127.0.0.1`, its port in the machine's
  `display.port`.

| Route | Purpose |
| --- | --- |
| `GET /machines` | `{ machines: Machine[], host: Host }` |
| `POST /machines` | create; body `name`, `cpus`, `memory`, `disk`, `release`, `keyboard` (its layout, for its console and screens), `opt`, `no_start`, `no_autostart` (a new machine has a console; `no_display` leaves it out) |
| `GET /machines/NAME`, `DELETE /machines/NAME` | one machine; delete it |
| `POST /machines/NAME/{start,stop,reboot,pause,resume}` | power (`stop` takes `force`) |
| `POST /machines/NAME/autostart`, `…/display` | body `state: "on" \| "off"` |
| `GET /opts`, `POST /machines/NAME/opts` | the extras: `{ key: description }`; install one (`opt`) in a running machine, which answers when it is done (minutes). A machine's `opts` lists what it got (`null`: not known). An extra named `nvidia`, when the host has one, is taken to be the driver for GPU slices: a machine with a GPU and without it is told to install it |
| `GET /machines/NAME/screens`, `POST …/{screen-new,screen-rm,screen-size}` | the machine's screens (`Screen` in `src/lib/vm.ts`; `size` is the size it has now); make one (optional `screen` name, `size`, `by`); remove one (`screen`: its number or name); give one a fixed size (`screen`, `size` like `1920x1080`), which it also starts with from then on. A machine without them answers 409 with the reason |
| `GET /releases` | the Ubuntu releases a new machine can have, the default first (optional: without it the form offers none) |
| `GET /gpus`, `POST /machines/NAME/{gpu-attach,gpu-detach}` | GPU slices (`vram`, `count`): a machine's `gpus_wanted` are given each time it starts, out of the room the running machines leave (`GET /gpus`), and its start fails when there is none |
| `GET /machines/NAME/snapshots`, `POST …/{snapshot,restore,snapshot-delete}` | snapshots |
| `GET /machines/NAME/backups`, `POST …/{backup,backup-restore,schedule}` | backups and the schedule |

The shapes (`Machine`, `Host`, `Snapshot`, `BackupPoint`, `Schedule`, `Gpus`, `Screen`) are the types in
`src/lib/vm.ts`. A machine with `ours: false` was made by another tool: the pages offer only
its power actions.

## Security

See [SECURITY.md](../SECURITY.md#virtual-machines-optional). In short: whoever may read the
token file is a full VM administrator through the web as well, the gateway must run in
production mode (the Origin check is what protects the write routes), and the screen is as
private as the host's loopback.
