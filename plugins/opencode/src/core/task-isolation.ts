// --isolate: a task runs in its own git worktree, and the after-state of every
// task run is recorded so apply, discard and undo (core/isolation.ts) can move
// its changes later.

import fs from "node:fs";
import path from "node:path";
import { Console, Effect, Layer, Option } from "effect";
import {
  createdFirst, inPlaceWriters, isAutoInPlace, isolationPatchPath, isolationState, runStartMs, stepSnapshotFiles,
  type JobEndFields, type TaskIsolation, type TaskIsolationRequest,
} from "../lib/isolation-state.ts";
import { readJob, workspaceJobs } from "../lib/job-control.ts";
import { stringField } from "../lib/json.ts";
import { generateJobId, stateRoot, type JobData } from "../lib/state.ts";
import type { MessageClient } from "../lib/session-diff.ts";
import { snapshotRefRoot } from "../lib/worktree-files.ts";
import type { IsolationInfo, WorktreeInfo } from "./domain/worktree.ts";
import { attempt, CommandFailedError, UsageError } from "./errors.ts";
import { Git } from "./services/Git.ts";
import { JobHealer, JobHealerLive } from "./services/JobHealer.ts";
import { promiseMessages, sessionMessages } from "./opencode/usage.ts";
import { OpenCode } from "./services/OpenCode.ts";
import { StateStore, StateStoreWithLock } from "./services/StateStore.ts";
import { createJobWorktree, Worktree, WorktreeEnv, WorktreeLive, type WorktreeServices } from "./services/Worktree.ts";
import { deleteRefs, pinnedRefs } from "./snapshot-refs.ts";
import { nowIso } from "./time.ts";

/**
 * A worktree for an `--isolation auto` job, or null when the workspace is
 * not a git repository or the worktree cannot be made: the job then runs in
 * the workspace.
 */
const autoWorktree = (workspace: string, id: string) =>
  Effect.gen(function* () {
    if (Option.isNone(yield* (yield* Git).root(workspace))) return null;
    return yield* createJobWorktree(workspace, id).pipe(
      Effect.catch((error) =>
        Console.error(`--isolation auto: could not create a worktree (${error.message}); the job runs in ${workspace}.`).pipe(Effect.as(null))),
    );
  });

/** Whether a task job that writes in the workspace itself is active; a job whose worker died is healed first. */
const writerActiveInPlace = (workspace: string) =>
  Effect.gen(function* () {
    const active = inPlaceWriters(workspace);
    if (active.length === 0) return false;
    yield* (yield* JobHealer).heal(workspace, active.map((job) => job.id));
    return inPlaceWriters(workspace).length > 0;
  });

const usage = (message: string) => new UsageError({ message });

/**
 * The job record fields that make a new task isolated: its id and its
 * worktree. A task that resumes an isolated job's session reuses that
 * worktree, because the session works there.
 */
export const taskIsolation = (workspace: string, request: TaskIsolationRequest) =>
  Effect.gen(function* () {
    const { mode = "none", isWrite = true, resumeSessionId = null } = request;
    const forced = mode === "worktree";
    if (resumeSessionId) {
      const owner = workspaceJobs(workspace).findLast((job) => job.opencodeSessionId === resumeSessionId && job.worktree);
      if (owner?.worktree) {
        const state = isolationState(owner);
        if (state !== "pending" || !fs.existsSync(owner.worktree.path)) {
          return yield* usage(`Job ${owner.id} ran in an isolated worktree that was ${state === "pending" ? "removed" : state}; start a fresh task instead of resuming it.`);
        }
        return { worktree: owner.worktree } satisfies TaskIsolation;
      }
      if (forced) return yield* usage("Worktree isolation (--isolate, --isolation worktree) cannot resume a session that did not run isolated; start a fresh task.");
      return {} satisfies TaskIsolation;
    }
    const id = generateJobId("task");
    if (!forced) {
      const worktree = isAutoInPlace({ mode, isWrite }) && (yield* writerActiveInPlace(workspace)) ? yield* autoWorktree(workspace, id) : null;
      return worktree ? { id, worktree } satisfies TaskIsolation : {} satisfies TaskIsolation;
    }
    if (Option.isNone(yield* (yield* Git).root(workspace))) {
      return yield* usage(`Worktree isolation (--isolate, --isolation worktree) needs a git repository; ${workspace} is not one.`);
    }
    const worktree = yield* createJobWorktree(workspace, id).pipe(
      Effect.mapError((error) => new CommandFailedError({ message: `Worktree isolation could not create a worktree: ${error.message}`, cause: error })),
    );
    return { id, worktree } satisfies TaskIsolation;
  });

/**
 * Close the race of `--isolation auto` tasks started together: each saw no
 * writer before its record existed. Once the records exist, every in-place
 * writer but the first one created moves to its own worktree before it
 * starts. The job as it will run.
 */
export const isolateLateWriter = <J extends JobData>(workspace: string, job: J, request: TaskIsolationRequest) =>
  Effect.gen(function* () {
    if (!isAutoInPlace(request) || job["worktree"]) return job;
    const first = inPlaceWriters(workspace).sort(createdFirst)[0];
    if (!first || first.id === job.id) return job;
    const worktree = yield* autoWorktree(workspace, job.id);
    if (!worktree) return job;
    yield* (yield* StateStore).upsertJob(workspace, { id: job.id, worktree });
    return { ...job, worktree };
  });

/** Save the isolated job's diff as a patch file and return its summary. */
export const captureIsolation = (workspace: string, jobId: string, worktree: WorktreeInfo) =>
  Effect.gen(function* () {
    const worktrees = yield* Worktree;
    const diff = yield* worktrees.diff(workspace, worktree);
    const patchFile = isolationPatchPath(workspace, jobId);
    yield* attempt(() => {
      fs.mkdirSync(path.dirname(patchFile), { recursive: true });
      fs.writeFileSync(patchFile, diff.patch);
    });
    yield* worktrees.pin(workspace, jobId, { base: worktree.base, tree: diff.tree });
    return { state: "pending", files: diff.files, stat: diff.stat || null, tree: diff.tree, patchFile, at: yield* nowIso } satisfies IsolationInfo;
  });

/**
 * Remove the snapshot refs and patch files of jobs that are no longer in the
 * workspace state. Only this workspace's refs are looked at: another
 * worktree of the same repository pins its own jobs.
 */
export const sweepSnapshots = (workspace: string) =>
  Effect.gen(function* () {
    const known = new Set(workspaceJobs(workspace).map((job) => job.id));
    const byJob = yield* pinnedRefs(workspace, snapshotRefRoot(workspace));
    yield* deleteRefs(workspace, [...byJob].filter(([id]) => !known.has(id)).flatMap(([, refs]) => refs));
    yield* Effect.sync(() => {
      const jobsDir = path.join(stateRoot(workspace), "jobs");
      let names: string[] = [];
      try {
        names = fs.readdirSync(jobsDir);
      } catch {
        return;
      }
      for (const name of names) {
        if (name.endsWith(".patch") && !known.has(name.slice(0, -".patch".length))) {
          fs.rmSync(path.join(jobsDir, name), { force: true });
        }
      }
    });
  });

/**
 * The files OpenCode itself changed in a session since `sinceMs`: every
 * assistant step reports the files its snapshot saw change. Changes other
 * people or processes made in the same folder between steps are not in it.
 * Null when the server reports no step snapshots.
 */
export const sessionChangedFiles = (client: MessageClient, sessionId: string, sinceMs: number) =>
  sessionMessages(promiseMessages(client), sessionId, sinceMs).pipe(Effect.map(stepSnapshotFiles));

export interface JobEndOptions {
  readonly client?: MessageClient | null;
  /** Where OpenCode worked: the job's worktree, or the workspace. */
  readonly directory?: string;
}

/**
 * Record what a task run left behind: an isolated job's diff and patch, or an
 * in-place job's after-snapshot, plus the files OpenCode changed. Snapshots
 * are pinned so `git gc` keeps them.
 */
export const recordJobEnd = (workspace: string, job: JobData, { client = null, directory }: JobEndOptions = {}) =>
  Effect.gen(function* () {
    const stored = readJob(job);
    const fields: JobEndFields = {};
    if (stored.worktree) {
      if (fs.existsSync(stored.worktree.path)) fields.isolation = yield* captureIsolation(workspace, stored.id, stored.worktree);
    } else if (stored.worktreeBefore) {
      const after = stringField(job, "worktreeAfter") ?? Option.getOrUndefined(yield* (yield* Git).snapshot(directory ?? workspace));
      if (after) {
        fields.worktreeAfter = after;
        yield* (yield* Worktree).pin(workspace, stored.id, { before: stored.worktreeBefore, after });
      }
    }
    if (client && stored.opencodeSessionId) {
      fields.editedFiles = yield* sessionChangedFiles(client, stored.opencodeSessionId, runStartMs(job)).pipe(Effect.orElseSucceed(() => null));
    }
    return fields;
  });

/**
 * Record the end state of a job that was stopped from outside (cancel), whose
 * worker never reached its own after-run hooks.
 */
export const recordStoppedJob = (workspace: string, jobId: string) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const job = yield* store.findJob(workspace, jobId);
    if (!job || (!job.worktree && !job.worktreeBefore) || job["worktreeAfter"]) return;
    if (job.worktree && job["isolation"]) return;
    const client = job.opencodeSessionId
      ? yield* (yield* OpenCode).client(job.worktree?.path ?? workspace, { start: false }).pipe(Effect.orElseSucceed(() => null))
      : null;
    const fields = yield* recordJobEnd(workspace, job, { client });
    if (Object.keys(fields).length > 0) yield* store.upsertJob(workspace, { id: job.id, ...fields });
    // Undo then explains that a job without an end snapshot cannot be undone.
  }).pipe(Effect.ignore);

/** What the programs above run on. */
export const IsolationEnv = Layer.mergeAll(WorktreeEnv, WorktreeLive, JobHealerLive, StateStoreWithLock);

export type IsolationServices = WorktreeServices | Worktree | JobHealer | StateStore;
