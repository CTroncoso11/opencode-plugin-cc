// --isolate: a task runs in its own git worktree; apply merges the changes
// back into the repository, discard throws them away.

import fs from "node:fs";
import path from "node:path";
import { CompanionError, EXIT, usageError } from "./errors.mjs";
import { getGitRoot } from "./git.mjs";
import { generateJobId, loadState, stateRoot, updateState } from "./state.mjs";
import { findJob, isActiveJob } from "./job-control.mjs";
import { healJobs } from "./auto-heal.mjs";
import { requireJob } from "./cli.mjs";
import { connect } from "./opencode-server.mjs";
import { applyPatch, createJobWorktree, diffJobWorktree, discardJobWorktree, snapshotPatch } from "./worktree.mjs";

/**
 * @typedef {object} IsolationInfo
 * @property {"pending"|"applied"|"discarded"|"undone"} state
 * @property {string[]} files - files the job changed in its worktree
 * @property {string|null} stat - the diffstat
 * @property {string|null} tree - the worktree's content as a git tree
 * @property {string|null} patchFile - the saved patch
 * @property {string} at - when the state last changed
 */

/**
 * Where the patch of an isolated job is saved.
 * @param {string} workspace
 * @param {string} jobId
 * @returns {string}
 */
export function isolationPatchPath(workspace, jobId) {
  return path.join(stateRoot(workspace), "jobs", `${jobId}.patch`);
}

/**
 * The job record fields that make a new task isolated: its id and its
 * worktree. A task that resumes an isolated job's session reuses that
 * worktree, because the session works there.
 * @param {string} workspace
 * @param {{ isolate?: boolean, resumeSessionId?: string|null }} request
 * @returns {Promise<{ id?: string, worktree?: import("./worktree.mjs").JobWorktree }>}
 */
export async function taskIsolation(workspace, { isolate = false, resumeSessionId = null }) {
  if (resumeSessionId) {
    const owner = (loadState(workspace).jobs ?? []).findLast((j) => j.opencodeSessionId === resumeSessionId && j.worktree);
    if (owner) {
      const state = owner.isolation?.state ?? "pending";
      if (state !== "pending" || !fs.existsSync(owner.worktree.path)) {
        throw usageError(`Job ${owner.id} ran in an isolated worktree that was ${state === "pending" ? "removed" : state}; start a fresh task instead of resuming it.`);
      }
      return { worktree: owner.worktree };
    }
    if (isolate) throw usageError("--isolate cannot resume a session that did not run isolated; start a fresh task.");
    return {};
  }
  if (!isolate) return {};
  if ((await getGitRoot(workspace)) === null) throw usageError(`--isolate needs a git repository; ${workspace} is not one.`);
  const id = generateJobId("task");
  try {
    return { id, worktree: await createJobWorktree(workspace, id) };
  } catch (error) {
    throw new CompanionError(`--isolate could not create a worktree: ${error.message}`);
  }
}

/**
 * Save the isolated job's diff as a patch file and return its summary.
 * @param {string} workspace
 * @param {string} jobId
 * @param {import("./worktree.mjs").JobWorktree} worktree
 * @returns {Promise<IsolationInfo>}
 */
export async function captureIsolation(workspace, jobId, worktree) {
  const diff = await diffJobWorktree(workspace, worktree);
  const patchFile = isolationPatchPath(workspace, jobId);
  fs.mkdirSync(path.dirname(patchFile), { recursive: true });
  fs.writeFileSync(patchFile, diff.patch);
  return { state: "pending", files: diff.files, stat: diff.stat || null, tree: diff.tree, patchFile, at: new Date().toISOString() };
}

/**
 * A finished job, found by reference in the workspace or anywhere. A job
 * whose worker died is healed first.
 * @param {string|undefined} ref
 * @param {string} workspace
 * @returns {Promise<{ job: object, workspace: string }>}
 */
export async function requireFinishedJob(ref, workspace) {
  if (!ref) throw usageError("Name the job: pass its ID or a unique prefix.");
  const located = requireJob(ref, workspace);
  await healJobs(located.workspace, [located.job]);
  const job = findJob(located.workspace, located.job.id) ?? located.job;
  if (isActiveJob(job)) {
    throw new CompanionError(`Job ${job.id} is still ${job.status}; wait for it or cancel it first.`, EXIT.RUNNING);
  }
  return { job, workspace: located.workspace };
}

/**
 * @param {object} job
 * @returns {import("./worktree.mjs").JobWorktree}
 */
function requireWorktree(job) {
  if (!job.worktree) throw usageError(`Job ${job.id} did not run isolated; use undo to revert its changes.`);
  return job.worktree;
}

/**
 * Record a new isolation state on every job that shares the worktree.
 * @param {string} workspace
 * @param {string} worktreePath
 * @param {Partial<IsolationInfo>} fields
 */
function markIsolation(workspace, worktreePath, fields) {
  updateState(workspace, (state) => {
    for (const job of state.jobs ?? []) {
      if (job.worktree?.path !== worktreePath) continue;
      job.isolation = { ...job.isolation, ...fields, at: new Date().toISOString() };
      job.updatedAt = new Date().toISOString();
    }
  });
}

/**
 * Remove a job worktree. The OpenCode server holds the folder open while it
 * knows it, so it is asked to let go first; a running server is not required.
 * @param {string} workspace
 * @param {import("./worktree.mjs").JobWorktree} worktree
 * @returns {Promise<{ leftover: string|null }>}
 */
async function removeWorktree(workspace, worktree) {
  try {
    const client = await connect({ start: false, cwd: workspace });
    await client.releaseDirectory(worktree.path);
  } catch {
    // No server, or an older one: the folder may just stay locked a while.
  }
  return discardJobWorktree(workspace, worktree);
}

/**
 * @param {object} job
 * @returns {string}
 */
function isolationState(job) {
  return job.isolation?.state ?? "pending";
}

/**
 * Apply an isolated job's changes to the repository's working tree, then
 * remove its worktree unless `keep`. On a conflict nothing is written.
 * @param {string} workspace
 * @param {object} job
 * @param {{ keep?: boolean }} [opts]
 * @returns {Promise<{ applied: boolean, files: string[], conflicts: string[], kept: boolean, leftover: string|null }>}
 */
export async function applyIsolatedJob(workspace, job, { keep = false } = {}) {
  const worktree = requireWorktree(job);
  if (isolationState(job) !== "pending") throw usageError(`Job ${job.id}'s worktree was already ${isolationState(job)}.`);
  if (!fs.existsSync(worktree.path)) throw usageError(`Job ${job.id}'s worktree is gone: ${worktree.path}.`);
  const diff = await diffJobWorktree(workspace, worktree);
  const result = await applyPatch(workspace, diff);
  if (!result.applied) return { ...result, kept: true, leftover: null };
  markIsolation(workspace, worktree.path, { state: "applied", files: result.files, tree: diff.tree });
  const { leftover } = keep ? { leftover: null } : await removeWorktree(workspace, worktree);
  return { ...result, kept: keep, leftover };
}

/**
 * Remove an isolated job's worktree and branch.
 * @param {string} workspace
 * @param {object} job
 * @returns {Promise<{ files: string[], leftover: string|null }>}
 */
export async function discardIsolatedJob(workspace, job) {
  const worktree = requireWorktree(job);
  const state = isolationState(job);
  if (state === "discarded" || state === "undone") throw usageError(`Job ${job.id}'s worktree was already ${state}.`);
  const files = fs.existsSync(worktree.path)
    ? (await diffJobWorktree(workspace, worktree).catch(() => null))?.files ?? job.isolation?.files ?? []
    : job.isolation?.files ?? [];
  const { leftover } = await removeWorktree(workspace, worktree);
  if (state === "pending") markIsolation(workspace, worktree.path, { state: "discarded", files });
  return { files, leftover };
}

/**
 * Revert a job's changes. An isolated job that was not applied is
 * discarded; an applied one, or a job that ran in the workspace, has its
 * patch reversed in the working tree. Nothing is written on a conflict.
 * @param {string} workspace
 * @param {object} job
 * @param {{ dryRun?: boolean }} [opts]
 * @returns {Promise<{ action: "discard"|"revert", applied: boolean, files: string[], conflicts: string[] }>}
 */
export async function undoJob(workspace, job, { dryRun = false } = {}) {
  if (job.undone) throw usageError(`Job ${job.id} was already undone.`);
  if (job.worktree) {
    const state = isolationState(job);
    if (state === "pending") {
      if (dryRun) {
        const files = fs.existsSync(job.worktree.path) ? (await diffJobWorktree(workspace, job.worktree)).files : [];
        return { action: "discard", applied: false, files, conflicts: [] };
      }
      return { action: "discard", applied: true, conflicts: [], ...await discardIsolatedJob(workspace, job) };
    }
    if (state !== "applied" || !job.isolation?.tree) throw usageError(`Job ${job.id}'s worktree was already ${state}; nothing to undo.`);
    const result = await reverse(workspace, job.worktree.base, job.isolation.tree, dryRun);
    if (result.applied) markIsolation(workspace, job.worktree.path, { state: "undone" });
    return { action: "revert", ...result };
  }
  if (!job.worktreeBefore) {
    throw usageError(`Job ${job.id} has no snapshot from before it ran (it ran outside git or with an older plugin); it cannot be undone safely.`);
  }
  if (!job.worktreeAfter) {
    throw usageError(`Job ${job.id} has no snapshot from when it ended (it was cancelled or ran with an older plugin); it cannot be undone safely.`);
  }
  const result = await reverse(workspace, job.worktreeBefore, job.worktreeAfter, dryRun);
  if (result.applied) {
    updateState(workspace, (state) => {
      const record = state.jobs?.find((j) => j.id === job.id);
      if (record) record.undone = { at: new Date().toISOString(), files: result.files };
    });
  }
  return { action: "revert", ...result };
}

async function reverse(workspace, from, to, dryRun) {
  let change;
  try {
    change = await snapshotPatch(workspace, from, to);
  } catch (error) {
    throw new CompanionError(`The job's snapshots are no longer in the repository: ${error.message}`);
  }
  return applyPatch(workspace, change, { reverse: true, checkOnly: dryRun });
}
