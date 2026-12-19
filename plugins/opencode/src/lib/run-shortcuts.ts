// Run shortcuts: a pack may finish a task job without running it (a reused
// result). runRoutedTask (src/core/model-routing.ts) asks them before it starts a run. No Effect import:
// a shortcut loads its own code when it applies.

import type { JsonRecord } from "./json.ts";

export interface RunShortcut {
  readonly id: string;
  /** Finish the job itself and resolve to true, or resolve to false to let the run start. */
  readonly run: (workspace: string, jobId: string, request: Readonly<JsonRecord>) => Promise<boolean>;
}

const shortcuts = new Map<string, RunShortcut>();

/** Register a shortcut, or replace the one with the same id. */
export function registerRunShortcut(shortcut: RunShortcut): void {
  if (!shortcut?.id || typeof shortcut.run !== "function") throw new TypeError("A run shortcut needs an id and a run function.");
  shortcuts.set(shortcut.id, shortcut);
}

export function unregisterRunShortcut(id: string): boolean {
  return shortcuts.delete(id);
}

/** The registered shortcuts, in registration order. */
export const listRunShortcuts = (): ReadonlyArray<RunShortcut> => [...shortcuts.values()];
