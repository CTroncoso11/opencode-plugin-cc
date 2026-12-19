import { Data, Effect } from "effect";
import { errorText } from "../../lib/errors.ts";
import { OpenCodeError } from "../errors.ts";

/** A request or wait that did not end in time. */
export class TimedOut extends Data.TaggedError("TimedOut")<{ readonly message: string }> {}

export const openCodeError = (text: (cause: unknown) => string) => (cause: unknown): OpenCodeError =>
  new OpenCodeError({ message: text(cause), cause });

export const toOpenCodeError = openCodeError(errorText);

/** An Error's own message without its name, as the v2 subcommands printed it. */
export const toPlainOpenCodeError = openCodeError((cause) => (cause instanceof Error ? cause.message : errorText(cause)));

/** A client request whose AbortSignal is aborted when the effect is interrupted. */
export const request = <A>(run: (signal: AbortSignal) => Promise<A>, toError: (cause: unknown) => OpenCodeError = toOpenCodeError): Effect.Effect<A, OpenCodeError> =>
  Effect.tryPromise({ try: run, catch: toError });

const timedOut = (what: string, ms: number): OpenCodeError => {
  const cause = new TimedOut({ message: `${what} timed out after ${ms} ms.` });
  return new OpenCodeError({ message: cause.message, cause });
};

/** Interrupts `self` (which aborts its request) and fails when it takes longer than `ms`. */
export const within = (ms: number, what = "OpenCode request") => <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | OpenCodeError, R> =>
  self.pipe(Effect.timeoutOrElse({ duration: ms, orElse: () => Effect.fail(timedOut(what, ms)) }));

/** Whether a failure is the end of a wait or request by its time limit. */
export const isTimedOut = (error: OpenCodeError): boolean => error.cause instanceof TimedOut;

/** Never succeeds; fails with the reason of the signal when it aborts. */
export const abortedBy = (signal: AbortSignal): Effect.Effect<never, OpenCodeError> =>
  Effect.callback<never, OpenCodeError>((resume, own) => {
    const fail = () => resume(Effect.fail(new OpenCodeError({ message: errorText(signal.reason), cause: signal.reason })));
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener("abort", fail, { once: true });
    own.addEventListener("abort", () => signal.removeEventListener("abort", fail), { once: true });
  });

/** Stops `self` with the signal, when there is one. */
export const withAbort = (signal: AbortSignal | undefined) => <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | OpenCodeError, R> =>
  signal ? Effect.raceFirst(self, abortedBy(signal)) : self;
