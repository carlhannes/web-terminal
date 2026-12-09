import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { LogOut, TerminalSquare } from "lucide-react";

import { signOut } from "@/lib/session";

const link =
  "rounded-md px-2.5 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground";
const here = { className: `${link} bg-accent !text-foreground`, "aria-current": "page" as const };

/**
 * Frame of the pages beside the terminals: where you are, the way back, and sign out. (The
 * terminal page keeps its own bar: every pixel there belongs to the terminals.)
 */
export function AppPage({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-svh bg-background text-foreground">
      <header className="border-b border-border bg-card">
        <nav aria-label="Main" className="mx-auto flex max-w-5xl items-center gap-1 px-4 py-2">
          <TerminalSquare size={18} className="mr-2 shrink-0" aria-hidden />
          <Link to="/app" className={link} activeProps={here}>
            Terminals
          </Link>
          <Link to="/machines" className={link} activeProps={here} activeOptions={{ exact: false }}>
            Machines
          </Link>
          <button
            type="button"
            onClick={() => void signOut()}
            className={`${link} ml-auto flex items-center gap-1.5`}
          >
            <LogOut size={14} aria-hidden /> Sign out
          </button>
        </nav>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-6">{children}</main>
    </div>
  );
}
