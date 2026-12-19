// The --escalate chain as programs: run a task, and when it fails, create the
// job that retries it with the next profile until one succeeds or the list
// ends. An interrupted run is never retried, and its chain is still recorded.
// The pure parts (the chain, the prompt, the limits) stay in src/lib/model-routing.ts,
// which loads this module on first use.

import { Cause, Effect, Exit, Layer, Option, Ref } from "effect";
import { childAttempt, escalationAttempts } from "../lib/attempts.ts";
import {
  chainSince, decideEscalation, escalationPrompt, type AttemptEnd, type EscalatedJob, type RoutedRun,
} from "../lib/model-routing.ts";
import { recordField, stringField, type JsonRecord } from "../lib/json.ts";
import { listRunShortcuts } from "../lib/run-shortcuts.ts";
import { jobLogPath, upsertJobIn } from "../lib/state.ts";
import { newJobRecord } from "../lib/tracked-jobs.ts";
import type { Usage } from "./domain/usage.ts";
import { legacyErrorOf, type CompanionFailure } from "./errors.ts";
import { legacyPromise } from "./legacy.ts";
import { toPromise } from "./promise.ts";
import type { AuditLog } from "./services/AuditLog.ts";
import { Git } from "./services/Git.ts";
import { OpenCode } from "./services/OpenCode.ts";
import { Settings, SettingsLive } from "./services/Settings.ts";
import { StateStore } from "./services/StateStore.ts";
import { layer as taskLayer, runTaskFrom } from "./task-runner.ts";
import { nowIso } from "./time.ts";

export type RoutingServices = AuditLog | Git | OpenCode | Settings | StateStore;

/** Whether a shortcut of a pack finished the job; the first that does wins. */
const takeRunShortcut = (workspace: string, jobId: string, request: Readonly<JsonRecord>) =>
  Effect.findFirst(listRunShortcuts(), (shortcut) => legacyPromise(() => shortcut.run(workspace, jobId, request))).pipe(Effect.map(Option.isSome));

/** Tokens, cost and steps of every attempt so far; they share one session. None when the server cannot be read. */
export const chainUsage = (workspace: string, jobId: string, request: Readonly<JsonRecord>): Effect.Effect<Usage | null, never, OpenCode | StateStore> =>
  Effect.gen(function* () {
    const job = yield* (yield* StateStore).findJob(workspace, jobId);
    if (!job?.opencodeSessionId) return null;
    const opencode = yield* OpenCode;
    const client = yield* opencode.client(job.worktree?.path ?? workspace, { start: false });
    return yield* opencode.sessionUsage(client, job.opencodeSessionId, chainSince(job, request));
  }).pipe(Effect.orElseSucceed((): Usage | null => null));

/**
 * Record the chain on the last attempt of an escalated task: the files
 * changed since the first attempt (when the attempt failed, so its own
 * outcome was not recorded) and the usage of all attempts.
 */
export const recordChain = (workspace: string, jobId: string, request: Readonly<JsonRecord>): Effect.Effect<void, CompanionFailure, Git | OpenCode | StateStore> =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const job = yield* store.findJob(workspace, jobId);
    const routing = recordField(job, "routing");
    const rootId = stringField(routing, "root");
    if (!job || !rootId) return;
    if (!job["filesChanged"] && job.worktreeBefore) {
      const changes = yield* (yield* Git).changes(job.worktree?.path ?? workspace, job.worktreeBefore);
      if (Option.isSome(changes)) yield* store.upsertJob(workspace, { id: jobId, filesChanged: changes.value });
    }
    const usage = yield* chainUsage(workspace, jobId, request);
    const attempts = escalationAttempts(workspace, yield* store.findJob(workspace, rootId)).length;
    yield* store.upsertJob(workspace, { id: jobId, routing: { ...routing, chain: { attempts, usage } } });
  });

/**
 * Create the job that retries `jobId` with the next model, or record why
 * there is none. `tried` collects the models already used; the failed model
 * is added. The retry and the failed job's pointer to it are one state write:
 * a cancel finds either no retry, or a retry the failed job points to.
 */
export const escalateJob = (
  workspace: string,
  jobId: string,
  request: Readonly<JsonRecord>,
  tried: Array<string | null>,
  attemptEnd: AttemptEnd = {},
): Effect.Effect<EscalatedJob | null, CompanionFailure, Settings | StateStore> =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    const job = yield* store.findJob(workspace, jobId);
    const model = job?.model ?? stringField(request, "model") ?? null;
    tried.push(model);
    if (!job) return null;
    const routing = recordField(job, "routing");
    const config = yield* (yield* Settings).get(workspace);
    const decision = decideEscalation({ job, request, model, tried, config }, attemptEnd);
    if ("reason" in decision) {
      yield* store.upsertJob(workspace, { id: jobId, routing: { ...routing, escalation: { to: null, reason: decision.reason } } });
      return null;
    }

    const { step, flags } = decision;
    const childRequest: JsonRecord = {
      ...request,
      model: step.model,
      profile: step.profile,
      resumeSessionId: job.opencodeSessionId,
      chainSinceMs: chainSince(job, request),
      worktreeBefore: job.worktreeBefore ?? null,
      originalTaskText: request["originalTaskText"] ?? request["taskText"],
      taskText: escalationPrompt(job, request, step.model),
      flags: { ...flags, model: step.ref },
    };
    const child = newJobRecord(workspace, "task", {
      sessionId: job.sessionId,
      agent: request["agentName"],
      model: step.model,
      resumeSessionId: job.opencodeSessionId,
      request: childRequest,
      parentJobId: jobId,
      title: job.title,
      recipe: job["recipe"],
      files: job["files"],
      worktree: job.worktree,
      routing: { profile: step.profile, source: "escalation", from: jobId, root: stringField(routing, "root") ?? jobId },
      pid: process.pid,
    });
    const now = yield* nowIso;
    const created = yield* store.modify(workspace, (state) => {
      if (state.jobs?.find((stored) => stored.id === jobId)?.["status"] === "cancelled") return [false, null] as const;
      upsertJobIn(state, { ...child, logFile: jobLogPath(workspace, child.id) }, now);
      upsertJobIn(state, { id: jobId, routing: { ...routing, escalation: { to: child.id, profile: step.profile, model: step.model } } }, now);
      return [true, state] as const;
    });
    return created ? { jobId: child.id, request: childRequest } : null;
  });

/**
 * Run a task; with --escalate, retry a failed run with the next profile until
 * one succeeds or the list ends. An interrupted run is not retried. The chain
 * is recorded on the last attempt however the run ends, interruption included.
 */
export const runRoutedTask = (workspace: string, jobId: string, request: Readonly<JsonRecord>): Effect.Effect<RoutedRun, CompanionFailure, RoutingServices> =>
  Effect.gen(function* () {
    if (yield* takeRunShortcut(workspace, jobId, request)) return { jobId, ok: true };
    const tried: Array<string | null> = [];
    const current = yield* Ref.make<EscalatedJob>({ jobId, request });
    const attempts = Effect.gen(function* () {
      for (;;) {
        yield* Effect.yieldNow;
        const at = yield* Ref.get(current);
        const exit = yield* Effect.exit(runTaskFrom(workspace, at.jobId, at.request));
        if (Exit.isSuccess(exit)) return { jobId: at.jobId, ok: true } satisfies RoutedRun;
        if (Cause.hasInterrupts(exit.cause)) return yield* Effect.failCause(exit.cause);
        const error = legacyErrorOf(exit.cause);
        const next = recordField(at.request, "flags")?.["escalate"]
          ? yield* chainUsage(workspace, at.jobId, at.request).pipe(
            Effect.flatMap((spent) => escalateJob(workspace, at.jobId, at.request, tried, { error, spent })),
          )
          : null;
        if (!next) return { jobId: at.jobId, ok: false, error } satisfies RoutedRun;
        yield* Ref.set(current, next);
      }
    });
    return yield* attempts.pipe(Effect.onExit(() =>
      Ref.get(current).pipe(
        Effect.flatMap((at) => recordChain(workspace, at.jobId, at.request)),
        Effect.catch((failure) => Effect.logWarning(`The escalation chain of ${jobId} was not recorded: ${failure.message}`)),
      )));
  });

export const layer = Layer.mergeAll(taskLayer, SettingsLive);

/** runRoutedTask for promise-based callers; `signal` interrupts it. An interrupted run resolves with its last attempt, failed. */
export const runRoutedTaskPromise = async (workspace: string, jobId: string, request: Readonly<JsonRecord>, signal?: AbortSignal): Promise<RoutedRun> => {
  const exit = await Effect.runPromiseExit(runRoutedTask(workspace, jobId, request).pipe(Effect.provide(layer)), signal ? { signal } : {});
  if (Exit.isSuccess(exit)) return exit.value;
  const error = legacyErrorOf(exit.cause);
  if (Cause.hasInterruptsOnly(exit.cause)) return { jobId: childAttempt(workspace, jobId)?.id ?? jobId, ok: false, error };
  throw error;
};

export const escalateJobPromise = (
  workspace: string,
  jobId: string,
  request: Readonly<JsonRecord>,
  tried: Array<string | null>,
  attemptEnd?: AttemptEnd,
): Promise<EscalatedJob | null> =>
  toPromise(escalateJob(workspace, jobId, request, tried, attemptEnd).pipe(Effect.provide(layer)));
