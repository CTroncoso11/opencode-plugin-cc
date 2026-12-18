// Job control: query, sort and enrich jobs.

import { tailLines } from "./fs.mjs";
import { jobLogPath, listWorkspaceStates, loadState } from "./state.mjs";
import {
  enrichJob as enrichJobFromLog, formatDuration, isActiveJob, isFinishedJob, matchJobReference, PHASE_LOG_LINES,
  sortNewestFirst, statusLabel, watchdogStopKind,
} from "../../src/lib/jobs.ts";

export {
  formatDuration, isActiveJob, isFinishedJob, matchJobReference, sortNewestFirst, sortNewestFirst as sortJobsNewestFirst,
  statusLabel, watchdogStopKind,
};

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
