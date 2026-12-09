import { desktopNumber } from "../../../server/protocol";

// 8 distinct desktop accent colors — cycled by desktop number. Single source of truth for
// desktop coloring, shared by DesktopSwitcher (the chooser buttons) and app.tsx (tab-bar
// accent). Kept in its own module so DesktopSwitcher only exports a component (react-refresh).
const DESKTOP_COLORS = [
  "oklch(0.72 0.17 250)", // blue
  "oklch(0.74 0.17 145)", // green
  "oklch(0.78 0.17 75)", // amber
  "oklch(0.68 0.22 25)", // red
  "oklch(0.70 0.20 310)", // magenta
  "oklch(0.74 0.15 195)", // cyan
  "oklch(0.76 0.18 110)", // lime
  "oklch(0.72 0.17 35)", // orange
];

/** A desktop's colour follows its number, so it keeps it when another desktop is closed. */
export const colorForDesktop = (session: string) =>
  DESKTOP_COLORS[(desktopNumber(session) - 1) % DESKTOP_COLORS.length];
