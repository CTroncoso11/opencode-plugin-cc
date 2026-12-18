import { Effect } from "effect";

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
