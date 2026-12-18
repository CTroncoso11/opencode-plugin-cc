// Job control: query, sort and enrich the stored jobs of a workspace.

import { tailLines } from "./fs.ts";
import {
  enrichJob as enrichJobFromLog, findJobReference, formatDuration, isActiveJob, isFinishedJob, matchJobReference, PHASE_LOG_LINES,
  sortNewestFirst, statusLabel, watchdogStopKind, type Enrichment, type JobMatch,
} from "./jobs.ts";
import { isRecord } from "./json.ts";
import { isProcessAlive } from "./process.ts";
import { jobLogPath, listWorkspaceStates, loadState, type JobData } from "./state.ts";

export { formatDuration, isActiveJob, isFinishedJob, matchJobReference, sortNewestFirst, statusLabel, watchdogStopKind };

type Text = string | null | undefined;

/** The worktree of an isolated job. */
export interface JobWorktree {
  readonly path: string;
  readonly branch: string;
  readonly base: string;
}

/** A stored job record with the fields the companion reads typed; other keys pass through. */
export interface StoredJob extends JobData {
  readonly type?: Text;
  readonly status?: Text;
  readonly phase?: Text;
  readonly title?: Text;
  readonly model?: Text;
  readonly agent?: Text;
  readonly opencodeSessionId?: Text;
  readonly sessionId?: Text;
  readonly resumeSessionId?: Text;
  readonly parentJobId?: Text;
  readonly createdAt?: Text;
  readonly updatedAt?: Text;
  readonly startedAt?: Text;
  readonly completedAt?: Text;
  readonly errorMessage?: Text;
  readonly stopReason?: Text;
  readonly result?: Text;
  readonly worktreeBefore?: Text;
  readonly pid?: number | null | undefined;
  readonly worktree?: JobWorktree | null | undefined;
}

const TEXT_FIELDS = [
  "type", "status", "phase", "title", "model", "agent", "opencodeSessionId", "sessionId", "resumeSessionId", "parentJobId",
  "createdAt", "updatedAt", "startedAt", "completedAt", "errorMessage", "stopReason", "result", "worktreeBefore",
] as const;
const isText = (value: unknown): boolean => value === undefined || value === null || typeof value === "string";
const isWorktree = (value: unknown): boolean =>
  value === undefined || value === null
  || (isRecord(value) && ["path", "branch", "base"].every((key) => typeof value[key] === "string"));
const isPid = (value: unknown): boolean => value === undefined || value === null || typeof value === "number";

const FIELD_CHECKS: ReadonlyArray<readonly [string, (value: unknown) => boolean]> = [
  ...TEXT_FIELDS.map((key) => [key, isText] as const),
  ["worktree", isWorktree],
  ["pid", isPid],
];

function hasTypedFields(job: JobData): job is StoredJob {
  return FIELD_CHECKS.every(([key, valid]) => valid(job[key]));
}

/**
 * The typed view of a stored record: the record itself, or a copy without
 * the known fields whose value has the wrong type (written by hand or by a
 * broken companion).
 */
export function readJob(job: JobData): StoredJob {
  if (hasTypedFields(job)) return job;
  const copy: JobData = { ...job };
  for (const [key, valid] of FIELD_CHECKS) if (!valid(copy[key])) delete copy[key];
  return hasTypedFields(copy) ? copy : { id: job.id };
}

/** A job record read from unknown data; null when it has no id. */
export function toStoredJob(value: unknown): StoredJob | null {
  return isRecord(value) && typeof value["id"] === "string" ? readJob({ ...value, id: value["id"] }) : null;
}

/** The stored jobs of a workspace. */
export function workspaceJobs(workspace: string): StoredJob[] {
  return (loadState(workspace).jobs ?? []).map(readJob);
}

/** Enrich a job with computed fields: elapsed time, progress preview, phase. */
export function enrichJob<J extends StoredJob>(job: J, workspacePath: string): J & Enrichment {
  const logTail = isActiveJob(job) ? tailLines(jobLogPath(workspacePath, job.id), PHASE_LOG_LINES) : [];
  return enrichJobFromLog(job, Date.now(), logTail);
}

/** The stored record of one job in a workspace. */
export function findJob(workspace: string, id: string): StoredJob | null {
  return workspaceJobs(workspace).find((job) => job.id === id) ?? null;
}

/** The active jobs a parent job started. */
export function activeChildJobs(workspace: string, parentId: string): StoredJob[] {
  return workspaceJobs(workspace).filter((job) => job.parentJobId === parentId && isActiveJob(job));
}

export interface LocatedJobMatch extends JobMatch<StoredJob> {
  readonly workspace: string;
}

/**
 * Find a job by reference (an ID, a prefix or a symbolic reference, see
 * findJobReference): first in `workspace`, then in every other
 * workspace the companion has state for. A job started from another folder
 * is found without --cwd.
 */
export function locateJob(ref: string, workspace: string): LocatedJobMatch {
  const local = matchJobReference(workspaceJobs(workspace), ref);
  if (local.job || local.ambiguous) return { ...local, workspace };

  const others = listWorkspaceStates()
    .filter((entry) => entry.workspace !== workspace)
    .flatMap((entry) => entry.jobs.map((job) => ({ job: readJob(job), workspace: entry.workspace })));
  const found = findJobReference(others, ref, (entry) => entry.job);
  return { job: found.job?.job ?? null, ambiguous: found.ambiguous, workspace: found.job?.workspace ?? workspace };
}

/** Resolve a job that can be cancelled (not finished yet). */
export function resolveCancelableJob<J extends StoredJob>(jobs: ReadonlyArray<J>, ref?: string): JobMatch<J> {
  const running = jobs.filter(isActiveJob);
  if (!ref) return { job: running[0] ?? null, ambiguous: running.length > 1 };
  return matchJobReference(running, ref);
}

const FLOW_PARENT = /^(fanout|best-of|queue)-/;

/**
 * Whether a parent job (fanout, best-of, queue) started this job, directly or
 * through the escalation retries and follow-ups of such a child. Job ids
 * start with their type, so this holds also after the parent was pruned.
 */
export function isFlowChild(job: StoredJob, byId: ReadonlyMap<string, StoredJob>): boolean {
  const seen = new Set<string>();
  for (let current: StoredJob | undefined = job; current?.parentJobId && !seen.has(current.id); current = byId.get(current.parentJobId)) {
    if (FLOW_PARENT.test(current.parentJobId)) return true;
    seen.add(current.id);
  }
  return false;
}

/**
 * The newest task job that has an OpenCode session, limited to the current
 * Claude session when its ID is known. Jobs a parent job started (fanout
 * tasks, best-of candidates, queue items) are left out: they may have run in
 * a worktree that no longer exists. Follow-ups and resumed tasks count.
 */
export function latestTaskSession<J extends StoredJob>(
  jobs: ReadonlyArray<J> | null | undefined,
  claudeSessionId: string | undefined,
  accept: (job: J) => boolean = () => true,
): J | null {
  const all = jobs ?? [];
  const byId = new Map<string, StoredJob>(all.map((job) => [job.id, job]));
  const candidates = all.filter((job) =>
    job.type === "task" && job.opencodeSessionId && !isFlowChild(job, byId)
    && (!claudeSessionId || job.sessionId === claudeSessionId) && accept(job));
  return sortNewestFirst(candidates)[0] ?? null;
}

/**
 * Jobs that may have finished on the server without the companion noticing.
 * A job whose worker is alive is left to it: after the session goes idle the
 * worker may still run hooks (verify, retries) before it records the outcome.
 */
export function healableJobs<J extends StoredJob>(jobs: ReadonlyArray<J> | null | undefined): J[] {
  return (jobs ?? []).filter((job) => job.opencodeSessionId && isActiveJob(job) && !isProcessAlive(job.pid));
}

/** Reconcile jobs whose worker may have exited after the server finished; the server client loads only when there is one. */
export async function healJobs(workspace: string, jobs: ReadonlyArray<StoredJob> | null | undefined): Promise<void> {
  const stuck = healableJobs(jobs);
  if (stuck.length > 0) await (await import("./auto-heal.ts")).autoHealJobs(workspace, stuck);
}
