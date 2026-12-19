// --verify: run a shell command after a task and, while it fails and
// --verify-retries allows, send the failure back to the OpenCode session
// (Schedule.recurs) before the next run. The command is a scoped child
// process: interruption kills its process tree and waits for it. The job hook
// loads this module once a task run has finished, so the commands that only
// load the packs stay light.

import { spawn, type ChildProcess } from "node:child_process";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Ref, Schedule } from "effect";
import { killProcessTree, mergeEnv } from "../lib/process.ts";
import {
  describeVerifyFailure, OUTPUT_LIMIT, PIPE_DRAIN_MS, tailText, TERMINATING, verifyShell, VERIFY_TIMEOUT_MS, type VerifyCommandOptions,
} from "../lib/verify.ts";
import type { VerifyRun } from "./domain/verify.ts";
import { commandFailed, legacyErrorOfFailure, VerifyFailedError, type CompanionFailure } from "./errors.ts";
import { settledPromise } from "./promise.ts";

const IS_WINDOWS = process.platform === "win32";

/** A verify command that runs: what it wrote, how it ended, and the events that tell so. */
interface Running {
  readonly child: ChildProcess;
  /** Ends with the exit code once the process and its pipes are closed. */
  readonly closed: Deferred.Deferred<number | null>;
  /** Ends when the process exits, before its pipes close. */
  readonly exited: Deferred.Deferred<void>;
  /** Stops listening for SIGTERM and SIGINT. */
  readonly detach: () => void;
  output: string;
  timedOut: boolean;
  error: Error | undefined;
}

const killTree = ({ child }: Running): void => killProcessTree(child.pid, "SIGKILL");

const destroyPipes = ({ child }: Running): void => {
  child.stdout?.destroy();
  child.stderr?.destroy();
};

/**
 * The command in its own process group. A SIGTERM or SIGINT to this process
 * kills it too (the group would outlive a worker stopped by cancel or
 * Ctrl+C); the process itself is left to the command runtime, which
 * interrupts the run so its finalizers run. Closing the scope kills a
 * command that still runs, and waits until it is closed.
 */
const startCommand = (cmd: string, cwd: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: (): Running => {
        const spec = verifyShell(cmd);
        const child = spawn(spec.command, spec.args, {
          cwd, env: mergeEnv({ CI: process.env["CI"] ?? "1" }), shell: spec.shell,
          stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: !IS_WINDOWS,
        });
        const closed = Deferred.makeUnsafe<number | null>();
        const exited = Deferred.makeUnsafe<void>();
        const stop = () => killProcessTree(child.pid, "SIGKILL");
        for (const name of TERMINATING) process.once(name, stop);
        const running: Running = {
          child, closed, exited, output: "", timedOut: false, error: undefined,
          detach: () => {
            for (const name of TERMINATING) process.removeListener(name, stop);
          },
        };
        const append = (chunk: Buffer | string) => {
          running.output += String(chunk);
          if (running.output.length > OUTPUT_LIMIT * 4) running.output = running.output.slice(-OUTPUT_LIMIT * 2);
        };
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);
        child.on("error", (error) => {
          running.error = error;
          Deferred.doneUnsafe(closed, Exit.succeed(null));
        });
        child.once("exit", () => Deferred.doneUnsafe(exited, Exit.void));
        child.on("close", (code) => Deferred.doneUnsafe(closed, Exit.succeed(code)));
        return running;
      },
      catch: (cause) => cause,
    }),
    (running) =>
      Effect.gen(function* () {
        running.detach();
        if (yield* Deferred.isDone(running.closed)) return;
        killTree(running);
        destroyPipes(running);
        yield* Deferred.await(running.closed);
      }),
  );

/** A background process the command started can keep the pipes open after the command exits; stop reading them so the run ends. */
const drainPipes = (running: Running) =>
  Deferred.await(running.exited).pipe(
    Effect.andThen(Effect.sleep(PIPE_DRAIN_MS)),
    Effect.andThen(Effect.sync(() => destroyPipes(running))),
  );

/**
 * Run a verify command through a shell in `cwd`. A command that cannot start
 * is a failed run. Past `timeoutMs` the command is killed and the run says so.
 * Interruption kills the command's process tree and waits until it is closed.
 */
export const runVerifyCommand = (cmd: string, { cwd, timeoutMs = VERIFY_TIMEOUT_MS }: Pick<VerifyCommandOptions, "cwd" | "timeoutMs">): Effect.Effect<VerifyRun> =>
  Effect.scoped(Effect.gen(function* () {
    const running = yield* startCommand(cmd, cwd);
    const draining = yield* Effect.forkChild(drainPipes(running));
    const closed = Deferred.await(running.closed);
    const exitCode = yield* closed.pipe(
      Effect.timeoutOption(timeoutMs),
      Effect.flatMap(Option.match({
        onSome: Effect.succeed,
        onNone: () => Effect.sync(() => {
          running.timedOut = true;
          killTree(running);
        }).pipe(Effect.andThen(closed)),
      })),
    );
    yield* Fiber.interrupt(draining);
    const notes = [
      ...(running.error ? [`\n${running.error.message}`] : []),
      ...(running.timedOut ? [`\nTimed out after ${Math.round(timeoutMs / 1000)}s.`] : []),
    ];
    return {
      passed: exitCode === 0 && !running.timedOut, exitCode, timedOut: running.timedOut, output: tailText([running.output, ...notes].join("")),
    } satisfies VerifyRun;
  })).pipe(
    Effect.catch((error: unknown) => Effect.succeed({ passed: false, exitCode: null, timedOut: false, output: String(error) } satisfies VerifyRun)),
  );

/** runVerifyCommand for promise-based callers; an aborted `signal` rejects with its reason. */
export const runVerifyCommandPromise = async (cmd: string, { cwd, signal, timeoutMs }: VerifyCommandOptions): Promise<VerifyRun> => {
  signal?.throwIfAborted();
  const exit = await Effect.runPromiseExit(runVerifyCommand(cmd, { cwd, ...(timeoutMs === undefined ? {} : { timeoutMs }) }), signal ? { signal } : {});
  if (Exit.isSuccess(exit)) return exit.value;
  const reason: unknown = signal?.reason;
  throw signal?.aborted ? (reason instanceof Error ? reason : new Error(String(reason))) : Cause.squash(exit.cause);
};

/** What the verify loop does, as programs. */
export interface VerifyProgram<R = never> {
  readonly cmd: string;
  /** Fix-up turns after the first run; 0 runs the command once. */
  readonly retries: number;
  /** Run the command once. */
  readonly run: Effect.Effect<VerifyRun, CompanionFailure, R>;
  /** Before each run (1-based attempt). */
  readonly starting: (attempt: number) => void;
  /** After each run. */
  readonly finished: (attempt: number, run: VerifyRun) => void;
  /** Send a failed run back to OpenCode; `attempt` is the run that failed. */
  readonly fix: (run: VerifyRun, attempt: number) => Effect.Effect<void, CompanionFailure, R>;
  /** Stops the loop like a failed step: the running command or fix-up prompt is aborted. */
  readonly signal?: AbortSignal;
}

/** The loop with promise-based steps; interruption aborts the `signal` of the step that runs. */
export interface VerifySteps extends Omit<VerifyProgram, "run" | "fix"> {
  /** Run the command once; interruption aborts `signal`. */
  readonly run: (signal: AbortSignal) => Promise<VerifyRun>;
  /** Send a failed run back to OpenCode; `attempt` is the run that failed. */
  readonly fix: (run: VerifyRun, attempt: number, signal: AbortSignal) => Promise<void>;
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
export const verifyProgram = <R>(steps: VerifyProgram<R>): Effect.Effect<VerifyOutcome, never, R> =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const lastFailure = yield* Ref.make(Option.none<VerifyRun>());
    const retried = yield* Ref.make(false);

    const attempt = Effect.gen(function* () {
      const previous = yield* Ref.get(lastFailure);
      const number = yield* Ref.updateAndGet(attempts, (n) => n + 1);
      if (Option.isSome(previous)) {
        yield* Ref.set(retried, true);
        yield* steps.fix(previous.value, number - 1);
      }
      yield* step(() => steps.starting(number));
      const run = yield* steps.run;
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

/** The verify loop over promise-based steps. */
export const verifyLoop = (steps: VerifySteps): Effect.Effect<VerifyOutcome> =>
  verifyProgram({
    ...steps,
    run: settledPromise(steps.run, commandFailed),
    fix: (run, attempt) => settledPromise((signal) => steps.fix(run, attempt, signal), commandFailed),
  });

export const runVerifyLoop = (steps: VerifySteps): Promise<VerifyOutcome> => Effect.runPromise(verifyLoop(steps));
