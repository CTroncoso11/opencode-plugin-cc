// The escalation chain of a --escalate task: the job, then each retry that
// replaced it. Cancel, wait and result read a chain through these helpers.

import { escalationAttempts, escalationPending, latestAttempt } from "../../scripts/lib/model-routing.mjs";
import { isActiveJob, readJob, type StoredJob } from "../lib/job-control.ts";
import { isRecord, stringField } from "../lib/json.ts";

/** Whether a job is done: not active, and not about to hand over to an escalation retry. */
export function isSettled(job: StoredJob | null | undefined): boolean {
  return !isActiveJob(job) && !(job !== null && job !== undefined && escalationPending(job));
}

/** The IDs of the chain that starts at `job`, `job` first. */
export function attemptIds(workspace: string, job: StoredJob): string[] {
  return escalationAttempts(workspace, job).flatMap((attempt) => stringField(attempt, "id") ?? []);
}

/** The last attempt of the escalation chain that starts at `job` (the job itself without one). */
export function lastAttemptOf(workspace: string, job: StoredJob): StoredJob {
  const last: unknown = latestAttempt(workspace, job);
  return isRecord(last) && typeof last["id"] === "string" ? readJob({ ...last, id: last["id"] }) : job;
}
