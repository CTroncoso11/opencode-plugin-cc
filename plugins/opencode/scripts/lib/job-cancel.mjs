// Cancel a job: mark it cancelled, interrupt its OpenCode session, store what
// it used and changed, stop its worker, and cancel what it started: the
// escalation retry its worker created while stopping, and the active child
// jobs of a parent (fanout tasks, best-of candidates, queue items).

import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { isProcessAlive, isScriptProcess, killProcessTree } from "./process.mjs";
import { connect } from "./opencode-server.mjs";
import { upsertJob } from "./state.mjs";
import { activeChildJobs, findJob, isActiveJob } from "./job-control.mjs";
import { escalationPending, latestAttempt } from "./model-routing.mjs";
import { recordAudit } from "./audit.mjs";
import { recordJobOutcome } from "./tracked-jobs.mjs";
import { recordStoppedJob } from "./isolation.mjs";

const WORKER_EXIT_WAIT_MS = 3000;
const COMPANION_SCRIPT_NAME = "opencode-companion.mjs";

/**
 * Whether a job can still be stopped: it runs, or it failed and its worker is
 * about to start an escalation retry.
 * @param {object} job
 * @returns {boolean}
 */
export function isCancelable(job) {
  return isActiveJob(job) || escalationPending(job);
}

function markCancelled(workspace, id, reason) {
  upsertJob(workspace, {
    id,
    status: "cancelled",
    phase: "cancelled",
    completedAt: new Date().toISOString(),
    errorMessage: reason,
    inbox: [],
  });
}

/**
 * Abort the job's session, then store its usage, changes and end snapshot,
 * and audit it.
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
 * Stop the job's worker with the processes it started, and wait briefly for
 * it to exit. A pid that no longer runs the companion (the worker died and
 * the system gave the pid to another program) is left alone.
 * @param {number|undefined} pid
 * @returns {Promise<boolean>} whether a worker was signalled
 */
async function stopWorker(pid) {
  if (!pid || pid === process.pid || !isScriptProcess(pid, COMPANION_SCRIPT_NAME)) return false;
  killProcessTree(pid);
  const deadline = Date.now() + WORKER_EXIT_WAIT_MS;
  while (isProcessAlive(pid) && Date.now() < deadline) await delay(100);
  return true;
}

/**
 * @param {string} workspace
 * @param {object} job - a cancelable job
 * @param {string} [reason]
 * @returns {Promise<string[]>} the ids of every job cancelled, this one first
 */
export async function cancelJob(workspace, job, reason = "Cancelled by user") {
  const cancelled = [job.id];
  // Marked first: a worker that sees the abort then keeps the status and
  // does not start an escalation retry.
  markCancelled(workspace, job.id, reason);
  await abortJob(workspace, job);
  if (await stopWorker(job.pid)) {
    // A retry created while the worker was stopping belongs to the same chain.
    let late = latestAttempt(workspace, findJob(workspace, job.id));
    while (late && !cancelled.includes(late.id) && isActiveJob(late)) {
      markCancelled(workspace, late.id, reason);
      cancelled.push(late.id);
      await abortJob(workspace, late);
      late = latestAttempt(workspace, findJob(workspace, late.id));
    }
  }
  for (const id of [...cancelled]) cancelled.push(...await cancelChildJobs(workspace, id));
  return cancelled;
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
