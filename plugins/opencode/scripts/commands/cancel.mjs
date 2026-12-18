import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";

import { EXIT, usageError } from "../lib/errors.mjs";
import { commandContext, requireJob } from "../lib/cli.mjs";
import { isProcessAlive } from "../lib/process.mjs";
import { connect } from "../lib/opencode-server.mjs";
import { loadState, upsertJob } from "../lib/state.mjs";
import { findJob, isActiveJob, resolveCancelableJob } from "../lib/job-control.mjs";
import { escalationPending, latestAttempt } from "../lib/model-routing.mjs";
import { recordAudit } from "../lib/audit.mjs";
import { recordJobOutcome } from "../lib/tracked-jobs.mjs";
import { recordStoppedJob } from "../lib/isolation.mjs";

export const schema = {};

const WORKER_EXIT_WAIT_MS = 3000;

export async function run(argv) {
  const { positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const ref = positional[0];

  let job;
  let workspace = cwdWorkspace;
  if (ref) {
    ({ job, workspace } = requireJob(ref, cwdWorkspace));
    // With --escalate the first task ID stands for the whole chain of retries.
    const attempt = latestAttempt(workspace, job);
    if (!cancelable(attempt)) {
      const via = attempt.id === job.id ? "" : ` (the last attempt of ${job.id})`;
      console.log(`Job ${attempt.id}${via} is already ${attempt.status}; nothing to cancel.`);
      return EXIT.OK;
    }
    job = attempt;
  } else {
    const resolved = resolveCancelableJob(loadState(workspace).jobs ?? []);
    if (resolved.ambiguous) throw usageError("More than one job is running. Pass the job ID to cancel.");
    job = resolved.job;
    if (!job) {
      console.log("No active job to cancel.");
      return EXIT.OK;
    }
  }

  const cancelled = [job.id];
  // Marked first: a worker that sees the abort then keeps the status and
  // does not start an escalation retry.
  markCancelled(workspace, job.id);
  await abortJob(workspace, job);
  if (await stopWorker(job.pid)) {
    // A retry created while the worker was stopping belongs to the same chain.
    let late = latestAttempt(workspace, findJob(workspace, job.id));
    while (late && !cancelled.includes(late.id) && isActiveJob(late)) {
      markCancelled(workspace, late.id);
      cancelled.push(late.id);
      await abortJob(workspace, late);
      late = latestAttempt(workspace, findJob(workspace, late.id));
    }
  }

  console.log(`Cancelled job: ${cancelled.join(", ")}`);
  return EXIT.OK;
}

/**
 * Whether a job can still be stopped: it runs, or it failed and its worker is
 * about to start an escalation retry.
 * @param {object} job
 * @returns {boolean}
 */
function cancelable(job) {
  return isActiveJob(job) || escalationPending(job);
}

function markCancelled(workspace, id) {
  upsertJob(workspace, {
    id,
    status: "cancelled",
    phase: "cancelled",
    completedAt: new Date().toISOString(),
    errorMessage: "Cancelled by user",
    inbox: [],
  });
}

/**
 * Abort the job's session, then store its usage and changes and audit it.
 * @param {string} workspace
 * @param {object} job
 */
async function abortJob(workspace, job) {
  if (job.opencodeSessionId) {
    try {
      const client = await connect({ start: false, cwd: workspace });
      await client.abortSession(job.opencodeSessionId);
      await recordJobOutcome(workspace, job, client);
    } catch {
      // Server may not be running
    }
  }
  await recordStoppedJob(workspace, job.id);
  recordAudit(workspace, job.id);
}

/**
 * Stop the job's worker and wait briefly for it to exit.
 * @param {number|undefined} pid
 * @returns {Promise<boolean>} whether a worker was signalled
 */
async function stopWorker(pid) {
  if (!pid || pid === process.pid || !isProcessAlive(pid)) return false;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return false;
  }
  const deadline = Date.now() + WORKER_EXIT_WAIT_MS;
  while (isProcessAlive(pid) && Date.now() < deadline) await delay(100);
  return true;
}
