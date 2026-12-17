// Start detached companion processes: task workers and coordinators.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnDetached } from "./process.mjs";
import { jobLogPath, upsertJob } from "./state.mjs";

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(import.meta.dirname, "../..");
export const COMPANION_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "opencode-companion.mjs");

/**
 * Run `<subcommand> --job-id <jobId> --cwd <workspace>` in a detached process
 * that logs to the job's log. The job is marked queued with the process id
 * before the process writes anything, so cancel can stop it.
 * @param {string} workspace
 * @param {string} jobId
 * @param {string} subcommand
 * @returns {import("node:child_process").ChildProcess}
 */
export function spawnJobProcess(workspace, jobId, subcommand) {
  const logFile = jobLogPath(workspace, jobId);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const child = spawnDetached(process.execPath, [COMPANION_SCRIPT, subcommand, "--job-id", jobId, "--cwd", workspace], {
    cwd: workspace,
    logFile,
  });
  upsertJob(workspace, { id: jobId, status: "queued", phase: "queued", logFile, pid: child.pid });
  child.once("error", (err) => {
    upsertJob(workspace, { id: jobId, status: "failed", completedAt: new Date().toISOString(), errorMessage: `Worker did not start: ${err.message}` });
  });
  return child;
}

/**
 * Start the background worker of a task job. The worker reads the prompt from
 * the job record, so the prompt never passes through a command line.
 * @param {string} workspace
 * @param {string} jobId
 */
export function startTaskWorker(workspace, jobId) {
  return spawnJobProcess(workspace, jobId, "task-worker");
}
