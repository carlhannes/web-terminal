import { useId, type ReactNode } from "react";

/** One titled part of the machine page. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className="mt-6 rounded-lg border border-border bg-card p-4 sm:p-5"
    >
      <h2 id={id} className="text-base font-semibold">
        {title}
      </h2>
      <div className="mt-3 flex flex-col gap-4 text-sm">{children}</div>
    </section>
  );
}
