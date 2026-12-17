// Remove old jobs and their log and result files from the state dir.

import fs from "node:fs";
import path from "node:path";
import { getConfig } from "./config.mjs";
import { ACTIVE_STATUSES, listWorkspaceStates, loadState, pruneJobs, stateRoot, updateState } from "./state.mjs";

const DAY_MS = 86_400_000;
const ORPHAN_GRACE_MS = 3_600_000;
const AUTO_PRUNE_INTERVAL_MS = 3_600_000;

/**
 * @typedef {{ days?: number, maxJobs?: number }} Retention - 0 or unset means no limit
 * @typedef {{ workspace: string, removedJobs: string[], removedFiles: number, freedBytes: number, keptJobs: number, dryRun: boolean }} PruneReport
 */

/**
 * Jobs that are never pruned: active ones, and ones whose isolated worktree
 * still exists (its changes may not be applied yet).
 * @param {object} job
 * @returns {boolean}
 */
function isPinned(job) {
  return ACTIVE_STATUSES.has(job.status) || !!(job.worktree?.path && fs.existsSync(job.worktree.path));
}

function finishedAt(job) {
  return new Date(job.completedAt ?? job.updatedAt ?? job.createdAt ?? 0).getTime() || 0;
}

/**
 * @param {object[]} jobs
 * @param {Retention & { now?: number }} retention
 * @returns {object[]} the jobs to keep
 */
export function selectJobsToKeep(jobs, { days, maxJobs, now = Date.now() }) {
  let kept = jobs;
  if (days > 0) kept = kept.filter((job) => isPinned(job) || finishedAt(job) >= now - days * DAY_MS);
  if (maxJobs > 0) kept = pruneJobs(kept, maxJobs, isPinned);
  return kept;
}

/**
 * The retention settings of a workspace, with optional overrides.
 * @param {string} workspace
 * @param {Retention} [overrides]
 * @returns {Retention}
 */
export function retentionFor(workspace, overrides = {}) {
  const { days, maxJobs } = getConfig(workspace).retention ?? {};
  return { days: overrides.days ?? days ?? 0, maxJobs: overrides.maxJobs ?? maxJobs ?? 0 };
}

/**
 * Drop jobs beyond the retention limits and delete their files, plus files
 * in the jobs folder that no job owns (older than an hour, so a job being
 * created is never touched).
 * @param {string} workspace
 * @param {Retention & { dryRun?: boolean, now?: number }} [options]
 * @returns {PruneReport}
 */
export function pruneWorkspace(workspace, { days = 0, maxJobs = 0, dryRun = false, now = Date.now() } = {}) {
  const root = stateRoot(workspace);
  let removedJobs = [];
  let keptIds = new Set();
  const select = (state) => {
    const jobs = state.jobs ?? [];
    const kept = selectJobsToKeep(jobs, { days, maxJobs, now });
    removedJobs = jobs.filter((job) => !kept.includes(job)).map((job) => job.id);
    keptIds = new Set(kept.map((job) => job.id));
    if (!dryRun) state.jobs = kept;
  };
  if (fs.existsSync(path.join(root, "state.json"))) {
    if (dryRun) select(loadState(workspace));
    else updateState(workspace, select);
  }

  const removed = new Set(removedJobs);
  const dir = path.join(root, "jobs");
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // No jobs folder yet.
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const id = entry.name.split(".")[0];
    if (keptIds.has(id)) continue;
    const file = path.join(dir, entry.name);
    const stat = fs.statSync(file);
    if (!removed.has(id) && now - stat.mtimeMs < ORPHAN_GRACE_MS) continue;
    files.push({ file, bytes: stat.size });
  }
  if (!dryRun) for (const { file } of files) fs.rmSync(file, { force: true });
  return {
    workspace, removedJobs, removedFiles: files.length,
    freedBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    keptJobs: keptIds.size, dryRun,
  };
}

/**
 * Prune every workspace the companion has state for.
 * @param {Retention & { dryRun?: boolean }} [overrides]
 * @returns {PruneReport[]}
 */
export function pruneAllWorkspaces({ dryRun = false, ...overrides } = {}) {
  return listWorkspaceStates().map(({ workspace }) => pruneWorkspace(workspace, { ...retentionFor(workspace, overrides), dryRun }));
}

/**
 * A light prune with the configured retention, at most once an hour per
 * workspace. Never throws.
 * @param {string} workspace
 * @param {number} [now]
 * @returns {PruneReport|null} null when skipped
 */
export function autoPrune(workspace, now = Date.now()) {
  try {
    if (now - (Date.parse(loadState(workspace).prunedAt) || 0) < AUTO_PRUNE_INTERVAL_MS) return null;
    updateState(workspace, (state) => {
      state.prunedAt = new Date(now).toISOString();
    });
    return pruneWorkspace(workspace, { ...retentionFor(workspace), now });
  } catch {
    return null;
  }
}
