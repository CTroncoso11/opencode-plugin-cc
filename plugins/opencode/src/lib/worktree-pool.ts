// A pool of ready job worktrees (`worktreePool.size`), so --isolate, fanout
// and best-of start without a full checkout. The programs are in
// src/core/services/WorktreePool.ts; these are the promise versions of them,
// and the synchronous helpers that program uses.

import { Effect } from "effect";
import type { CompanionFailure } from "../core/errors.ts";
import { toPromise } from "../core/promise.ts";
import * as pool from "../core/services/WorktreePool.ts";
import { Process, ProcessLive } from "../core/services/Process.ts";
import { poolSize } from "./worktree-pool-files.ts";

export { poolPaths, poolSize, poolStatus, SHARED_MODULES, unlinkSharedModules } from "./worktree-pool-files.ts";
export type { PoolPaths, PoolStatus } from "./worktree-pool-files.ts";

const withProcess = <A>(program: Effect.Effect<A, CompanionFailure, Process>): Promise<A> =>
  toPromise(Effect.provide(program, ProcessLive));

export const linkSharedModules = (repo: string, worktree: string): Promise<boolean> => withProcess(pool.linkSharedModules(repo, worktree));

export const moveWorktree = (repo: string, from: string, to: string): Promise<boolean> => withProcess(pool.moveWorktree(repo, from, to));

export const fillPool = (repo: string, size = poolSize(repo)): Promise<number> => withProcess(pool.fillPool(repo, size));

export const clearPool = (repo: string): Promise<number> => withProcess(pool.clearPool(repo));

export const claimPooledWorktree = (repo: string, target: string, branch: string, commit: string): Promise<boolean> =>
  withProcess(pool.claimPooledWorktree(repo, target, branch, commit));

export function refillInBackground(repo: string): void {
  void withProcess(pool.refillInBackground(repo));
}
