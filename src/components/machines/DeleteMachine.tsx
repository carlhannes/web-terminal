import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { vmCall } from "@/lib/vm";

import { ConfirmAction } from "./ConfirmAction";
import { Section } from "./Section";

export function DeleteMachine({ name, onDeleted }: { name: string; onDeleted: () => void }) {
  const [ask, setAsk] = useState(false);
  return (
    <Section title="Delete">
      <Button variant="danger" className="self-start" onClick={() => setAsk(true)}>
        Delete {name}…
      </Button>
      <ConfirmAction
        open={ask}
        title={`Delete ${name}?`}
        confirmLabel={`Delete ${name}`}
        danger
        typeToConfirm={name}
        action={async () => {
          await vmCall("DELETE", `/machines/${name}`);
          onDeleted();
        }}
        onClose={() => setAsk(false)}
      >
        <p>
          The machine, its disk and its snapshots are deleted. Its backups on the backup disk are
          kept.
        </p>
      </ConfirmAction>
    </Section>
  );
}
