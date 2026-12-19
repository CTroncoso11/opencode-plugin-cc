// Git utilities for the OpenCode companion. The programs are in core/git.ts;
// the promise functions here are facades that load them on first use.

import type { SnapshotDiff } from "../core/domain/worktree.ts";
import type { Env } from "./process.ts";

export type { SnapshotDiff };

export interface GitOptions {
  readonly env?: Env;
}

export interface PrivateIndexEnv extends Env {
  readonly GIT_INDEX_FILE: string;
}

export interface Pathspec {
  readonly pathspec: string[];
  readonly env: Env;
}

/** Arguments and environment that limit a git diff to some literal paths; undefined means every path. */
export function literalPathspec(paths: ReadonlyArray<string> | undefined): Pathspec {
  return paths ? { pathspec: ["--", ...paths], env: { GIT_LITERAL_PATHSPECS: "1" } } : { pathspec: [], env: {} };
}

const facades = () => import("../core/lib-facades.ts");

/** Trimmed stdout, or null when git fails. */
export const gitOutput = (cwd: string, args: string[], opts: GitOptions = {}): Promise<string | null> =>
  facades().then((f) => f.gitOutput(cwd, args, opts));

/** The git repository root of a directory, or null outside a repository. */
export const getGitRoot = (cwd: string): Promise<string | null> => facades().then((f) => f.getGitRoot(cwd));

/**
 * Run `fn` with a private copy of the repository's index, so git commands
 * that write the index (add, write-tree) never touch the user's index or
 * take its lock. Null outside a git repository.
 */
export const withPrivateIndex = <T>(cwd: string, fn: (env: PrivateIndexEnv) => Promise<T | null>): Promise<T | null> =>
  facades().then((f) => f.withPrivateIndex(cwd, fn));

/** The working tree as a git tree object, without touching the user's index. Null outside a git repository. */
export const snapshotWorktree = (cwd: string): Promise<string | null> => facades().then((f) => f.snapshotWorktree(cwd));

/** Compare two worktree snapshots, optionally only some paths. */
export const diffSnapshots = (cwd: string, before: string, after: string, paths?: ReadonlyArray<string>): Promise<SnapshotDiff | null> =>
  facades().then((f) => f.diffSnapshots(cwd, before, after, paths));

/** Files changed in the worktree since a snapshot taken with snapshotWorktree; null when unknown. */
export const worktreeChanges = (cwd: string, before: string | null | undefined): Promise<SnapshotDiff | null> =>
  facades().then((f) => f.worktreeChanges(cwd, before));
