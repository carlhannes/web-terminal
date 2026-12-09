import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";

export type MenuItem =
  | {
      label: string;
      /** A second line: where it leads, or WHY the item is disabled. */
      hint?: string;
      disabled?: boolean;
      danger?: boolean;
      onSelect?: () => void;
      /** Makes the item a link to another page of the app. */
      to?: string;
    }
  | { separator: true };

interface Props {
  /** Accessible name of the button (it usually shows only an icon or a number). */
  label: string;
  /** The button's content. */
  children: ReactNode;
  items: MenuItem[];
  buttonClassName?: string;
  buttonStyle?: React.CSSProperties;
  title?: string;
  /** The list is opening: a moment to refresh what it shows. */
  onOpen?: () => void;
}

const ENABLED_ITEM = '[role="menuitem"]:not([aria-disabled="true"])';

const itemClass =
  "flex w-full flex-col items-start px-3 py-2 text-left text-sm hover:bg-accent focus:bg-accent focus:outline-none aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent";

/**
 * A button that opens a list of actions. Works with a pointer, touch and the keyboard: Enter or
 * Space opens it, the arrow keys move, Escape closes it and returns to the button. The list is
 * placed in the viewport (position: fixed), so it is never clipped by a scrolling container.
 */
export function Menu({
  label,
  children,
  items,
  buttonClassName,
  buttonStyle,
  title,
  onOpen,
}: Props) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);

  // Place the list under the button, pulled back inside the viewport when it would stick out.
  useLayoutEffect(() => {
    if (!open || !button.current || !list.current) return setPos(null);
    const b = button.current.getBoundingClientRect();
    const l = list.current.getBoundingClientRect();
    const left = Math.max(8, Math.min(b.left, window.innerWidth - l.width - 8));
    const below = b.bottom + 4;
    const top =
      below + l.height > window.innerHeight - 8 ? Math.max(8, b.top - l.height - 4) : below;
    setPos({ left, top });
  }, [open]);

  // Once it is placed (and so visible: a hidden element cannot take focus), go to its first item.
  useEffect(() => {
    if (pos) list.current?.querySelector<HTMLElement>(ENABLED_ITEM)?.focus();
  }, [pos]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!list.current?.contains(t) && !button.current?.contains(t)) close();
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  function closeAndReturn() {
    setOpen(false);
    button.current?.focus();
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") return closeAndReturn();
    if (e.key === "Tab") return setOpen(false);
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = [...(list.current?.querySelectorAll<HTMLElement>(ENABLED_ITEM) ?? [])];
    const at = all.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "ArrowDown" ? at + 1 : at - 1;
    all[(next + all.length) % all.length]?.focus();
  }

  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        title={title}
        onClick={() => {
          if (!open) onOpen?.();
          setOpen(!open);
        }}
        className={buttonClassName}
        style={buttonStyle}
      >
        {children}
      </button>
      {open && (
        <div
          ref={list}
          role="menu"
          aria-label={label}
          onKeyDown={onKeyDown}
          className="fixed z-50 max-h-[70vh] min-w-52 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-md border border-border bg-card py-1 text-foreground shadow-lg"
          style={pos ? pos : { left: 0, top: 0, visibility: "hidden" }}
        >
          {items.map((item, i) => {
            if ("separator" in item)
              return <div key={i} role="separator" className="my-1 border-t border-border" />;
            const body = (
              <>
                <span className={item.danger ? "text-destructive" : undefined}>{item.label}</span>
                {item.hint && <span className="text-xs text-muted-foreground">{item.hint}</span>}
              </>
            );
            if (item.to && !item.disabled)
              return (
                <Link
                  key={i}
                  to={item.to}
                  role="menuitem"
                  className={itemClass}
                  onClick={() => setOpen(false)}
                >
                  {body}
                </Link>
              );
            return (
              <button
                key={i}
                type="button"
                role="menuitem"
                aria-disabled={item.disabled || undefined}
                className={itemClass}
                onClick={() => {
                  if (item.disabled) return;
                  closeAndReturn();
                  item.onSelect?.();
                }}
              >
                {body}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
