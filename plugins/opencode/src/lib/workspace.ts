// Workspace detection for the OpenCode companion. The programs are in
// core/services/Workspace.ts; the promise functions here load them on first use.

import fs from "node:fs";
import path from "node:path";
import { usageError } from "./errors.ts";
import { realPathOrResolved } from "./fs.ts";

/** Check `cwd` (as given with --cwd) and return its real absolute path; the process folder when absent. */
export function workspaceDirectory(cwd: string | undefined): string {
  if (typeof cwd === "string" && !cwd.trim()) throw usageError("The workspace directory is empty; pass --cwd <dir>.");
  const dir = path.resolve(cwd || process.cwd());
  if (cwd && !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw usageError(`Workspace directory does not exist: ${dir}`);
  }
  return realPathOrResolved(dir);
}

const loadCore = () => Promise.all([import("../core/promise.ts"), import("../core/services/Workspace.ts")]);

/**
 * The workspace of a command that starts a job: `cwd` as resolveWorkspace
 * does; without `cwd`, the git root of the process folder. Outside git that
 * is an error, because a job should not start in an arbitrary folder.
 */
export const resolveJobWorkspace = (cwd?: string): Promise<string> =>
  loadCore().then(([{ toPromise }, workspace]) => toPromise(workspace.resolveJobWorkspaceOnGit(cwd)));

/**
 * Resolve the workspace root directory: the git root of `cwd`, or `cwd`
 * itself outside a repository. Defaults to the process working directory.
 */
export const resolveWorkspace = (cwd?: string): Promise<string> =>
  loadCore().then(([{ toPromise }, workspace]) => toPromise(workspace.resolveWorkspaceOnGit(cwd)));
