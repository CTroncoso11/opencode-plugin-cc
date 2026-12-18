// Git utilities for the OpenCode companion.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SnapshotDiff } from "../core/domain/worktree.ts";
import { runCommand, type Env } from "./process.ts";

export type { SnapshotDiff };

export interface GitOptions {
  readonly env?: Env;
}

/** Trimmed stdout, or null when git fails. */
export async function gitOutput(cwd: string, args: string[], opts: GitOptions = {}): Promise<string | null> {
  const { stdout, exitCode } = await runCommand("git", args, { cwd, ...opts });
  return exitCode === 0 ? stdout.trim() : null;
}

/** The git repository root of a directory, or null outside a repository. */
export function getGitRoot(cwd: string): Promise<string | null> {
  return gitOutput(cwd, ["rev-parse", "--show-toplevel"]);
}

export interface PrivateIndexEnv extends Env {
  readonly GIT_INDEX_FILE: string;
}

/**
 * Copy an index file with its modification time. Git trusts the cached file
 * stats only for files older than the index file; a fresh copy time would
 * hide an edit that kept the size within the same second (racy git).
 */
function copyIndex(from: string, to: string): void {
  fs.copyFileSync(from, to);
  const { atime, mtime } = fs.statSync(from);
  fs.utimesSync(to, atime, mtime);
}

/**
 * Run `fn` with a private copy of the repository's index, so git commands
 * that write the index (add, write-tree) never touch the user's index or
 * take its lock. Null outside a git repository.
 */
export async function withPrivateIndex<T>(cwd: string, fn: (env: PrivateIndexEnv) => Promise<T | null>): Promise<T | null> {
  const indexPath = await gitOutput(cwd, ["rev-parse", "--git-path", "index"]);
  if (indexPath === null) return null;
  const realIndex = path.resolve(cwd, indexPath);
  const privateIndex = path.join(os.tmpdir(), `opencode-companion-index-${crypto.randomUUID()}`);
  try {
    if (fs.existsSync(realIndex)) copyIndex(realIndex, privateIndex);
    return await fn({ GIT_INDEX_FILE: privateIndex });
  } finally {
    fs.rmSync(privateIndex, { force: true });
  }
}

/**
 * Record the whole working tree (tracked and untracked, minus ignored files)
 * as a git tree object. A private index is used, so the user's index and
 * staged changes are never touched. Null outside a git repository.
 */
export function snapshotWorktree(cwd: string): Promise<string | null> {
  return withPrivateIndex(cwd, async (env) => {
    const add = await runCommand("git", ["add", "--all", "--", "."], { cwd, env });
    if (add.exitCode !== 0) return null;
    return gitOutput(cwd, ["write-tree"], { env });
  });
}

export interface Pathspec {
  readonly pathspec: string[];
  readonly env: Env;
}

/** Arguments and environment that limit a git diff to some literal paths; undefined means every path. */
export function literalPathspec(paths: ReadonlyArray<string> | undefined): Pathspec {
  return paths ? { pathspec: ["--", ...paths], env: { GIT_LITERAL_PATHSPECS: "1" } } : { pathspec: [], env: {} };
}

/** Compare two worktree snapshots, optionally only some paths. */
export async function diffSnapshots(cwd: string, before: string, after: string, paths?: ReadonlyArray<string>): Promise<SnapshotDiff | null> {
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

/** Files changed in the worktree since a snapshot taken with snapshotWorktree; null when unknown. */
export async function worktreeChanges(cwd: string, before: string | null | undefined): Promise<SnapshotDiff | null> {
  if (!before) return null;
  const after = await snapshotWorktree(cwd);
  return after ? diffSnapshots(cwd, before, after) : null;
}
