import { Context, Effect, Exit, Layer, type Scope } from "effect";
import { applyJobWorktree, createJobWorktree, diffJobWorktree, discardJobWorktree } from "../../../scripts/lib/worktree.mjs";
import type { ApplyResult, DiscardResult, WorktreeDiff, WorktreeInfo } from "../domain/worktree.ts";
import { GitError, messageOf, WorktreeConflictError } from "../errors.ts";

/** What to do with a scoped job worktree when its scope closes after success. */
export type WorktreePolicy = "apply" | "keep";

/** Job worktrees: a branch `opencode/<jobId>` checked out in the plugin data dir. */
export class Worktree extends Context.Service<Worktree, {
  /**
   * A new worktree at `base`. On release: a successful scope with policy
   * "apply" applies the changes (conflicts leave them in place), "keep"
   * keeps the worktree; a failed or interrupted scope discards it.
   */
  readonly acquire: (repo: string, jobId: string, base: string, policy: WorktreePolicy) => Effect.Effect<WorktreeInfo, GitError, Scope.Scope>;
  readonly diff: (repo: string, worktree: WorktreeInfo) => Effect.Effect<WorktreeDiff, GitError>;
  /** Apply every change or none; conflicts fail with the files. */
  readonly apply: (repo: string, worktree: WorktreeInfo) => Effect.Effect<ApplyResult, WorktreeConflictError | GitError>;
  readonly discard: (repo: string, worktree: WorktreeInfo) => Effect.Effect<DiscardResult>;
}>()("opencode/Worktree") {}

const gitError = (cause: unknown) => new GitError({ message: messageOf(cause), cause });

const diff = (repo: string, worktree: WorktreeInfo) =>
  Effect.tryPromise({ try: () => diffJobWorktree(repo, { ...worktree }), catch: gitError });

const apply = (repo: string, worktree: WorktreeInfo) =>
  Effect.tryPromise({ try: () => applyJobWorktree(repo, { ...worktree }), catch: gitError }).pipe(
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
      Effect.tryPromise({ try: () => createJobWorktree(repo, jobId, base), catch: gitError }),
      (worktree, exit) => {
        if (Exit.isFailure(exit)) return Effect.asVoid(discard(repo, worktree));
        return policy === "apply" ? Effect.ignore(apply(repo, worktree)) : Effect.void;
      },
    ),
  diff,
  apply,
  discard,
});
