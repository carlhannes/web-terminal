import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";

import { MachineScreen } from "@/components/machines/MachineScreen";

// A machine's screen on a browser tab of its own: for a second monitor, and for machines made
// by another tool, which cannot have a workspace. Usually a screen is a tab in a workspace.
export const Route = createFileRoute("/machines/$name_/screen")({
  // `?n=2`: screen 2 in the machine; without it, its console.
  validateSearch: (search: Record<string, unknown>): { n?: string } =>
    /^[1-9]$/.test(String(search.n ?? "")) ? { n: String(search.n) } : {},
  head: ({ params }) => ({ meta: [{ title: `${params.name} screen — Web Terminal` }] }),
  component: ScreenPage,
  ssr: false,
});

function ScreenPage() {
  const { name } = Route.useParams();
  const { n } = Route.useSearch();
  return (
    <div className="h-svh">
      <MachineScreen
        name={name}
        screen={n}
        lead={
          <Link
            to="/machines/$name"
            params={{ name }}
            className="flex items-center gap-1.5 rounded-md px-2 py-1 font-mono text-sm hover:bg-accent"
          >
            <ArrowLeft size={14} aria-hidden /> {name}
          </Link>
        }
      />
    </div>
  );
}
