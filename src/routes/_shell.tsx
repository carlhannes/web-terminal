import { createFileRoute, Outlet, useMatch } from "@tanstack/react-router";

import { Workspaces } from "@/components/terminal/Workspaces";

// The frame every signed-in page shares: the rail of workspaces, and beside it the terminals
// (`/app`) or another page (the machines). One component stays mounted across them, so going
// to a page and back neither drops nor redraws a terminal.
export const Route = createFileRoute("/_shell")({
  component: Shell,
  ssr: false,
});

function Shell() {
  const onTerminals = useMatch({ from: "/_shell/app", shouldThrow: false }) !== undefined;
  return <Workspaces page={onTerminals ? undefined : <Outlet />} />;
}
