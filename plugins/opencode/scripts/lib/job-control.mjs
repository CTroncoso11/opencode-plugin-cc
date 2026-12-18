// Job control: query, sort and enrich jobs, and build status snapshots.

import { tailLines } from "./fs.mjs";
import { jobLogPath, listWorkspaceStates, loadState } from "./state.mjs";
import { jobTitle } from "./job-filters.mjs";
import {
  enrichJob as enrichJobFromLog, formatDuration, isActiveJob, matchJobReference, PHASE_LOG_LINES, sortNewestFirst,
} from "../../src/lib/jobs.ts";

export { formatDuration, isActiveJob, matchJobReference, sortNewestFirst, sortNewestFirst as sortJobsNewestFirst };

const FINISHED_STATUSES = new Set(["completed", "failed", "cancelled"]);

/**
 * @param {object|null|undefined} job
 * @returns {boolean}
 */
export function isFinishedJob(job) {
  return FINISHED_STATUSES.has(job?.status);
}

const WATCHDOG_KINDS = ["budget", "size", "timeout"];

/**
 * The watchdog that stopped a job, from its stop reason ("budget: ...").
 * @param {string|null|undefined} reason
 * @returns {"budget"|"size"|"timeout"|null}
 */
export function watchdogStopKind(reason) {
  if (typeof reason !== "string") return null;
  return WATCHDOG_KINDS.find((kind) => reason.startsWith(`${kind}:`)) ?? null;
}

/**
 * A job's status for people: a job a watchdog stopped reads
 * "failed (stopped: budget)".
 * @param {object} job
 * @returns {string}
 */
export function statusLabel(job) {
  const kind = job?.status === "failed" ? watchdogStopKind(job.stopReason) : null;
  return kind ? `${job.status} (stopped: ${kind})` : job?.status;
}

/**
 * Enrich a job with computed fields: elapsed time, progress preview, phase.
 * @param {import("../../src/lib/jobs.ts").JobFields} job
 * @param {string} workspacePath
 * @returns {object}
 */
export function enrichJob(job, workspacePath) {
  const logTail = isActiveJob(job) ? tailLines(jobLogPath(workspacePath, job.id), PHASE_LOG_LINES) : [];
  return enrichJobFromLog(job, Date.now(), logTail);
}

/**
 * The stable public shape of a job, used by `status --json`. Every key is
 * always present; unknown values are null. Internal fields (prompt text, pid)
 * are left out.
 * @param {object} job - an enriched job
 * @param {string} workspacePath
 * @returns {object}
 */
export function toJobView(job, workspacePath) {
  return {
    id: job.id,
    type: job.type ?? null,
    title: jobTitle(job),
    parentJobId: job.parentJobId ?? null,
    status: job.status ?? null,
    phase: job.phase ?? null,
    agent: job.agent ?? null,
    model: job.model ?? null,
    workspace: job.workspace ?? workspacePath,
    opencodeSessionId: job.opencodeSessionId ?? null,
    claudeSessionId: job.sessionId ?? null,
    createdAt: job.createdAt ?? null,
    updatedAt: job.updatedAt ?? null,
    completedAt: job.completedAt ?? null,
    elapsedMs: job.elapsedMs ?? null,
    elapsed: job.elapsed ?? null,
    filesChanged: job.filesChanged ?? null,
    errorMessage: job.errorMessage ?? null,
    logFile: job.logFile ?? jobLogPath(job.workspace ?? workspacePath, job.id),
    progressPreview: job.progressPreview ?? null,
    breadcrumb: job.breadcrumb ?? null,
    progress: job.progress ?? null,
    backgroundJobs: job.backgroundJobs ?? null,
    inbox: isActiveJob(job) ? job.inbox ?? [] : [],
  };
}

/**
 * Build a status snapshot for display. Each job is enriched with its own
 * `workspace` when it has one, so jobs of several workspaces can be listed.
 * @param {object[]} jobs
 * @param {string} workspacePath
 * @param {{ sessionId?: string, limit?: number|null }} opts - `limit` caps the jobs listed, newest first
 * @returns {{ running: object[], latestFinished: object|null, recent: object[] }}
 */
export function buildStatusSnapshot(jobs, workspacePath, opts = {}) {
  let filtered = jobs;
  if (opts.sessionId) {
    filtered = jobs.filter((j) => j.sessionId === opts.sessionId);
  }

  const sorted = sortNewestFirst(filtered).slice(0, opts.limit ?? undefined);
  const enriched = sorted.map((j) => enrichJob(j, j.workspace ?? workspacePath));

  const running = enriched.filter(isActiveJob);
  const finished = enriched.filter((j) => !isActiveJob(j));
  const latestFinished = finished[0] ?? null;
  const recent = opts.limit ? finished : finished.slice(0, 5);

  return { running, latestFinished, recent };
}

/**
 * The stored record of one job in a workspace.
 * @param {string} workspace
 * @param {string} id
 * @returns {object|null}
 */
export function findJob(workspace, id) {
  return loadState(workspace).jobs?.find((j) => j.id === id) ?? null;
}

/**
 * The active jobs a parent job started.
 * @param {string} workspace
 * @param {string} parentId
 * @returns {object[]}
 */
export function activeChildJobs(workspace, parentId) {
  return (loadState(workspace).jobs ?? []).filter((j) => j.parentJobId === parentId && isActiveJob(j));
}

/**
 * Find a job by ID or prefix: first in `workspace`, then in every other
 * workspace the companion has state for. A job started from another folder
 * is found without --cwd.
 * @param {string} ref
 * @param {string} workspace
 * @returns {{ job: object|null, workspace: string, ambiguous: boolean }}
 */
export function locateJob(ref, workspace) {
  const local = matchJobReference(loadState(workspace).jobs ?? [], ref);
  if (local.job || local.ambiguous) return { ...local, workspace };

  const others = listWorkspaceStates()
    .filter((entry) => entry.workspace !== workspace)
    .flatMap((entry) => entry.jobs.map((job) => ({ job, workspace: entry.workspace })));
  const found = matchJobReference(others.map((entry) => entry.job), ref);
  const owner = found.job ? others.find((entry) => entry.job === found.job).workspace : workspace;
  return { ...found, workspace: owner };
}

/**
 * Resolve a job that has finished (completed, failed or cancelled).
 * @param {object[]} jobs
 * @param {string} [ref]
 * @returns {{ job: object|null, ambiguous: boolean }}
 */
export function resolveResultJob(jobs, ref) {
  const finished = jobs.filter(isFinishedJob);
  if (!ref) {
    const sorted = sortNewestFirst(finished);
    return { job: sorted[0] ?? null, ambiguous: false };
  }
  return matchJobReference(finished, ref);
}

/**
 * Resolve a job that can be canceled (not finished yet).
 * @param {object[]} jobs
 * @param {string} [ref]
 * @returns {{ job: object|null, ambiguous: boolean }}
 */
export function resolveCancelableJob(jobs, ref) {
  const running = jobs.filter(isActiveJob);
  if (!ref) {
    return { job: running[0] ?? null, ambiguous: running.length > 1 };
  }
  return matchJobReference(running, ref);
}

const FLOW_PARENT = /^(fanout|best-of|queue)-/;

/**
 * Whether a parent job (fanout, best-of, queue) started this job, directly or
 * through the escalation retries and follow-ups of such a child. Job ids
 * start with their type, so this holds also after the parent was pruned.
 * @param {object} job
 * @param {Map<string, object>} byId - the workspace's jobs by id
 * @returns {boolean}
 */
export function isFlowChild(job, byId) {
  const seen = new Set();
  for (let current = job; current?.parentJobId && !seen.has(current.id); current = byId.get(current.parentJobId)) {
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
 * @param {object[]} jobs
 * @param {string|undefined} claudeSessionId
 * @param {(job: object) => boolean} [accept] - extra filter, e.g. on status
 * @returns {object|null}
 */
export function latestTaskSession(jobs, claudeSessionId, accept = () => true) {
  const byId = new Map((jobs ?? []).map((j) => [j.id, j]));
  const candidates = (jobs ?? []).filter((j) =>
    j.type === "task" && j.opencodeSessionId && !isFlowChild(j, byId) &&
    (!claudeSessionId || j.sessionId === claudeSessionId) && accept(j));
  return sortNewestFirst(candidates)[0] ?? null;
}
