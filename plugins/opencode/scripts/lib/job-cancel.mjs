// Cancel a job: interrupt its OpenCode session, stop its worker, and cancel
// the active jobs it started (fanout tasks, best-of candidates, queue items).

import process from "node:process";
import { isProcessAlive } from "./process.mjs";
import { connect } from "./opencode-server.mjs";
import { loadState, upsertJob } from "./state.mjs";
import { isActiveJob } from "./job-control.mjs";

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

  const cancelled = [job.id];
  const children = (loadState(workspace).jobs ?? []).filter((j) => j.parentJobId === job.id && isActiveJob(j));
  for (const child of children) {
    cancelled.push(...await cancelJob(workspace, child, `Parent job ${job.id} was cancelled`));
  }
  return cancelled;
}
