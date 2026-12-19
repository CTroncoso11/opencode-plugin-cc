// Cancel a job: mark it cancelled, interrupt its OpenCode session, store what
// it used and changed, stop its worker, and cancel what it started: the
// escalation retry its worker created while stopping, and the active child
// jobs of a parent (fanout tasks, best-of candidates, queue items).

import { Effect, Layer, Schedule } from "effect";
import { recordStoppedJob } from "./task-isolation.ts";
import { lastAttempt } from "../lib/attempts.ts";
import { activeChildJobs, findJob, isActiveJob, type StoredJob } from "../lib/job-control.ts";
import type { CompanionClient } from "../lib/opencode-server.ts";
import { settleTimeout } from "../lib/tracked-jobs.ts";
import type { CompanionFailure } from "./errors.ts";
import { AuditLog, AuditLogLive } from "./services/AuditLog.ts";
import { Git, GitLive } from "./services/Git.ts";
import { OpenCode, OpenCodeLive, request } from "./services/OpenCode.ts";
import { Process, ProcessLive } from "./services/Process.ts";
import { StateStore, StateStoreWithLock } from "./services/StateStore.ts";
import { Worktree, WorktreeLive } from "./services/Worktree.ts";
import { recordJobOutcome } from "./tracked-jobs.ts";
import { nowIso } from "./time.ts";

export const WORKER_EXIT_WAIT = "3 seconds";
const WORKER_POLL = Schedule.spaced("100 millis");
const SESSION_POLL = "250 millis";
const COMPANION_SCRIPT_NAME = "opencode-companion.";
const DEFAULT_REASON = "Cancelled by user";

export type CancelServices = AuditLog | Git | OpenCode | Process | StateStore | Worktree;

const markCancelled = (workspace: string, id: string, reason: string) =>
  Effect.gen(function* () {
    const completedAt = yield* nowIso;
    yield* (yield* StateStore).upsertJob(workspace, { id, status: "cancelled", phase: "cancelled", completedAt, errorMessage: reason, inbox: [] });
  });

/** Use a client of the running server with the session the job record names now; a job without one is skipped. Never fails. */
const withSession = (workspace: string, job: StoredJob, use: (client: CompanionClient, sessionId: string, current: StoredJob) => Effect.Effect<void, unknown, OpenCode | StateStore>) =>
  Effect.gen(function* () {
    const current = findJob(workspace, job.id) ?? job;
    const sessionId = current.opencodeSessionId;
    if (!sessionId) return;
    const client = yield* (yield* OpenCode).client(workspace, { start: false });
    yield* use(client, sessionId, current);
  }).pipe(Effect.ignore);

const interrupt = (client: CompanionClient, sessionId: string) =>
  Effect.flatMap(OpenCode, (opencode) => opencode.abortSession(client, sessionId));

/**
 * Interrupt the session until it stays idle. The server drops an interrupt
 * that arrives before the prompt it should stop, so one interrupt and one
 * idle answer are not enough.
 */
const quietSession = (client: CompanionClient, sessionId: string) => {
  const isQuiet = interrupt(client, sessionId).pipe(
    Effect.andThen(request((signal) => client.readSessionResult(sessionId, 0, signal))),
    Effect.map((result) => !result.running),
  );
  const staysQuiet = isQuiet.pipe(Effect.flatMap((quiet) => (quiet ? Effect.delay(isQuiet, SESSION_POLL) : Effect.succeed(false))));
  return staysQuiet.pipe(
    Effect.repeat({ schedule: Schedule.spaced(SESSION_POLL), until: (quiet) => quiet }),
    Effect.timeoutOption(settleTimeout()),
    Effect.ignore,
  );
};

/** Store the end snapshot of a stopped job and audit it. */
const recordStopped = (workspace: string, jobId: string) =>
  Effect.gen(function* () {
    yield* recordStoppedJob(workspace, jobId);
    yield* (yield* AuditLog).recordJob(workspace, jobId);
  });

/** Stop the session of a job without a worker, then store its usage, changes and end snapshot, and audit it. */
const abortJob = (workspace: string, job: StoredJob) =>
  withSession(workspace, job, (client, sessionId, current) => quietSession(client, sessionId).pipe(
    Effect.andThen(recordJobOutcome(workspace, current, client)),
  )).pipe(Effect.andThen(recordStopped(workspace, job.id)));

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
    yield* withSession(workspace, job, interrupt);
    const stopped = yield* stopWorker(findJob(workspace, job.id)?.pid ?? job.pid);
    // Only now: the worker may have recorded its session or sent the prompt
    // after the first interrupt.
    yield* abortJob(workspace, job);
    if (stopped) {
      // A retry created while the worker was stopping belongs to the same chain.
      const next = (id: string) => {
        const current = findJob(workspace, id);
        return current ? lastAttempt(workspace, current) : null;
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

export const layer = Layer.mergeAll(AuditLogLive, GitLive, OpenCodeLive, ProcessLive, StateStoreWithLock, WorktreeLive);
