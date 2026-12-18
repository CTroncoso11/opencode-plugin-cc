import { Clock, Context, Effect, Layer } from "effect";
import { tailLines } from "../../lib/fs.ts";
import { findJob, type StoredJob } from "../../lib/job-control.ts";
import { isRecord } from "../../lib/json.ts";
import { readQueue } from "../../lib/queue.ts";
import {
  jobLogPath, listWorkspaceStates, loadState, readStateForUpdate, stateFilePath, stateRoot, upsertJobIn, withWorkspace, workspaceStatesWith,
  type JobData, type StateData,
} from "../../lib/state.ts";
import type { QueueFile } from "../domain/parallel.ts";
import { decodeJobs, decodeWorkspaceState, type WorkspaceJobs, type WorkspaceState } from "../domain/job.ts";
import { stateError, type LockTimeoutError, type StateError } from "../errors.ts";
import { writeJsonAtomic } from "../fs.ts";
import { FileLock, FileLockLive } from "./FileLock.ts";

/** The companion's per-workspace state: job records, settings and job logs. */
export class StateStore extends Context.Service<StateStore, {
  readonly load: (workspace: string) => Effect.Effect<WorkspaceState>;
  /** A job record of the workspace; null when there is none. */
  readonly findJob: (workspace: string, jobId: string) => Effect.Effect<StoredJob | null>;
  /** state.json as stored, records that do not decode included. */
  readonly read: (workspace: string) => Effect.Effect<StateData>;
  /** The workspace's queue.json; empty when there is none. */
  readonly readQueue: (workspace: string) => Effect.Effect<QueueFile>;
  /** Every workspace that has state, for job lookups across folders. */
  readonly listWorkspaces: Effect.Effect<ReadonlyArray<WorkspaceJobs>>;
  /** Every workspace that has state, `current` first even without state. */
  readonly workspacesWith: (current: string) => Effect.Effect<ReadonlyArray<WorkspaceJobs>>;
  /** Turn the stop review gate on or off. */
  readonly setReviewGate: (workspace: string, enabled: boolean) => Effect.Effect<void, StateError | LockTimeoutError>;
  /** The folder of a workspace's state.json and job files. */
  readonly stateRoot: (workspace: string) => Effect.Effect<string>;
  readonly jobLogPath: (workspace: string, jobId: string) => Effect.Effect<string>;
  /** The last `lines` non-empty lines of a job log; none when it does not exist. */
  readonly readLogTail: (workspace: string, jobId: string, lines: number) => Effect.Effect<ReadonlyArray<string>>;
  /**
   * Read, change and write state.json under the state lock: `f` returns its
   * result and the new state, or null to leave the file as it is. The lock is
   * released on interruption too.
   */
  readonly modify: <A>(workspace: string, f: (state: StateData) => readonly [A, StateData | null]) => Effect.Effect<A, StateError | LockTimeoutError>;
  /** Insert a job record, or merge fields into it, under the state lock. */
  readonly upsertJob: (workspace: string, job: JobData) => Effect.Effect<void, StateError | LockTimeoutError>;
}>()("opencode/StateStore") {}

const toJobs = (entries: ReadonlyArray<{ readonly workspace: string; readonly jobs: ReadonlyArray<unknown> }>): ReadonlyArray<WorkspaceJobs> =>
  entries.map((entry) => ({ workspace: entry.workspace, jobs: decodeJobs(entry.jobs) }));


export const StateStoreLive = Layer.effect(StateStore, Effect.gen(function* () {
  const locks = yield* FileLock;

  const modify = <A>(workspace: string, f: (state: StateData) => readonly [A, StateData | null]) =>
    Effect.scoped(Effect.gen(function* () {
      const file = stateFilePath(workspace);
      yield* locks.lock(`${file}.lock`);
      const [result, next] = yield* Effect.try({ try: () => f(readStateForUpdate(workspace)), catch: stateError });
      if (next) yield* Effect.uninterruptible(writeJsonAtomic(file, withWorkspace(next, workspace)));
      return result;
    }));

  return {
    load: (workspace) => Effect.sync(() => decodeWorkspaceState(loadState(workspace))),
    findJob: (workspace, jobId) => Effect.sync(() => findJob(workspace, jobId)),
    read: (workspace) => Effect.sync(() => loadState(workspace)),
    readQueue: (workspace) => Effect.sync(() => readQueue(workspace)),
    listWorkspaces: Effect.sync(() => toJobs(listWorkspaceStates())),
    workspacesWith: (current) => Effect.sync(() => toJobs(workspaceStatesWith(current))),
    setReviewGate: (workspace, enabled) =>
      modify(workspace, (state) => [undefined, { ...state, config: { ...(isRecord(state.config) ? state.config : {}), reviewGate: enabled } }]),
    stateRoot: (workspace) => Effect.sync(() => stateRoot(workspace)),
    jobLogPath: (workspace, jobId) => Effect.sync(() => jobLogPath(workspace, jobId)),
    readLogTail: (workspace, jobId, lines) => Effect.sync(() => tailLines(jobLogPath(workspace, jobId), lines)),
    modify,
    upsertJob: (workspace, job) =>
      Clock.currentTimeMillis.pipe(Effect.flatMap((now) => modify(workspace, (state) => {
        upsertJobIn(state, job, new Date(now).toISOString());
        return [undefined, state];
      }))),
  };
}));

/** StateStore with the state lock. */
export const StateStoreWithLock = StateStoreLive.pipe(Layer.provide(FileLockLive));
