import { Context, Effect, Layer, Option } from "effect";
import { resolveExecutable, runCommand } from "../../../scripts/lib/process.mjs";

export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

/** Child processes and executables on PATH. */
export class Process extends Context.Service<Process, {
  readonly which: (name: string) => Effect.Effect<Option.Option<string>>;
  /** Run a command to completion; a spawn failure is a non-zero exit code. */
  readonly run: (command: string, args: ReadonlyArray<string>) => Effect.Effect<CommandResult>;
}>()("opencode/Process") {}

export const ProcessLive = Layer.succeed(Process, {
  which: (name) => Effect.sync(() => Option.fromNullishOr(resolveExecutable(name))),
  run: (command, args) => Effect.promise(() => runCommand(command, [...args])),
});
