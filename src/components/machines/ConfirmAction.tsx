import { useEffect, useRef, type ReactNode } from "react";

import { ConfirmDialog } from "@/components/ui/ConfirmDialog";

import { useAction } from "./useAction";

interface Props {
  open: boolean;
  title: string;
  confirmLabel: string;
  danger?: boolean;
  typeToConfirm?: string;
  children: ReactNode;
  /** The API call, and the reloads that leave the button that opened the dialog on the page. */
  action: () => Promise<unknown>;
  onClose: () => void;
  /**
   * Runs once the dialog has closed after the action. An action that takes its own button off
   * the page reloads here, and then puts the keyboard focus on something that is still there.
   */
  onDone?: () => void;
}

/** A ConfirmDialog tied to one API action: when the API refuses it stays open and says why. */
export function ConfirmAction({ action, onClose, onDone, ...dialog }: Props) {
  const { pending, error, run, clearError } = useAction();
  const done = useRef(false);

  // A child's effects run first: ConfirmDialog has closed the <dialog> by now.
  useEffect(() => {
    if (dialog.open || !done.current) return;
    done.current = false;
    onDone?.();
  }, [dialog.open, onDone]);

  return (
    <ConfirmDialog
      {...dialog}
      busy={pending !== null}
      error={error}
      onConfirm={() =>
        void run("confirm", action).then((ok) => {
          if (!ok) return;
          done.current = true;
          onClose();
        })
      }
      onCancel={() => {
        clearError();
        onClose();
      }}
    />
  );
}
