// Read-only git facts for review targets, the review cache and the stop gate.

import { gitOutput, snapshotWorktree, withPrivateIndex } from "./git.mjs";

/**
 * The object id a revision names, or null when it names nothing.
 * @param {string} cwd
 * @param {string} rev - e.g. "HEAD", "main^{commit}", "HEAD^{tree}"
 * @returns {Promise<string|null>}
 */
export async function resolveRev(cwd, rev) {
  return (await gitOutput(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", rev])) || null;
}

/**
 * @param {string} cwd
 * @returns {Promise<string|null>} the checked-out branch, or null (detached HEAD or no git)
 */
export async function currentBranch(cwd) {
  return (await gitOutput(cwd, ["symbolic-ref", "--short", "-q", "HEAD"])) || null;
}

/**
 * @param {string} cwd
 * @returns {Promise<boolean|null>} whether anything is uncommitted (untracked files count), null outside git
 */
export async function hasUncommittedChanges(cwd) {
  const status = await gitOutput(cwd, ["status", "--porcelain", "--untracked-files=all"]);
  return status === null ? null : status.length > 0;
}

/**
 * The tree the index (the staged changes) would commit. The tree is written
 * from a private copy of the index, so the user's index is never locked or
 * rewritten.
 * @param {string} cwd
 * @returns {Promise<string|null>}
 */
export function stagedTree(cwd) {
  return withPrivateIndex(cwd, (env) => gitOutput(cwd, ["write-tree"], { env }));
}

/**
 * The working tree's content, HEAD and HEAD's tree. Equal trees mean git
 * shows no uncommitted change; `head` and `headTree` are null in a repository
 * without commits.
 * @param {string} cwd
 * @returns {Promise<{ tree: string, head: string|null, headTree: string|null }|null>} null outside git
 */
export async function worktreeFingerprint(cwd) {
  const tree = await snapshotWorktree(cwd);
  if (!tree) return null;
  const [head, headTree] = await Promise.all([resolveRev(cwd, "HEAD"), resolveRev(cwd, "HEAD^{tree}")]);
  return { tree, head, headTree };
}


/**
 * @param {string} cwd
 * @param {string} a
 * @param {string} b
 * @returns {Promise<string|null>} the best common ancestor commit, or null
 */
export function mergeBase(cwd, a, b) {
  return gitOutput(cwd, ["merge-base", "--end-of-options", a, b]);
}
