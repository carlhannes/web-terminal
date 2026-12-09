import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/")({
  beforeLoad: () => {
    // The app sends a visitor without a login on to /login; one with a login stays signed in.
    throw redirect({ to: "/app" });
  },
});
