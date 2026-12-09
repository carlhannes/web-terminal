import { useEffect, useRef, useState, type ReactNode } from "react";
import type RFB from "@novnc/novnc";

import { Button } from "@/components/ui/Button";
import { gatewayWsUrl } from "@/lib/terminal-gateway";
import { vmCall, VmError, type Machine, type Screen } from "@/lib/vm";

// A machine's screen: noVNC draws it, the gateway carries the VNC stream (server/vnc-bridge.ts).
// Shown as a tab in a workspace in the machine, or on a browser tab of its own.

type Phase = { is: "connecting" } | { is: "connected" } | { is: "ended"; why: string };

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
  const screen = useRef<RFB | null>(null);
  const [phase, setPhase] = useState<Phase>({ is: "connecting" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let gone = false;
    setPhase({ is: "connecting" });
    // Loaded on demand: only a screen needs the VNC client.
    void import("@novnc/novnc").then(({ default: Rfb }) => {
      if (gone || !holder.current) return;
      const path = `/vnc/${encodeURIComponent(name)}${which === "console" ? "" : `/${which}`}`;
      const rfb = new Rfb(holder.current, gatewayWsUrl(path));
      rfb.scaleViewport = true;
      rfb.background = "#000";
      rfb.addEventListener("connect", () => {
        setPhase({ is: "connected" });
        rfb.focus();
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
  }, [name, which, attempt]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-black text-foreground">
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border bg-card px-3 py-1">
        {lead}
        <span role="status" className="text-sm text-muted-foreground">
          {phase.is === "connecting" && "Connecting to the screen…"}
          {phase.is === "connected" && "Click the screen to use it; click outside it to stop."}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {phase.is === "connected" && (
            <Button onClick={() => screen.current?.sendCtrlAltDel()}>Send Ctrl+Alt+Del</Button>
          )}
          {trail}
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        <div ref={holder} className="h-full w-full" />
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
