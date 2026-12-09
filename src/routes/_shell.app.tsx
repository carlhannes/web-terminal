import { createFileRoute } from "@tanstack/react-router";

// The terminals. The frame (`_shell.tsx`) draws them itself, on every page, so this route
// only says that they are what is showing.
export const Route = createFileRoute("/_shell/app")({
  head: () => ({ meta: [{ title: "Web Terminal" }] }),
  component: () => null,
  ssr: false,
});
