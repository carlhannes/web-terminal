import { isValidName, type SessionInfo, type WindowInfo } from "./protocol";

// PURE tmux command builders + output parsers. No ssh2 / no IO here so this is
// unit-testable without a real host. The gateway runs these strings via ssh exec
// (control ops) or an ssh pty channel (the interactive viewer attach).
//
// SAFETY: every interpolated value is validated against NAME_RE / integer checks
// BEFORE being placed inside single quotes. Single quotes + the whitelist (which
// forbids quotes/spaces/`;`/`$`) close the command-injection boundary.

/** Sanitize an SSH username into a tmux-safe token used in session names. */
export function sanitizeUser(user: string): string {
  return (
    user
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "_")
      .slice(0, 32) || "user"
  );
}

/** Prefix that all of a user's workspace sessions share, e.g. "web-alice-". */
export function sessionPrefix(user: string, prefix: string): string {
  return `${prefix}-${sanitizeUser(user)}-`;
}

/** A session this user is allowed to operate on (their workspaces only). */
export function ownsSession(session: string, user: string, prefix: string): boolean {
  return isValidName(session) && session.startsWith(sessionPrefix(user, prefix));
}

/** Lowest free workspace number for this user given existing session names. */
export function nextSessionName(existing: string[], user: string, prefix: string): string {
  const p = sessionPrefix(user, prefix);
  const used = new Set<number>();
  for (const s of existing) {
    if (s.startsWith(p)) {
      const n = Number(s.slice(p.length));
      if (Number.isInteger(n) && n > 0) used.add(n);
    }
  }
  let n = 1;
  while (used.has(n)) n++;
  return `${p}${n}`;
}

/** Viewer (grouped, self-destructing) sessions are named with this prefix and hidden from workspaces. */
export const VIEWER_PREFIX = "_v-";

export function isViewerSession(name: string): boolean {
  return name.startsWith(VIEWER_PREFIX);
}

// Field separator for the -F formats. tmux REPLACES control characters (e.g. a tab) in
// format output, so a tab does not survive — it must be a printable char. "|" round-trips
// and never appears in the structured fields (ids, indexes, flags) or in session names
// (NAME_RE). A "|" inside a window NAME is handled by the middle-join in parseWindows.
const FIELD_SEP = "|";
const F_SESS = [
  "#{session_id}",
  "#{session_name}",
  "#{session_windows}",
  "#{session_created}",
  "#{@machine}", // set on workspaces that live in a virtual machine (see newSession)
].join(FIELD_SEP);
// Sep-free fields (id/index/active) lead so they parse at fixed positions; cwd takes one
// slot; window_name is LAST so it can be reconstructed greedily even if it contains the
// separator (tmux auto-rename / a CLI rename can produce arbitrary names — see parseWindows).
const F_WIN = [
  "#{window_id}",
  "#{window_index}",
  "#{window_active}",
  "#{pane_current_path}",
  "#{window_name}",
].join(FIELD_SEP);

// Command builders. `q` single-quotes a pre-validated (NAME_RE) token.
const q = (s: string) => `'${s}'`;

// POSIX shell single-quote escaper for values that CANNOT be whitelisted — currently only a
// directory path (slashes/spaces/quotes are all legal). Wrap in single quotes and turn each
// embedded ' into '\'' so the value is inert no matter what it contains. Use `q` for tokens
// that have already passed NAME_RE; reserve `sq` for free-form strings like paths.
export const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

// tmux expands FORMATS in some arguments (e.g. `-c start-directory`), and `#(cmd)` in a format
// RUNS cmd. A free-form value that must reach tmux literally (a path — a cloned repo can contain
// a dir named "#(…)") gets every '#' doubled, tmux's escape for a literal '#'. Wrap in sq() too.
const fmtLiteral = (s: string) => s.replace(/#/g, "##");

/**
 * What a terminal in a virtual machine runs: `vm ssh`, again for as long as it ends as ssh does
 * when it has no connection (status 255: the machine is stopped, still starting, or was cut
 * off). Then the terminal stays, with what was on it and one line that says how to go on,
 * instead of vanishing with the reason. Any other end (`exit`, Ctrl-D) closes it as usual.
 * `machine` is pre-validated (MACHINE_RE). Run through `sh`, whatever the user's login shell is;
 * the escaped `$?` and the quotes inside are for that login shell, which tmux runs this with.
 */
const machineShell = (machine: string) =>
  `exec sh -c "while :; do vm ssh ${machine}; [ \\$? -eq 255 ] || break; ` +
  `printf '\\n[Not connected to ${machine}. Enter: try again. Ctrl-D: close.] '; ` +
  `read -r _ || break; done"`;

export const tmux = {
  listSessions: () => `tmux list-sessions -F '${F_SESS}' 2>/dev/null || true`,
  listWindows: (session: string) =>
    `tmux list-windows -t ${q(session)} -F '${F_WIN}' 2>/dev/null || true`,
  /**
   * A new workspace. With `machine` (pre-validated against MACHINE_RE) it lives in that virtual
   * machine: its first window, and through `default-command` every later one, runs `vm ssh`
   * (see machineShell) instead of a shell, and the session carries the machine's name in a user option that
   * listSessions reads back. It stays an ordinary session on the host, so ownership, naming,
   * limits and layouts work unchanged, and the machine's login key never leaves the host.
   */
  newSession: (session: string, machine?: string) =>
    `tmux new-session -d -s ${q(session)}` +
    (machine
      ? ` ${sq(machineShell(machine))} \\; set-option -t ${q(session)} default-command ${sq(machineShell(machine))}` +
        ` \\; set-option -t ${q(session)} @machine ${q(machine)}`
      : ""),
  killSession: (session: string) => `tmux kill-session -t ${q(session)}`,
  // `startDir` (a split's source-pane cwd) opens the new window there via -c. tmux-derived but
  // free-form: fmtLiteral keeps tmux from expanding it as a format, sq() from shell breakout.
  newWindow: (session: string, name?: string, startDir?: string) =>
    `tmux new-window -t ${q(session)} ${name ? `-n ${q(name)} ` : ""}` +
    `${startDir ? `-c ${sq(fmtLiteral(startDir))} ` : ""}-P -F '#{window_id}'`,
  killWindow: (windowId: string) => `tmux kill-window -t ${q(windowId)}`,

  /**
   * Create a (detached) grouped viewer session sharing `base`'s windows, pointed at the
   * target window index. `destroy-unattached` must NOT be set here: tmux destroys a detached,
   * never-attached session immediately when that option is on, which would break the
   * subsequent `attach` ("can't find session") — viewerAttach arms it once attached. Run via
   * ssh exec (no pty); `\;` reaches tmux as a command separator.
   */
  viewerCreate: (base: string, viewer: string, windowIndex: number) =>
    `tmux new-session -d -t ${q(base)} -s ${q(viewer)} \\; ` +
    // `mouse on` (per-viewer, NOT global) so the web client's wheel scrolls tmux scrollback
    // instead of the alt-screen sending cursor-up to the shell. Isolated to this throwaway
    // viewer session, so the user's own CLI `tmux attach` to the base session is unaffected.
    `set-option -t ${q(viewer)} mouse on \\; ` +
    // The page has its own tabs: tmux's status line would repeat them and show the viewer's name.
    `set-option -t ${q(viewer)} status off \\; ` +
    `select-window -t ${q(`${viewer}:${windowIndex}`)}`,

  /**
   * Attach to the viewer interactively — run via an ssh pty channel; this is the stream.
   * `destroy-unattached` is armed only AFTER the attach, in the same command sequence, so tmux
   * itself reaps the viewer when the channel dies — even when the gateway can no longer exec a
   * cleanup (sign-out, idle/TTL expiry, gateway restart, network drop). The gateway's explicit
   * killViewer still covers the normal detach path and never-attached viewers.
   */
  viewerAttach: (viewer: string) =>
    `tmux attach -t ${q(viewer)} \\; set-option -t ${q(viewer)} destroy-unattached on`,

  killSessionQuiet: (session: string) => `tmux kill-session -t ${q(session)} 2>/dev/null || true`,

  /**
   * One-time, per-connection global tmux server config (idempotent; needs a running server,
   * which openViewer's caller has just confirmed). Two concerns, one round-trip:
   *
   * 1. Clipboard (OSC 52): `allow-passthrough on` unblocks the tmux DCS wrapper apps use
   *    under $TMUX (e.g. Claude Code, neovim); `set-clipboard on` forwards their OSC 52 to
   *    the attached terminal (our pty -> WebSocket -> xterm, where the clipboard addon writes
   *    the browser clipboard).
   * 2. Mouse trims: the viewer runs with `mouse on` (so the wheel scrolls scrollback), but we
   *    do NOT want tmux's plain-drag-to-copy (it auto-copies) or its right-click menu. Native
   *    selection is done instead via modifier+drag in xterm (Option on macOS / Shift else) ->
   *    Cmd/Ctrl+C. These unbinds are server-global but only *observable* where mouse is on —
   *    i.e. our viewer; a user's own CLI sessions are mouse-off so the bindings never fire.
   *    The wheel bindings (WheelUp/DownPane) are left intact.
   */
  configureServer: () =>
    `tmux set-option -g allow-passthrough on \\; set-option -g set-clipboard on` +
    ` \\; unbind-key -n MouseDrag1Pane \\; unbind-key -n MouseDown3Pane`,
};

// --------------------------- parsers ---------------------------

export function parseSessions(out: string): SessionInfo[] {
  return out
    .split("\n")
    .map((l) => l.replace(/\r$/, ""))
    .filter((l) => l.trim().length > 0)
    .map((line) => {
      const parts = line.split(FIELD_SEP);
      return {
        id: parts[0] ?? "",
        name: parts[1] ?? "",
        windows: Number(parts[2]) || 0,
        created: Number(parts[3]) || 0,
        ...(parts[4] ? { machine: parts[4] } : {}),
      };
    })
    .filter((s) => s.id && s.name);
}

export function parseWindows(out: string): WindowInfo[] {
  return out
    .split("\n")
    .map((l) => l.replace(/\r$/, ""))
    .filter((l) => l.trim().length > 0)
    .map((line) => {
      const parts = line.split(FIELD_SEP);
      // id/index/active/cwd occupy fixed leading slots (none contain the separator in
      // practice — a "|" in a directory path is legal but vanishingly rare); window_name is
      // greedy-to-end so it survives even when it contains the separator.
      const id = parts[0] ?? "";
      const index = Number(parts[1]) || 0;
      const active = parts[2] === "1";
      const cwd = parts[3] ?? "";
      const name = parts.slice(4).join(FIELD_SEP);
      return { id, index, name, cwd, active };
    })
    .filter((w) => w.id);
}
