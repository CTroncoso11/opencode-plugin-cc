// Wait for jobs that other processes run: shared by run, task --wait,
// wait-and-result and the parent jobs of fanout, best-of and queue.

import { setTimeout as delay } from "node:timers/promises";

import { EXIT, usageError } from "./errors.mjs";
import { printJobReport } from "./cli.mjs";
import { isProcessAlive } from "./process.mjs";
import { jobLogPath, upsertJob } from "./state.mjs";
import { findJob, isActiveJob } from "./job-control.mjs";
import { healJobs } from "./auto-heal.mjs";
import { escalationPending } from "./model-routing.mjs";
import { WAITING_STATUS } from "./inbox.mjs";
import { refreshInbox } from "./inbox-state.mjs";

export const MAX_WAIT_LIMIT = 600;
// run also starts the server and the worker inside the Bash 600 s limit.
export const RUN_MAX_WAIT_LIMIT = 590;
export const BLOCKING_WAIT_SECONDS = 570;
const HEAL_INTERVAL_MS = 30_000;
export const WAIT_POLL_MS = 250;

/**
 * @param {string|boolean|undefined} value - the --max-wait text
 * @param {number} fallback - seconds when the option is not given
 * @param {number} [limit] - the largest value allowed
 * @returns {number} seconds
 */
export function parseMaxWait(value, fallback, limit = MAX_WAIT_LIMIT) {
  const seconds = Number(value ?? fallback);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > limit) {
    throw usageError(`--max-wait must be a whole number of seconds between 1 and ${limit}.`);
  }
  return seconds;
}

/**
 * A reader of job records that reconciles jobs whose worker died: a session
 * that finished on the server is healed (at most every 30 s per job), and a
 * job whose worker exited before it opened a session is marked failed.
 * Without a worker nobody updates a waiting job's inbox, so it is read from
 * the server again (an answer may come from the OpenCode app).
 * @param {string} workspace
 * @returns {(jobId: string) => Promise<object|null>}
 */
export function jobPoller(workspace) {
  const nextHeal = new Map();
  return async (jobId) => {
    let current = findJob(workspace, jobId);
    if (!isActiveJob(current) || !current.pid || isProcessAlive(current.pid)) return current;
    if (current.status === WAITING_STATUS) {
      await refreshInbox(workspace, current);
      return findJob(workspace, jobId);
    }
    if (!current.opencodeSessionId) {
      // Re-read: the worker may have finished between the two reads.
      current = findJob(workspace, jobId);
      if (isActiveJob(current) && !isProcessAlive(current.pid)) {
        upsertJob(workspace, {
          id: jobId, status: "failed", phase: "failed", completedAt: new Date().toISOString(),
          errorMessage: "The companion worker exited before the job finished.",
        });
      }
      return findJob(workspace, jobId);
    }
    if (Date.now() >= (nextHeal.get(jobId) ?? 0)) {
      await healJobs(workspace, [current]);
      nextHeal.set(jobId, Date.now() + HEAL_INTERVAL_MS);
      current = findJob(workspace, jobId);
    }
    return current;
  };
}

/**
 * Wait until the job ends or the deadline passes. A failed --escalate job
 * hands over to the job that retries it. A finished job, or one waiting for
 * input, prints its report; a job still running prints one JSON line and
 * returns EXIT.RUNNING.
 * @param {string} workspace
 * @param {string} jobId
 * @param {{ startedAt: number, deadline: number }} window - epoch milliseconds
 * @returns {Promise<number>} the exit code
 */
export async function awaitJobReport(workspace, jobId, { startedAt, deadline }) {
  const poll = jobPoller(workspace);
  while (true) {
    const current = await poll(jobId);
    const retry = current?.routing?.escalation?.to && findJob(workspace, current.routing.escalation.to);
    if (retry) {
      jobId = retry.id;
      continue;
    }
    if (current?.status === WAITING_STATUS || (!isActiveJob(current) && !escalationPending(current))) return printJobReport(workspace, jobId);
    if (Date.now() >= deadline) break;
    await delay(WAIT_POLL_MS);
  }

  console.log(JSON.stringify({
    status: "running",
    elapsed: Math.floor((Date.now() - startedAt) / 1000),
    task_id: jobId,
    workspace,
    log_file: jobLogPath(workspace, jobId),
    next: `wait-and-result ${jobId} --cwd "${workspace}"`,
  }));
  return EXIT.RUNNING;
}
