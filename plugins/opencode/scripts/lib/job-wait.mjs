// Bounded waiting for a tracked job, shared by wait-and-result and task --wait.

import { setTimeout as delay } from "node:timers/promises";

import { EXIT, usageError } from "./errors.mjs";
import { printJobReport } from "./cli.mjs";
import { isProcessAlive } from "./process.mjs";
import { jobLogPath } from "./state.mjs";
import { findJob, isActiveJob } from "./job-control.mjs";
import { healJobs } from "./auto-heal.mjs";

export const MAX_WAIT_LIMIT = 600;
export const BLOCKING_WAIT_SECONDS = 570;

/**
 * @param {string|boolean|undefined} value - the --max-wait text
 * @param {number} fallback - seconds when the option is not given
 * @returns {number} seconds
 */
export function parseMaxWait(value, fallback) {
  const seconds = Number(value ?? fallback);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_WAIT_LIMIT) {
    throw usageError(`--max-wait must be a whole number of seconds between 1 and ${MAX_WAIT_LIMIT}.`);
  }
  return seconds;
}

/**
 * Wait until the job ends or the deadline passes. A finished job prints its
 * report; a job still running prints one JSON line and returns EXIT.RUNNING.
 * @param {string} workspace
 * @param {string} jobId
 * @param {{ startedAt: number, deadline: number }} window - epoch milliseconds
 * @returns {Promise<number>} the exit code
 */
export async function awaitJobReport(workspace, jobId, { startedAt, deadline }) {
  let nextHeal = 0;
  while (true) {
    let current = findJob(workspace, jobId);
    // A worker that died before saving its result leaves the job running;
    // ask the server whether the session finished.
    if (isActiveJob(current) && Date.now() >= nextHeal && !isProcessAlive(current.pid)) {
      await healJobs(workspace, [current]);
      current = findJob(workspace, jobId);
      nextHeal = Date.now() + 30_000;
    }
    if (!isActiveJob(current)) return printJobReport(workspace, jobId);
    if (Date.now() >= deadline) break;
    await delay(250);
  }

  console.log(JSON.stringify({
    status: "running",
    elapsed: Math.floor((Date.now() - startedAt) / 1000),
    task_id: jobId,
    workspace,
    log_file: jobLogPath(workspace, jobId),
  }));
  return EXIT.RUNNING;
}
