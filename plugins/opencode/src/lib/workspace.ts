// Workspace detection for the OpenCode companion.

import fs from "node:fs";
import path from "node:path";
import { getGitRoot } from "../../scripts/lib/git.mjs";
import { usageError } from "./errors.ts";

/** Check `cwd` (as given with --cwd) and return its absolute path; the process folder when absent. */
export function workspaceDirectory(cwd: string | undefined): string {
  if (typeof cwd === "string" && !cwd.trim()) throw usageError("The workspace directory is empty; pass --cwd <dir>.");
  const dir = path.resolve(cwd || process.cwd());
  if (cwd && !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw usageError(`Workspace directory does not exist: ${dir}`);
  }
  return dir;
}

/**
 * Resolve the workspace root directory: the git root of `cwd`, or `cwd`
 * itself outside a repository. Defaults to the process working directory.
 */
export async function resolveWorkspace(cwd?: string): Promise<string> {
  const dir = workspaceDirectory(cwd);
  const gitRoot = await getGitRoot(dir);
  return gitRoot ? path.resolve(gitRoot) : dir;
}
