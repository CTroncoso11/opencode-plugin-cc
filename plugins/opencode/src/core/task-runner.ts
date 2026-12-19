// Runs one task job to the end, for a foreground task and for the detached
// worker. An admitted prompt is a scoped resource: when the run fails or is
// interrupted (Ctrl-C, SIGTERM, a hook's abort), its release interrupts the
// OpenCode session. A hook's abort (size and timeout watchdogs) and the budget watch
// interrupt the prompt by winning a race against it.

import { Cause, Clock, Deferred, Effect, Layer, Option, Schema } from "effect";
import { CompanionError, EXIT } from "../lib/errors.ts";
import { findJob } from "../lib/job-control.ts";
import { createJobContext, JobAbortError, listJobHooks, runAfterRunHooks, runJobHooks, type JobContext, type RunResult } from "../lib/job-hooks.ts";
import { watchdogStopKind } from "../lib/jobs.ts";
import { extractResponseText, type CompanionClient, type SessionMessage } from "../lib/opencode-server.ts";
import { jobDataPath } from "../lib/state.ts";
import {
  announceFinished, cancelledBeforeFinish, completeJobIn, failTrackedJob, jobCancelled, recordOutcome, startTrackedJob, summaryOf,
  type JobLog, type RunOutcome, type TrackedResult,
} from "../lib/tracked-jobs.ts";
import { planBudget, withBudgetWatch, type BudgetWatchInput } from "./budget-watch.ts";
import { JobRequest } from "./domain/job.ts";
import {
  attempt, attemptPromise, BudgetExceededError, CommandFailedError, commandFailed, defectsAsFailures, legacyErrorOf, legacyErrorOfFailure, SizeExceededError, TimeoutExceededError, type CompanionFailure,
} from "./errors.ts";
import { writeJsonAtomic } from "./fs.ts";
import { settledPromise } from "./promise.ts";
import { AuditLog, AuditLogLive } from "./services/AuditLog.ts";
import { Git, GitLive } from "./services/Git.ts";
import { OpenCode, OpenCodeLive } from "./services/OpenCode.ts";
import { StateStore, StateStoreWithLock } from "./services/StateStore.ts";
import { withStepEvents } from "./step-events.ts";
import { nowIso } from "./time.ts";

const INTERRUPTED = "The task run was interrupted.";


/** The failure of a run a hook aborted; a watchdog's stop reason picks the tag. */
export function abortFailure(error: JobAbortError): CompanionFailure {
  const fields = { message: error.stopReason, cause: error };
  switch (watchdogStopKind(error.stopReason)) {
    case "budget":
      return new BudgetExceededError(fields);
    case "size":
      return new SizeExceededError(fields);
    case "timeout":
      return new TimeoutExceededError(fields);
    default:
      return new CommandFailedError(fields);
  }
}

/** A hook's abort, or a budget stop of a later prompt (a verify fix-up), keeps its watchdog's tag. */
const classify = (failure: CompanionFailure): CompanionFailure => {
  const cause: unknown = "cause" in failure ? failure.cause : undefined;
  if (cause instanceof JobAbortError) return abortFailure(cause);
  if (cause instanceof CompanionError && cause.exitCode === EXIT.BUDGET) return new BudgetExceededError({ message: cause.message, cause });
  return failure;
};

/**
 * Run a job with its lifecycle: running, then completed with the body's
 * result, or failed with its error (a cancel wins over both). Finished
 * listeners see every ending, interruption included; so does the audit line,
 * except for a cancelled job, which the cancel audits.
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
    const finish = (cause: Cause.Cause<CompanionFailure>) =>
      Effect.tryPromise(async () => {
        failTrackedJob(workspace, jobId, legacyErrorOf(cause, INTERRUPTED), log);
        await announceFinished(workspace, jobId);
      }).pipe(Effect.ignore);
    const run = Effect.gen(function* () {
      yield* attempt(() => log.report("starting", `Job ${jobId} started`));
      const result = yield* body(log);
      yield* writeJsonAtomic(jobDataPath(workspace, jobId), result);
      const now = yield* nowIso;
      const completed = yield* store.modify(workspace, (state) => [completeJobIn(state, jobId, summaryOf(result), now), state] as const);
      if (!completed) return yield* Effect.fail(commandFailed(cancelledBeforeFinish(jobId)));
      yield* attempt(() => log.log(`[completed] Job ${jobId} completed`));
      yield* Effect.promise(() => announceFinished(workspace, jobId));
      return result;
    });
    const record = Effect.suspend(() => (jobCancelled(workspace, jobId) ? Effect.void : audit.recordJob(workspace, jobId)));
    return yield* run.pipe(Effect.onError(finish), Effect.ensuring(record));
  });

/** What a task asks for; `worktreeBefore` (an escalation retry) counts changed files from an earlier snapshot. */
export type TaskRequest = JobRequest;

const isTaskRequest = Schema.is(JobRequest);

const worktreeBeforeOf = (request: TaskRequest): string | null => {
  const before = request["worktreeBefore"];
  return typeof before === "string" ? before : null;
};

/** A hook's onBeforePrompt error: `--escalate` does not retry it. */
function markBeforePrompt(error: unknown): unknown {
  if (error instanceof Error) Object.assign(error, { beforePrompt: true });
  return error;
}

interface Started {
  readonly ctx: JobContext;
  readonly outcome: (response: SessionMessage | null) => RunOutcome;
}

/** Record what a failed run used and changed, and let the onAfterRun hooks see the failure. Never fails. */
const recordFailure = (workspace: string, jobId: string, { ctx, outcome }: Started, failure: CompanionFailure) =>
  Effect.promise(async () => {
    await recordOutcome(workspace, jobId, outcome(null)).catch(() => undefined);
    await runAfterRunHooks(ctx, { ok: false, error: legacyErrorOfFailure(failure) }).catch(() => undefined);
  });

const sessionOf = (client: CompanionClient, jobId: string, request: TaskRequest, log: JobLog) =>
  Effect.gen(function* () {
    if (request.resumeSessionId) {
      yield* attempt(() => log.report("starting", `Resuming OpenCode session ${request.resumeSessionId}`));
      return request.resumeSessionId;
    }
    const sessionId = yield* (yield* OpenCode).createSession(client, { title: `Task ${jobId}`, readOnly: !request.isWrite });
    yield* attempt(() => log.report("starting", `Created OpenCode session ${sessionId}`));
    return sessionId;
  });

/** The budget watch of a run's session, with the limits the run has now. */
const watchInput = (ctx: JobContext, client: CompanionClient, sinceMs: number) =>
  planBudget(ctx.workspace, ctx.options.flags ?? {}).pipe(Effect.map((plan): BudgetWatchInput => ({
    workspace: ctx.workspace, jobId: ctx.job.id, client, sessionId: ctx.sessionId, plan, sinceMs, log: ctx.log,
  })));

/**
 * The context's watchTurn: a later prompt (a verify fix-up) runs under the
 * same limits as the first one, and a stopped turn interrupts the session.
 */
const budgetedTurn = (getCtx: () => JobContext, client: CompanionClient, sinceMs: number) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<OpenCode | StateStore>();
    const opencode = yield* OpenCode;
    const run = Effect.runPromiseExitWith(services);
    return <A>(turn: (signal: AbortSignal) => Promise<A>, signal: AbortSignal): Promise<A> => {
      const ctx = getCtx();
      const sent = settledPromise(turn, commandFailed).pipe(
        Effect.onInterrupt(() => opencode.abortSession(client, ctx.sessionId).pipe(Effect.ignore)),
      );
      const watched = watchInput(ctx, client, sinceMs).pipe(Effect.flatMap((input) => withBudgetWatch(input, sent)));
      return run(watched, { signal }).then((exit) => {
        if (exit._tag === "Success") return exit.value;
        throw legacyErrorOf(exit.cause, INTERRUPTED);
      });
    };
  });

/** Send the prompt; a hook's abort interrupts it, and the admitted prompt's release interrupts the session. */
const promptRun = (ctx: JobContext, client: CompanionClient, aborted: Deferred.Deferred<never, CompanionFailure>, log: JobLog, sinceMs: number) =>
  Effect.gen(function* () {
    yield* Effect.tryPromise({ try: () => runJobHooks("onBeforePrompt", ctx), catch: (error) => commandFailed(markBeforePrompt(error)) });
    yield* attempt(() => log.report("investigating", "Sending task to OpenCode..."));
    const { agentName, model, isWrite } = ctx.options;
    yield* attempt(() => log.log(`Agent: ${agentName}, Model: ${model ?? "agent default"}, Write: ${isWrite}, Prompt: ${ctx.prompt.length} chars`));
    const watched = listJobHooks("onProgress").length > 0;
    const prompt = (yield* OpenCode).prompt(client, ctx.sessionId, ctx.prompt, {
      ...ctx.promptOptions,
      agent: agentName,
      model: model ?? undefined,
      readOnly: !isWrite,
      files: ctx.files,
      timeoutMs: ctx.timeoutMs,
      onProgress: watched ? (snapshot) => runJobHooks("onProgress", ctx, snapshot) : undefined,
    });
    const budgeted = withBudgetWatch(yield* watchInput(ctx, client, sinceMs), prompt);
    return yield* withStepEvents(ctx, client, budgeted.pipe(Effect.raceFirst(Deferred.await(aborted))));
  }).pipe(Effect.mapError(classify));

/** The body of a task job: connect, snapshot, session, hooks, prompt, outcome. */
const taskBody = (workspace: string, jobId: string, request: TaskRequest, log: JobLog) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    yield* attempt(() => log.report("starting", "Connecting to OpenCode server..."));
    const directory = findJob(workspace, jobId)?.worktree?.path ?? workspace;
    const client = yield* (yield* OpenCode).client(directory);
    const before = worktreeBeforeOf(request) ?? Option.getOrNull(yield* (yield* Git).snapshot(directory));
    yield* store.upsertJob(workspace, { id: jobId, worktreeBefore: before });

    const sessionId = yield* sessionOf(client, jobId, request, log);
    yield* store.upsertJob(workspace, { id: jobId, opencodeSessionId: sessionId });

    const aborted = yield* Deferred.make<never, CompanionFailure>();
    const interruption = new AbortController();
    const sinceMs = request.resumeSessionId ? yield* Clock.currentTimeMillis : 0;
    const watchTurn = yield* budgetedTurn(() => ctx, client, sinceMs);
    const ctx: JobContext = createJobContext({
      job: findJob(workspace, jobId) ?? { id: jobId },
      workspace, directory, client, sessionId, options: request, log: log.log,
      onAbort: (error) => void Deferred.doneUnsafe(aborted, Effect.fail(abortFailure(error))),
      interrupt: interruption.signal,
      watchTurn,
    });
    const started: Started = {
      ctx,
      outcome: (response) => ({
        client, sessionId, response, before, directory, sinceMs,
        request: { model: ctx.options.model, agentName: ctx.options.agentName },
      }),
    };

    const response = yield* promptRun(ctx, client, aborted, log, sinceMs).pipe(
      Effect.tapError((failure) => recordFailure(workspace, jobId, started, failure)),
    );
    yield* attempt(() => log.report("finalizing", "Collecting results..."));
    yield* attemptPromise(() => recordOutcome(workspace, jobId, started.outcome(response))).pipe(
      Effect.tapError((failure) => recordFailure(workspace, jobId, started, failure)),
    );
    const result: RunResult = { ok: true, text: extractResponseText("content" in response ? response : null), response };
    yield* settledPromise((signal) => {
      signal.addEventListener("abort", () => interruption.abort(signal.reason), { once: true });
      return runAfterRunHooks(ctx, result);
    }, commandFailed).pipe(Effect.mapError(classify));
    if (!result.ok) return yield* Effect.fail(classify(commandFailed(result.error ?? new Error("A job hook failed the run."))));
    const text = result.text ?? "";
    return { rendered: text, summary: text.slice(0, 500) };
  });

export const runTask = (workspace: string, jobId: string, request: TaskRequest) =>
  trackedJob(workspace, jobId, (log) => taskBody(workspace, jobId, request, log));

export const layer = Layer.mergeAll(AuditLogLive, GitLive, OpenCodeLive, StateStoreWithLock);

/**
 * runTask for promise-based callers: resolves to the job's result, or rejects
 * with the error the run ended with. `signal` interrupts the run.
 */
export function runTaskPromise(workspace: string, jobId: string, request: unknown, signal?: AbortSignal): Promise<TrackedResult> {
  const program = isTaskRequest(request)
    ? runTask(workspace, jobId, request)
    : Effect.fail(commandFailed(new Error(`Task ${jobId} has no valid request.`)));
  return Effect.runPromiseExit(program.pipe(Effect.provide(layer)), { signal }).then((exit) => {
    if (exit._tag === "Success") return exit.value;
    throw legacyErrorOf(exit.cause, INTERRUPTED);
  });
}
