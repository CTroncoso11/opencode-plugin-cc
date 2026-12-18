// Start a recorded task job: in the foreground with its report, or in a
// detached worker, optionally waiting for it. Shared by the subcommands that
// start task jobs.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { EXIT, CompanionError, usageError } from "./errors.mjs";
import { commandName, printJobReport } from "./cli.mjs";
import { spawnOrphan } from "./process.mjs";
import { jobLogPath, upsertJob } from "./state.mjs";
import { awaitJobReport, BLOCKING_WAIT_SECONDS, parseMaxWait, RUN_MAX_WAIT_LIMIT } from "./job-wait.mjs";
import { runRoutedTask } from "./model-routing.mjs";

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(import.meta.dirname, "../..");
export const COMPANION_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "opencode-companion.mjs");

/**
 * Run `<subcommand> --job-id <jobId> --cwd <workspace>` in a detached process
 * that logs to the job's log. It is not a child of this process, so it keeps
 * running when a blocking call is killed. The job is queued before the process
 * starts and gets its pid right after, so cancel can stop it.
 * @param {string} workspace
 * @param {string} jobId
 * @param {string} subcommand
 * @returns {Promise<number>} the process id
 */
export async function spawnJobProcess(workspace, jobId, subcommand) {
  const logFile = jobLogPath(workspace, jobId);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  upsertJob(workspace, { id: jobId, status: "queued", phase: "queued", logFile });
  let pid;
  try {
    pid = await spawnOrphan(process.execPath, [COMPANION_SCRIPT, subcommand, "--job-id", jobId, "--cwd", workspace], { cwd: workspace, logFile });
  } catch (err) {
    const errorMessage = `Worker did not start: ${err.message}`;
    upsertJob(workspace, { id: jobId, status: "failed", phase: "failed", completedAt: new Date().toISOString(), errorMessage });
    throw new CompanionError(errorMessage, EXIT.FAILED);
  }
  upsertJob(workspace, { id: jobId, pid });
  return pid;
}

/**
 * Start the background worker of a task job. The worker reads the prompt from
 * the job record, so the prompt never passes through a command line.
 * @param {string} workspace
 * @param {string} jobId
 * @returns {Promise<number>} the process id
 */
export function startTaskWorker(workspace, jobId) {
  return spawnJobProcess(workspace, jobId, "task-worker");
}

/**
 * The blocking wait of `--wait` (and `run`): at most --max-wait seconds from
 * `startedAt`, under the Bash tool's 600-second limit.
 * @param {Record<string, unknown>} options
 * @param {number} startedAt
 * @returns {{ startedAt: number, deadline: number }|null} null without --wait
 */
export function blockingWait(options, startedAt) {
  if (options.background && options.wait) {
    throw usageError(commandName() === "run"
      ? "run always waits; use task --background to start without waiting."
      : "Use only one of --background and --wait.");
  }
  if (options["max-wait"] !== undefined && !options.wait) throw usageError("--max-wait needs --wait (or the run subcommand).");
  if (!options.wait) return null;
  return { startedAt, deadline: startedAt + parseMaxWait(options["max-wait"], BLOCKING_WAIT_SECONDS, RUN_MAX_WAIT_LIMIT) * 1000 };
}

/**
 * @param {string} workspace
 * @param {{ id: string, request: object }} job - a record from createJobRecord with its request
 * @param {{ background?: boolean, wait?: { startedAt: number, deadline: number }|null }} [opts] - `wait`: start a worker and wait for it until `deadline`
 * @returns {Promise<number>} the exit code
 */
export async function launchTask(workspace, job, { background = false, wait = null } = {}) {
  if (background || wait) {
    await startTaskWorker(workspace, job.id);
    if (wait) {
      console.error(`OpenCode task started: ${job.id}`);
      return awaitJobReport(workspace, job.id, wait);
    }
    console.log(`OpenCode task started in background: ${job.id}`);
    console.log(`Workspace: ${workspace}`);
    return EXIT.OK;
  }

  const last = await runRoutedTask(workspace, job.id, job.request);
  return printJobReport(workspace, last.jobId);
}
