import { Context, Effect, Layer } from "effect";
import { clearPool, fillPool, poolStatus, type PoolStatus } from "../../lib/worktree-pool.ts";
import { gitError, type GitError } from "../errors.ts";

export type { PoolStatus };

/** Ready job worktrees of a repository (`worktreePool.size`). */
export class WorktreePool extends Context.Service<WorktreePool, {
  readonly status: (repo: string) => Effect.Effect<PoolStatus>;
  /** Create slots until the pool is full; the number created (0 when another filler runs). */
  readonly fill: (repo: string) => Effect.Effect<number, GitError>;
  /** Remove every slot; the number removed. */
  readonly clear: (repo: string) => Effect.Effect<number, GitError>;
}>()("opencode/WorktreePool") {}

export const WorktreePoolLive = Layer.succeed(WorktreePool, {
  status: (repo) => Effect.sync(() => poolStatus(repo)),
  fill: (repo) => Effect.tryPromise({ try: () => fillPool(repo), catch: gitError }),
  clear: (repo) => Effect.tryPromise({ try: () => clearPool(repo), catch: gitError }),
});
