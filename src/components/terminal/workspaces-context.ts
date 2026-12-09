import { createContext, useContext } from "react";

import type { SessionInfo } from "../../../server/protocol";

/** What the pages beside the terminals may ask of them. */
export interface WorkspacesApi {
  /** The user's workspaces, as the host lists them. */
  sessions: SessionInfo[];
  /**
   * Show the machine's terminals, or one of its screens ("console" or a screen's number): in a
   * workspace that is already in the machine, or a new one.
   */
  openMachine: (machine: string, what: "terminal" | string) => void;
}

export const WorkspacesContext = createContext<WorkspacesApi | null>(null);

/** Null outside the app's frame (the screen's own page). */
export const useWorkspaces = () => useContext(WorkspacesContext);
