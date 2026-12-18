// @ts-check
// Git utilities for the OpenCode companion.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand } from "./process.mjs";

/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ env?: Record<string, string> }} [opts]
 * @returns {Promise<string|null>} trimmed stdout, or null when git fails
 */
export async function gitOutput(cwd, args, opts = {}) {
  const { stdout, exitCode } = await runCommand("git", args, { cwd, ...opts });
  return exitCode === 0 ? stdout.trim() : null;
}

/**
 * Get the git repository root for a given directory.
 * @param {string} cwd
 * @returns {Promise<string|null>}
 */
export function getGitRoot(cwd) {
  return gitOutput(cwd, ["rev-parse", "--show-toplevel"]);
}

/**
 * Run `fn` with a private copy of the repository's index, so git commands
 * that write the index (add, write-tree) never touch the user's index or
 * take its lock.
 * @template T
 * @param {string} cwd
 * @param {(env: { GIT_INDEX_FILE: string }) => Promise<T>} fn
 * @returns {Promise<T|null>} null outside a git repository
 */
export async function withPrivateIndex(cwd, fn) {
  const indexPath = await gitOutput(cwd, ["rev-parse", "--git-path", "index"]);
  if (indexPath === null) return null;
  const realIndex = path.resolve(cwd, indexPath);
  const privateIndex = path.join(os.tmpdir(), `opencode-companion-index-${crypto.randomUUID()}`);
  try {
    if (fs.existsSync(realIndex)) fs.copyFileSync(realIndex, privateIndex);
    return await fn({ GIT_INDEX_FILE: privateIndex });
  } finally {
    fs.rmSync(privateIndex, { force: true });
  }
}

/**
 * Record the whole working tree (tracked and untracked, minus ignored files)
 * as a git tree object. A private index is used, so the user's index and
 * staged changes are never touched.
 * @param {string} cwd
 * @returns {Promise<string|null>} the tree id, or null outside a git repository
 */
export function snapshotWorktree(cwd) {
  return withPrivateIndex(cwd, async (env) => {
    const add = await runCommand("git", ["add", "--all", "--", "."], { cwd, env });
    if (add.exitCode !== 0) return null;
    return gitOutput(cwd, ["write-tree"], { env });
  });
}

/**
 * Arguments and environment that limit a git diff to some literal paths.
 * @param {string[]|undefined} paths - undefined for every path
 * @returns {{ pathspec: string[], env: Record<string, string>|undefined }}
 */
export function literalPathspec(paths) {
  return paths ? { pathspec: ["--", ...paths], env: { GIT_LITERAL_PATHSPECS: "1" } } : { pathspec: [], env: undefined };
}

/**
 * Compare two worktree snapshots. `lines` counts added plus removed lines.
 * @param {string} cwd
 * @param {string} before
 * @param {string} after
 * @param {string[]} [paths] - only these paths
 * @returns {Promise<{ files: string[], stat: string, lines: number }|null>}
 */
export async function diffSnapshots(cwd, before, after, paths) {
  if (paths?.length === 0) return { files: [], stat: "", lines: 0 };
  const { pathspec, env } = literalPathspec(paths);
  const [numstat, stat] = await Promise.all([
    runCommand("git", ["diff", "--numstat", "-z", "--no-renames", before, after, ...pathspec], { cwd, env }),
    runCommand("git", ["diff", "--stat", "--no-renames", before, after, ...pathspec], { cwd, env }),
  ]);
  if (numstat.exitCode !== 0 || stat.exitCode !== 0) return null;
  const rows = numstat.stdout.split("\0").filter(Boolean).map((entry) => entry.split("\t"));
  return {
    files: rows.map((row) => row.slice(2).join("\t")),
    stat: stat.stdout.replace(/\s+$/, ""),
    lines: rows.reduce((sum, [added, removed]) => sum + (Number(added) || 0) + (Number(removed) || 0), 0),
  };
}

/**
 * Files changed in the worktree since a snapshot taken with snapshotWorktree.
 * @param {string} cwd
 * @param {string|null|undefined} before
 * @returns {Promise<{ files: string[], stat: string, lines: number }|null>} null when unknown
 */
export async function worktreeChanges(cwd, before) {
  if (!before) return null;
  const after = await snapshotWorktree(cwd);
  return after ? diffSnapshots(cwd, before, after) : null;
}
