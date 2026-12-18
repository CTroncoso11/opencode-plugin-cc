// Start a recorded task job: in the foreground with its report, or in a
// detached worker, optionally waiting for it. Shared by the subcommands that
// start task jobs.

import fs from "node:fs";
import path from "node:path";
import { awaitJobReport, BLOCKING_WAIT_SECONDS, parseMaxWait, RUN_MAX_WAIT_LIMIT } from "./job-wait.ts";
import { runRoutedTask } from "./model-routing.ts";
import { commandName, printJobReport } from "./cli.ts";
import { asExitCode, CompanionError, EXIT, messageOf, usageError, type ExitCode } from "./errors.ts";
import { isRecord, stringField, type JsonRecord } from "./json.ts";
import { progressEnabled } from "./progress-text.ts";
import { entryArgs } from "./plugin-paths.ts";
import { spawnOrphan } from "./process.ts";
import { jobLogPath, upsertJob } from "./state.ts";

/**
 * Run `<subcommand> --job-id <jobId> --cwd <workspace>` in a detached process
 * that logs to the job's log. It is not a child of this process, so it keeps
 * running when a blocking call is killed. The job is queued before the process
 * starts and gets its pid right after, so cancel can stop it. Resolves to the pid.
 */
export async function spawnJobProcess(workspace: string, jobId: string, subcommand: string): Promise<number> {
  const logFile = jobLogPath(workspace, jobId);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  upsertJob(workspace, { id: jobId, status: "queued", phase: "queued", logFile });
  let pid: number;
  try {
    const args = entryArgs("opencode-companion.mjs", [subcommand, "--job-id", jobId, "--cwd", workspace]);
    pid = await spawnOrphan(process.execPath, args, { cwd: workspace, logFile });
  } catch (err) {
    const errorMessage = `Worker did not start: ${messageOf(err)}`;
    upsertJob(workspace, { id: jobId, status: "failed", phase: "failed", completedAt: new Date().toISOString(), errorMessage });
    throw new CompanionError(errorMessage, EXIT.FAILED);
  }
  upsertJob(workspace, { id: jobId, pid });
  return pid;
}

/**
 * Start the background worker of a task job. The worker reads the prompt from
 * the job record, so the prompt never passes through a command line.
 */
export function startTaskWorker(workspace: string, jobId: string): Promise<number> {
  return spawnJobProcess(workspace, jobId, "task-worker");
}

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
export async function launchTask(workspace: string, job: { readonly id: string; readonly request?: unknown }, { background = false, wait = null }: LaunchOptions = {}): Promise<ExitCode> {
  if (background || wait) {
    await startTaskWorker(workspace, job.id);
    if (wait) {
      console.error(`OpenCode task started: ${job.id}`);
      const code: unknown = await awaitJobReport(workspace, job.id, wait);
      return asExitCode(code);
    }
    console.log(`OpenCode task started in background: ${job.id}`);
    console.log(`Workspace: ${workspace}`);
    return EXIT.OK;
  }

  const request: JsonRecord = isRecord(job.request) ? job.request : {};
  const last: unknown = await runRoutedTask(workspace, job.id, request);
  return printJobReport(workspace, stringField(last, "jobId") ?? job.id);
}
