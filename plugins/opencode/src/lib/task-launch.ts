// The blocking-wait window shared by the subcommands that start task jobs.
// Starting the job, in the foreground or in a detached worker, is in src/core/task-launch.ts.

import { BLOCKING_WAIT_SECONDS, parseMaxWait, RUN_MAX_WAIT_LIMIT } from "./job-wait.ts";
import { commandName } from "./cli.ts";
import { usageError } from "./errors.ts";
import { progressEnabled } from "./progress-text.ts";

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
