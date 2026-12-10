import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type RFB from "@novnc/novnc";

import { Button } from "@/components/ui/Button";
import { gatewayWsUrl } from "@/lib/terminal-gateway";
import { vmCall, VmError, type Machine, type Screen } from "@/lib/vm";

// A machine's screen: noVNC draws it, the gateway carries the VNC stream (server/vnc-bridge.ts).
// Shown as a tab in a workspace in the machine, or on a browser tab of its own.

type Phase = { is: "connecting" } | { is: "connected" } | { is: "ended"; why: string };

/**
 * The sizes a screen can have. "auto" follows the room the screen has in the browser window, in CSS
 * pixels: a window on a 2x display asks for half its device pixels, not a screen twice as big.
 */
const SIZES = ["auto", "1280x720", "1600x900", "1920x1080", "2560x1440"];

/** How long the room must stay the same before the screen follows it: one resize per drag, not one per step. */
const SETTLE_MS = 400;

/** The size chosen for a screen, kept in this browser. Auto unless something else was chosen. */
const sizeKey = (name: string, screen: string) => `web-terminal:screen-size:${name}/${screen}`;
function chosenSize(name: string, screen: string): string {
  try {
    const kept = localStorage.getItem(sizeKey(name, screen));
    return kept && SIZES.includes(kept) ? kept : "auto";
  } catch {
    return "auto"; // storage refused (a private window, say)
  }
}

/** Why there is no picture: ask the VM API, since a closed socket does not say. */
async function whyEnded(name: string, screen: string): Promise<string> {
  try {
    const m = await vmCall<Machine>("GET", `/machines/${encodeURIComponent(name)}`);
    if (m.state !== "running") return `${name} is ${m.state}. Start it to see its screens.`;
    if (screen === "console") {
      if (!m.display)
        return `${name} has no console. It can get one in its settings, while it is stopped.`;
    } else {
      const there = await vmCall<Screen[]>("GET", `/machines/${encodeURIComponent(name)}/screens`);
      if (!there.some((s) => String(s.n) === screen))
        return `Screen ${screen} is no longer there: it was removed in the machine.`;
    }
    return "The connection to the screen was lost.";
  } catch (e) {
    if (e instanceof VmError && e.status === 404) return `There is no machine called ${name}.`;
    return (e as Error).message;
  }
}

interface Props {
  name: string;
  /** "console" (the machine's own screen, the default) or a screen's number. */
  screen?: string;
  /** The start of the bar above the screen: the way back, on a page of its own. */
  lead?: ReactNode;
  /** The end of the bar. */
  trail?: ReactNode;
}

export function MachineScreen({ name, screen: which = "console", lead, trail }: Props) {
  const holder = useRef<HTMLDivElement>(null);
  const room = useRef<HTMLDivElement>(null);
  const screen = useRef<RFB | null>(null);
  const [phase, setPhase] = useState<Phase>({ is: "connecting" });
  const [attempt, setAttempt] = useState(0);
  // The console is the machine's own screen: its size is the machine's business. A screen can be sized.
  const sizable = which !== "console";
  const [size, setSize] = useState(() => (sizable ? chosenSize(name, which) : "auto"));
  const sizeNow = useRef(size);
  sizeNow.current = size;
  const [sizeError, setSizeError] = useState<string | null>(null);
  // The holder takes the room's size only once the room has kept it for SETTLE_MS. noVNC watches the
  // holder, so dragging a window's edge asks the machine for one new size, at the end.
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    const el = room.current;
    if (!el) return;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const measure = () => {
      // A room squeezed to nothing would ask the machine for a 0×0 screen.
      if (el.clientWidth > 0 && el.clientHeight > 0)
        setBox({ w: el.clientWidth, h: el.clientHeight });
    };
    const watch = new ResizeObserver(() => {
      clearTimeout(settle);
      settle = setTimeout(measure, SETTLE_MS);
    });
    measure();
    watch.observe(el);
    return () => {
      watch.disconnect();
      clearTimeout(settle);
    };
  }, []);

  /** A fixed size is the machine's to keep (it starts the screen with it), so it is set there. */
  const setFixedSize = useCallback(
    async (chosen: string) => {
      try {
        await vmCall("POST", `/machines/${encodeURIComponent(name)}/screen-size`, {
          screen: which,
          size: chosen,
        });
        setSizeError(null);
      } catch (e) {
        setSizeError(`The size did not change: ${(e as Error).message}`);
      }
    },
    [name, which],
  );

  function choose(next: string) {
    setSize(next);
    setSizeError(null);
    try {
      localStorage.setItem(sizeKey(name, which), next);
    } catch {
      // not kept, but still used while the page is open
    }
    const rfb = screen.current;
    if (rfb) rfb.resizeSession = next === "auto"; // turning it on asks for the room's size at once
    if (next !== "auto") void setFixedSize(next);
  }

  useEffect(() => {
    let gone = false;
    setPhase({ is: "connecting" });
    // Loaded on demand: only a screen needs the VNC client.
    void import("@novnc/novnc").then(({ default: Rfb }) => {
      if (gone || !holder.current) return;
      const path = `/vnc/${encodeURIComponent(name)}${which === "console" ? "" : `/${which}`}`;
      const rfb = new Rfb(holder.current, gatewayWsUrl(path));
      rfb.scaleViewport = true; // a screen bigger than the room is scaled down to fit
      rfb.resizeSession = sizable && sizeNow.current === "auto";
      rfb.background = "#000";
      rfb.addEventListener("connect", () => {
        setPhase({ is: "connected" });
        rfb.focus();
        // Someone else may have fitted the screen to their window since.
        if (sizable && sizeNow.current !== "auto") void setFixedSize(sizeNow.current);
      });
      rfb.addEventListener("disconnect", () => {
        screen.current = null;
        if (!gone) void whyEnded(name, which).then((why) => gone || setPhase({ is: "ended", why }));
      });
      screen.current = rfb;
    });
    return () => {
      gone = true;
      screen.current?.disconnect();
      screen.current = null;
    };
  }, [name, which, attempt, sizable, setFixedSize]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-black text-foreground">
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border bg-card px-3 py-1">
        {lead}
        <span role="status" className="text-sm text-muted-foreground">
          {phase.is === "connecting" && "Connecting to the screen…"}
          {phase.is === "connected" && "Click the screen to use it; click outside it to stop."}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {sizeError && (
            <span role="alert" className="text-sm text-destructive">
              {sizeError}
            </span>
          )}
          {sizable && phase.is === "connected" && (
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              Size
              <select
                value={size}
                onChange={(e) => choose(e.target.value)}
                className="min-h-9 rounded-md border border-input bg-background px-2 text-base text-foreground outline-none focus:border-ring"
              >
                {SIZES.map((s) => (
                  <option key={s} value={s}>
                    {s === "auto" ? "Auto: fit the window" : s.replace("x", " × ")}
                  </option>
                ))}
              </select>
            </label>
          )}
          {phase.is === "connected" && (
            <Button onClick={() => screen.current?.sendCtrlAltDel()}>Send Ctrl+Alt+Del</Button>
          )}
          {trail}
        </div>
      </div>
      <div ref={room} className="relative min-h-0 flex-1 overflow-hidden">
        <div
          ref={holder}
          className={box ? undefined : "h-full w-full"}
          style={box ? { width: box.w, height: box.h } : undefined}
        />
        {phase.is === "ended" && (
          <div
            role="alert"
            className="absolute inset-0 flex flex-col items-center justify-center gap-4 p-6 text-center"
          >
            <p className="max-w-md text-sm">{phase.why}</p>
            <Button variant="primary" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
