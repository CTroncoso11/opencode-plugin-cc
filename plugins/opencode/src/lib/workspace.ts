// Workspace detection for the OpenCode companion.

import fs from "node:fs";
import path from "node:path";
import { getGitRoot } from "./git.ts";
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

/**
 * The workspace of a command that starts a job: `cwd` as resolveWorkspace
 * does; without `cwd`, the git root of the process folder. Outside git that
 * is an error, because a job should not start in an arbitrary folder.
 */
export async function resolveJobWorkspace(cwd?: string): Promise<string> {
  if (cwd !== undefined) return resolveWorkspace(cwd);
  const dir = workspaceDirectory(undefined);
  const gitRoot = await getGitRoot(dir);
  if (!gitRoot) throw usageError(`No --cwd was given and ${dir} is not inside a git repository; pass --cwd <folder>.`);
  return path.resolve(gitRoot);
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
