import { vmCall, type Machine } from "@/lib/vm";

export const POWER = {
  start: { label: "Start", pending: "Starting…" },
  stop: { label: "Stop", pending: "Stopping…" },
  reboot: { label: "Reboot", pending: "Rebooting…" },
  pause: { label: "Pause", pending: "Pausing…" },
  resume: { label: "Resume", pending: "Resuming…" },
} as const;

export type Power = keyof typeof POWER;

const BY_STATE: Record<string, Power[]> = {
  running: ["stop", "reboot", "pause"],
  stopped: ["start"],
  paused: ["resume"],
};

/** The power actions that fit a state, the likeliest first. A state we do not know (crashed, …) can at least be started. */
export const powerFor = (state: string): Power[] => BY_STATE[state] ?? ["start"];

export const power = (name: string, action: Power) =>
  vmCall<Machine>("POST", `/machines/${name}/${action}`);
