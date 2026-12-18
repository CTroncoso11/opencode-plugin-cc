// Cancel a job: mark it cancelled, interrupt its OpenCode session, store what
// it used and changed, stop its worker, and cancel what it started: the
// escalation retry its worker created while stopping, and the active child
// jobs of a parent (fanout tasks, best-of candidates, queue items).

import { Effect, Layer, Schedule } from "effect";
import { recordStoppedJob } from "../../scripts/lib/isolation.mjs";
import { escalationPending, latestAttempt } from "../../scripts/lib/model-routing.mjs";
import { activeChildJobs, findJob, isActiveJob, readJob, type StoredJob } from "../lib/job-control.ts";
import { isRecord } from "../lib/json.ts";
import { recordJobOutcome } from "../lib/tracked-jobs.ts";
import type { CompanionFailure } from "./errors.ts";
import { AuditLog, AuditLogLive } from "./services/AuditLog.ts";
import { OpenCode, OpenCodeLive } from "./services/OpenCode.ts";
import { Process, ProcessLive } from "./services/Process.ts";
import { StateStore, StateStoreWithLock } from "./services/StateStore.ts";
import { nowIso } from "./time.ts";

export const WORKER_EXIT_WAIT = "3 seconds";
const WORKER_POLL = Schedule.spaced("100 millis");
const COMPANION_SCRIPT_NAME = "opencode-companion.mjs";
const DEFAULT_REASON = "Cancelled by user";

type CancelServices = StateStore | OpenCode | Process | AuditLog;

/** Whether a job can still be stopped: it runs, or it failed and its worker is about to start an escalation retry. */
export function isCancelable(job: StoredJob | null | undefined): boolean {
  return isActiveJob(job) || (job !== null && job !== undefined && escalationPending(job));
}

/** The last attempt of the escalation chain that starts at `job` (the job itself without one). */
export function lastAttemptOf(workspace: string, job: StoredJob): StoredJob {
  const last: unknown = latestAttempt(workspace, job);
  return isRecord(last) && typeof last["id"] === "string" ? readJob({ ...last, id: last["id"] }) : job;
}

const markCancelled = (workspace: string, id: string, reason: string) =>
  Effect.gen(function* () {
    const completedAt = yield* nowIso;
    yield* (yield* StateStore).upsertJob(workspace, { id, status: "cancelled", phase: "cancelled", completedAt, errorMessage: reason, inbox: [] });
  });

/** Abort the job's session, then store its usage, changes and end snapshot, and audit it. */
const abortJob = (workspace: string, job: StoredJob) =>
  Effect.gen(function* () {
    const sessionId = job.opencodeSessionId;
    if (sessionId) {
      yield* (yield* OpenCode).client(workspace, { start: false }).pipe(
        Effect.flatMap((client) => Effect.tryPromise(async () => {
          await client.abortSession(sessionId);
          await recordJobOutcome(workspace, job, client);
        })),
        Effect.ignore,
      );
    }
    yield* Effect.tryPromise(() => recordStoppedJob(workspace, job.id)).pipe(Effect.ignore);
    yield* (yield* AuditLog).recordJob(workspace, job.id);
  });

/**
 * Stop the job's worker with the processes it started, and wait briefly for
 * it to exit. A pid that no longer runs the companion (the worker died and
 * the system gave the pid to another program) is left alone. Whether a
 * worker was signalled.
 */
const stopWorker = (pid: number | null | undefined) =>
  Effect.gen(function* () {
    const processes = yield* Process;
    if (!pid || pid === process.pid || !(yield* processes.runsScript(pid, COMPANION_SCRIPT_NAME))) return false;
    yield* processes.killTree(pid);
    yield* processes.isAlive(pid).pipe(
      Effect.repeat({ schedule: WORKER_POLL, until: (alive) => !alive }),
      Effect.timeoutOption(WORKER_EXIT_WAIT),
    );
    return true;
  });

/** Cancel a cancelable job; the ids of every job cancelled, this one first. */
export const cancel = (workspace: string, job: StoredJob, reason = DEFAULT_REASON): Effect.Effect<string[], CompanionFailure, CancelServices> =>
  Effect.gen(function* () {
    const cancelled = [job.id];
    // Marked first: a worker that sees the abort then keeps the status and
    // does not start an escalation retry.
    yield* markCancelled(workspace, job.id, reason);
    yield* abortJob(workspace, job);
    if (yield* stopWorker(job.pid)) {
      // A retry created while the worker was stopping belongs to the same chain.
      const next = (id: string) => {
        const current = findJob(workspace, id);
        return current ? lastAttemptOf(workspace, current) : null;
      };
      for (let late = next(job.id); late && !cancelled.includes(late.id) && isActiveJob(late); late = next(late.id)) {
        yield* markCancelled(workspace, late.id, reason);
        cancelled.push(late.id);
        yield* abortJob(workspace, late);
      }
    }
    for (const id of [...cancelled]) cancelled.push(...yield* cancelChildren(workspace, id));
    return cancelled;
  });

/** Cancel the active jobs a parent started, also when the parent itself already stopped. */
export const cancelChildren = (workspace: string, parentId: string): Effect.Effect<string[], CompanionFailure, CancelServices> =>
  Effect.gen(function* () {
    const cancelled: string[] = [];
    for (const child of activeChildJobs(workspace, parentId)) {
      cancelled.push(...yield* cancel(workspace, child, `Parent job ${parentId} was cancelled`));
    }
    return cancelled;
  });

export const layer = Layer.mergeAll(AuditLogLive, OpenCodeLive, ProcessLive, StateStoreWithLock);

const runCancel = <A>(program: Effect.Effect<A, CompanionFailure, CancelServices>): Promise<A> =>
  Effect.runPromise(program.pipe(Effect.provide(layer)));

/** cancel for JavaScript callers. */
export const cancelJob = (workspace: string, job: StoredJob, reason?: string): Promise<string[]> => runCancel(cancel(workspace, job, reason));

/** cancelChildren for JavaScript callers. */
export const cancelChildJobs = (workspace: string, parentId: string): Promise<string[]> => runCancel(cancelChildren(workspace, parentId));
