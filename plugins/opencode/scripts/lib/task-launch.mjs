// Start a recorded task job: in the foreground with its report, or in a
// detached worker. Shared by the subcommands that start task jobs.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { EXIT } from "./errors.mjs";
import { printJobReport } from "./cli.mjs";
import { spawnDetached } from "./process.mjs";
import { jobLogPath, upsertJob } from "./state.mjs";
import { runTask } from "./task-runner.mjs";

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(import.meta.dirname, "../..");
const COMPANION_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "opencode-companion.mjs");

/**
 * @param {string} workspace
 * @param {{ id: string, request: object }} job - a record from createJobRecord with its request
 * @param {{ background?: boolean }} [opts]
 * @returns {Promise<number>} the exit code
 */
export async function launchTask(workspace, job, { background = false } = {}) {
  if (background) {
    const logFile = jobLogPath(workspace, job.id);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    // The worker reads the prompt from the job record, so the prompt never
    // passes through a command line.
    const child = spawnDetached(process.execPath, [COMPANION_SCRIPT, "task-worker", "--job-id", job.id, "--cwd", workspace], {
      cwd: workspace,
      logFile,
    });
    // Recorded before the worker's first write, so cancel can stop a queued worker.
    upsertJob(workspace, { id: job.id, status: "queued", phase: "queued", logFile, pid: child.pid });
    child.once("error", (err) => {
      upsertJob(workspace, { id: job.id, status: "failed", completedAt: new Date().toISOString(), errorMessage: `Worker did not start: ${err.message}` });
    });
    console.log(`OpenCode task started in background: ${job.id}`);
    console.log(`Workspace: ${workspace}`);
    return EXIT.OK;
  }

  try {
    await runTask(workspace, job.id, job.request);
  } catch {
    // The failure is stored in the job and shown by the report below.
  }
  return printJobReport(workspace, job.id);
}
