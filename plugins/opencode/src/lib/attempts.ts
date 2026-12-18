// The --escalate chain of a task job: the job, then each retry that replaced
// it. Cancel, wait, result and the parallel flows read a chain through these helpers.

import { findJob, isActiveJob, toStoredJob, type StoredJob } from "./job-control.ts";
import { stringField } from "./json.ts";
import { escalationAttempts, escalationPending, latestAttempt } from "./model-routing.ts";

/** The last attempt of the --escalate chain that starts at `job` (the job itself without one). */
export function lastAttempt(workspace: string, job: StoredJob): StoredJob {
  return toStoredJob(latestAttempt(workspace, job)) ?? job;
}

/** A job, or the last attempt of its --escalate chain. */
export function childAttempt(workspace: string, jobId: string): StoredJob | null {
  const job = findJob(workspace, jobId);
  return job ? lastAttempt(workspace, job) : null;
}

/** The IDs of the chain that starts at `job`, `job` first. */
export function attemptIds(workspace: string, job: StoredJob): string[] {
  return escalationAttempts(workspace, job).flatMap((attempt) => stringField(attempt, "id") ?? []);
}

/** Whether a job runs, or failed and its worker is about to start an --escalate retry. */
export function stillRuns(job: StoredJob | null | undefined): boolean {
  return isActiveJob(job) || (job !== null && job !== undefined && escalationPending(job));
}
