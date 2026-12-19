import { Effect, Exit } from "effect";
import { legacyErrorOf, type CompanionFailure } from "./errors.ts";

/**
 * A promise as an Effect. Interruption aborts `signal`, then waits until the
 * promise has settled, so the cleanup the promise runs on abort (an
 * interrupted session, a stopped child task) is done when the effect ends.
 */
export const settledPromise = <A, E>(run: (signal: AbortSignal) => Promise<A>, onError: (error: unknown) => E): Effect.Effect<A, E> =>
  Effect.callback<A, E>((resume, signal) => {
    const promise = Promise.resolve().then(() => run(signal));
    promise.then((value) => resume(Effect.succeed(value)), (error: unknown) => resume(Effect.fail(onError(error))));
    return Effect.promise(() => promise.then(() => undefined, () => undefined));
  });

/**
 * Run a program for a promise-based caller. `signal` interrupts it, and the
 * promise settles after its finalizers ran. The run signal of the command is
 * not used unless it is given: the cleanup of a cancelled run calls this too.
 * A failure rejects with the error such a caller expects (see legacyErrorOf).
 */
export const toPromise = async <A>(self: Effect.Effect<A, CompanionFailure>, signal?: AbortSignal): Promise<A> => {
  const exit = await Effect.runPromiseExit(self, signal ? { signal } : {});
  if (Exit.isSuccess(exit)) return exit.value;
  throw legacyErrorOf(exit.cause);
};
