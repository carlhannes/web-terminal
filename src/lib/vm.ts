import { useCallback, useEffect, useRef, useState } from "react";

import { gatewayHttpBase } from "@/lib/terminal-gateway";

// Client for the OPTIONAL virtual-machine pages: the gateway passes `/vm/*` on to the host's
// VM API (server/vm-proxy.ts). A host without it answers 404, and the app hides these pages.

export interface Schedule {
  /** Hours between scheduled snapshots; 0 = none. */
  snapshot_every: number;
  snapshot_keep: number;
  backup: boolean;
  full_day: string;
  keep_fulls: number;
}

/** How the last scheduled snapshot or backup went. */
export interface LastRun {
  at: number;
  ok: boolean;
  error?: string;
}

export interface Machine {
  name: string;
  state: string; // "running" | "stopped" | "paused" | …
  cpus: number;
  /** Bytes. */
  memory: number;
  disk: number;
  used: number;
  ip: string | null;
  autostart: boolean;
  /** Made by the host's `vm` tool. Others can be started and stopped, but not changed. */
  ours: boolean;
  /** PCI addresses of the GPU slices it has now (a stopped machine may name old ones, or none). */
  gpus: string[];
  /**
   * The GPU slices it wants, in GiB each: given when it starts, out of the room the running machines
   * leave; a stopped machine holds none. null: not known (not made by vm, or not kept yet).
   */
  gpus_wanted?: number[] | null;
  /** null: no screen. port null: it has one, but is not running. */
  display: { port: number | null } | null;
  schedule?: Schedule;
  last?: { snapshot?: LastRun; backup?: LastRun };
  /** The extras it got. null: not known (made before the host kept the list). */
  opts?: string[] | null;
  /** Its keyboard layout, like se (null: not known, made before the host kept it). */
  keyboard?: string | null;
}

/**
 * The extra that installs the driver for a GPU slice in a machine, on a host that has it under
 * this name. A machine with a GPU and without it is told to install it.
 */
export const GPU_DRIVER_EXTRA = "nvidia";

/** A graphical screen inside a machine (the extra `screens`; `desk` there). */
export interface Screen {
  /** 1 to 9: X display :10n in the machine. */
  n: number;
  name: string;
  size: string;
  /** Who made it ("" when not said). */
  by: string;
  created: number;
  running: boolean;
}

/** How a screen is called in the app: its name, unless that is only its number. */
export const screenTitle = (s: Pick<Screen, "n" | "name">) =>
  s.name === `screen-${s.n}` ? `Screen ${s.n}` : s.name;

export interface Host {
  cpus: number;
  memory: number;
  memory_available: number;
  memory_given: number;
  disk: number;
  disk_free: number;
  disk_promised: number;
}

export interface Snapshot {
  id: string;
  /** Unix seconds. */
  taken: number;
  label: string;
  kind: "manual" | "scheduled" | "before-restore";
  state: string;
}

export interface BackupPoint {
  /** The chain: a full copy and the nights of changes after it. */
  backup: string;
  point: number;
  taken: number;
  full: boolean;
  size: number;
}

export interface Gpus {
  /** GiB free per card (PCI address), counting only the running machines. */
  free_gib: Record<string, number>;
  /** Per card: what is free, and the one slice size it takes while some machine uses it. */
  cards?: { card: string; free_gib: number; only_gib: number | null }[];
}

export class VmError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** One call to the VM API. Throws VmError with the API's own reason. */
export async function vmCall<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: object,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${gatewayHttpBase()}/vm${path}`, {
      method,
      credentials: "include",
      ...(body
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
  } catch {
    throw new VmError(0, "Could not reach the server. Check the connection and try again.");
  }
  if (res.status === 401) {
    window.location.href = "/login"; // the login ended (idle, signed out elsewhere)
    throw new VmError(401, "You are signed out.");
  }
  const answer = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok)
    throw new VmError(res.status, sentence(answer.error ?? `The request failed (${res.status}).`));
  return answer as T;
}

/** The API's reasons have no full stop, and often start with a machine's name: keep its case. */
function sentence(text: string): string {
  const t = text.trim();
  return t + (/[.!?]$/.test(t) ? "" : ".");
}

export interface VmData<T> {
  /** The last good answer; kept while a later poll fails, so the page does not blank. */
  data: T | undefined;
  /** Why the last load failed (null when it worked). */
  error: string | null;
  /** The host has no VM API for this login. */
  missing: boolean;
  loading: boolean;
  reload: () => Promise<void>;
}

/**
 * Load `path` from the VM API and keep it fresh: again every `pollMs` (0 = never), when the
 * tab becomes visible, and on reload() after an action. `null` loads nothing.
 */
export function useVm<T>(path: string | null, pollMs = 0): VmData<T> {
  const [state, setState] = useState<Omit<VmData<T>, "reload">>({
    data: undefined,
    error: null,
    missing: false,
    loading: path !== null,
  });
  const latest = useRef(0);

  const reload = useCallback(async () => {
    if (path === null) return;
    const mine = ++latest.current;
    try {
      const data = await vmCall<T>("GET", path);
      if (mine === latest.current) setState({ data, error: null, missing: false, loading: false });
    } catch (e) {
      if (mine !== latest.current) return;
      const missing = e instanceof VmError && e.status === 404;
      setState((s) => ({ ...s, error: (e as Error).message, missing, loading: false }));
    }
  }, [path]);

  useEffect(() => {
    void reload();
    const onVisible = () => document.visibilityState === "visible" && void reload();
    document.addEventListener("visibilitychange", onVisible);
    const timer = pollMs
      ? setInterval(() => document.visibilityState === "visible" && void reload(), pollMs)
      : undefined;
    const counter = latest;
    return () => {
      counter.current++; // drop an answer that arrives after unmount or a path change
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(timer);
    };
  }, [reload, pollMs]);

  return { ...state, reload };
}

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB"];

/** 8589934592 -> "8 GiB". */
export function formatBytes(bytes: number): string {
  let n = bytes;
  let unit = 0;
  while (n >= 1024 && unit < UNITS.length - 1) {
    n /= 1024;
    unit++;
  }
  return `${n >= 100 || Number.isInteger(n) ? Math.round(n) : n.toFixed(1)} ${UNITS[unit]}`;
}

/** Unix seconds -> the viewer's local date and time. */
export function formatTime(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}
