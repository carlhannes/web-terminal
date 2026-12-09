import { Link } from "@tanstack/react-router";

/** The host has no VM API for this login (vm-proxy.ts answers 404). */
export function NoVmApi() {
  return (
    <div className="max-w-prose">
      <h1 className="text-xl font-semibold tracking-tight">No machines to manage</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        Either this host has no machines set up, or your user is not allowed to manage them.
      </p>
      <p className="mt-4 text-sm">
        <Link to="/app" className="font-medium underline underline-offset-4">
          Go to the terminals
        </Link>
      </p>
    </div>
  );
}
