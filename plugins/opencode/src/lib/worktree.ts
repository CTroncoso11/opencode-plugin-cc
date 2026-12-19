// Isolated git worktrees for jobs: create one per job, diff it, merge it
// back into the repository, or throw it away. The snapshots that undo and
// apply need are pinned under refs, so `git gc` keeps them. The programs are
// in src/core/services/Worktree.ts; these are the promise versions of them.

import { Effect } from "effect";
import type {
  ApplyPatchOptions, ApplyResult, DiscardResult, JobWorktreeDiff, PatchChange, SnapshotObjects, SnapshotPatch, WorktreeInfo,
} from "../core/domain/worktree.ts";
import type { CompanionFailure } from "../core/errors.ts";
import { toPromise } from "../core/promise.ts";
import * as worktrees from "../core/services/Worktree.ts";

export { jobWorktreePath, parseApplyConflicts, snapshotRefRoot } from "./worktree-files.ts";
export type { WorktreeInfo as JobWorktree };

const withWorktrees = <A>(program: Effect.Effect<A, CompanionFailure, worktrees.WorktreeServices>): Promise<A> =>
  toPromise(Effect.provide(program, worktrees.WorktreeEnv));

export const createJobWorktree = (repo: string, jobId: string, base = "HEAD"): Promise<WorktreeInfo> =>
  withWorktrees(worktrees.createJobWorktree(repo, jobId, base));

export const diffJobWorktree = (repo: string, worktree: WorktreeInfo): Promise<JobWorktreeDiff> =>
  withWorktrees(worktrees.diffJobWorktree(repo, worktree));

export const snapshotPatch = (repo: string, from: string, to: string, paths?: ReadonlyArray<string>): Promise<SnapshotPatch> =>
  withWorktrees(worktrees.snapshotPatch(repo, from, to, paths));

export const applyJobWorktree = (repo: string, worktree: WorktreeInfo): Promise<ApplyResult> =>
  withWorktrees(worktrees.applyJobWorktree(repo, worktree));

export const applyPatch = (repo: string, change: PatchChange, options?: ApplyPatchOptions): Promise<ApplyResult> =>
  withWorktrees(worktrees.applyPatch(repo, change, options));

export const discardJobWorktree = (repo: string, worktree: WorktreeInfo): Promise<DiscardResult> =>
  withWorktrees(worktrees.discardJobWorktree(repo, worktree));

export const worktreeExists = (repo: string, worktree: WorktreeInfo): Promise<boolean> =>
  withWorktrees(worktrees.worktreeExists(repo, worktree));

export const pinSnapshots = (workspace: string, jobId: string, objects: SnapshotObjects): Promise<void> =>
  withWorktrees(worktrees.pinSnapshots(workspace, jobId, objects));

export const pinnedRefs = (workspace: string, root: string): Promise<Map<string, string[]>> =>
  withWorktrees(worktrees.pinnedRefs(workspace, root));

export const deleteRefs = (workspace: string, refs: ReadonlyArray<string>): Promise<void> =>
  withWorktrees(worktrees.deleteRefs(workspace, refs));

export const unpinSnapshots = (workspace: string, jobIds: ReadonlyArray<string>): Promise<void> =>
  withWorktrees(worktrees.unpinSnapshots(workspace, jobIds));

export const ignoredFiles = (workspace: string, files: ReadonlyArray<string>): Promise<string[]> =>
  withWorktrees(worktrees.ignoredFiles(workspace, files));
