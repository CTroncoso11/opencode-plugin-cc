import { Cause, Effect, Exit, Layer } from "effect";
import type { JobContext, ProgressSnapshot, RunResult, JobHookEvent } from "../../plugins/opencode/src/core/domain/hooks.ts";
import { attemptPromise, commandFailed, legacyErrorOf } from "../../plugins/opencode/src/core/errors.ts";
import { childAttempt } from "../../plugins/opencode/src/lib/attempts.ts";
import * as autoHeal from "../../plugins/opencode/src/core/auto-heal.ts";
import * as hooks from "../../plugins/opencode/src/core/job-hooks.ts";
import * as wait from "../../plugins/opencode/src/core/job-wait.ts";
import * as routing from "../../plugins/opencode/src/core/model-routing.ts";
import * as planFirst from "../../plugins/opencode/src/core/plan-first.ts";
import { toPromise } from "../../plugins/opencode/src/core/promise.ts";
import { AuditLogLive } from "../../plugins/opencode/src/core/services/AuditLog.ts";
import { StateStoreWithLock } from "../../plugins/opencode/src/core/services/StateStore.ts";
import * as stepHooks from "../../plugins/opencode/src/core/step-hooks.ts";
import * as launch from "../../plugins/opencode/src/core/task-launch.ts";
import * as runner from "../../plugins/opencode/src/core/task-runner.ts";
import * as tracked from "../../plugins/opencode/src/core/tracked-jobs.ts";
import * as verify from "../../plugins/opencode/src/core/verify.ts";
import type { HealAll, HealOptions, HealResult } from "../../plugins/opencode/src/lib/auto-heal.ts";
import type { ExitCode } from "../../plugins/opencode/src/lib/errors.ts";
import type { StoredJob } from "../../plugins/opencode/src/lib/job-control.ts";
import type { JsonRecord } from "../../plugins/opencode/src/lib/json.ts";
import type { AttemptEnd, EscalatedJob, RoutedRun } from "../../plugins/opencode/src/lib/model-routing.ts";
import type { CompanionClient, SessionMessage } from "../../plugins/opencode/src/lib/opencode-server.ts";
import type { SessionAccess } from "../../plugins/opencode/src/lib/plan-first.ts";
import { runSignal } from "../../plugins/opencode/src/lib/run-signal.ts";
import type { LaunchOptions, WaitWindow } from "../../plugins/opencode/src/lib/task-launch.ts";
import type { JobLog, RunOutcome, TrackedResult } from "../../plugins/opencode/src/lib/tracked-jobs.ts";
import type { VerifyCommandOptions } from "../../plugins/opencode/src/lib/verify.ts";
import type { VerifyRun } from "../../plugins/opencode/src/core/domain/verify.ts";

const trackedLayer = Layer.mergeAll(AuditLogLive, StateStoreWithLock);

export const autoHealJob = (workspace: string, job: StoredJob, options: HealOptions = {}): Promise<HealResult> =>
  toPromise(autoHeal.autoHealJob(workspace, job, options).pipe(Effect.provide(autoHeal.layer)));
export const autoHealJobs = (workspace: string, jobs: ReadonlyArray<StoredJob> | null | undefined, options: HealOptions = {}): Promise<HealAll> =>
  toPromise(autoHeal.autoHealJobs(workspace, jobs, options).pipe(Effect.provide(autoHeal.layer)));

export const escalateJob = (
  workspace: string, jobId: string, request: Readonly<JsonRecord>, tried: Array<string | null>, attempt: AttemptEnd = {},
): Promise<EscalatedJob | null> => toPromise(routing.escalateJob(workspace, jobId, request, tried, attempt).pipe(Effect.provide(routing.layer)));

export const runRoutedTask = async (workspace: string, jobId: string, request: Readonly<JsonRecord>): Promise<RoutedRun> => {
  const signal = runSignal();
  const exit = await Effect.runPromiseExit(routing.runRoutedTask(workspace, jobId, request).pipe(Effect.provide(routing.layer)), signal ? { signal } : {});
  if (Exit.isSuccess(exit)) return exit.value;
  const error = legacyErrorOf(exit.cause);
  if (Cause.hasInterruptsOnly(exit.cause)) return { jobId: childAttempt(workspace, jobId)?.id ?? jobId, ok: false, error };
  throw error;
};

export const runTrackedJob = <R extends TrackedResult>(workspace: string, job: { readonly id: string }, runnerFn: (log: JobLog) => Promise<R>): Promise<R> =>
  toPromise(tracked.trackedJob(workspace, job.id, (log) => attemptPromise(() => runnerFn(log))).pipe(Effect.provide(trackedLayer)), runSignal());
export const announceFinished = (workspace: string, jobId: string): Promise<void> =>
  toPromise(tracked.announceFinished(workspace, jobId).pipe(Effect.provide(trackedLayer)));
export const announceWaiting = (workspace: string, jobId: string): Promise<void> =>
  toPromise(tracked.announceWaiting(workspace, jobId).pipe(Effect.provide(trackedLayer)));
export const recordOutcome = (workspace: string, jobId: string, outcome: RunOutcome): Promise<void> =>
  toPromise(tracked.recordOutcome(workspace, jobId, outcome).pipe(Effect.provide(trackedLayer)));
export const recordJobOutcome = (
  workspace: string, job: StoredJob | null | undefined, client: CompanionClient, response: SessionMessage | null = null,
): Promise<void> => toPromise(tracked.recordJobOutcome(workspace, job, client, response).pipe(Effect.provide(trackedLayer))).catch(() => undefined);

const isProgress = (payload: ProgressSnapshot | RunResult | undefined): payload is ProgressSnapshot => payload !== undefined && "terminal" in payload;
const isResult = (payload: ProgressSnapshot | RunResult | undefined): payload is RunResult => payload !== undefined && "ok" in payload;

const runHooks = (event: JobHookEvent, ctx: JobContext, payload?: ProgressSnapshot | RunResult) => {
  if (event === "onBeforePrompt") return hooks.runBeforePrompt(ctx);
  if (event === "onProgress" && isProgress(payload)) return hooks.runProgress(ctx, payload);
  if (event === "onAfterRun" && isResult(payload)) return hooks.runAfterRun(ctx, payload);
  return Effect.try({ try: () => ctx.signal.throwIfAborted(), catch: commandFailed });
};

export function runJobHooks(event: "onBeforePrompt", ctx: JobContext): Promise<void>;
export function runJobHooks(event: "onProgress", ctx: JobContext, snapshot: ProgressSnapshot): Promise<void>;
export function runJobHooks(event: "onAfterRun", ctx: JobContext, result: RunResult): Promise<void>;
export function runJobHooks(event: JobHookEvent, ctx: JobContext, payload?: ProgressSnapshot | RunResult): Promise<void> {
  return toPromise(runHooks(event, ctx, payload));
}
export const runAfterRunHooks = (ctx: JobContext, result: RunResult): Promise<void> => toPromise(hooks.runAfterRun(ctx, result));

export const runStepHooks = (event: Parameters<typeof stepHooks.runStepEvent>[0], ctx: JobContext): Promise<void> =>
  Effect.runPromise(stepHooks.runStepEvent(event, ctx));

export const spawnJobProcess = (workspace: string, jobId: string, subcommand: string): Promise<number> =>
  toPromise(launch.spawnJobProcess(workspace, jobId, subcommand).pipe(Effect.provide(launch.layer)));
export const startTaskWorker = (workspace: string, jobId: string): Promise<number> => spawnJobProcess(workspace, jobId, "task-worker");
export const launchTask = (
  workspace: string, job: { readonly id: string; readonly request?: unknown }, options: LaunchOptions = {},
): Promise<ExitCode> => toPromise(launch.launchTask(workspace, job, options).pipe(Effect.provide(launch.layer)), runSignal());

export const awaitJobReport = (workspace: string, jobId: string, window: WaitWindow): Promise<number> =>
  toPromise(wait.awaitJobReport(workspace, jobId, window).pipe(Effect.provide(wait.layer)), runSignal());

export const liftPlanRestrictions = (client: SessionAccess, sessionId: string): Promise<void> =>
  toPromise(planFirst.liftPlanRestrictions(client, sessionId));

export const runVerifyCommand = async (cmd: string, { cwd, signal, timeoutMs }: VerifyCommandOptions): Promise<VerifyRun> => {
  signal?.throwIfAborted();
  const exit = await Effect.runPromiseExit(verify.runVerifyCommand(cmd, { cwd, ...(timeoutMs === undefined ? {} : { timeoutMs }) }), signal ? { signal } : {});
  if (Exit.isSuccess(exit)) return exit.value;
  const reason: unknown = signal?.reason;
  throw signal?.aborted ? (reason instanceof Error ? reason : new Error(String(reason))) : Cause.squash(exit.cause);
};

export function runTask(workspace: string, jobId: string, request: unknown): Promise<TrackedResult> {
  return Effect.runPromiseExit(runner.runTaskFrom(workspace, jobId, request).pipe(Effect.provide(runner.layer)), { signal: runSignal() }).then((exit) => {
    if (exit._tag === "Success") return exit.value;
    throw legacyErrorOf(exit.cause, runner.INTERRUPTED);
  });
}

export const callHookPromise = (call: () => unknown): Promise<void> => toPromise(hooks.callHook(call));

export const awaitJobReportPromise = (workspace: string, jobId: string, window: WaitWindow, signal?: AbortSignal): Promise<number> =>
  toPromise(wait.awaitJobReport(workspace, jobId, window).pipe(Effect.provide(wait.layer)), signal);

export function runTaskPromise(workspace: string, jobId: string, request: unknown, signal?: AbortSignal): Promise<TrackedResult> {
  return Effect.runPromiseExit(runner.runTaskFrom(workspace, jobId, request).pipe(Effect.provide(runner.layer)), { signal }).then((exit) => {
    if (exit._tag === "Success") return exit.value;
    throw legacyErrorOf(exit.cause, runner.INTERRUPTED);
  });
}
