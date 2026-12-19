// A tracked job's lifecycle as programs: running, then completed or failed,
// audited once, with the finished listeners called once. Also what a run
// really used and changed (recordOutcome). The promise-based callers keep
// their names in src/lib/tracked-jobs.ts, which loads this module on first use.

import { Cause, Effect, Layer, Option, Ref, Schedule } from "effect";
import type { StoredJob } from "../lib/job-control.ts";
import { formatModel, type CompanionClient, type SessionMessage } from "../lib/opencode-server.ts";
import { jobDataPath } from "../lib/state.ts";
import { runSignal } from "../lib/run-signal.ts";
import {
  cancelledBeforeFinish, completeJobIn, failTrackedJob, finishedListeners, jobCancelled, jobUsageSince, settleTimeout, startTrackedJob, summaryOf,
  waitingListeners, type JobLog, type RunOutcome, type TrackedResult,
} from "../lib/tracked-jobs.ts";
import type { JobFinishedListener } from "./domain/hooks.ts";
import { attempt, attemptPromise, commandFailed, legacyErrorOf, type CompanionFailure } from "./errors.ts";
import { writeJsonAtomic } from "./fs.ts";
import { jobChanges } from "./job-changes.ts";
import { pricedUsage } from "./opencode/priced-usage.ts";
import { promiseMessages, sessionMessages } from "./opencode/usage.ts";
import { toPromise } from "./promise.ts";
import { AuditLog, AuditLogLive } from "./services/AuditLog.ts";
import { GitLive } from "./services/Git.ts";
import { request as clientRequest } from "./services/OpenCode.ts";
import { PriceCacheLive } from "./services/Pricing.ts";
import { SettingsLive } from "./services/Settings.ts";
import { StateStore, StateStoreWithLock } from "./services/StateStore.ts";
import { nowIso } from "./time.ts";

const INTERRUPTED = "The task run was interrupted.";
const SETTLE_POLL = Schedule.spaced(250);

/** What the measures of recordOutcome read: git, the settings and the price cache. */
const measuring = Layer.mergeAll(GitLive, SettingsLive, PriceCacheLive);

const announce = (listeners: ReadonlyArray<JobFinishedListener>, workspace: string, jobId: string) =>
  Effect.gen(function* () {
    const job = yield* (yield* StateStore).findJob(workspace, jobId);
    if (!job) return;
    // A listener never changes the job's outcome.
    yield* Effect.forEach(
      listeners,
      (listener) => Effect.tryPromise({ try: async () => listener(job, workspace), catch: commandFailed }).pipe(Effect.ignore),
      { discard: true },
    );
  });

/** Call the listeners of `onJobFinished` with the stored job. */
export const announceFinished = (workspace: string, jobId: string) => announce(finishedListeners(), workspace, jobId);

/** Call the listeners of `onJobWaiting` with the stored job. */
export const announceWaiting = (workspace: string, jobId: string) => announce(waitingListeners(), workspace, jobId);

/**
 * Run a job with its lifecycle: running, then completed with the body's
 * result, or failed with its error (a cancel wins over both). Finished
 * listeners see every ending, interruption included, once; so does the audit
 * line, except for a cancelled job, which the cancel audits.
 */
export const trackedJob = <A extends TrackedResult, R>(
  workspace: string,
  jobId: string,
  body: (log: JobLog) => Effect.Effect<A, CompanionFailure, R>,
): Effect.Effect<A, CompanionFailure, R | StateStore | AuditLog> =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const audit = yield* AuditLog;
    const log = yield* attempt(() => startTrackedJob(workspace, jobId));
    const announced = yield* Ref.make(false);
    const announceOnce = Ref.getAndSet(announced, true).pipe(
      Effect.flatMap((done) => (done ? Effect.void : announceFinished(workspace, jobId))),
    );
    const finish = (cause: Cause.Cause<CompanionFailure>) =>
      attempt(() => failTrackedJob(workspace, jobId, legacyErrorOf(cause, INTERRUPTED), log)).pipe(Effect.ignore, Effect.andThen(announceOnce));
    const run = Effect.gen(function* () {
      yield* attempt(() => log.report("starting", `Job ${jobId} started`));
      const result = yield* body(log);
      yield* writeJsonAtomic(jobDataPath(workspace, jobId), result);
      const now = yield* nowIso;
      // The audit line is written before the update that shows the job completed.
      const completed = yield* store.modify(workspace, (state) => {
        const done = completeJobIn(state, jobId, summaryOf(result), now);
        if (done) audit.recordJobIn(workspace, state, jobId);
        return [done, state] as const;
      });
      if (!completed) return yield* Effect.fail(commandFailed(cancelledBeforeFinish(jobId)));
      yield* attempt(() => log.log(`[completed] Job ${jobId} completed`));
      yield* announceOnce;
      return result;
    });
    // Normally the status writes above audited the job; auditedAt keeps this from writing a second line.
    const record = Effect.suspend(() => (jobCancelled(workspace, jobId) ? Effect.void : audit.recordJob(workspace, jobId)));
    return yield* run.pipe(Effect.onError(finish), Effect.ensuring(record));
  });

/**
 * OpenCode stores the cost of the step that was running only when that step
 * ends, so an interrupted session is given a moment to go idle.
 */
const settleSession = (client: CompanionClient, sessionId: string) =>
  Effect.tryPromise({ try: (signal) => client.readSessionResult(sessionId, 0, signal), catch: commandFailed }).pipe(
    Effect.option,
    Effect.repeat({ schedule: SETTLE_POLL, until: (result) => Option.isNone(result) || result.value.terminal }),
    Effect.timeoutOption(settleTimeout()),
    Effect.asVoid,
  );

/** The model of the session's newest assistant message, for a run that ended before OpenCode answered. */
const lastModel = (client: CompanionClient, sessionId: string) =>
  attemptPromise(() => client.getMessagePage(sessionId, { limit: 10 })).pipe(
    Effect.map(({ data }) => {
      const last = data.find((message) => message.type === "assistant");
      return formatModel(last && "model" in last ? last.model : null);
    }),
    Effect.orElseSucceed((): string | null => null),
  );

const responseField = (response: SessionMessage | null | undefined, key: "model" | "agent"): unknown =>
  response && key in response ? Reflect.get(response, key) : undefined;

const known = (value: unknown): boolean => value !== null && value !== undefined;

/**
 * Store what the job really used and changed: the model, its usage and the
 * files it changed. Without `response` (a failed, cancelled or healed run) the
 * session is first given a moment to settle, and the model comes from the
 * request or the session.
 */
export const recordOutcome = (workspace: string, jobId: string, outcome: RunOutcome): Effect.Effect<void, CompanionFailure, StateStore> =>
  Effect.gen(function* () {
    const { client, sessionId, response = null, before, request, directory = workspace, sinceMs = 0 } = outcome;
    if (!response) yield* settleSession(client, sessionId);
    const answered = responseField(response, "model");
    const model = formatModel(answered && typeof answered === "object" ? answered : null) ?? request.model ?? (yield* lastModel(client, sessionId));
    const messages = yield* sessionMessages(promiseMessages(client), sessionId, sinceMs).pipe(Effect.orElseSucceed(() => null));
    const window = messages ? { messages } : {};
    const { filesChanged, usage } = yield* Effect.gen(function* () {
      const changed = yield* jobChanges({ directory, before: before ?? null, client, sessionId, sinceMs, ...window });
      const priced = yield* pricedUsage(
        { messages: promiseMessages(client), listModels: clientRequest(() => client.listModels()) }, sessionId, sinceMs, model, messages, directory,
      );
      return { filesChanged: changed, usage: Option.getOrNull(priced) };
    }).pipe(Effect.provide(measuring));
    const agent = responseField(response, "agent");
    const resolvedAgent = typeof agent === "string" ? agent : request.agentName ?? null;
    yield* (yield* StateStore).upsertJob(workspace, {
      id: jobId,
      ...(known(model) ? { model } : {}),
      ...(known(resolvedAgent) ? { agent: resolvedAgent } : {}),
      ...(known(filesChanged) ? { filesChanged } : {}),
      ...(known(usage) ? { usage } : {}),
    });
  });

/** recordOutcome for a stored job whose runner did not finish it (cancel, auto-heal). Never fails. */
export const recordJobOutcome = (
  workspace: string,
  job: StoredJob | null | undefined,
  client: CompanionClient,
  response: SessionMessage | null = null,
): Effect.Effect<void, never, StateStore> => {
  if (!job?.opencodeSessionId) return Effect.void;
  // The job keeps what it already recorded.
  return recordOutcome(workspace, job.id, {
    client,
    sessionId: job.opencodeSessionId,
    response,
    before: job.worktreeBefore,
    request: { model: job.model ?? null, agentName: job.agent ?? null },
    directory: job.worktree?.path ?? workspace,
    sinceMs: jobUsageSince(job),
  }).pipe(Effect.ignore);
};

/** The services of the programs above, for promise-based callers. */
export const layer = Layer.mergeAll(AuditLogLive, StateStoreWithLock);

export const recordOutcomePromise = (workspace: string, jobId: string, outcome: RunOutcome): Promise<void> =>
  toPromise(recordOutcome(workspace, jobId, outcome).pipe(Effect.provide(layer)));

export const recordJobOutcomePromise = (
  workspace: string,
  job: StoredJob | null | undefined,
  client: CompanionClient,
  response?: SessionMessage | null,
): Promise<void> => toPromise(recordJobOutcome(workspace, job, client, response).pipe(Effect.provide(layer))).catch(() => undefined);

export const announceFinishedPromise = (workspace: string, jobId: string): Promise<void> =>
  toPromise(announceFinished(workspace, jobId).pipe(Effect.provide(layer)));

export const announceWaitingPromise = (workspace: string, jobId: string): Promise<void> =>
  toPromise(announceWaiting(workspace, jobId).pipe(Effect.provide(layer)));

/** runTrackedJob for a promise-based runner: rejects with the runner's own error. */
export const runTrackedJobPromise = <R extends TrackedResult>(workspace: string, jobId: string, runner: (log: JobLog) => Promise<R>): Promise<R> =>
  toPromise(trackedJob(workspace, jobId, (log) => attemptPromise(() => runner(log))).pipe(Effect.provide(layer)), runSignal());

