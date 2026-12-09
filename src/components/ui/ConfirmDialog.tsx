import { useEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "./Button";
import { Notice } from "./Notice";
import { inputClass } from "./Field";

interface Props {
  open: boolean;
  title: string;
  /** What will happen, in words: what is lost, what is kept. */
  children: ReactNode;
  /** Names the action ("Delete dev-1"), never a bare "OK". */
  confirmLabel: string;
  danger?: boolean;
  /** For what cannot be undone: the user types this (e.g. the machine's name) to go on. */
  typeToConfirm?: string;
  busy?: boolean;
  /** Why the action failed; the dialog stays open so it can be tried again. */
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * A question before an action that loses something. Built on the native <dialog>: it traps
 * focus, closes on Escape and returns focus to the button that opened it.
 */
export function ConfirmDialog(props: Props) {
  const { open, title, children, confirmLabel, danger, typeToConfirm, busy, error } = props;
  const ref = useRef<HTMLDialogElement>(null);
  const [typed, setTyped] = useState("");

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setTyped("");
      dialog.showModal();
    } else if (!open && dialog.open) dialog.close();
  }, [open]);

  const ready = !typeToConfirm || typed === typeToConfirm;
  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault(); // Escape: go through onCancel so `open` stays the single truth
        if (!busy) props.onCancel();
      }}
      className="m-auto w-[min(28rem,calc(100vw-2rem))] rounded-lg border border-border bg-card p-5 text-foreground shadow-xl backdrop:bg-black/60"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && !busy) props.onConfirm();
        }}
      >
        <h2 className="text-base font-semibold">{title}</h2>
        <div className="mt-2 space-y-2 text-sm text-muted-foreground">{children}</div>
        {typeToConfirm && (
          <label className="mt-4 block text-sm">
            <span className="mb-1 block text-muted-foreground">
              Type <span className="font-mono text-foreground">{typeToConfirm}</span> to confirm
            </span>
            <input
              autoFocus
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              className={`${inputClass} font-mono`}
            />
          </label>
        )}
        {error && <Notice className="mt-4">{error}</Notice>}
        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={props.onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant={danger ? "danger" : "primary"}
            disabled={!ready}
            busy={busy}
          >
            {confirmLabel}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
