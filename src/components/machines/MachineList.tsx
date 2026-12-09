import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { formatBytes, type Machine } from "@/lib/vm";

import { POWER, power, powerFor, type Power } from "./power";
import { StateLabel } from "./StateLabel";
import { useAction } from "./useAction";

// A table from `md` up. Narrower, each row stacks: name and action on the first line, the
// state under it, then the facts in a line, each led by its column's name.
const head = "px-4 py-2 font-medium";
const cell = "px-4 py-2.5 max-md:p-0";

interface Props {
  machines: Machine[];
  onChanged: () => Promise<void>;
}

export function MachineList({ machines, onChanged }: Props) {
  return (
    <div className="mt-4 overflow-x-auto rounded-lg border border-border bg-card">
      <table className="w-full text-left text-sm max-md:block">
        <thead className="text-xs text-muted-foreground max-md:sr-only">
          <tr>
            <th scope="col" className={head}>
              Name
            </th>
            <th scope="col" className={head}>
              State
            </th>
            <th scope="col" className={head}>
              CPUs
            </th>
            <th scope="col" className={head}>
              Memory
            </th>
            <th scope="col" className={head}>
              Disk
            </th>
            <th scope="col" className={head}>
              Address
            </th>
            <th scope="col" className={head}>
              GPUs
            </th>
            <th scope="col" className={head}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody className="max-md:block">
          {machines.map((m) => (
            <MachineRow key={m.name} machine={m} onChanged={onChanged} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

const none = <span className="text-muted-foreground">none</span>;

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <td className={`${cell} whitespace-nowrap max-md:order-4`}>
      {/* aria-hidden: a screen reader has the column's header. */}
      <span aria-hidden className="mr-1.5 text-muted-foreground md:hidden">
        {label}
      </span>
      {children}
    </td>
  );
}

function MachineRow({
  machine: m,
  onChanged,
}: {
  machine: Machine;
  onChanged: Props["onChanged"];
}) {
  const { pending, error, run, clearError } = useAction<Power>();
  const action = powerFor(m.state)[0];
  const label = pending ? POWER[pending].pending : POWER[action].label;
  return (
    <>
      <tr className="border-t border-border max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-4 max-md:gap-y-1 max-md:px-4 max-md:py-3 max-md:first:border-t-0">
        <th
          scope="row"
          className={`${cell} font-medium max-md:order-1 max-md:min-w-0 max-md:flex-1`}
        >
          <Link
            to="/machines/$name"
            params={{ name: m.name }}
            className="underline underline-offset-4 md:whitespace-nowrap"
          >
            {m.name}
          </Link>
          {m.last?.backup?.ok === false && (
            <span className="ml-3 inline-flex items-center gap-1 text-xs font-normal whitespace-nowrap text-amber-300">
              <TriangleAlert size={14} aria-hidden /> Last backup failed
            </span>
          )}
        </th>
        <td className={`${cell} max-md:order-3 max-md:basis-full`}>
          <StateLabel state={m.state} />
        </td>
        <Fact label="CPUs">{m.cpus}</Fact>
        <Fact label="Memory">{formatBytes(m.memory)}</Fact>
        <Fact label="Disk">
          {formatBytes(m.used)} of {formatBytes(m.disk)}
        </Fact>
        <Fact label="Address">{m.ip ?? none}</Fact>
        <Fact label="GPUs">{m.gpus.length || none}</Fact>
        <td className={`${cell} text-right max-md:order-2`}>
          <Button
            busy={pending !== null}
            aria-label={`${label} ${m.name}`}
            onClick={() =>
              void run(action, async () => {
                await power(m.name, action);
                await onChanged();
              })
            }
          >
            {label}
          </Button>
        </td>
      </tr>
      {error && (
        <tr className="max-md:block">
          <td colSpan={8} className="px-4 pb-3 max-md:block">
            <Notice onDismiss={clearError}>{error}</Notice>
          </td>
        </tr>
      )}
    </>
  );
}
