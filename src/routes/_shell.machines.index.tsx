import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";

import { MachineList } from "@/components/machines/MachineList";
import { NewMachineForm } from "@/components/machines/NewMachineForm";
import { NoVmApi } from "@/components/machines/NoVmApi";
import { StaleNotice } from "@/components/machines/StaleNotice";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { formatBytes, useVm, type Host, type Machine } from "@/lib/vm";

export const Route = createFileRoute("/_shell/machines/")({
  head: () => ({ meta: [{ title: "Machines — Web Terminal" }] }),
  // `?new` opens the form at once: where "New machine…" in the workspace menu leads.
  validateSearch: (search: Record<string, unknown>): { new?: boolean } =>
    search.new ? { new: true } : {},
  component: MachinesPage,
  ssr: false,
});

function MachinesPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const list = useVm<{ machines: Machine[]; host: Host }>("/machines", 5000);
  // "closed": the form was open and is closed again, so the focus goes back to its button.
  const [form, setForm] = useState<"never" | "open" | "closed">(search.new ? "open" : "never");
  useEffect(() => {
    if (search.new) setForm("open");
  }, [search.new]);
  // Creating takes a minute or two. Whoever went elsewhere meanwhile is not pulled back here.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  if (list.missing) return <NoVmApi />;

  const { data } = list;
  return (
    <>
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold tracking-tight">Machines</h1>
        {form !== "open" && (
          <Button variant="primary" autoFocus={form === "closed"} onClick={() => setForm("open")}>
            <Plus size={16} aria-hidden /> New machine
          </Button>
        )}
      </div>
      {data && (
        <p className="mt-1 text-sm text-muted-foreground">
          The host has {data.host.cpus} CPUs, {formatBytes(data.host.memory_available)} of{" "}
          {formatBytes(data.host.memory)} memory available and {formatBytes(data.host.disk_free)} of{" "}
          {formatBytes(data.host.disk)} disk free.
        </p>
      )}
      {form === "open" && (
        <NewMachineForm
          taken={data?.machines.map((m) => m.name) ?? []}
          onCancel={() => setForm("closed")}
          onCreated={(name) =>
            here.current && void navigate({ to: "/machines/$name", params: { name } })
          }
        />
      )}
      {list.error && !data && (
        <Notice className="mt-4">
          <p>The machines could not be loaded. {list.error}</p>
          <Button className="mt-2" onClick={() => void list.reload()}>
            Try again
          </Button>
        </Notice>
      )}
      {list.loading && <p className="mt-4 text-sm text-muted-foreground">Loading the machines…</p>}
      {data &&
        (data.machines.length > 0 ? (
          <MachineList machines={data.machines} onChanged={list.reload} />
        ) : (
          <p className="mt-4 text-sm text-muted-foreground">There are no machines yet.</p>
        ))}
      {list.error && data && <StaleNotice error={list.error} onRetry={() => void list.reload()} />}
    </>
  );
}
