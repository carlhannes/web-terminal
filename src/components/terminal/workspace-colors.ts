import { workspaceNumber } from "../../../server/protocol";

// 8 distinct workspace accent colors — cycled by workspace number. Single source of truth for
// workspace coloring, shared by WorkspaceRail (the chooser buttons) and Workspaces (tab-bar
// accent). Kept in its own module so WorkspaceRail only exports a component (react-refresh).
const WORKSPACE_COLORS = [
  "oklch(0.72 0.17 250)", // blue
  "oklch(0.74 0.17 145)", // green
  "oklch(0.78 0.17 75)", // amber
  "oklch(0.68 0.22 25)", // red
  "oklch(0.70 0.20 310)", // magenta
  "oklch(0.74 0.15 195)", // cyan
  "oklch(0.76 0.18 110)", // lime
  "oklch(0.72 0.17 35)", // orange
];

/** A workspace's colour follows its number, so it keeps it when another workspace is closed. */
export const colorForWorkspace = (session: string) =>
  WORKSPACE_COLORS[(workspaceNumber(session) - 1) % WORKSPACE_COLORS.length];
