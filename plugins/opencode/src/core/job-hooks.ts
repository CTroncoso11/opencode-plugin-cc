// The runner of job hooks (registry and contract: src/lib/job-hooks.ts). A hook
// callback may return a value, a promise or an Effect with no requirements.
// The hooks of an event run one after another; an interruption of the run
// interrupts the hook that runs and starts no later one.

import { Effect } from "effect";
import { listJobHooks } from "../lib/job-hooks.ts";
import type { JobContext, JobHookEvent, ProgressSnapshot, RunResult } from "./domain/hooks.ts";
import { commandFailed, defectsAsFailures, legacyErrorOfFailure, type CompanionFailure } from "./errors.ts";
import { toPromise } from "./promise.ts";

const isHookEffect = (value: unknown): value is Effect.Effect<unknown, unknown> => Effect.isEffect(value);

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === "object" && value !== null && "then" in value && typeof value.then === "function";

/** What a hook returned, as an Effect: an Effect runs as it is, a promise is awaited, any other value is done. */
const settled = (returned: unknown): Effect.Effect<unknown, unknown> => {
  if (isHookEffect(returned)) return returned;
  if (isThenable(returned)) return Effect.tryPromise({ try: () => Promise.resolve(returned), catch: (error) => error });
  return Effect.void;
};

/**
 * Call a hook callback and wait for what it returns. A throw, a rejection, a
 * failure or a defect of the hook is a CommandFailedError that keeps the
 * original error as its `cause`; an interruption passes through.
 */
export const callHook = (call: () => unknown): Effect.Effect<void, CompanionFailure> =>
  Effect.try({ try: call, catch: (error) => error }).pipe(
    Effect.flatMap(settled),
    Effect.asVoid,
    Effect.mapError(commandFailed),
    defectsAsFailures,
  );

/** callHook for a promise-based caller that calls a hook callback itself (a test, a script). */
export const callHookPromise = (call: () => unknown): Promise<void> => toPromise(callHook(call));

/** Stop when a hook (or the run's interruption) aborted the context; the failure is the abort reason. */
const unlessAborted = (ctx: JobContext) => Effect.try({ try: () => ctx.signal.throwIfAborted(), catch: commandFailed });

/** Run the onBeforePrompt hooks, then stop if one of them aborted. The first failure stops the run. */
export const runBeforePrompt = (ctx: JobContext): Effect.Effect<void, CompanionFailure> =>
  Effect.gen(function* () {
    for (const hook of listJobHooks("onBeforePrompt")) yield* callHook(() => hook.onBeforePrompt?.(ctx));
    yield* unlessAborted(ctx);
  });

/** Run the onProgress hooks, then stop if one of them aborted. */
export const runProgress = (ctx: JobContext, snapshot: ProgressSnapshot): Effect.Effect<void, CompanionFailure> =>
  Effect.gen(function* () {
    for (const hook of listJobHooks("onProgress")) yield* callHook(() => hook.onProgress?.(ctx, snapshot));
    yield* unlessAborted(ctx);
  });

/**
 * Run every onAfterRun hook, also after one of them fails: the failure fails
 * the run like `result.ok = false`, and the later hooks see it. The first
 * error is kept in `result.error`. Then stop if the run was aborted.
 */
export const runAfterRun = (ctx: JobContext, result: RunResult): Effect.Effect<void, CompanionFailure> =>
  Effect.gen(function* () {
    for (const hook of listJobHooks("onAfterRun")) {
      yield* callHook(() => hook.onAfterRun?.(ctx, result)).pipe(
        Effect.catch((failure) => Effect.sync(() => {
          result.error ??= legacyErrorOfFailure(failure);
          result.ok = false;
        })),
      );
    }
    yield* unlessAborted(ctx);
  });

const isProgress = (payload: ProgressSnapshot | RunResult | undefined): payload is ProgressSnapshot => payload !== undefined && "terminal" in payload;
const isResult = (payload: ProgressSnapshot | RunResult | undefined): payload is RunResult => payload !== undefined && "ok" in payload;

/** Run the hooks of one event. A payload that does not belong to the event runs no hook of it, but the abort check still applies. */
export const runHooks = (event: JobHookEvent, ctx: JobContext, payload?: ProgressSnapshot | RunResult): Effect.Effect<void, CompanionFailure> => {
  if (event === "onBeforePrompt") return runBeforePrompt(ctx);
  if (event === "onProgress" && isProgress(payload)) return runProgress(ctx, payload);
  if (event === "onAfterRun" && isResult(payload)) return runAfterRun(ctx, payload);
  return unlessAborted(ctx);
};
