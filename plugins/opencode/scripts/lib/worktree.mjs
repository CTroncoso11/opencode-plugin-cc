// Isolated git worktrees for jobs: create one per job, diff it, merge it
// back into the repository, or throw it away.

import fs from "node:fs";
import path from "node:path";
import { runCommand } from "./process.mjs";
import { snapshotWorktree, diffSnapshots } from "./git.mjs";
import { stateRoot } from "./state.mjs";
import { connect } from "./opencode-server.mjs";

/**
 * @typedef {{ path: string, branch: string, base: string }} JobWorktree
 */

/**
 * Run git and return stdout, or throw with git's own message.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ input?: string }} [opts]
 * @returns {Promise<string>}
 */
async function git(cwd, args, opts = {}) {
  const { stdout, stderr, exitCode } = await runCommand("git", args, { cwd, ...opts });
  if (exitCode !== 0) throw new Error(`git ${args[0]} failed: ${(stderr || stdout).trim()}`);
  return stdout;
}

/**
 * Where a job's worktree lives: in the plugin data dir, never in the repository.
 * @param {string} repo
 * @param {string} jobId
 * @returns {string}
 */
export function jobWorktreePath(repo, jobId) {
  return path.join(stateRoot(repo), "worktrees", jobId);
}

/**
 * Create a worktree on a new branch `opencode/<jobId>` at `base`.
 * Uncommitted changes in the repository are not copied.
 * @param {string} repo - the workspace (git root)
 * @param {string} jobId
 * @param {string} [base] - any commit-ish; recorded as its commit id
 * @returns {Promise<JobWorktree>}
 */
export async function createJobWorktree(repo, jobId, base = "HEAD") {
  const resolved = await runCommand("git", ["rev-parse", "--verify", "--quiet", `${base}^{commit}`], { cwd: repo });
  if (resolved.exitCode !== 0) throw new Error(`Cannot create a worktree: "${base}" is not a commit in ${repo}.`);
  const commit = resolved.stdout.trim();
  const worktreePath = jobWorktreePath(repo, jobId);
  const branch = `opencode/${jobId}`;
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  await git(repo, ["worktree", "add", "--quiet", "-b", branch, worktreePath, commit]);
  return { path: worktreePath, branch, base: commit };
}

/**
 * Everything the job changed in its worktree since `base`, committed or not,
 * untracked files included.
 * @param {string} repo
 * @param {JobWorktree} worktree
 * @returns {Promise<{ files: string[], stat: string, patch: string, tree: string }>}
 */
export async function diffJobWorktree(repo, worktree) {
  const tree = await snapshotWorktree(worktree.path);
  if (!tree) throw new Error(`Cannot read the job worktree at ${worktree.path}.`);
  const changes = await diffSnapshots(repo, worktree.base, tree);
  if (!changes) throw new Error(`Cannot compare the job worktree with ${worktree.base}.`);
  const patch = changes.files.length > 0
    ? await git(repo, ["diff", "--binary", "--no-renames", "--full-index", worktree.base, tree])
    : "";
  return { ...changes, patch, tree };
}

const APPLY_ERROR = /^error: (?:patch failed: (.+):\d+|(.+?): (?:patch does not apply|already exists in working directory|does not exist in (?:index|working tree)|No such file or directory|does not match index))$/;

/**
 * The files `git apply` could not patch.
 * @param {string} stderr
 * @returns {string[]}
 */
export function parseApplyConflicts(stderr) {
  const files = new Set();
  for (const line of String(stderr).split(/\r?\n/)) {
    const match = APPLY_ERROR.exec(line.trim());
    if (match) files.add(match[1] ?? match[2]);
  }
  return [...files];
}

/**
 * Apply the job's changes to the repository's working tree. Nothing is
 * written unless every file applies cleanly; the index is never touched.
 * @param {string} repo
 * @param {JobWorktree} worktree
 * @returns {Promise<{ applied: boolean, files: string[], conflicts: string[] }>}
 */
export async function applyJobWorktree(repo, worktree) {
  const { files, patch } = await diffJobWorktree(repo, worktree);
  if (files.length === 0) return { applied: true, files, conflicts: [] };
  for (const args of [["apply", "--check", "--binary", "-"], ["apply", "--binary", "-"]]) {
    const result = await runCommand("git", args, { cwd: repo, input: patch });
    if (result.exitCode !== 0) {
      const conflicts = parseApplyConflicts(result.stderr);
      return { applied: false, files, conflicts: conflicts.length > 0 ? conflicts : files };
    }
  }
  return { applied: true, files, conflicts: [] };
}

/**
 * Ask a running OpenCode server to let go of a directory it worked in.
 * @param {string} directory
 */
async function releaseDirectory(directory) {
  try {
    const client = await connect({ start: false });
    await client.releaseDirectory(directory);
  } catch {
    // No server, or it never opened the directory.
  }
}

/**
 * Remove the job's worktree and its branch. Missing pieces are ignored.
 * @param {string} repo
 * @param {JobWorktree} worktree
 * @returns {Promise<void>}
 */
export async function discardJobWorktree(repo, worktree) {
  if (fs.existsSync(worktree.path)) await releaseDirectory(worktree.path);
  await runCommand("git", ["worktree", "remove", "--force", worktree.path], { cwd: repo });
  fs.rmSync(worktree.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await runCommand("git", ["worktree", "prune"], { cwd: repo });
  if (worktree.branch) await runCommand("git", ["branch", "-D", worktree.branch], { cwd: repo });
}
