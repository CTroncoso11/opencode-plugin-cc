// Keeps a job's saved inbox and waiting-input status in step with its
// OpenCode session.

import { appendLine } from "./fs.mjs";
import { jobLogPath, upsertJob } from "./state.mjs";
import { findJob, isActiveJob } from "./job-control.mjs";
import { connect } from "./opencode-server.mjs";
import { WAITING_STATUS, readPendingInput } from "./inbox.mjs";

/**
 * Save the waiting items on the job and switch it between running and
 * waiting-input. A job that is no longer active (cancelled) is left alone.
 * @param {string} workspace
 * @param {string} jobId
 * @param {import("./inbox.mjs").InboxItem[]} items
 * @returns {boolean} whether the record changed
 */
export function saveInbox(workspace, jobId, items) {
  const stored = findJob(workspace, jobId);
  if (!isActiveJob(stored)) return false;
  const waiting = items.length > 0;
  const unchanged = JSON.stringify(stored.inbox ?? []) === JSON.stringify(items);
  if (unchanged && waiting === (stored.status === WAITING_STATUS)) return false;
  upsertJob(workspace, waiting
    ? { id: jobId, inbox: items, status: WAITING_STATUS, phase: WAITING_STATUS }
    : { id: jobId, inbox: [], status: "running", phase: "investigating" });
  const message = waiting
    ? `[${WAITING_STATUS}] OpenCode waits for input: ${items.map((item) => `${item.kind} ${item.id}`).join(", ")}`
    : "[investigating] Input answered; OpenCode continues";
  appendLine(jobLogPath(workspace, jobId), `[${new Date().toISOString()}] ${message}`);
  return true;
}

/**
 * Re-read what the job's session waits on, for a job whose worker is gone.
 * Leaves the record as it is when the server cannot be reached.
 * @param {string} workspace
 * @param {object} job
 */
export async function refreshInbox(workspace, job) {
  if (!job?.opencodeSessionId) return;
  try {
    const client = await connect({ start: false, cwd: job.worktree?.path ?? workspace });
    saveInbox(workspace, job.id, await readPendingInput(client, job.opencodeSessionId));
  } catch {
    // The saved inbox stays until the server answers again.
  }
}
