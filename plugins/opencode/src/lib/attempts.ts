// The --escalate chain of a task job: its last attempt, and whether the
// chain still runs.

import { escalationPending, latestAttempt } from "../../scripts/lib/model-routing.mjs";
import { findJob, isActiveJob, toStoredJob, type StoredJob } from "./job-control.ts";

/** The last attempt of the --escalate chain that starts at `job` (the job itself without one). */
export function lastAttempt(workspace: string, job: StoredJob): StoredJob {
  return toStoredJob(latestAttempt(workspace, job)) ?? job;
}

/** A job, or the last attempt of its --escalate chain. */
export function childAttempt(workspace: string, jobId: string): StoredJob | null {
  const job = findJob(workspace, jobId);
  return job ? lastAttempt(workspace, job) : null;
}

/** Whether a job runs, or failed and its worker is about to start an --escalate retry. */
export function stillRuns(job: StoredJob | null | undefined): boolean {
  return isActiveJob(job) || (job !== null && job !== undefined && escalationPending(job));
}
