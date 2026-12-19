import { Effect } from "effect";
import type {
  ApplyPatchOptions, ApplyResult, DiscardResult, IsolationInfo, JobWorktreeDiff, PatchChange, SnapshotObjects, SnapshotPatch, WorktreeInfo,
} from "../../plugins/opencode/src/core/domain/worktree.ts";
import type { CompanionFailure } from "../../plugins/opencode/src/core/errors.ts";
import { finishedJob } from "../../plugins/opencode/src/core/isolation.ts";
import * as changes from "../../plugins/opencode/src/core/job-changes.ts";
import { toPromise } from "../../plugins/opencode/src/core/promise.ts";
import { GitLive } from "../../plugins/opencode/src/core/services/Git.ts";
import { Process, ProcessLive } from "../../plugins/opencode/src/core/services/Process.ts";
import * as worktrees from "../../plugins/opencode/src/core/services/Worktree.ts";
import * as pool from "../../plugins/opencode/src/core/services/WorktreePool.ts";
import * as tasks from "../../plugins/opencode/src/core/task-isolation.ts";
import type { LocatedJob } from "../../plugins/opencode/src/lib/cli.ts";
import type { JobEndFields, TaskIsolation, TaskIsolationRequest } from "../../plugins/opencode/src/lib/isolation-state.ts";
import type { JobChanges, MessageClient, SessionDiffClient } from "../../plugins/opencode/src/lib/session-changes.ts";
import type { JobData } from "../../plugins/opencode/src/lib/state.ts";
import { poolSize } from "../../plugins/opencode/src/lib/worktree-pool-files.ts";

const withWorktrees = <A>(program: Effect.Effect<A, CompanionFailure, worktrees.WorktreeServices>): Promise<A> =>
  toPromise(Effect.provide(program, worktrees.WorktreeEnv));

export const createJobWorktree = (repo: string, jobId: string, base = "HEAD"): Promise<WorktreeInfo> =>
  withWorktrees(worktrees.createJobWorktree(repo, jobId, base));
export const diffJobWorktree = (repo: string, worktree: WorktreeInfo): Promise<JobWorktreeDiff> => withWorktrees(worktrees.diffJobWorktree(repo, worktree));
export const snapshotPatch = (repo: string, from: string, to: string, paths?: ReadonlyArray<string>): Promise<SnapshotPatch> =>
  withWorktrees(worktrees.snapshotPatch(repo, from, to, paths));
export const applyJobWorktree = (repo: string, worktree: WorktreeInfo): Promise<ApplyResult> => withWorktrees(worktrees.applyJobWorktree(repo, worktree));
export const applyPatch = (repo: string, change: PatchChange, options?: ApplyPatchOptions): Promise<ApplyResult> =>
  withWorktrees(worktrees.applyPatch(repo, change, options));
export const discardJobWorktree = (repo: string, worktree: WorktreeInfo): Promise<DiscardResult> => withWorktrees(worktrees.discardJobWorktree(repo, worktree));
export const worktreeExists = (repo: string, worktree: WorktreeInfo): Promise<boolean> => withWorktrees(worktrees.worktreeExists(repo, worktree));
export const pinSnapshots = (workspace: string, jobId: string, objects: SnapshotObjects): Promise<void> =>
  withWorktrees(worktrees.pinSnapshots(workspace, jobId, objects));
export const pinnedRefs = (workspace: string, root: string): Promise<Map<string, string[]>> => withWorktrees(worktrees.pinnedRefs(workspace, root));
export const deleteRefs = (workspace: string, refs: ReadonlyArray<string>): Promise<void> => withWorktrees(worktrees.deleteRefs(workspace, refs));
export const unpinSnapshots = (workspace: string, jobIds: ReadonlyArray<string>): Promise<void> => withWorktrees(worktrees.unpinSnapshots(workspace, jobIds));
export const ignoredFiles = (workspace: string, files: ReadonlyArray<string>): Promise<string[]> => withWorktrees(worktrees.ignoredFiles(workspace, files));

const withProcess = <A>(program: Effect.Effect<A, CompanionFailure, Process>): Promise<A> => toPromise(Effect.provide(program, ProcessLive));

export const linkSharedModules = (repo: string, worktree: string): Promise<boolean> => withProcess(pool.linkSharedModules(repo, worktree));
export const moveWorktree = (repo: string, from: string, to: string): Promise<boolean> => withProcess(pool.moveWorktree(repo, from, to));
export const fillPool = (repo: string, size = poolSize(repo)): Promise<number> => withProcess(pool.fillPool(repo, size));
export const clearPool = (repo: string): Promise<number> => withProcess(pool.clearPool(repo));
export const claimPooledWorktree = (repo: string, target: string, branch: string, commit: string): Promise<boolean> =>
  withProcess(pool.claimPooledWorktree(repo, target, branch, commit));

const isolated = <A>(program: Effect.Effect<A, CompanionFailure, tasks.IsolationServices>): Promise<A> => toPromise(Effect.provide(program, tasks.IsolationEnv));

export const taskIsolation = (workspace: string, request: TaskIsolationRequest): Promise<TaskIsolation> => isolated(tasks.taskIsolation(workspace, request));
export const isolateLateWriter = <J extends JobData>(workspace: string, job: J, request: TaskIsolationRequest): Promise<J> =>
  isolated(tasks.isolateLateWriter(workspace, job, request));
export const captureIsolation = (workspace: string, jobId: string, worktree: WorktreeInfo): Promise<IsolationInfo> =>
  isolated(tasks.captureIsolation(workspace, jobId, worktree));
export const sweepSnapshots = (workspace: string): Promise<void> => isolated(tasks.sweepSnapshots(workspace));
export const sessionChangedFiles = (client: MessageClient, sessionId: string, sinceMs: number): Promise<string[] | null> =>
  isolated(tasks.sessionChangedFiles(client, sessionId, sinceMs));
export const recordJobEnd = (workspace: string, job: JobData, options?: tasks.JobEndOptions): Promise<JobEndFields> =>
  isolated(tasks.recordJobEnd(workspace, job, options));
export const recordStoppedJob = (workspace: string, jobId: string): Promise<void> => isolated(tasks.recordStoppedJob(workspace, jobId));
export const requireFinishedJob = (ref: string | undefined, workspace: string): Promise<LocatedJob> => isolated(finishedJob(ref, workspace));

export const sessionDiffChanges = (
  client: SessionDiffClient | MessageClient,
  sessionId: string,
  options?: changes.SessionDiffOptions,
): Promise<JobChanges | null> => toPromise(changes.sessionDiffChanges(client, sessionId, options));
export const jobChanges = (where: changes.ChangesWhere): Promise<JobChanges | null> => toPromise(changes.jobChanges(where).pipe(Effect.provide(GitLive)));
