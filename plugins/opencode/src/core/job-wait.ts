// Wait for jobs that other processes run. A poll reconciles a job whose
// worker died; the waits repeat on a Schedule, so TestClock drives them, and
// the fanout of runJobs is bounded by its concurrency.

import { Clock, Console, Effect, Exit, FiberSet, Layer, Option, Schedule, Schema } from "effect";
import { refreshInbox } from "../lib/inbox-state.ts";
import { printJobReport } from "../lib/cli.ts";
import { EXIT, type ExitCode } from "../lib/errors.ts";
import { isActiveJob, type StoredJob } from "../lib/job-control.ts";
import { HEAL_INTERVAL_MS, WAIT_POLL_MS } from "../lib/job-wait.ts";
import { formatProgressLine, PROGRESS_INTERVAL_MS, progressDue } from "../lib/progress-text.ts";
import type { WaitWindow } from "../lib/task-launch.ts";
import { WAITING_STATUS } from "./domain/inbox.ts";
import { JobProgress } from "./domain/progress.ts";
import { legacyErrorOf, type CompanionFailure } from "./errors.ts";
import { lastAttempt, stillRuns } from "../lib/attempts.ts";
import { legacy, legacyPromise } from "./legacy.ts";
import { JobHealer, JobHealerLive } from "./services/JobHealer.ts";
import { Process, ProcessLive } from "./services/Process.ts";
import { StateStore, StateStoreWithLock } from "./services/StateStore.ts";
import { nowIso } from "./time.ts";

export type { WaitWindow };

export const WORKER_EXITED = "The companion worker exited before the job finished.";

export type JobWaitServices = JobHealer | Process | StateStore;
export type JobPoll = (jobId: string) => Effect.Effect<StoredJob | null, CompanionFailure>;

export interface RunJobsOptions<R> {
  /** Starts a pending job; a failure leaves the job to its own record. */
  readonly start: (jobId: string) => Effect.Effect<void, CompanionFailure, R>;
  readonly concurrency: number;
  /** Called with the last attempt of a settled job and the ID it was started as. */
  readonly onSettled?: (job: StoredJob | null, jobId: string) => Effect.Effect<void, CompanionFailure, R>;
  /** Polled; when it holds, the jobs not settled yet are no longer waited for. */
  readonly shouldStop: Effect.Effect<boolean>;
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
      const last = lastAttempt(workspace, job);
      if (last.id === job.id) break;
      job = yield* poll(last.id);
    }
    return job;
  });

/**
 * Start jobs, at most `concurrency` at a time, and wait until none is
 * active. Jobs that are no longer pending (failed early, cancelled) are not
 * started. A job run with --escalate settles when the last attempt of its
 * chain does. `onSettled` runs without holding up the other jobs, and every
 * call has finished when this ends. Dead workers are reconciled while waiting.
 */
export const runJobs = <R>(
  workspace: string,
  jobIds: ReadonlyArray<string>,
  options: RunJobsOptions<R>,
): Effect.Effect<void, CompanionFailure, R | JobWaitServices> =>
  Effect.scoped(Effect.gen(function* () {
    const poll = yield* jobPoller(workspace);
    const store = yield* StateStore;
    const settling = yield* FiberSet.make<void>();
    const runOne = (jobId: string) =>
      Effect.gen(function* () {
        if ((yield* store.findJob(workspace, jobId))?.status !== "pending") return;
        yield* options.start(jobId).pipe(Effect.ignore);
        const job = yield* pollLastAttempt(workspace, poll, jobId).pipe(
          Effect.repeat({ schedule: pollSchedule, until: (last) => !stillRuns(last) }),
        );
        if (options.onSettled) yield* FiberSet.run(settling, Effect.uninterruptible(options.onSettled(job, jobId)).pipe(Effect.ignore));
      });
    const stopped = options.shouldStop.pipe(Effect.repeat({ schedule: pollSchedule, until: (stop) => stop }));
    yield* Effect.raceFirst(
      Effect.forEach(jobIds, runOne, { concurrency: Math.max(1, options.concurrency), discard: true }),
      Effect.asVoid(stopped),
    );
    yield* FiberSet.awaitEmpty(settling);
  }));

const decodeProgress = Schema.decodeUnknownOption(JobProgress);

/** The stderr line that tells how far a running job is. */
export const progressLine = (job: StoredJob, elapsedMs: number): string =>
  formatProgressLine({ elapsedMs, phase: job.phase, progress: Option.getOrNull(decodeProgress(job["progress"])) });

/** How a wait ended: the job (the last attempt of its chain) settled or waits for input, or the deadline passed. */
export interface WaitOutcome {
  readonly kind: "report" | "running";
  readonly jobId: string;
}

/**
 * Wait until the job ends, waits for input, or the deadline passes. A failed
 * --escalate job hands over to the job that retries it. With `progress`, a
 * progress line goes to stderr every few seconds.
 */
export const waitForJob = (workspace: string, jobId: string, { startedAt, deadline, progress = false }: WaitWindow): Effect.Effect<WaitOutcome, CompanionFailure, JobWaitServices> =>
  Effect.gen(function* () {
    const poll = yield* jobPoller(workspace);
    let current = jobId;
    let nextProgressAt = startedAt + PROGRESS_INTERVAL_MS;
    const step: Effect.Effect<WaitOutcome | null, CompanionFailure> = Effect.gen(function* () {
      const job = yield* pollLastAttempt(workspace, poll, current);
      current = job?.id ?? current;
      if (job?.status === WAITING_STATUS || !stillRuns(job)) return { kind: "report", jobId: current } as const;
      const now = yield* Clock.currentTimeMillis;
      if (progress && job && progressDue(now, nextProgressAt)) {
        nextProgressAt = now + PROGRESS_INTERVAL_MS;
        yield* Console.error(progressLine(job, now - startedAt));
      }
      return now >= deadline ? { kind: "running", jobId: current } as const : null;
    });
    const outcome = yield* step.pipe(Effect.repeat({ schedule: pollSchedule, until: (result) => result !== null }));
    return outcome ?? { kind: "running", jobId: current };
  });

/**
 * Wait for the job (see waitForJob). A finished job, or one waiting for
 * input, prints its report; a job still running prints one JSON line and
 * ends with EXIT.RUNNING.
 */
export const awaitJobReport = (workspace: string, jobId: string, window: WaitWindow): Effect.Effect<ExitCode, CompanionFailure, JobWaitServices> =>
  Effect.gen(function* () {
    const outcome = yield* waitForJob(workspace, jobId, window);
    if (outcome.kind === "report") return yield* legacy(() => printJobReport(workspace, outcome.jobId));

    const now = yield* Clock.currentTimeMillis;
    const logFile = yield* (yield* StateStore).jobLogPath(workspace, outcome.jobId);
    yield* Console.log(JSON.stringify({
      status: "running",
      elapsed: Math.floor((now - window.startedAt) / 1000),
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

/** Run a wait for promise-based callers: a failure rejects with the error they expect. */
const runWait = <A>(program: Effect.Effect<A, CompanionFailure, JobWaitServices>, signal?: AbortSignal): Promise<A> =>
  Effect.runPromiseExit(program.pipe(Effect.provide(layer)), signalOptions(signal)).then(legacyResult);

export const awaitJobReportPromise = (workspace: string, jobId: string, window: WaitWindow, signal?: AbortSignal) =>
  runWait(awaitJobReport(workspace, jobId, window), signal);
