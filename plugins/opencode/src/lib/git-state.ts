// Read-only git facts for review targets, the review cache and the stop gate.

import { gitOutput, snapshotWorktree, withPrivateIndex } from "./git.ts";

/** The object id a revision (e.g. "HEAD", "main^{commit}", "HEAD^{tree}") names, or null. */
export async function resolveRev(cwd: string, rev: string): Promise<string | null> {
  return (await gitOutput(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", rev])) || null;
}

/** The checked-out branch, or null (detached HEAD or no git). */
export async function currentBranch(cwd: string): Promise<string | null> {
  return (await gitOutput(cwd, ["symbolic-ref", "--short", "-q", "HEAD"])) || null;
}

/** Whether anything is uncommitted (untracked files count); null outside git. */
export async function hasUncommittedChanges(cwd: string): Promise<boolean | null> {
  const status = await gitOutput(cwd, ["status", "--porcelain", "--untracked-files=all"]);
  return status === null ? null : status.length > 0;
}

/**
 * The tree the index (the staged changes) would commit. The tree is written
 * from a private copy of the index, so the user's index is never locked or
 * rewritten.
 */
export function stagedTree(cwd: string): Promise<string | null> {
  return withPrivateIndex(cwd, (env) => gitOutput(cwd, ["write-tree"], { env }));
}

export interface WorktreeFingerprint {
  readonly tree: string;
  readonly head: string | null;
  readonly headTree: string | null;
}

/**
 * The working tree's content, HEAD and HEAD's tree. Equal trees mean git
 * shows no uncommitted change; `head` and `headTree` are null in a repository
 * without commits. Null outside git.
 */
export async function worktreeFingerprint(cwd: string): Promise<WorktreeFingerprint | null> {
  const tree = await snapshotWorktree(cwd);
  if (!tree) return null;
  const [head, headTree] = await Promise.all([resolveRev(cwd, "HEAD"), resolveRev(cwd, "HEAD^{tree}")]);
  return { tree, head, headTree };
}

/** The best common ancestor commit, or null. */
export function mergeBase(cwd: string, a: string, b: string): Promise<string | null> {
  return gitOutput(cwd, ["merge-base", "--end-of-options", a, b]);
}
