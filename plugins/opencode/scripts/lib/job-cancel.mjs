// Cancel a job: interrupt its OpenCode session, stop its worker, and cancel
// the active jobs it started (fanout tasks, best-of candidates, queue items).

import process from "node:process";
import { isProcessAlive } from "./process.mjs";
import { connect } from "./opencode-server.mjs";
import { upsertJob } from "./state.mjs";
import { activeChildJobs } from "./job-control.mjs";

/**
 * @param {string} workspace
 * @param {object} job - an active job
 * @param {string} [reason]
 * @returns {Promise<string[]>} the ids of every job cancelled
 */
export async function cancelJob(workspace, job, reason = "Cancelled by user") {
  if (job.opencodeSessionId) {
    try {
      const client = await connect({ start: false, cwd: workspace });
      await client.abortSession(job.opencodeSessionId);
    } catch {
      // Server may not be running
    }
  }

  if (job.pid && job.pid !== process.pid && isProcessAlive(job.pid)) {
    try {
      process.kill(job.pid, "SIGTERM");
    } catch {
      // Process may already be gone
    }
  }

  upsertJob(workspace, {
    id: job.id,
    status: "cancelled",
    phase: "cancelled",
    completedAt: new Date().toISOString(),
    errorMessage: reason,
  });

  return [job.id, ...await cancelChildJobs(workspace, job.id)];
}

/**
 * Cancel the active jobs a parent started, also when the parent itself
 * already stopped.
 * @param {string} workspace
 * @param {string} parentId
 * @returns {Promise<string[]>} the ids of every job cancelled
 */
export async function cancelChildJobs(workspace, parentId) {
  const cancelled = [];
  for (const child of activeChildJobs(workspace, parentId)) {
    cancelled.push(...await cancelJob(workspace, child, `Parent job ${parentId} was cancelled`));
  }
  return cancelled;
}
