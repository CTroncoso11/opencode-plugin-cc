// Wait for jobs that other processes run: shared by run, task --wait,
// wait-and-result and the parent jobs of fanout, best-of and queue. The
// waiting runs in the Effect core (src/core/job-wait.ts), which loads on the
// first wait, so the modules that import this one stay light.

import { usageError } from "./errors.ts";
import type { JobPollerPromise, RunJobsOptions, WaitWindow } from "../core/job-wait.ts";
import type { StoredJob } from "./job-control.ts";
import { runSignal } from "./run-signal.ts";

export type { RunJobsOptions, WaitWindow };

export const MAX_WAIT_LIMIT = 600;
// run also starts the server and the worker inside the Bash 600 s limit.
export const RUN_MAX_WAIT_LIMIT = 590;
export const BLOCKING_WAIT_SECONDS = 570;
export const HEAL_INTERVAL_MS = 30_000;
export const WAIT_POLL_MS = 250;

/** The --max-wait seconds: `fallback` when the option is not given, at most `limit`. */
export function parseMaxWait(value: string | boolean | undefined, fallback: number, limit = MAX_WAIT_LIMIT): number {
  const seconds = Number(value ?? fallback);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > limit) {
    throw usageError(`--max-wait must be a whole number of seconds between 1 and ${limit}.`);
  }
  return seconds;
}

const core = () => import("../core/job-wait.ts");

/**
 * A reader of job records that reconciles jobs whose worker died: a session
 * that finished on the server is healed (at most every 30 s per job), and a
 * job whose worker exited before it opened a session is marked failed.
 */
export function jobPoller(workspace: string): JobPollerPromise {
  let poll: Promise<JobPollerPromise> | undefined;
  return async (jobId) => {
    poll ??= core().then((wait) => wait.jobPollerPromise(workspace));
    return (await poll)(jobId, runSignal());
  };
}

/**
 * Start jobs with `start`, at most `concurrency` at a time, and wait until
 * none is active; resolves to the final job records, in the given order.
 */
export async function runJobs(workspace: string, jobIds: ReadonlyArray<string>, options: RunJobsOptions): Promise<Array<StoredJob | null>> {
  const wait = await core();
  return wait.runJobsPromise(workspace, jobIds, options, runSignal());
}

/**
 * Wait until the job ends or the deadline passes, then print its report, or
 * one JSON line for a job still running. Resolves to the exit code.
 */
export async function awaitJobReport(workspace: string, jobId: string, window: WaitWindow): Promise<number> {
  const wait = await core();
  return wait.awaitJobReportPromise(workspace, jobId, window, runSignal());
}
