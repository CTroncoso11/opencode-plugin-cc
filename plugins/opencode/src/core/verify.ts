// The --verify loop of a task run: run the command and, while it fails and
// --verify-retries allows, send the failure back to the OpenCode session
// (Schedule.recurs) before the next run. The job hook loads this module once
// a task run has finished, so the commands that only load the packs stay light.

import { Effect, Option, Ref, Schedule } from "effect";
import { describeVerifyFailure } from "../lib/verify.ts";
import type { VerifyRun } from "./domain/verify.ts";
import { commandFailed, legacyErrorOfFailure, VerifyFailedError, type CompanionFailure } from "./errors.ts";
import { settledPromise } from "./promise.ts";

export interface VerifySteps {
  readonly cmd: string;
  /** Fix-up turns after the first run; 0 runs the command once. */
  readonly retries: number;
  /** Run the command once; interruption aborts `signal`. */
  readonly run: (signal: AbortSignal) => Promise<VerifyRun>;
  /** Before each run (1-based attempt). */
  readonly starting: (attempt: number) => void;
  /** After each run. */
  readonly finished: (attempt: number, run: VerifyRun) => void;
  /** Send a failed run back to OpenCode; `attempt` is the run that failed. */
  readonly fix: (run: VerifyRun, attempt: number, signal: AbortSignal) => Promise<void>;
  /** Stops the loop like a failed step: the running command or fix-up prompt is aborted. */
  readonly signal?: AbortSignal;
}

export interface VerifyOutcome {
  /** Why the job fails, or null when the last run passed. */
  readonly failure: Error | null;
  /** Whether a fix-up prompt was sent. */
  readonly retried: boolean;
  /** Whether a run or a fix-up prompt failed before verify could finish. */
  readonly interrupted: boolean;
}

/** Fails with the abort reason once `signal` is aborted. */
const abortedBy = (signal: AbortSignal): Effect.Effect<never, CompanionFailure> =>
  Effect.callback<never, CompanionFailure>((resume) => {
    const stop = () => resume(Effect.fail(commandFailed(signal.reason)));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", stop));
  });

const step = (run: () => void): Effect.Effect<void, CompanionFailure> => Effect.try({ try: run, catch: commandFailed });

/** Run the verify loop; never fails: a failure is the outcome's `failure`. */
export const verifyLoop = (steps: VerifySteps): Effect.Effect<VerifyOutcome> =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const lastFailure = yield* Ref.make(Option.none<VerifyRun>());
    const retried = yield* Ref.make(false);

    const attempt = Effect.gen(function* () {
      const previous = yield* Ref.get(lastFailure);
      const number = yield* Ref.updateAndGet(attempts, (n) => n + 1);
      if (Option.isSome(previous)) {
        yield* Ref.set(retried, true);
        yield* settledPromise((signal) => steps.fix(previous.value, number - 1, signal), commandFailed);
      }
      yield* step(() => steps.starting(number));
      const run = yield* settledPromise(steps.run, commandFailed);
      yield* step(() => steps.finished(number, run));
      if (run.passed) return;
      yield* Ref.set(lastFailure, Option.some(run));
      return yield* new VerifyFailedError({
        message: `Verify failed after ${number} attempt(s): ${describeVerifyFailure(steps.cmd, run)}.`,
        output: run.output,
      });
    });

    const outcome = yield* attempt.pipe(
      Effect.retry({ schedule: Schedule.recurs(steps.retries), while: (failure) => failure._tag === "VerifyFailedError" }),
      Effect.raceFirst(steps.signal ? abortedBy(steps.signal) : Effect.never),
      Effect.match({
        onSuccess: () => ({ failure: null, interrupted: false }),
        onFailure: (failure) => ({ failure: legacyErrorOfFailure(failure), interrupted: failure._tag !== "VerifyFailedError" }),
      }),
    );
    return { ...outcome, retried: yield* Ref.get(retried) };
  });

export const runVerifyLoop = (steps: VerifySteps): Promise<VerifyOutcome> => Effect.runPromise(verifyLoop(steps));
