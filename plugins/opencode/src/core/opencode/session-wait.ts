// Waiting for a session to finish, and sending a prompt and waiting for its answer.

import { Cause, Effect, Exit, Schedule } from "effect";
import type { PromptOptions, SessionMessage, SessionResult } from "../../lib/opencode-server.ts";
import { OpenCodeError, type UsageError } from "../errors.ts";
import type { OpenCodeApi, SendOptions } from "./api.ts";
import type { Subscribe } from "./events.ts";
import { isTimedOut, toOpenCodeError, within } from "./request.ts";
import { watchSession } from "./session-wake.ts";
import { POLL_MS, PROMPT_TIMEOUT_MS } from "./timing.ts";

export interface WaitOptions {
  /** Sees every non-terminal poll. */
  readonly onProgress?: ((result: SessionResult) => Effect.Effect<unknown, OpenCodeError>) | undefined;
  /** Replaces the default completion timeout. */
  readonly timeoutMs?: number | undefined;
  /** Wait on a pending permission request instead of failing the run. */
  readonly relayInput?: boolean | undefined;
  /** The event stream that wakes the wait; without one it polls. */
  readonly subscribe?: Subscribe | undefined;
}

export interface PromptRun extends SendOptions, WaitOptions {}

/** Interrupt the session on the server; a session that cannot be interrupted is left. */
export const interruptSession = (api: OpenCodeApi, sessionId: string): Effect.Effect<void> => Effect.ignore(api.abortSession(sessionId));

const needsPermission = (action: string, resources: ReadonlyArray<string>): OpenCodeError =>
  new OpenCodeError({
    message: `OpenCode needs permission for ${action}: ${resources.join(", ")}. Configure a narrow allow rule and retry, or run the task with --background (without --unattended) to answer it with the answer subcommand; no global permissions were changed.`,
  });

/**
 * Wait until the session is idle and return its last assistant message.
 * Session events wake the loop at once; polling stays as the fallback. With
 * `relayInput` a pending permission request waits for an answer instead of
 * failing the run. A failure, the timeout or an interruption interrupts the
 * session before the effect ends.
 */
export const waitForSession = (
  api: OpenCodeApi, sessionId: string, startedAt: number, { onProgress, timeoutMs, relayInput = false, subscribe }: WaitOptions = {},
): Effect.Effect<SessionMessage, OpenCodeError> =>
  Effect.gen(function* () {
    const wake = yield* watchSession(subscribe, sessionId);
    const poll = Effect.gen(function* () {
      const result = yield* api.readSessionResult(sessionId, startedAt);
      if (result.terminal) {
        if (result.outcome !== "succeeded" || !result.message) {
          return yield* new OpenCodeError({ message: result.error || `OpenCode session ${result.outcome || "ended without a response"}.` });
        }
        return result.message;
      }
      if (onProgress) yield* onProgress(result);
      if (!relayInput) {
        const [first] = yield* api.listPermissions(sessionId);
        if (first) return yield* needsPermission(first.action, first.resources);
      }
      yield* wake.next(POLL_MS);
      return null;
    });
    const message = yield* Effect.repeat(poll, { schedule: Schedule.forever, until: (found) => found !== null });
    return message ?? (yield* new OpenCodeError({ message: "The OpenCode session wait ended without a message." }));
  }).pipe(
    Effect.scoped,
    Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : interruptSession(api, sessionId))),
    within(timeoutMs || PROMPT_TIMEOUT_MS, "The OpenCode session"),
  );

/** A prompt whose request ended without an answer may still have reached the server. */
const maybeAdmitted = (cause: Cause.Cause<OpenCodeError | UsageError>): boolean => {
  if (Cause.hasInterrupts(cause)) return true;
  const failure = Cause.findErrorOption(cause);
  return failure._tag === "Some" && failure.value._tag === "OpenCodeError" && isTimedOut(failure.value);
};

/**
 * Send a prompt and wait until the session is idle. A prompt that may have
 * been admitted when its request was interrupted or timed out is interrupted
 * too; once it is admitted, the wait interrupts the session on any failure.
 */
export const sendPrompt = (
  api: OpenCodeApi, sessionId: string, text: string, options: PromptRun = {},
): Effect.Effect<SessionMessage, OpenCodeError | UsageError> =>
  Effect.gen(function* () {
    const admitted = yield* api.sendPromptAsync(sessionId, text, options).pipe(
      Effect.onExit((exit) => (Exit.isFailure(exit) && maybeAdmitted(exit.cause) ? interruptSession(api, sessionId) : Effect.void)),
    );
    return yield* waitForSession(api, sessionId, admitted.time.created, options);
  });

/** The options of a promise caller (`signal` aside) as the options of a program. */
export const fromPromiseOptions = (options: PromptOptions, subscribe: Subscribe | undefined): PromptRun => {
  const { onProgress } = options;
  return {
    ...options,
    subscribe,
    onProgress: onProgress && ((result: SessionResult) => Effect.tryPromise({ try: () => Promise.resolve(onProgress(result)), catch: toOpenCodeError })),
  };
};
