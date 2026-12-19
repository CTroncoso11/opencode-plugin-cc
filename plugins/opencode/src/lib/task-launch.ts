// Start a recorded task job: in the foreground with its report, or in a
// detached worker, optionally waiting for it. Shared by the subcommands that
// start task jobs. The programs (src/core/task-launch.ts) load on first use;
// what stays here is the blocking-wait window.

import { BLOCKING_WAIT_SECONDS, parseMaxWait, RUN_MAX_WAIT_LIMIT } from "./job-wait.ts";
import { commandName } from "./cli.ts";
import { usageError, type ExitCode } from "./errors.ts";
import { progressEnabled } from "./progress-text.ts";

const core = () => import("../core/task-launch.ts");

/**
 * Run `<subcommand> --job-id <jobId> --cwd <workspace>` in a detached process
 * that logs to the job's log. It is not a child of this process, so it keeps
 * running when a blocking call is killed. The job is queued before the process
 * starts and gets its pid right after, so cancel can stop it. Resolves to the pid.
 */
export const spawnJobProcess = async (workspace: string, jobId: string, subcommand: string): Promise<number> =>
  (await core()).spawnJobProcessPromise(workspace, jobId, subcommand);

/**
 * Start the background worker of a task job. The worker reads the prompt from
 * the job record, so the prompt never passes through a command line.
 */
export const startTaskWorker = (workspace: string, jobId: string): Promise<number> => spawnJobProcess(workspace, jobId, "task-worker");

/** The window of a blocking wait, in epoch milliseconds. */
export interface WaitWindow {
  readonly startedAt: number;
  readonly deadline: number;
  /** Print a progress line on stderr every few seconds while waiting. */
  readonly progress?: boolean;
}

/**
 * The blocking wait of `--wait` (and `run`): at most --max-wait seconds from
 * `startedAt`, under the Bash tool's 600-second limit. Null without --wait.
 */
export function blockingWait(options: Readonly<Record<string, unknown>>, startedAt: number): WaitWindow | null {
  if (options["background"] && options["wait"]) {
    throw usageError(commandName() === "run"
      ? "run always waits; use task --background to start without waiting."
      : "Use only one of --background and --wait.");
  }
  if (options["max-wait"] !== undefined && !options["wait"]) throw usageError("--max-wait needs --wait (or the run subcommand).");
  if (!options["wait"]) return null;
  const maxWait = options["max-wait"];
  const seconds = parseMaxWait(typeof maxWait === "string" || typeof maxWait === "boolean" ? maxWait : undefined, BLOCKING_WAIT_SECONDS, RUN_MAX_WAIT_LIMIT);
  const window = { startedAt, deadline: startedAt + seconds * 1000 };
  return progressEnabled(options, process.stderr.isTTY === true) ? { ...window, progress: true } : window;
}

export interface LaunchOptions {
  readonly background?: boolean;
  /** Start a worker and wait for it until the deadline. */
  readonly wait?: WaitWindow | null;
}

/** Start a task job recorded by createJobRecord with its request; resolves to the exit code. */
export const launchTask = async (workspace: string, job: { readonly id: string; readonly request?: unknown }, options: LaunchOptions = {}): Promise<ExitCode> =>
  (await core()).launchTaskPromise(workspace, job, options);
