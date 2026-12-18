import { spawn } from "node:child_process";
import { Context, Effect, Layer, Option, type Scope } from "effect";
import {
  buildSpawnCommand, isProcessAlive, isScriptProcess, killCompanionTree, killProcessTree, mergeEnv, resolveExecutable, runCommand, spawnOrphan,
  type CommandResult, type DetachedOptions, type RunOptions,
} from "../../lib/process.ts";
import { CommandFailedError, messageOf } from "../errors.ts";

export type { CommandResult };

/** A child process that lives as long as its Scope. */
export interface ScopedChild {
  readonly pid: number;
  /** Ends with the exit code. */
  readonly exited: Effect.Effect<number>;
}

/** Child processes and executables on PATH. */
export class Process extends Context.Service<Process, {
  readonly which: (name: string) => Effect.Effect<Option.Option<string>>;
  /** Run a command to completion; a spawn failure is a non-zero exit code. Interrupting it kills the child's process tree. */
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

const startScoped = (command: string, args: ReadonlyArray<string>, options: RunOptions = {}) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const env = mergeEnv(options.env);
        const spec = buildSpawnCommand(command, [...args], { env });
        const child = spawn(spec.command, spec.args, {
          stdio: "ignore", cwd: options.cwd, env, windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments ?? false,
        });
        const exit = new Promise<number>((resolve) => {
          child.once("close", (code) => resolve(code ?? 1));
          child.once("error", () => resolve(1));
        });
        if (child.pid === undefined) throw new Error(`${command} did not start.`);
        return { pid: child.pid, exited: Effect.promise(() => exit), done: () => child.exitCode !== null };
      },
      catch: (cause) => new CommandFailedError({ message: messageOf(cause), cause }),
    }),
    (child) => Effect.sync(() => {
      if (!child.done()) killProcessTree(child.pid);
    }),
  ).pipe(Effect.map(({ pid, exited }): ScopedChild => ({ pid, exited })));

export const ProcessLive = Layer.succeed(Process, {
  which: (name) => Effect.sync(() => Option.fromNullishOr(resolveExecutable(name))),
  run: (command, args, options) => Effect.promise((signal) => runCommand(command, [...args], { ...options, signal })),
  isAlive: (pid) => Effect.sync(() => isProcessAlive(pid)),
  runsScript: (pid, script) => Effect.sync(() => isScriptProcess(pid, script)),
  killTree: (pid) => Effect.sync(() => killCompanionTree(pid)),
  spawnOrphan: (command, args, options) =>
    Effect.tryPromise({
      try: () => spawnOrphan(command, [...args], options),
      catch: (cause) => new CommandFailedError({ message: messageOf(cause), cause }),
    }),
  scoped: startScoped,
});
