// Keeps a job's saved inbox and waiting-input status in step with its
// OpenCode session.

import { appendLine } from "./fs.mjs";
import { jobLogPath, updateState } from "./state.mjs";
import { findJob, isActiveJob } from "./job-control.mjs";
import { connect } from "./opencode-server.mjs";
import { WAITING_STATUS, readPendingInput } from "./inbox.mjs";

const ANSWERED_KEEP = 20;

/**
 * Save the waiting items on the job and switch it between running and
 * waiting-input. The check and the write run under the state lock, so a job
 * that finished or was cancelled meanwhile is left alone. Items answered
 * earlier are dropped: a worker poll that read the server just before the
 * reply cannot bring them back.
 * @param {string} workspace
 * @param {string} jobId
 * @param {import("./inbox.mjs").InboxItem[]} items
 * @param {{ answered?: string[] }} [options] - item IDs just replied to
 * @returns {boolean} whether the record changed
 */
export function saveInbox(workspace, jobId, items, { answered = [] } = {}) {
  if (answered.length === 0 && !inboxChange(findJob(workspace, jobId), items, [])) return false;
  let change = null;
  updateState(workspace, (state) => {
    const stored = state.jobs?.find((job) => job.id === jobId);
    change = inboxChange(stored, items, answered);
    if (change) Object.assign(stored, change.fields, { updatedAt: new Date().toISOString() });
  });
  if (!change?.message) return false;
  appendLine(jobLogPath(workspace, jobId), `[${new Date().toISOString()}] ${change.message}`);
  return true;
}

/**
 * The fields to save for a new list of waiting items, or null when nothing
 * changes. `message` is null when only the answered IDs change.
 * @param {object|null} stored
 * @param {import("./inbox.mjs").InboxItem[]} items
 * @param {string[]} answered
 * @returns {{ fields: object, message: string|null }|null}
 */
function inboxChange(stored, items, answered) {
  if (!isActiveJob(stored)) return null;
  const done = [...(stored.answeredInput ?? []), ...answered].slice(-ANSWERED_KEEP);
  const pending = items.filter((item) => !done.includes(item.id));
  const waiting = pending.length > 0;
  const same = waiting === (stored.status === WAITING_STATUS) && JSON.stringify(stored.inbox ?? []) === JSON.stringify(pending);
  if (same && answered.length === 0) return null;
  const answeredInput = answered.length > 0 ? { answeredInput: done } : {};
  if (same) return { fields: answeredInput, message: null };
  return waiting
    ? {
      fields: { ...answeredInput, inbox: pending, status: WAITING_STATUS, phase: WAITING_STATUS },
      message: `[${WAITING_STATUS}] OpenCode waits for input: ${pending.map((item) => `${item.kind} ${item.id}`).join(", ")}`,
    }
    : {
      fields: { ...answeredInput, inbox: [], status: "running", phase: "investigating" },
      message: "[investigating] Input answered; OpenCode continues",
    };
}

/**
 * Connect to the server in the job's folder and read what its session waits on.
 * @param {string} workspace
 * @param {object} job - a job with an OpenCode session
 * @returns {Promise<{ client: object, items: import("./inbox.mjs").InboxItem[] }>}
 */
export async function readJobInbox(workspace, job) {
  const client = await connect({ start: false, cwd: job.worktree?.path ?? workspace });
  return { client, items: await readPendingInput(client, job.opencodeSessionId) };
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
    saveInbox(workspace, job.id, (await readJobInbox(workspace, job)).items);
  } catch {
    // The saved inbox stays until the server answers again.
  }
}
