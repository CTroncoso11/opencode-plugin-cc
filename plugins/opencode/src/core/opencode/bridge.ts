// The boundary to promise callers of the client facade: they get the error
// the client threw before, not a tagged one.

import { Cause, Effect, Exit, Option } from "effect";
import { legacyErrorOf, legacyErrorOfFailure, type CompanionFailure } from "../errors.ts";
import { OpenCodeError } from "../errors.ts";

/** What a promise caller expects to be rejected with: the error the client threw, else the error of the failure's exit code. */
const rejection = (failure: CompanionFailure): unknown =>
  failure instanceof OpenCodeError ? (failure.cause ?? new Error(failure.message)) : legacyErrorOfFailure(failure);

/**
 * Run a client program for a promise caller. `signal` interrupts it; the
 * promise settles after the finalizers ran, and an interruption by the
 * signal rejects with the reason of the signal.
 */
export const runClientCall = <A>(program: Effect.Effect<A, CompanionFailure>, signal?: AbortSignal): Promise<A> =>
  Effect.runPromiseExit(program, signal ? { signal } : {}).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    const failure = Cause.findErrorOption(exit.cause);
    if (Option.isSome(failure)) return Promise.reject(rejection(failure.value));
    return Promise.reject(signal?.aborted ? signal.reason : legacyErrorOf(exit.cause));
  });
