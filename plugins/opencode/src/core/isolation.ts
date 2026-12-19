// Move a finished job's changes: apply an isolated job's worktree to the
// workspace, discard it, or undo what the job changed. Every check runs before
// anything is written and can be interrupted. Nothing is written on a conflict;
// the step that writes the files and the record of it are not interrupted.

import { Console, Effect } from "effect";
import { changeResultLines, type ChangeMessages, type ChangeResult } from "../lib/change-output.ts";
import {
  isolationFiles, isolationState, isolationTree, jobWorktree, runStartMs,
} from "../lib/isolation-state.ts";
import { isActiveJob, readJob, workspaceJobs, type StoredJob } from "../lib/job-control.ts";
import { requireJob } from "../lib/cli.ts";
import { isRecord, stringField } from "../lib/json.ts";
import type { JobData, StateData } from "../lib/state.ts";
import type {
  ApplyOutcome, ApplyPatchOptions, DiscardOutcome, IsolationInfo, PatchChange, SnapshotPatch, UndoResult, WorktreeInfo,
} from "./domain/worktree.ts";
import { GitError, JobRunningError, UsageError } from "./errors.ts";
import { legacy } from "./legacy.ts";
import { JobHealer, JobHealerLive } from "./services/JobHealer.ts";
import { OpenCode } from "./services/OpenCode.ts";
import { StateStore } from "./services/StateStore.ts";
import { Worktree } from "./services/Worktree.ts";
import { sessionChangedFiles } from "./task-isolation.ts";
import { nowIso } from "./time.ts";

const usage = (message: string) => Effect.fail(new UsageError({ message }));

/**
 * An active job that runs in the same worktree as `job`: an --escalate retry,
 * a follow-up or an approved build. A job whose worker died is healed first.
 */
const activeWorktreeJob = (workspace: string, job: StoredJob) =>
  Effect.gen(function* () {
    const worktreePath = job.worktree?.path;
    if (!worktreePath) return null;
    const sharing = () => workspaceJobs(workspace).filter((other) => other.id !== job.id && other.worktree?.path === worktreePath && isActiveJob(other));
    const active = sharing();
    if (active.length === 0) return null;
    yield* (yield* JobHealer).heal(workspace, active.map((other) => other.id));
    return sharing()[0] ?? null;
  });

/**
 * A finished job, found by reference in the workspace or anywhere. A job
 * whose worker died is healed first.
 */
export const finishedJob = (ref: string | undefined, workspace: string) =>
  Effect.gen(function* () {
    if (!ref) return yield* usage("Name the job: pass its ID or a unique prefix.");
    const located = yield* legacy(() => requireJob(ref, workspace));
    yield* (yield* JobHealer).heal(located.workspace, [located.job.id]);
    const job = (yield* (yield* StateStore).findJob(located.workspace, located.job.id)) ?? located.job;
    if (isActiveJob(job)) return yield* new JobRunningError({ message: `Job ${job.id} is still ${job.status}; wait for it or cancel it first.` });
    const sharing = yield* activeWorktreeJob(located.workspace, job);
    if (sharing) {
      return yield* new JobRunningError({ message: `Job ${sharing.id} is still ${sharing.status} in job ${job.id}'s worktree; wait for it or cancel it first.` });
    }
    return { job, workspace: located.workspace };
  }).pipe(Effect.provide(JobHealerLive));

/** Check a patch without writing: the conflicts when it does not apply, else null. An interruption here changes nothing. */
const conflictsOf = (workspace: string, change: PatchChange, options: ApplyPatchOptions) =>
  Effect.gen(function* () {
    const result = yield* (yield* Worktree).applyPatch(workspace, change, { ...options, checkOnly: true });
    return result.conflicts.length > 0 ? result : null;
  });

/** Print the outcome of apply, discard or undo (see changeResultLines). */
export const printChange = <R extends ChangeResult>(options: { readonly json?: boolean | undefined }, result: R, messages: ChangeMessages) =>
  Console.log(changeResultLines(options, result, messages).join("\n"));

/** The worktree of an isolated job; a job that ran in the workspace is a usage error. */
export const isolatedWorktree = (job: StoredJob): Effect.Effect<WorktreeInfo, UsageError> => {
  const worktree = jobWorktree(job);
  return worktree ? Effect.succeed(worktree) : usage(`Job ${job.id} did not run isolated; use undo to revert its changes.`);
};

const mapJobs = (state: StateData, update: (job: JobData) => JobData | null): StateData =>
  ({ ...state, jobs: (state.jobs ?? []).map((job) => update(job) ?? job) });

/** Record a new isolation state on every job that shares the worktree; the ids of those jobs. */
export const markIsolation = (workspace: string, worktreePath: string, fields: Partial<IsolationInfo>) =>
  Effect.gen(function* () {
    const now = yield* nowIso;
    return yield* (yield* StateStore).modify(workspace, (state) => {
      const ids: string[] = [];
      const next = mapJobs(state, (job) => {
        if (jobWorktree(job)?.path !== worktreePath) return null;
        ids.push(job.id);
        const isolation = isRecord(job["isolation"]) ? job["isolation"] : {};
        return { ...job, isolation: { ...isolation, ...fields, at: now }, updatedAt: now };
      });
      return [ids, next] as const;
    });
  });

const markUndone = (workspace: string, jobId: string, files: ReadonlyArray<string>, skipped: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const at = yield* nowIso;
    yield* (yield* StateStore).modify(workspace, (state) =>
      [undefined, mapJobs(state, (job) => (job.id === jobId ? { ...job, undone: { at, files, skipped } } : null))] as const);
  });

/** The files an isolated job changed: read from its worktree while it exists, else as recorded. */
const worktreeFiles = (workspace: string, job: StoredJob, worktree: WorktreeInfo) =>
  Effect.gen(function* () {
    const recorded = isolationFiles(job) ?? [];
    const worktrees = yield* Worktree;
    if (!(yield* worktrees.present(worktree))) return recorded;
    return yield* worktrees.diff(workspace, worktree).pipe(
      Effect.map((diff): ReadonlyArray<string> => diff.files),
      Effect.orElseSucceed(() => recorded),
    );
  });

/**
 * Apply an isolated job's changes to the repository's working tree, then
 * remove its worktree unless `keep` (to look at or run it; discard removes
 * it later). On a conflict nothing is written and the worktree stays.
 */
export const applyIsolatedJob = (workspace: string, job: StoredJob, worktree: WorktreeInfo, keep: boolean) =>
  Effect.gen(function* () {
    const state = isolationState(job);
    if (state !== "pending") return yield* usage(`Job ${job.id}'s worktree was already ${state}.`);
    const worktrees = yield* Worktree;
    if (!(yield* worktrees.present(worktree))) return yield* usage(`Job ${job.id}'s worktree is gone: ${worktree.path}.`);
    const diff = yield* worktrees.diff(workspace, worktree);
    const options = { eolSource: worktree.path } satisfies ApplyPatchOptions;
    const conflicts = yield* conflictsOf(workspace, diff, options);
    if (conflicts) return { ...conflicts, kept: true, leftover: null } satisfies ApplyOutcome;
    return yield* Effect.uninterruptible(Effect.gen(function* () {
      const result = yield* worktrees.applyPatch(workspace, diff, options);
      if (!result.applied) return { ...result, kept: true, leftover: null } satisfies ApplyOutcome;
      yield* markIsolation(workspace, worktree.path, { state: "applied", files: result.files, tree: diff.tree });
      yield* worktrees.pin(workspace, job.id, { base: worktree.base, tree: diff.tree });
      const { leftover } = keep ? { leftover: null } : yield* worktrees.discard(workspace, worktree);
      return { ...result, kept: keep, leftover } satisfies ApplyOutcome;
    }));
  });

/**
 * Remove an isolated job's worktree and branch. A pending worktree's changes
 * are dropped; after apply (--keep) or undo only the leftover folder and
 * branch are removed.
 */
export const discardIsolatedJob = (workspace: string, job: StoredJob, worktree: WorktreeInfo) =>
  Effect.gen(function* () {
    const state = isolationState(job);
    const worktrees = yield* Worktree;
    if (state !== "pending") {
      if (!(yield* worktrees.exists(workspace, worktree))) return yield* usage(`Job ${job.id}'s worktree was already ${state}.`);
      const { leftover } = yield* worktrees.discard(workspace, worktree);
      return { files: [], leftover, state } satisfies DiscardOutcome;
    }
    const files = yield* worktreeFiles(workspace, job, worktree);
    return yield* Effect.uninterruptible(Effect.gen(function* () {
      const { leftover } = yield* worktrees.discard(workspace, worktree);
      yield* worktrees.unpin(workspace, yield* markIsolation(workspace, worktree.path, { state: "discarded", files }));
      return { files, leftover, state } satisfies DiscardOutcome;
    }));
  });

/** Apply the isolated job `ref` names (see applyIsolatedJob). */
export const applyJobRef = (ref: string | undefined, cwdWorkspace: string, keep: boolean) =>
  Effect.gen(function* () {
    const { job, workspace } = yield* finishedJob(ref, cwdWorkspace);
    const worktree = yield* isolatedWorktree(job);
    return { job, workspace, worktree, result: yield* applyIsolatedJob(workspace, job, worktree, keep) };
  });

/** Discard the isolated job `ref` names (see discardIsolatedJob). */
export const discardJobRef = (ref: string | undefined, cwdWorkspace: string) =>
  Effect.gen(function* () {
    const { job, workspace } = yield* finishedJob(ref, cwdWorkspace);
    const worktree = yield* isolatedWorktree(job);
    return { job, workspace, worktree, result: yield* discardIsolatedJob(workspace, job, worktree) };
  });

/** The patch between two saved snapshots; they may be gone after a `git gc`. */
const savedPatch = (workspace: string, from: string, to: string, paths?: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    return yield* (yield* Worktree).patch(workspace, from, to, paths);
  }).pipe(
    Effect.mapError((error) => new GitError({ message: `The job's snapshots are no longer in the repository: ${error.message}`, cause: error })),
  );

/** The files OpenCode changed during the job, asking the server when the job record does not have them. */
const jobChangedFiles = (workspace: string, job: StoredJob) =>
  Effect.gen(function* () {
    const edited = job["editedFiles"];
    if (Array.isArray(edited)) return edited.filter((file): file is string => typeof file === "string");
    const sessionId = job.opencodeSessionId;
    if (!sessionId) return null;
    return yield* (yield* OpenCode).client(jobWorktree(job)?.path ?? workspace, { start: false }).pipe(
      Effect.flatMap((client) => sessionChangedFiles(client, sessionId, runStartMs(job))),
      Effect.orElseSucceed(() => null),
    );
  });

interface OwnChanges {
  readonly change: PatchChange;
  readonly skipped: ReadonlyArray<string>;
  readonly ignored: ReadonlyArray<string>;
  readonly unverified: boolean;
}

/** The part of an in-place job's before/after change that OpenCode made. */
const ownChanges = (workspace: string, job: StoredJob, before: string, after: string) =>
  Effect.gen(function* () {
    const all: SnapshotPatch = yield* savedPatch(workspace, before, after);
    const edited = yield* jobChangedFiles(workspace, job);
    if (!edited) return { change: all, skipped: [], ignored: [], unverified: true } satisfies OwnChanges;
    const own = new Set(edited);
    const files = all.files.filter((file) => own.has(file));
    const skipped = all.files.filter((file) => !own.has(file));
    const change = skipped.length === 0 ? all : yield* savedPatch(workspace, before, after, files);
    const ignored = yield* (yield* Worktree).ignored(workspace, edited.filter((file) => !all.files.includes(file)));
    return { change, skipped, ignored, unverified: false } satisfies OwnChanges;
  });

/** Undo an isolated job: discard a pending worktree, or reverse an applied patch and remove a kept worktree. */
const undoIsolated = (workspace: string, job: StoredJob, worktree: WorktreeInfo, dryRun: boolean) =>
  Effect.gen(function* () {
    const state = isolationState(job);
    if (state === "pending") {
      if (dryRun) return { action: "discard", applied: false, files: yield* worktreeFiles(workspace, job, worktree), conflicts: [] } satisfies UndoResult;
      const { files, leftover } = yield* discardIsolatedJob(workspace, job, worktree);
      return { action: "discard", applied: true, files, conflicts: [], leftover } satisfies UndoResult;
    }
    const tree = isolationTree(job);
    if (state !== "applied" || !tree) return yield* usage(`Job ${job.id}'s worktree was already ${state}; nothing to undo.`);
    const worktrees = yield* Worktree;
    const patch = yield* savedPatch(workspace, worktree.base, tree);
    if (dryRun) return { action: "revert", ...(yield* worktrees.applyPatch(workspace, patch, { reverse: true, checkOnly: true })) } satisfies UndoResult;
    const conflicts = yield* conflictsOf(workspace, patch, { reverse: true });
    if (conflicts) return { action: "revert", ...conflicts } satisfies UndoResult;
    return yield* Effect.uninterruptible(Effect.gen(function* () {
      const result = yield* worktrees.applyPatch(workspace, patch, { reverse: true });
      if (!result.applied) return { action: "revert", ...result } satisfies UndoResult;
      const ids = yield* markIsolation(workspace, worktree.path, { state: "undone" });
      const { leftover } = (yield* worktrees.exists(workspace, worktree)) ? yield* worktrees.discard(workspace, worktree) : { leftover: null };
      yield* worktrees.unpin(workspace, ids);
      return { action: "revert", ...result, leftover } satisfies UndoResult;
    }));
  });

/** Undo a job that ran in the workspace: reverse the changes OpenCode made during the run; other changes made meanwhile stay. */
const undoInPlace = (workspace: string, job: StoredJob, dryRun: boolean) =>
  Effect.gen(function* () {
    const before = readJob(job).worktreeBefore;
    if (!before) {
      return yield* usage(`Job ${job.id} has no snapshot from before it ran (it ran outside git or with an older plugin); it cannot be undone safely.`);
    }
    const after = stringField(job, "worktreeAfter");
    if (!after) {
      return yield* usage(`Job ${job.id} has no snapshot from when it ended (its worker stopped before it could save one, or it ran with an older plugin); it cannot be undone safely.`);
    }
    const { change, skipped, ignored, unverified } = yield* ownChanges(workspace, job, before, after);
    const worktrees = yield* Worktree;
    if (dryRun) {
      const checked = yield* worktrees.applyPatch(workspace, change, { reverse: true, checkOnly: true });
      return { action: "revert", ...checked, skipped, ignored, unverified } satisfies UndoResult;
    }
    const conflicts = yield* conflictsOf(workspace, change, { reverse: true });
    if (conflicts) return { action: "revert", ...conflicts, skipped, ignored, unverified } satisfies UndoResult;
    return yield* Effect.uninterruptible(Effect.gen(function* () {
      const result = yield* worktrees.applyPatch(workspace, change, { reverse: true });
      if (result.applied) {
        yield* markUndone(workspace, job.id, result.files, skipped);
        yield* worktrees.unpin(workspace, [job.id]);
      }
      return { action: "revert", ...result, skipped, ignored, unverified } satisfies UndoResult;
    }));
  });

/**
 * Revert a job's changes. An isolated job that was not applied is
 * discarded; an applied one has its patch reversed and its kept worktree
 * removed. A job that ran in the workspace has the changes OpenCode made
 * during the run reversed. Nothing is written on a conflict or a dry run.
 */
export const undoJob = (workspace: string, job: StoredJob, dryRun: boolean) =>
  Effect.gen(function* () {
    if (job["undone"]) return yield* usage(`Job ${job.id} was already undone.`);
    const worktree = jobWorktree(job);
    return worktree ? yield* undoIsolated(workspace, job, worktree, dryRun) : yield* undoInPlace(workspace, job, dryRun);
  });
