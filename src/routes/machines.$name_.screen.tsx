import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import type RFB from "@novnc/novnc";

import { Button } from "@/components/ui/Button";
import { gatewayWsUrl } from "@/lib/terminal-gateway";
import { vmCall, VmError, type Machine } from "@/lib/vm";

// A machine's screen, in a browser tab of its own (open several to watch several machines).
// noVNC draws it; the gateway carries the VNC stream (server/vnc-bridge.ts).
export const Route = createFileRoute("/machines/$name_/screen")({
  head: ({ params }) => ({ meta: [{ title: `${params.name} screen — Web Terminal` }] }),
  component: ScreenPage,
  ssr: false,
});

type Phase = { is: "connecting" } | { is: "connected" } | { is: "ended"; why: string };

/** Why there is no picture: ask the VM API, since a closed socket does not say. */
async function whyEnded(name: string): Promise<string> {
  try {
    const m = await vmCall<Machine>("GET", `/machines/${encodeURIComponent(name)}`);
    if (!m.display) return `${name} has no screen. Give it one on its page.`;
    if (m.state !== "running") return `${name} is ${m.state}. Start it to see its screen.`;
    return "The connection to the screen was lost.";
  } catch (e) {
    if (e instanceof VmError && e.status === 404) return `There is no machine called ${name}.`;
    return (e as Error).message;
  }
}

function ScreenPage() {
  const { name } = Route.useParams();
  const holder = useRef<HTMLDivElement>(null);
  const screen = useRef<RFB | null>(null);
  const [phase, setPhase] = useState<Phase>({ is: "connecting" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let gone = false;
    setPhase({ is: "connecting" });
    // Loaded on demand: only this page needs the VNC client.
    void import("@novnc/novnc").then(({ default: Rfb }) => {
      if (gone || !holder.current) return;
      const rfb = new Rfb(holder.current, gatewayWsUrl(`/vnc/${encodeURIComponent(name)}`));
      rfb.scaleViewport = true;
      rfb.background = "#000";
      rfb.addEventListener("connect", () => {
        setPhase({ is: "connected" });
        rfb.focus();
      });
      rfb.addEventListener("disconnect", () => {
        screen.current = null;
        if (!gone) void whyEnded(name).then((why) => gone || setPhase({ is: "ended", why }));
      });
      screen.current = rfb;
    });
    return () => {
      gone = true;
      screen.current?.disconnect();
      screen.current = null;
    };
  }, [name, attempt]);

  return (
    <div className="flex h-svh flex-col bg-black text-foreground">
      <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border bg-card px-3 py-1.5">
        <Link
          to="/machines/$name"
          params={{ name }}
          className="flex items-center gap-1.5 rounded-md px-2 py-1 font-mono text-sm hover:bg-accent"
        >
          <ArrowLeft size={14} aria-hidden /> {name}
        </Link>
        <span role="status" className="text-sm text-muted-foreground">
          {phase.is === "connecting" && "Connecting to the screen…"}
          {phase.is === "connected" && "Connected. Click the screen to type in it."}
        </span>
        {phase.is === "connected" && (
          <Button className="ml-auto" onClick={() => screen.current?.sendCtrlAltDel()}>
            Send Ctrl+Alt+Del
          </Button>
        )}
      </header>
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
