import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The actions of one control or one group of controls, one at a time: which is under way and
 * why the last one failed. run() resolves to whether the action went through.
 */
export function useAction<Key extends string = string>() {
  const [pending, setPending] = useState<Key | null>(null);
  const [error, setError] = useState<string | null>(null);
  const focused = useRef<Element | null>(null);

  // A control that is disabled while its action runs loses the keyboard focus to <body>. Hand
  // it back when the action is over, or the next Tab would start from the top of the page.
  useEffect(() => {
    if (pending !== null || document.activeElement !== document.body) return;
    if (focused.current instanceof HTMLElement) focused.current.focus({ preventScroll: true });
  }, [pending]);

  const run = useCallback(async (key: Key, action: () => Promise<unknown>) => {
    focused.current = document.activeElement;
    setPending(key);
    setError(null);
    try {
      await action();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setPending(null);
    }
  }, []);

  const clearError = useCallback(() => setError(null), []);
  return { pending, error, run, clearError };
}
