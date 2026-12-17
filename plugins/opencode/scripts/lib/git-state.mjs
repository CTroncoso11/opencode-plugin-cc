// Read-only git facts for review targets, the review cache and the stop gate.

import { runCommand } from "./process.mjs";
import { snapshotWorktree } from "./git.mjs";

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<string|null>} trimmed stdout, or null when git fails
 */
async function gitOutput(cwd, args) {
  const { stdout, exitCode } = await runCommand("git", args, { cwd });
  return exitCode === 0 ? stdout.trim() : null;
}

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
 * The tree the index (the staged changes) would commit. Only objects are
 * written; the index itself is not changed.
 * @param {string} cwd
 * @returns {Promise<string|null>}
 */
export async function stagedTree(cwd) {
  return gitOutput(cwd, ["write-tree"]);
}

/**
 * The working tree's content and HEAD's tree. Equal trees mean git shows no
 * uncommitted change; `headTree` is null in a repository without commits.
 * @param {string} cwd
 * @returns {Promise<{ tree: string, headTree: string|null }|null>} null outside git
 */
export async function worktreeFingerprint(cwd) {
  const tree = await snapshotWorktree(cwd);
  if (!tree) return null;
  return { tree, headTree: await resolveRev(cwd, "HEAD^{tree}") };
}
