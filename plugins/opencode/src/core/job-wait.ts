// Wait for jobs that other processes run. A poll reconciles a job whose
// worker died; the waits repeat on a Schedule, so TestClock drives them, and
// the fanout of runJobs is bounded by its concurrency.

import { Clock, Console, Effect, Exit, Fiber, Layer, ManagedRuntime, Schedule } from "effect";
import { refreshInbox } from "../../scripts/lib/inbox-state.mjs";
import { printJobReport } from "../lib/cli.ts";
import { EXIT, type ExitCode } from "../lib/errors.ts";
import { isActiveJob, type StoredJob } from "../lib/job-control.ts";
import { HEAL_INTERVAL_MS, WAIT_POLL_MS } from "../lib/job-wait.ts";
import type { WaitWindow } from "../lib/task-launch.ts";
import { WAITING_STATUS } from "./domain/inbox.ts";
import { legacyErrorOf, type CompanionFailure } from "./errors.ts";
import { isSettled, lastAttemptOf } from "./escalation.ts";
import { legacy, legacyPromise } from "./legacy.ts";
import { JobHealer, JobHealerLive } from "./services/JobHealer.ts";
import { Process, ProcessLive } from "./services/Process.ts";
import { StateStore, StateStoreWithLock } from "./services/StateStore.ts";
import { nowIso } from "./time.ts";

export type { WaitWindow };

export const WORKER_EXITED = "The companion worker exited before the job finished.";

export type JobWaitServices = JobHealer | Process | StateStore;
export type JobPoll = (jobId: string) => Effect.Effect<StoredJob | null, CompanionFailure>;
export type JobPollerPromise = (jobId: string, signal?: AbortSignal) => Promise<StoredJob | null>;

export interface RunJobsOptions {
  /** Starts a pending job; may be async (a job stays pending until its worker runs). */
  readonly start: (jobId: string) => unknown;
  readonly concurrency?: number;
  /** Gets the last attempt of a settled job and the ID it was started as. */
  readonly onSettled?: (job: StoredJob | null, jobId: string) => unknown;
  readonly shouldStop?: () => boolean;
}

const pollSchedule = Schedule.spaced(WAIT_POLL_MS);

/**
 * A reader of job records that reconciles jobs whose worker died: a session
 * that finished on the server is healed (at most every 30 s per job), and a
 * job whose worker exited before it opened a session is marked failed.
 * Without a worker nobody updates a waiting job's inbox, so it is read from
 * the server again (an answer may come from the OpenCode app).
 */
export const jobPoller = (workspace: string): Effect.Effect<JobPoll, never, JobWaitServices> =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const processes = yield* Process;
    const healer = yield* JobHealer;
    const nextHeal = new Map<string, number>();
    const workerGone = (job: StoredJob | null) =>
      job && isActiveJob(job) && job.pid ? Effect.map(processes.isAlive(job.pid), (alive) => !alive) : Effect.succeed(false);

    const find = (jobId: string) => store.findJob(workspace, jobId);

    return (jobId) =>
      Effect.gen(function* () {
        const current = yield* find(jobId);
        if (!current || !(yield* workerGone(current))) return current;
        if (current.status === WAITING_STATUS) {
          yield* legacyPromise(() => refreshInbox(workspace, current));
          return yield* find(jobId);
        }
        if (!current.opencodeSessionId) {
          // Re-read: the worker may have finished between the two reads.
          if (yield* workerGone(yield* find(jobId))) {
            yield* store.upsertJob(workspace, {
              id: jobId, status: "failed", phase: "failed", completedAt: yield* nowIso, errorMessage: WORKER_EXITED,
            });
          }
          return yield* find(jobId);
        }
        if ((yield* Clock.currentTimeMillis) < (nextHeal.get(jobId) ?? 0)) return current;
        yield* healer.heal(workspace, [jobId]);
        nextHeal.set(jobId, (yield* Clock.currentTimeMillis) + HEAL_INTERVAL_MS);
        return yield* find(jobId);
      });
  });

/**
 * Poll the last attempt of the escalation chain that starts at `jobId`; a
 * retry created while polling is followed too.
 */
const pollLastAttempt = (workspace: string, poll: JobPoll, jobId: string): Effect.Effect<StoredJob | null, CompanionFailure> =>
  Effect.gen(function* () {
    const seen = new Set<string>();
    let job = yield* poll(jobId);
    while (job && !seen.has(job.id)) {
      seen.add(job.id);
      const last = lastAttemptOf(workspace, job);
      if (last.id === job.id) break;
      job = yield* poll(last.id);
    }
    return job;
  });

/** A JavaScript callback whose result (or rejection) is awaited and ignored. */
const callback = (run: () => unknown): Effect.Effect<void> =>
  Effect.promise(() => Promise.resolve().then(run).then(() => undefined, () => undefined));

/**
 * Start jobs with `start`, at most `concurrency` at a time, and wait until
 * none is active. Jobs that are no longer pending (failed early, cancelled)
 * are not started. A job run with --escalate settles when the last attempt of
 * its chain does; `onSettled(job, id)` gets that attempt and the id it was
 * started as, runs without holding up the other jobs, and every call has
 * finished when this ends. `shouldStop` ends the wait early.
 */
export const runJobs = (
  workspace: string,
  jobIds: ReadonlyArray<string>,
  { start, concurrency = jobIds.length, onSettled, shouldStop = () => false }: RunJobsOptions,
): Effect.Effect<Array<StoredJob | null>, CompanionFailure, JobWaitServices> =>
  Effect.scoped(Effect.gen(function* () {
    const poll = yield* jobPoller(workspace);
    const scope = yield* Effect.scope;
    const background: Array<Fiber.Fiber<void>> = [];
    const inBackground = (run: () => unknown) => Effect.map(Effect.forkIn(callback(run), scope), (fiber) => void background.push(fiber));

    const store = yield* StateStore;
    const stopped = Effect.sync(shouldStop);

    const settle = (jobId: string) =>
      Effect.gen(function* () {
        if ((yield* stopped) || (yield* store.findJob(workspace, jobId))?.status !== "pending") return;
        yield* inBackground(() => start(jobId));
        const job = yield* pollLastAttempt(workspace, poll, jobId).pipe(
          Effect.repeat({ schedule: pollSchedule, until: (last) => isSettled(last) || shouldStop() }),
        );
        if (onSettled && isSettled(job)) yield* inBackground(() => onSettled(job, jobId));
      });

    yield* Effect.forEach(jobIds, settle, { concurrency: Math.max(1, concurrency), discard: true });
    yield* Fiber.joinAll(background);
    return yield* Effect.forEach(jobIds, (jobId) => store.findJob(workspace, jobId));
  }));

type WaitStep =
  | { readonly kind: "report"; readonly jobId: string }
  | { readonly kind: "running"; readonly jobId: string }
  | { readonly kind: "wait"; readonly jobId: string };

/**
 * Wait until the job ends or the deadline passes. A failed --escalate job
 * hands over to the job that retries it. A finished job, or one waiting for
 * input, prints its report; a job still running prints one JSON line and
 * ends with EXIT.RUNNING.
 */
export const awaitJobReport = (workspace: string, jobId: string, { startedAt, deadline }: WaitWindow): Effect.Effect<ExitCode, CompanionFailure, JobWaitServices> =>
  Effect.gen(function* () {
    const poll = yield* jobPoller(workspace);
    let current = jobId;
    const step: Effect.Effect<WaitStep, CompanionFailure> = Effect.gen(function* () {
      const job = yield* pollLastAttempt(workspace, poll, current);
      current = job?.id ?? current;
      if (job?.status === WAITING_STATUS || isSettled(job)) return { kind: "report", jobId: current } as const;
      const now = yield* Clock.currentTimeMillis;
      return { kind: now >= deadline ? "running" : "wait", jobId: current } as const;
    });

    const outcome = yield* step.pipe(Effect.repeat({ schedule: pollSchedule, until: (result) => result.kind !== "wait" }));
    if (outcome.kind === "report") return yield* legacy(() => printJobReport(workspace, outcome.jobId));

    const now = yield* Clock.currentTimeMillis;
    const logFile = yield* (yield* StateStore).jobLogPath(workspace, outcome.jobId);
    yield* Console.log(JSON.stringify({
      status: "running",
      elapsed: Math.floor((now - startedAt) / 1000),
      task_id: outcome.jobId,
      workspace,
      log_file: logFile,
      next: `wait-and-result ${outcome.jobId} --cwd "${workspace}"`,
    }));
    return EXIT.RUNNING;
  });

export const layer = Layer.mergeAll(JobHealerLive, ProcessLive, StateStoreWithLock);

const signalOptions = (signal: AbortSignal | undefined) => (signal ? { signal } : undefined);

const legacyResult = <A>(exit: Exit.Exit<A, CompanionFailure>): A => {
  if (Exit.isSuccess(exit)) return exit.value;
  throw legacyErrorOf(exit.cause);
};

/** Run a wait for JavaScript callers: a failure rejects with the error JavaScript expects. */
const runWait = <A>(program: Effect.Effect<A, CompanionFailure, JobWaitServices>, signal?: AbortSignal): Promise<A> =>
  Effect.runPromiseExit(program.pipe(Effect.provide(layer)), signalOptions(signal)).then(legacyResult);

/** jobPoller for JavaScript callers: its services live as long as the poller. */
export function jobPollerPromise(workspace: string): JobPollerPromise {
  const runtime = ManagedRuntime.make(layer);
  const poller = runtime.runPromise(jobPoller(workspace));
  return (jobId, signal) => poller.then((poll) => runtime.runPromiseExit(poll(jobId), signalOptions(signal))).then(legacyResult);
}

export const runJobsPromise = (workspace: string, jobIds: ReadonlyArray<string>, options: RunJobsOptions, signal?: AbortSignal) =>
  runWait(runJobs(workspace, jobIds, options), signal);

export const awaitJobReportPromise = (workspace: string, jobId: string, window: WaitWindow, signal?: AbortSignal) =>
  runWait(awaitJobReport(workspace, jobId, window), signal);
