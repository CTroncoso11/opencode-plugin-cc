// Wait for jobs that other processes run.

import { setTimeout as delay } from "node:timers/promises";
import { isProcessAlive } from "./process.mjs";
import { jobLogPath, upsertJob } from "./state.mjs";
import { EXIT, usageError } from "./errors.mjs";
import { printJobReport } from "./cli.mjs";
import { findJob, isActiveJob } from "./job-control.mjs";
import { healJobs } from "./auto-heal.mjs";

const HEAL_INTERVAL_MS = 30_000;
export const WAIT_POLL_MS = 250;

/**
 * A reader of job records that reconciles jobs whose worker died: a session
 * that finished on the server is healed (at most every 30 s per job), and a
 * job whose worker exited before it opened a session is marked failed.
 * @param {string} workspace
 * @returns {(jobId: string) => Promise<object|null>}
 */
export function jobPoller(workspace) {
  const nextHeal = new Map();
  return async (jobId) => {
    let current = findJob(workspace, jobId);
    if (!isActiveJob(current) || !current.pid || isProcessAlive(current.pid)) return current;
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
 * Start jobs with `start`, at most `concurrency` at a time, and wait until
 * none is active. Jobs that are no longer pending (failed early, cancelled)
 * are not started. `start` may be async (a job stays pending until its
 * worker runs); `onSettled` runs without holding up the other jobs, and
 * every call has finished when this returns.
 * @param {string} workspace
 * @param {string[]} jobIds
 * @param {{ start: (jobId: string) => void|Promise<void>, concurrency?: number, onSettled?: (job: object) => void|Promise<void>, shouldStop?: () => boolean }} opts
 * @returns {Promise<object[]>} the final job records, in the given order
 */
export async function runJobs(workspace, jobIds, { start, concurrency = jobIds.length, onSettled, shouldStop }) {
  const poll = jobPoller(workspace);
  const waiting = [...jobIds];
  const running = new Set();
  const pending = [];
  while ((waiting.length > 0 || running.size > 0) && !shouldStop?.()) {
    while (running.size < concurrency && waiting.length > 0) {
      const id = waiting.shift();
      if (findJob(workspace, id)?.status !== "pending") continue;
      pending.push(Promise.resolve().then(() => start(id)).catch(() => {}));
      running.add(id);
    }
    for (const id of [...running]) {
      const job = await poll(id);
      if (isActiveJob(job)) continue;
      running.delete(id);
      if (onSettled) pending.push(Promise.resolve().then(() => onSettled(job)).catch(() => {}));
    }
    if (running.size > 0) await delay(WAIT_POLL_MS);
  }
  await Promise.all(pending);
  return jobIds.map((id) => findJob(workspace, id));
}

/**
 * Wait until a job is no longer active, or until `deadline`.
 * @param {string} workspace
 * @param {string} jobId
 * @param {number} deadline - epoch ms
 * @returns {Promise<object|null>} the finished job, or null when it is still active
 */
export async function waitForJob(workspace, jobId, deadline) {
  // A worker that died before saving its result leaves the job running;
  // the poller asks the server whether the session finished.
  const poll = jobPoller(workspace);
  while (true) {
    const job = await poll(jobId);
    if (!isActiveJob(job)) return job ?? { id: jobId, status: "missing" };
    if (Date.now() >= deadline) return null;
    await delay(WAIT_POLL_MS);
  }
}

/**
 * --max-wait in seconds, 1 to 600.
 * @param {Record<string, unknown>} options
 * @param {number} fallback
 * @returns {number}
 */
export function maxWaitSeconds(options, fallback) {
  const seconds = Number(options["max-wait"] ?? fallback);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 600) {
    throw usageError("--max-wait must be a whole number of seconds between 1 and 600.");
  }
  return seconds;
}

/**
 * Wait for a job up to `seconds`, then print its report, or a JSON line
 * saying it still runs.
 * @param {string} workspace
 * @param {string} jobId
 * @param {number} seconds
 * @returns {Promise<number>} the report's exit code, or EXIT.RUNNING
 */
export async function waitAndReport(workspace, jobId, seconds) {
  const startTime = Date.now();
  if (await waitForJob(workspace, jobId, startTime + seconds * 1000)) return printJobReport(workspace, jobId);
  console.log(JSON.stringify({
    status: "running",
    elapsed: Math.floor((Date.now() - startTime) / 1000),
    task_id: jobId,
    workspace,
    log_file: jobLogPath(workspace, jobId),
    next: `wait-and-result ${jobId} --cwd "${workspace}"`,
  }));
  return EXIT.RUNNING;
}
