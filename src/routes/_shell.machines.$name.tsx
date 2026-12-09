import type { ReactNode } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";

import { Backups } from "@/components/machines/Backups";
import { DeleteMachine } from "@/components/machines/DeleteMachine";
import { NoVmApi } from "@/components/machines/NoVmApi";
import { PowerControls } from "@/components/machines/PowerControls";
import { WorkRow } from "@/components/machines/WorkRow";
import { ScheduleForm } from "@/components/machines/ScheduleForm";
import { Settings } from "@/components/machines/Settings";
import { Screens } from "@/components/machines/Screens";
import { Snapshots } from "@/components/machines/Snapshots";
import { StaleNotice } from "@/components/machines/StaleNotice";
import { StateLabel } from "@/components/machines/StateLabel";
import { Notice } from "@/components/ui/Notice";
import {
  formatBytes,
  formatTime,
  useVm,
  type LastRun,
  type Machine,
  type Snapshot,
} from "@/lib/vm";

export const Route = createFileRoute("/_shell/machines/$name")({
  head: ({ params }) => ({ meta: [{ title: `${params.name} — Machines — Web Terminal` }] }),
  component: MachinePage,
  ssr: false,
});

function MachinePage() {
  const { name } = Route.useParams();
  // The key: another machine starts from nothing, not from this one's data.
  return <MachineView key={name} name={name} />;
}

const listLink = (
  <Link to="/machines" className="font-medium underline underline-offset-4">
    All machines
  </Link>
);

function MachineView({ name }: { name: string }) {
  const machine = useVm<Machine>(`/machines/${name}`, 5000);
  // A 404 is either "no such machine" or "no VM API for this login"; the list tells which.
  const list = useVm<unknown>(machine.missing ? "/machines" : null);

  if (machine.missing) {
    if (list.missing) return <NoVmApi />;
    if (!list.data) return <p className="text-sm text-muted-foreground">Loading {name}…</p>;
    return (
      <div className="space-y-3 text-sm">
        <h1 className="text-xl font-semibold tracking-tight">There is no machine called {name}</h1>
        <p className="text-muted-foreground">It may have been deleted.</p>
        <p>{listLink}</p>
      </div>
    );
  }

  const m = machine.data;
  if (!m)
    return machine.error ? (
      <div className="space-y-3 text-sm">
        <Notice>
          {name} could not be loaded. {machine.error}
        </Notice>
        <p>{listLink}</p>
      </div>
    ) : (
      <p className="text-sm text-muted-foreground">Loading {name}…</p>
    );

  return (
    <>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h1 className="text-xl font-semibold tracking-tight">{m.name}</h1>
        {/* role=status: a change of state is read out, e.g. when a stop has finished. */}
        <p role="status" className="text-sm">
          <StateLabel state={m.state} />
        </p>
      </div>
      <PowerControls machine={m} onChanged={machine.reload} />
      <WorkRow machine={m} />
      {/* How it is now. What can be changed is further down. */}
      <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-4">
        <Fact label="Address">{m.ip ?? "none"}</Fact>
        <Fact label="CPUs">{m.cpus}</Fact>
        <Fact label="Memory">{formatBytes(m.memory)}</Fact>
        <Fact label="Disk">
          {formatBytes(m.used)} used of {formatBytes(m.disk)}
        </Fact>
        <Fact label="GPUs">{m.gpus.length || "none"}</Fact>
        <Fact label="Console">{m.display ? "yes" : "none"}</Fact>
        {m.ours && <Fact label="Keyboard">{m.keyboard ?? "not recorded"}</Fact>}
        {m.ours && (
          <Fact label="Extras">
            {m.opts == null ? "not recorded" : m.opts.join(", ") || "none"}
          </Fact>
        )}
        <Fact label="Starts with the host">{m.autostart ? "yes" : "no"}</Fact>
        {m.ours && <Fact label="Last scheduled snapshot">{lastRun(m.last?.snapshot)}</Fact>}
        {m.ours && <Fact label="Last scheduled backup">{lastRun(m.last?.backup)}</Fact>}
      </dl>
      {m.ours ? (
        <OwnSections machine={m} reload={machine.reload} />
      ) : (
        <Notice kind="info" className="mt-6">
          {m.name} was made by another tool, so its settings, snapshots and backups are not managed
          here, and it cannot be deleted here.
        </Notice>
      )}
      {machine.error && <StaleNotice error={machine.error} onRetry={() => void machine.reload()} />}
    </>
  );
}

/** A scheduled run in a few words: when, and whether it failed. */
function lastRun(run?: LastRun) {
  if (!run) return "none yet";
  return run.ok ? (
    formatTime(run.at)
  ) : (
    <span className="text-destructive">failed {formatTime(run.at)}</span>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** What only a machine made by the host's own tool has, in the order of how often it is used. */
function OwnSections({ machine: m, reload }: { machine: Machine; reload: () => Promise<void> }) {
  const navigate = useNavigate();
  const snapshots = useVm<Snapshot[]>(`/machines/${m.name}/snapshots`);
  return (
    <>
      {m.state === "running" && <Screens machine={m} />}
      <Snapshots machine={m} snapshots={snapshots} onRestored={reload} />
      <Backups
        machine={m}
        onChanged={async () => {
          await Promise.all([reload(), snapshots.reload()]);
        }}
      />
      {m.schedule && <ScheduleForm name={m.name} schedule={m.schedule} onChanged={reload} />}
      <Settings machine={m} onChanged={reload} />
      <DeleteMachine name={m.name} onDeleted={() => void navigate({ to: "/machines" })} />
    </>
  );
}
