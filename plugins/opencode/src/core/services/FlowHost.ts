import { Context, Effect, Layer } from "effect";
import { findJob } from "../../lib/job-control.ts";
import { entryArgs } from "../../lib/plugin-paths.ts";
import { runVerifyCommand } from "../../lib/verify.ts";
import type { VerifyRun } from "../domain/verify.ts";
import { commandFailed, type CommandFailedError, type GitError } from "../errors.ts";
import { Process, ProcessLive, type CommandResult } from "./Process.ts";
import { Worktree, WorktreeLive } from "./Worktree.ts";

export interface HostRun {
  readonly cwd: string;
  /** Text for the command's stdin (a prompt for `--prompt-file -`). */
  readonly input?: string;
}

/** What an isolated job changed. */
export interface JobChange {
  readonly path: string;
  readonly stat: string;
  readonly patch: string;
}

/** What flows need from outside the process: companion subcommands, job worktrees and shell commands. */
export class FlowHost extends Context.Service<FlowHost, {
  /** Run a companion subcommand to completion; `--cwd` is added. */
  readonly run: (subcommand: string, args: ReadonlyArray<string>, options: HostRun) => Effect.Effect<CommandResult>;
  /** What the job changed in its worktree, or null when it has none any more. */
  readonly change: (workspace: string, jobId: string) => Effect.Effect<JobChange | null, GitError>;
  /** Run a shell command in a folder. */
  readonly verify: (command: string, cwd: string, timeoutMs?: number) => Effect.Effect<VerifyRun, CommandFailedError>;
}>()("opencode/FlowHost") {}

export const FlowHostLive = Layer.effect(FlowHost, Effect.gen(function* () {
  const processes = yield* Process;
  const worktrees = yield* Worktree;
  return {
    run: (subcommand, args, options) =>
      processes.run(process.execPath, entryArgs("opencode-companion.mjs", [subcommand, ...args, "--cwd", options.cwd]), {
        cwd: options.cwd, ...(options.input === undefined ? {} : { input: options.input }),
      }),
    change: (workspace, jobId) =>
      Effect.gen(function* () {
        const info = findJob(workspace, jobId)?.worktree;
        if (!info || !(yield* worktrees.present(info))) return null;
        const diff = yield* worktrees.diff(workspace, info);
        return { path: info.path, stat: diff.stat, patch: diff.patch };
      }),
    verify: (command, cwd, timeoutMs) =>
      Effect.tryPromise({
        try: (signal) => runVerifyCommand(command, { cwd, signal, ...(timeoutMs === undefined ? {} : { timeoutMs }) }),
        catch: commandFailed,
      }),
  };
})).pipe(Layer.provide(Layer.mergeAll(ProcessLive, WorktreeLive)));
