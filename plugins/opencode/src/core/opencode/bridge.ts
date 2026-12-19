// The boundary of the promise client made by createClient (lib/opencode-server.ts):
// its callers get the error the client threw before, not a tagged one.

import { Cause, Effect, Exit, Option } from "effect";
import type { NativeClient, PromptOptions, SessionMessage, WaitOptions } from "../../lib/opencode-server.ts";
import { legacyErrorOf, legacyErrorOfFailure, OpenCodeError, type CompanionFailure } from "../errors.ts";
import type { OpenCodeApi } from "./api.ts";
import { apiFor } from "./client.ts";
import type { Subscribe } from "./events.ts";
import * as wait from "./session-wait.ts";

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

export const runWith = <A>(
  native: NativeClient, directory: string | undefined, use: (api: OpenCodeApi) => Effect.Effect<A, CompanionFailure>, signal?: AbortSignal,
): Promise<A> => runClientCall(use(apiFor(native, directory)), signal);

export const waitForSession = (api: OpenCodeApi, sessionId: string, startedAt: number, options: WaitOptions, subscribe: Subscribe): Effect.Effect<SessionMessage, OpenCodeError> =>
  wait.waitForSession(api, sessionId, startedAt, wait.fromPromiseOptions(options, subscribe));

export const sendPrompt = (api: OpenCodeApi, sessionId: string, text: string, options: PromptOptions, subscribe: Subscribe) =>
  wait.sendPrompt(api, sessionId, text, wait.fromPromiseOptions(options, subscribe));
