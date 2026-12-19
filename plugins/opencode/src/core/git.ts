// Git programs on the Process service: shared by the Git service and the promise facades in lib.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { literalPathspec, type GitOptions, type PrivateIndexEnv } from "../lib/git.ts";
import type { SnapshotDiff } from "./domain/worktree.ts";
import type { RunOptions } from "../lib/process.ts";
import { GitError } from "./errors.ts";
import { Process } from "./services/Process.ts";

/** Trimmed stdout, or null when git fails. */
export const gitOutput = (cwd: string, args: ReadonlyArray<string>, options: GitOptions = {}) =>
  Effect.flatMap(Process, (proc) => proc.run("git", args, { cwd, ...options })).pipe(
    Effect.map(({ stdout, exitCode }) => (exitCode === 0 ? stdout.trim() : null)),
  );

/** Run git and return stdout, or fail with git's own message. */
export const gitText = (cwd: string, args: ReadonlyArray<string>, options: Omit<RunOptions, "cwd"> = {}) =>
  Effect.gen(function* () {
    const { stdout, stderr, exitCode } = yield* (yield* Process).run("git", args, { cwd, ...options });
    if (exitCode !== 0) return yield* new GitError({ message: `git ${args[0]} failed: ${(stderr || stdout).trim()}` });
    return stdout;
  });

/** Whether a git command succeeds. */
export const gitSucceeds = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.map(gitOutput(cwd, args), (output) => output !== null);

/** The git repository root of a directory, or null outside a repository. */
export const getGitRoot = (cwd: string) => gitOutput(cwd, ["rev-parse", "--show-toplevel"]);

/**
 * Copy an index file with its modification time. Git trusts the cached file
 * stats only for files older than the index file; a fresh copy time would
 * hide an edit that kept the size within the same second (racy git).
 */
const copyIndex = (from: string, to: string): void => {
  fs.copyFileSync(from, to);
  const { atime, mtime } = fs.statSync(from);
  fs.utimesSync(to, atime, mtime);
};

/**
 * Use a private copy of the repository's index, so git commands that write
 * the index (add, write-tree) never touch the user's index or take its lock.
 * The copy is removed when `use` ends or is interrupted. Null outside a git
 * repository.
 */
export const withPrivateIndex = <A, E, R>(cwd: string, use: (env: PrivateIndexEnv) => Effect.Effect<A | null, E, R>) =>
  Effect.gen(function* () {
    const indexPath = yield* gitOutput(cwd, ["rev-parse", "--git-path", "index"]);
    if (indexPath === null) return null;
    const realIndex = path.resolve(cwd, indexPath);
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => path.join(os.tmpdir(), `opencode-companion-index-${crypto.randomUUID()}`)),
      (privateIndex) =>
        Effect.sync(() => {
          if (fs.existsSync(realIndex)) copyIndex(realIndex, privateIndex);
        }).pipe(Effect.andThen(use({ GIT_INDEX_FILE: privateIndex }))),
      (privateIndex) => Effect.sync(() => fs.rmSync(privateIndex, { force: true })),
    );
  });

/**
 * Record the whole working tree (tracked and untracked, minus ignored files)
 * as a git tree object. A private index is used, so the user's index and
 * staged changes are never touched. Null outside a git repository.
 */
export const snapshotWorktree = (cwd: string) =>
  withPrivateIndex(cwd, (env) =>
    Effect.gen(function* () {
      const proc = yield* Process;
      const add = yield* proc.run("git", ["add", "--all", "--", "."], { cwd, env });
      return add.exitCode === 0 ? yield* gitOutput(cwd, ["write-tree"], { env }) : null;
    }));

/** Compare two worktree snapshots, optionally only some paths. */
export const diffSnapshots = (cwd: string, before: string, after: string, paths?: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (paths?.length === 0) return { files: [], stat: "", lines: 0 } satisfies SnapshotDiff;
    const proc = yield* Process;
    const { pathspec, env } = literalPathspec(paths);
    const [numstat, stat] = yield* Effect.all([
      proc.run("git", ["diff", "--numstat", "-z", "--no-renames", before, after, ...pathspec], { cwd, env }),
      proc.run("git", ["diff", "--stat", "--no-renames", before, after, ...pathspec], { cwd, env }),
    ], { concurrency: 2 });
    if (numstat.exitCode !== 0 || stat.exitCode !== 0) return null;
    const rows = numstat.stdout.split("\0").filter(Boolean).map((entry) => entry.split("\t"));
    return {
      files: rows.map((row) => row.slice(2).join("\t")),
      stat: stat.stdout.replace(/\s+$/, ""),
      lines: rows.reduce((sum, [added, removed]) => sum + (Number(added) || 0) + (Number(removed) || 0), 0),
    } satisfies SnapshotDiff;
  });

/** Files changed in the worktree since a snapshot taken with snapshotWorktree; null when unknown. */
export const worktreeChanges = (cwd: string, before: string | null | undefined) =>
  Effect.gen(function* () {
    if (!before) return null;
    const after = yield* snapshotWorktree(cwd);
    return after ? yield* diffSnapshots(cwd, before, after) : null;
  });

/** The object id a revision (e.g. "HEAD", "main^{commit}", "HEAD^{tree}") names, or null. */
export const resolveRev = (cwd: string, rev: string) =>
  gitOutput(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", rev]).pipe(Effect.map((id) => id || null));

/** The checked-out branch, or null (detached HEAD or no git). */
export const currentBranch = (cwd: string) =>
  gitOutput(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]).pipe(Effect.map((branch) => branch || null));

/** Whether anything is uncommitted (untracked files count); null outside git. */
export const hasUncommittedChanges = (cwd: string) =>
  gitOutput(cwd, ["status", "--porcelain", "--untracked-files=all"]).pipe(Effect.map((status) => (status === null ? null : status.length > 0)));

/**
 * The tree the index (the staged changes) would commit. The tree is written
 * from a private copy of the index, so the user's index is never locked or
 * rewritten.
 */
export const stagedTree = (cwd: string) => withPrivateIndex(cwd, (env) => gitOutput(cwd, ["write-tree"], { env }));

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
export const worktreeFingerprint = (cwd: string) =>
  Effect.gen(function* () {
    const tree = yield* snapshotWorktree(cwd);
    if (!tree) return null;
    const [head, headTree] = yield* Effect.all([resolveRev(cwd, "HEAD"), resolveRev(cwd, "HEAD^{tree}")], { concurrency: 2 });
    return { tree, head, headTree } satisfies WorktreeFingerprint;
  });

/** The best common ancestor commit, or null. */
export const mergeBase = (cwd: string, a: string, b: string) => gitOutput(cwd, ["merge-base", "--end-of-options", a, b]);
