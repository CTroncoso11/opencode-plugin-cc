import fs from "node:fs";
import { Context, Effect, Exit, Layer, type Scope } from "effect";
import {
  applyJobWorktree, applyPatch, createJobWorktree, diffJobWorktree, discardJobWorktree, ignoredFiles, pinSnapshots, snapshotPatch,
  unpinSnapshots, worktreeExists,
} from "../../lib/worktree.ts";
import type {
  ApplyPatchOptions, ApplyResult, DiscardResult, JobWorktreeDiff, PatchChange, SnapshotObjects, SnapshotPatch, WorktreeInfo,
} from "../domain/worktree.ts";
import { GitError, messageOf, WorktreeConflictError } from "../errors.ts";

/** What to do with a scoped job worktree when its scope closes after success. */
export type WorktreePolicy = "apply" | "keep";

/** Job worktrees: a branch `opencode/<jobId>` checked out in the plugin data dir, and the snapshots of jobs. */
export class Worktree extends Context.Service<Worktree, {
  /**
   * A new worktree at `base`. On release: a successful scope with policy
   * "apply" applies the changes (conflicts leave them in place), "keep"
   * keeps the worktree; a failed or interrupted scope discards it.
   */
  readonly acquire: (repo: string, jobId: string, base: string, policy: WorktreePolicy) => Effect.Effect<WorktreeInfo, GitError, Scope.Scope>;
  readonly diff: (repo: string, worktree: WorktreeInfo) => Effect.Effect<JobWorktreeDiff, GitError>;
  /** Apply every change or none; conflicts fail with the files. */
  readonly apply: (repo: string, worktree: WorktreeInfo) => Effect.Effect<ApplyResult, WorktreeConflictError | GitError>;
  /** Remove the worktree and its branch; a folder still in use is the leftover. */
  readonly discard: (repo: string, worktree: WorktreeInfo) => Effect.Effect<DiscardResult, GitError>;
  /** Whether the worktree folder exists. */
  readonly present: (worktree: WorktreeInfo) => Effect.Effect<boolean>;
  /** Whether the worktree folder or its branch still exists. */
  readonly exists: (repo: string, worktree: WorktreeInfo) => Effect.Effect<boolean, GitError>;
  /** The binary-safe patch between two commits or trees, optionally only some paths. */
  readonly patch: (repo: string, from: string, to: string, paths?: ReadonlyArray<string>) => Effect.Effect<SnapshotPatch, GitError>;
  /** Apply (or reverse) a patch to the working tree: every file or none; conflicts are reported, not failed. */
  readonly applyPatch: (repo: string, change: PatchChange, options?: ApplyPatchOptions) => Effect.Effect<ApplyResult, GitError>;
  /** Keep snapshot objects of a job reachable, so `git gc` keeps them. */
  readonly pin: (repo: string, jobId: string, objects: SnapshotObjects) => Effect.Effect<void, GitError>;
  /** Drop the snapshot refs of jobs. */
  readonly unpin: (repo: string, jobIds: ReadonlyArray<string>) => Effect.Effect<void, GitError>;
  /** The files git ignores. */
  readonly ignored: (repo: string, files: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, GitError>;
}>()("opencode/Worktree") {}

const gitError = (cause: unknown) => new GitError({ message: messageOf(cause), cause });

const git = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: gitError });

const apply = (repo: string, worktree: WorktreeInfo) =>
  git(() => applyJobWorktree(repo, worktree)).pipe(
    Effect.flatMap((result) => result.conflicts.length > 0
      ? Effect.fail(new WorktreeConflictError({ message: `Conflicts in ${result.conflicts.join(", ")}; nothing was applied.`, conflicts: result.conflicts }))
      : Effect.succeed(result)),
  );

const discard = (repo: string, worktree: WorktreeInfo) =>
  Effect.tryPromise({ try: () => discardJobWorktree(repo, { ...worktree }), catch: gitError }).pipe(
    Effect.orElseSucceed((): DiscardResult => ({ leftover: worktree.path })),
  );

export const WorktreeLive = Layer.succeed(Worktree, {
  acquire: (repo, jobId, base, policy) =>
    Effect.acquireRelease(
      git(() => createJobWorktree(repo, jobId, base)),
      (worktree, exit) => {
        if (Exit.isFailure(exit)) return Effect.ignore(discard(repo, worktree));
        return policy === "apply" ? Effect.ignore(apply(repo, worktree)) : Effect.void;
      },
    ),
  diff: (repo, worktree) => git(() => diffJobWorktree(repo, worktree)),
  apply,
  discard,
  present: (worktree) => Effect.sync(() => fs.existsSync(worktree.path)),
  exists: (repo, worktree) => git(() => worktreeExists(repo, worktree)),
  patch: (repo, from, to, paths) => git(() => snapshotPatch(repo, from, to, paths)),
  applyPatch: (repo, change, options) => git(() => applyPatch(repo, change, options)),
  pin: (repo, jobId, objects) => git(() => pinSnapshots(repo, jobId, objects)),
  unpin: (repo, jobIds) => git(() => unpinSnapshots(repo, jobIds)),
  ignored: (repo, files) => git(() => ignoredFiles(repo, files)),
});
