import { spawn, type ChildProcess } from "node:child_process";
import { Context, Deferred, Effect, Layer, Option, type Scope } from "effect";
import { entryArgs } from "../../lib/plugin-paths.ts";
import {
  buildSpawnCommand, isProcessAlive, isScriptProcess, killCompanionTree, killProcessTree, mergeEnv, resolveExecutable,
  type CommandResult, type DetachedOptions, type OrphanSpec, type RunOptions,
} from "../../lib/process.ts";
import { CommandFailedError, commandFailed } from "../errors.ts";

export type { CommandResult };

/** A child process that lives as long as its Scope. */
export interface ScopedChild {
  readonly pid: number;
  /** Ends with the exit code. */
  readonly exited: Effect.Effect<number>;
}

/** How long a stopped child may take to close before the stop gives up waiting. */
const CLOSE_WAIT = "5 seconds";

/** A spawned child. `result` is done when the child has closed or failed to start. */
interface Child {
  readonly proc: ChildProcess;
  readonly result: Deferred.Deferred<CommandResult>;
}

/**
 * Spawn a child and watch it from the first tick, so no event is missed
 * between the spawn and whoever waits for `result`. A failure to spawn is the
 * error; a failure to start the program is exit code 1 in `result`.
 */
const startChild = (command: string, args: ReadonlyArray<string>, options: RunOptions, capture: boolean) =>
  Effect.try({
    try: (): Child => {
      const env = mergeEnv(options.env);
      const spec = buildSpawnCommand(command, [...args], { env });
      const proc = spawn(spec.command, spec.args, {
        stdio: capture ? [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] : "ignore",
        cwd: options.cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments ?? false,
      });
      const result = Deferred.makeUnsafe<CommandResult>();
      let stdout = "";
      let stderr = "";
      proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      proc.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      const abort = () => killProcessTree(proc.pid);
      const finish = (exitCode: number, failure = "") => {
        options.signal?.removeEventListener("abort", abort);
        Deferred.doneUnsafe(result, Effect.succeed({ stdout, stderr: stderr + failure, exitCode }));
      };
      proc.on("close", (code) => finish(code ?? 1));
      proc.on("error", (error) => finish(1, String(error)));
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      if (options.input !== undefined) {
        proc.stdin?.on("error", () => {});
        proc.stdin?.end(options.input);
      }
      return { proc, result };
    },
    catch: (cause) => cause,
  });

/** Kill the process tree of a child that is still running and wait until it has closed. */
const stopChild = <A>(proc: ChildProcess, closed: Deferred.Deferred<A>) =>
  Effect.flatMap(Deferred.isDone(closed), (done) =>
    done
      ? Effect.void
      : Effect.sync(() => killProcessTree(proc.pid)).pipe(Effect.andThen(Deferred.await(closed)), Effect.timeoutOption(CLOSE_WAIT), Effect.asVoid));

/**
 * Run a command to completion; a spawn failure is exit code 1 with the error
 * on stderr. Interrupting it kills the child's process tree and ends only
 * after the child has closed.
 */
export const run = (command: string, args: ReadonlyArray<string>, options: RunOptions = {}): Effect.Effect<CommandResult> =>
  Effect.acquireUseRelease(
    startChild(command, args, options, true),
    ({ result }) => Deferred.await(result),
    ({ proc, result }) => stopChild(proc, result),
  ).pipe(Effect.catch((cause) => Effect.succeed<CommandResult>({ stdout: "", stderr: String(cause), exitCode: 1 })));

interface Launcher {
  readonly proc: ChildProcess;
  readonly closed: Deferred.Deferred<void>;
  readonly pid: Deferred.Deferred<number, CommandFailedError>;
}

const startLauncher = (command: string, args: ReadonlyArray<string>, options: DetachedOptions) =>
  Effect.try({
    try: (): Launcher => {
      const spec: OrphanSpec = { cmd: command, args: [...args], cwd: options.cwd, logFile: options.logFile };
      const proc = spawn(process.execPath, entryArgs("lib/orphan-launcher.mjs", [JSON.stringify(spec)]), {
        stdio: ["ignore", "pipe", "pipe"],
        cwd: options.cwd,
        env: mergeEnv(options.env),
        windowsHide: true,
      });
      const closed = Deferred.makeUnsafe<void>();
      const pid = Deferred.makeUnsafe<number, CommandFailedError>();
      let stdout = "";
      let stderr = "";
      // The detached process may inherit the launcher's pipes on Windows, so the
      // pid line is the signal, not the pipes closing.
      const finish = (outcome: Effect.Effect<number, CommandFailedError>) => {
        proc.stdout.destroy();
        proc.stderr.destroy();
        proc.unref();
        Deferred.doneUnsafe(pid, outcome);
      };
      proc.stdout.on("data", (chunk: Buffer) => {
        stdout += String(chunk);
        const started = Number.parseInt(stdout, 10);
        if (stdout.includes("\n") && started > 0) finish(Effect.succeed(started));
      });
      proc.stderr.on("data", (chunk: Buffer) => (stderr += String(chunk)));
      proc.once("error", (error) => {
        Deferred.doneUnsafe(closed, Effect.void);
        finish(Effect.fail(commandFailed(error)));
      });
      proc.once("close", (code) => {
        Deferred.doneUnsafe(closed, Effect.void);
        finish(Effect.fail(commandFailed(new Error(stderr.trim() || `the launcher exited with code ${code}`))));
      });
      return { proc, closed, pid };
    },
    catch: commandFailed,
  });

/** Stop a launcher whose pid nobody has read; a process it already started has no owner left, so it is stopped too. */
const stopLauncher = ({ proc, closed, pid }: Launcher) =>
  Effect.gen(function* () {
    if (yield* Deferred.isDone(pid)) return;
    yield* stopChild(proc, closed);
    if (!(yield* Deferred.isDone(pid))) return;
    const started = yield* Effect.option(Deferred.await(pid));
    if (Option.isSome(started)) yield* Effect.sync(() => killProcessTree(started.value));
  });

/**
 * Start a detached process through a short-lived launcher, so the process is
 * not a child of the caller. Succeeds with the pid of the started process.
 * Interrupting it before the pid is known stops the launcher and, when it got
 * that far, the process, and waits for the launcher to close.
 */
export const spawnOrphan = (command: string, args: ReadonlyArray<string>, options: DetachedOptions = {}): Effect.Effect<number, CommandFailedError> =>
  Effect.acquireUseRelease(startLauncher(command, args, options), ({ pid }) => Deferred.await(pid), stopLauncher);

/** A child process whose process tree is killed, and waited for, when the scope closes before it exits. */
const startScoped = (command: string, args: ReadonlyArray<string>, options: RunOptions = {}) =>
  Effect.acquireRelease(
    startChild(command, args, options, false).pipe(
      Effect.mapError(commandFailed),
      Effect.flatMap((child) =>
        child.proc.pid === undefined
          ? Effect.fail(new CommandFailedError({ message: `${command} did not start.` }))
          : Effect.succeed({ child, pid: child.proc.pid })),
    ),
    ({ child }) => stopChild(child.proc, child.result),
  ).pipe(Effect.map(({ child, pid }): ScopedChild => ({ pid, exited: Effect.map(Deferred.await(child.result), (result) => result.exitCode) })));

/** Child processes and executables on PATH. */
export class Process extends Context.Service<Process, {
  readonly which: (name: string) => Effect.Effect<Option.Option<string>>;
  /** Run a command to completion; a spawn failure is a non-zero exit code. Interrupting it kills the child's process tree and waits until the child has closed. */
  readonly run: (command: string, args: ReadonlyArray<string>, options?: RunOptions) => Effect.Effect<CommandResult>;
  readonly isAlive: (pid: number) => Effect.Effect<boolean>;
  /** Whether the process runs the given script (its command line names it). */
  readonly runsScript: (pid: number, script: string) => Effect.Effect<boolean>;
  /** Stop a companion process and every process it started, except the OpenCode service. */
  readonly killTree: (pid: number) => Effect.Effect<void>;
  /** Start a detached process outside the caller's process tree; its pid. */
  readonly spawnOrphan: (command: string, args: ReadonlyArray<string>, options?: DetachedOptions) => Effect.Effect<number, CommandFailedError>;
  /** A child process whose process tree is killed when the scope closes before it exits. */
  readonly scoped: (command: string, args: ReadonlyArray<string>, options?: RunOptions) => Effect.Effect<ScopedChild, CommandFailedError, Scope.Scope>;
}>()("opencode/Process") {}

export const ProcessLive = Layer.succeed(Process, {
  which: (name) => Effect.sync(() => Option.fromNullishOr(resolveExecutable(name))),
  run,
  isAlive: (pid) => Effect.sync(() => isProcessAlive(pid)),
  runsScript: (pid, script) => Effect.sync(() => isScriptProcess(pid, script)),
  killTree: (pid) => Effect.sync(() => killCompanionTree(pid)),
  spawnOrphan,
  scoped: startScoped,
});
