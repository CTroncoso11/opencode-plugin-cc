// --isolate: a task runs in its own git worktree, and the after-state of every
// task run is recorded so apply, discard and undo (src/core/isolation.ts) can
// move its changes later. The programs are in src/core/task-isolation.ts and
// src/core/isolation.ts; these are the promise versions of them. What a job
// record says is in isolation-state.ts.

import { Effect } from "effect";
import type { IsolationInfo, WorktreeInfo } from "../core/domain/worktree.ts";
import type { CompanionFailure } from "../core/errors.ts";
import { finishedJob } from "../core/isolation.ts";
import { toPromise } from "../core/promise.ts";

import * as tasks from "../core/task-isolation.ts";
import type { LocatedJob } from "./cli.ts";
import type { JobEndFields, TaskIsolation, TaskIsolationRequest } from "./isolation-state.ts";

import type { MessageClient } from "./session-diff.ts";
import type { JobData } from "./state.ts";

export * from "./isolation-state.ts";
export type { JobEndOptions } from "../core/task-isolation.ts";

const run = <A>(program: Effect.Effect<A, CompanionFailure, tasks.IsolationServices>): Promise<A> =>
  toPromise(Effect.provide(program, tasks.IsolationEnv));

export const taskIsolation = (workspace: string, request: TaskIsolationRequest): Promise<TaskIsolation> =>
  run(tasks.taskIsolation(workspace, request));

export const isolateLateWriter = <J extends JobData>(workspace: string, job: J, request: TaskIsolationRequest): Promise<J> =>
  run(tasks.isolateLateWriter(workspace, job, request));

export const captureIsolation = (workspace: string, jobId: string, worktree: WorktreeInfo): Promise<IsolationInfo> =>
  run(tasks.captureIsolation(workspace, jobId, worktree));

export const sweepSnapshots = (workspace: string): Promise<void> => run(tasks.sweepSnapshots(workspace));

export const sessionChangedFiles = (client: MessageClient, sessionId: string, sinceMs: number): Promise<string[] | null> =>
  run(tasks.sessionChangedFiles(client, sessionId, sinceMs));

export const recordJobEnd = (workspace: string, job: JobData, options?: tasks.JobEndOptions): Promise<JobEndFields> =>
  run(tasks.recordJobEnd(workspace, job, options));

export const recordStoppedJob = (workspace: string, jobId: string): Promise<void> => run(tasks.recordStoppedJob(workspace, jobId));

export const requireFinishedJob = (ref: string | undefined, workspace: string): Promise<LocatedJob> => run(finishedJob(ref, workspace));
