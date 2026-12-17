// Job control: query, sort and enrich jobs.

import { tailLines } from "./fs.mjs";
import { jobLogPath, listWorkspaceStates, loadState } from "./state.mjs";
import {
  enrichJob as enrichJobFromLog, isActiveJob, matchJobReference, PHASE_LOG_LINES, sortNewestFirst,
} from "../../src/lib/jobs.ts";

export { isActiveJob, matchJobReference, sortNewestFirst };

const FINISHED_STATUSES = new Set(["completed", "failed", "cancelled"]);

/**
 * @param {object|null|undefined} job
 * @returns {boolean}
 */
export function isFinishedJob(job) {
  return FINISHED_STATUSES.has(job?.status);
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

/**
 * The newest task job that has an OpenCode session, limited to the current
 * Claude session when its ID is known.
 * @param {object[]} jobs
 * @param {string|undefined} claudeSessionId
 * @param {(job: object) => boolean} [accept] - extra filter, e.g. on status
 * @returns {object|null}
 */
export function latestTaskSession(jobs, claudeSessionId, accept = () => true) {
  const candidates = (jobs ?? []).filter((j) =>
    j.type === "task" && j.opencodeSessionId &&
    (!claudeSessionId || j.sessionId === claudeSessionId) && accept(j));
  return sortNewestFirst(candidates)[0] ?? null;
}
