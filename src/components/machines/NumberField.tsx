import type { ReactNode } from "react";

import { Field, inputClass } from "@/components/ui/Field";

interface Props {
  label: string;
  hint?: ReactNode;
  value: string;
  min: number;
  onChange: (value: string) => void;
}

/** A whole number. The browser itself refuses to submit an empty or too small one. */
export function NumberField({ label, hint, value, min, onChange }: Props) {
  return (
    <Field label={label} hint={hint}>
      <input
        type="number"
        inputMode="numeric"
        required
        min={min}
        step={1}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={inputClass}
      />
    </Field>
  );
}
