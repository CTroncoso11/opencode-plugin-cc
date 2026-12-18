// The --escalate chain of a task job: the job, then each retry that replaced
// it. Cancel, wait, result and the parallel flows read a chain through these
// helpers. The queue loads them in every `status`, so they import no model routing.

import { findJob, isActiveJob, type StoredJob } from "./job-control.ts";
import { recordField, stringField } from "./json.ts";
import { isProcessAlive } from "./process.ts";

const escalatedTo = (job: StoredJob): string | undefined => stringField(recordField(job, "routing")?.["escalation"], "to");

/** The jobs of an escalation chain from `job` on: the job, then each retry that replaced it. */
export function escalationAttempts(workspace: string, job: StoredJob | null | undefined): StoredJob[] {
  const attempts: StoredJob[] = [];
  const seen = new Set<string>();
  for (let current = job; current && !seen.has(current.id);) {
    seen.add(current.id);
    attempts.push(current);
    const next = escalatedTo(current);
    current = next ? findJob(workspace, next) : null;
  }
  return attempts;
}

/** The last attempt of the --escalate chain that starts at `job` (the job itself without one). */
export function lastAttempt(workspace: string, job: StoredJob): StoredJob {
  return escalationAttempts(workspace, job).at(-1) ?? job;
}

/** A job, or the last attempt of its --escalate chain. */
export function childAttempt(workspace: string, jobId: string): StoredJob | null {
  const job = findJob(workspace, jobId);
  return job ? lastAttempt(workspace, job) : null;
}

/** The IDs of the chain that starts at `job`, `job` first. */
export function attemptIds(workspace: string, job: StoredJob): string[] {
  return escalationAttempts(workspace, job).map((attempt) => attempt.id);
}

/**
 * Whether a failed job may still hand over to an escalation job: its worker
 * is alive and has not recorded a decision yet.
 */
export function escalationPending(job: StoredJob | null | undefined): boolean {
  if (job?.status !== "failed") return false;
  const escalate = recordField(recordField(job, "request"), "flags")?.["escalate"];
  return Boolean(escalate) && !recordField(job, "routing")?.["escalation"] && isProcessAlive(job.pid);
}

/** Whether a job runs, or failed and its worker is about to start an --escalate retry. */
export function stillRuns(job: StoredJob | null | undefined): boolean {
  return isActiveJob(job) || (job !== null && job !== undefined && escalationPending(job));
}
