// --isolate: a task runs in its own git worktree; apply merges the changes
// back into the repository, discard throws them away. Undo reverts a job's
// own changes.

import fs from "node:fs";
import path from "node:path";
import { CompanionError, EXIT, usageError } from "./errors.mjs";
import { getGitRoot, snapshotWorktree } from "./git.mjs";
import { generateJobId, loadState, stateRoot, updateState, upsertJob } from "./state.mjs";
import { findJob, isActiveJob } from "./job-control.mjs";
import { healJobs } from "./auto-heal.mjs";
import { requireJob } from "./cli.mjs";
import { connect } from "./opencode-server.mjs";
import { runCommand } from "./process.mjs";
import { sessionMessages } from "./usage.mjs";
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

const LEGACY_SNAPSHOT_REFS = "refs/opencode/jobs";

/**
 * Where a workspace pins its job snapshots. Linked worktrees of one
 * repository share refs but each has its own job state, so the refs are
 * kept apart by the same hash that names the workspace's state folder.
 * @param {string} workspace
 * @returns {string}
 */
export function snapshotRefRoot(workspace) {
  return `refs/opencode/${path.basename(stateRoot(workspace))}/jobs`;
}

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
 * Whether a job's isolated worktree still waits for apply or discard.
 * @param {object} job
 * @returns {boolean}
 */
export function hasPendingWorktree(job) {
  return Boolean(job.worktree) && isolationState(job) === "pending";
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
      const state = isolationState(owner);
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
  await pinSnapshots(workspace, jobId, { base: worktree.base, tree: diff.tree });
  return { state: "pending", files: diff.files, stat: diff.stat || null, tree: diff.tree, patchFile, at: new Date().toISOString() };
}

/**
 * Keep snapshot objects reachable, so `git gc` never prunes what undo and
 * apply need. Each job gets refs under refs/opencode/jobs/<id>/.
 * @param {string} workspace
 * @param {string} jobId
 * @param {Record<string, string|null|undefined>} objects - name -> commit or tree id
 */
export async function pinSnapshots(workspace, jobId, objects) {
  const lines = Object.entries(objects)
    .filter(([, id]) => id)
    .map(([name, id]) => `update ${snapshotRefRoot(workspace)}/${jobId}/${name} ${id}\n`);
  if (lines.length > 0) await runCommand("git", ["update-ref", "--stdin"], { cwd: workspace, input: lines.join("") });
}

/**
 * The job ids that have pinned snapshot refs under `root`, with their ref names.
 * @param {string} workspace
 * @param {string} root
 * @returns {Promise<Map<string, string[]>>}
 */
async function pinnedRefs(workspace, root) {
  const { stdout, exitCode } = await runCommand("git", ["for-each-ref", "--format=%(refname)", `${root}/`], { cwd: workspace });
  const byJob = new Map();
  if (exitCode !== 0) return byJob;
  for (const ref of stdout.split(/\r?\n/).filter(Boolean)) {
    const jobId = ref.slice(root.length + 1).split("/")[0];
    byJob.set(jobId, [...(byJob.get(jobId) ?? []), ref]);
  }
  return byJob;
}

/**
 * Delete refs in one git call.
 * @param {string} workspace
 * @param {string[]} refs
 */
async function deleteRefs(workspace, refs) {
  if (refs.length > 0) await runCommand("git", ["update-ref", "--stdin"], { cwd: workspace, input: refs.map((ref) => `delete ${ref}\n`).join("") });
}

/**
 * Drop the snapshot refs of some jobs of this workspace, also those an
 * earlier build pinned under the shared refs/opencode/jobs/.
 * @param {string} workspace
 * @param {string[]} jobIds
 */
export async function unpinSnapshots(workspace, jobIds) {
  if (jobIds.length === 0) return;
  const refs = [];
  for (const root of [snapshotRefRoot(workspace), LEGACY_SNAPSHOT_REFS]) {
    const byJob = await pinnedRefs(workspace, root);
    refs.push(...jobIds.flatMap((id) => byJob.get(id) ?? []));
  }
  await deleteRefs(workspace, refs);
}

/**
 * Remove the snapshot refs and patch files of jobs that are no longer in the
 * workspace state. Only this workspace's refs are looked at: another
 * worktree of the same repository pins its own jobs.
 * @param {string} workspace
 */
export async function sweepSnapshots(workspace) {
  const known = new Set((loadState(workspace).jobs ?? []).map((job) => job.id));
  const byJob = await pinnedRefs(workspace, snapshotRefRoot(workspace));
  await deleteRefs(workspace, [...byJob].filter(([id]) => !known.has(id)).flatMap(([, refs]) => refs));
  const jobsDir = path.join(stateRoot(workspace), "jobs");
  let names = [];
  try {
    names = fs.readdirSync(jobsDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.endsWith(".patch") && !known.has(name.slice(0, -".patch".length))) {
      fs.rmSync(path.join(jobsDir, name), { force: true });
    }
  }
}

/**
 * When the job's run started, on the server clock, for reading only the
 * messages of this run. A fresh session is read whole.
 * @param {object} job
 * @returns {number}
 */
function runStartMs(job) {
  return job.resumeSessionId || job.request?.resumeSessionId ? Date.parse(job.createdAt) || 0 : 0;
}

/**
 * The files OpenCode itself changed in a session since `sinceMs`: every
 * assistant step reports the files its snapshot saw change. Changes other
 * people or processes made in the same folder between steps are not in it.
 * @param {Parameters<typeof sessionMessages>[0]} client
 * @param {string} sessionId
 * @param {number} sinceMs
 * @returns {Promise<string[]|null>} null when the server reports no step snapshots
 */
export async function sessionChangedFiles(client, sessionId, sinceMs) {
  const steps = (await sessionMessages(client, sessionId, sinceMs)).filter((m) => m.type === "assistant" && m.snapshot);
  if (steps.length === 0) return null;
  const files = steps.flatMap((m) => m.snapshot.files ?? []).map((file) => String(file).replace(/\\/g, "/").replace(/^\.\//, ""));
  return [...new Set(files)].sort();
}

/**
 * The files OpenCode changed during the job, asking the server when the job
 * record does not have them.
 * @param {string} workspace
 * @param {object} job
 * @returns {Promise<string[]|null>}
 */
async function jobChangedFiles(workspace, job) {
  if (Array.isArray(job.editedFiles)) return job.editedFiles;
  if (!job.opencodeSessionId) return null;
  try {
    const client = await connect({ start: false, cwd: job.worktree?.path ?? workspace });
    return await sessionChangedFiles(client, job.opencodeSessionId, runStartMs(job));
  } catch {
    return null;
  }
}

/**
 * Record what a task run left behind: an isolated job's diff and patch, or an
 * in-place job's after-snapshot, plus the files OpenCode changed. Snapshots
 * are pinned so `git gc` keeps them.
 * @param {string} workspace
 * @param {object} job - the current job record
 * @param {{ client?: object|null, directory?: string }} [opts]
 * @returns {Promise<{ isolation?: IsolationInfo, worktreeAfter?: string, editedFiles?: string[]|null }>} fields for the job record
 */
export async function recordJobEnd(workspace, job, { client = null, directory = job.worktree?.path ?? workspace } = {}) {
  const fields = {};
  if (job.worktree) {
    if (fs.existsSync(job.worktree.path)) fields.isolation = await captureIsolation(workspace, job.id, job.worktree);
  } else if (job.worktreeBefore) {
    const after = job.worktreeAfter ?? await snapshotWorktree(directory);
    if (after) {
      fields.worktreeAfter = after;
      await pinSnapshots(workspace, job.id, { before: job.worktreeBefore, after });
    }
  }
  if (client && job.opencodeSessionId) {
    fields.editedFiles = await sessionChangedFiles(client, job.opencodeSessionId, runStartMs(job)).catch(() => null);
  }
  return fields;
}

/**
 * Record the end state of a job that was stopped from outside (cancel), whose
 * worker never reached its own after-run hooks.
 * @param {string} workspace
 * @param {string} jobId
 */
export async function recordStoppedJob(workspace, jobId) {
  const job = findJob(workspace, jobId);
  if (!job || (!job.worktree && !job.worktreeBefore) || job.worktreeAfter) return;
  if (job.worktree && job.isolation) return;
  try {
    let client = null;
    if (job.opencodeSessionId) client = await connect({ start: false, cwd: job.worktree?.path ?? workspace }).catch(() => null);
    const fields = await recordJobEnd(workspace, job, { client });
    if (Object.keys(fields).length > 0) upsertJob(workspace, { id: job.id, ...fields });
  } catch {
    // Undo then explains that the job has no end snapshot.
  }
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
  const sharing = await activeWorktreeJob(located.workspace, job);
  if (sharing) {
    throw new CompanionError(
      `Job ${sharing.id} is still ${sharing.status} in job ${job.id}'s worktree; wait for it or cancel it first.`,
      EXIT.RUNNING,
    );
  }
  return { job, workspace: located.workspace };
}

/**
 * An active job that runs in the same worktree as `job`: an --escalate retry,
 * a follow-up or an approved build. A job whose worker died is healed first.
 * @param {string} workspace
 * @param {object} job
 * @returns {Promise<object|null>}
 */
async function activeWorktreeJob(workspace, job) {
  if (!job.worktree?.path) return null;
  const sharing = () => (loadState(workspace).jobs ?? []).filter((j) => j.id !== job.id && j.worktree?.path === job.worktree.path && isActiveJob(j));
  const active = sharing();
  if (active.length === 0) return null;
  await healJobs(workspace, active);
  return sharing()[0] ?? null;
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
 * @returns {string[]} the ids of those jobs
 */
function markIsolation(workspace, worktreePath, fields) {
  const ids = [];
  updateState(workspace, (state) => {
    for (const job of state.jobs ?? []) {
      if (job.worktree?.path !== worktreePath) continue;
      job.isolation = { ...job.isolation, ...fields, at: new Date().toISOString() };
      job.updatedAt = new Date().toISOString();
      ids.push(job.id);
    }
  });
  return ids;
}

/**
 * Whether the worktree folder or its branch still exists.
 * @param {string} workspace
 * @param {import("./worktree.mjs").JobWorktree} worktree
 * @returns {Promise<boolean>}
 */
async function worktreeExists(workspace, worktree) {
  if (fs.existsSync(worktree.path)) return true;
  if (!worktree.branch) return false;
  const { exitCode } = await runCommand("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${worktree.branch}`], { cwd: workspace });
  return exitCode === 0;
}

/**
 * @param {object} job
 * @returns {string}
 */
function isolationState(job) {
  return job.isolation?.state ?? "pending";
}

/**
 * The files an isolated job changed: read from its worktree while it exists.
 * @param {string} workspace
 * @param {object} job
 * @returns {Promise<string[]>}
 */
async function worktreeFiles(workspace, job) {
  const recorded = job.isolation?.files ?? [];
  if (!fs.existsSync(job.worktree.path)) return recorded;
  return (await diffJobWorktree(workspace, job.worktree).catch(() => null))?.files ?? recorded;
}

/**
 * Apply an isolated job's changes to the repository's working tree, then
 * remove its worktree unless `keep`. On a conflict nothing is written.
 * @param {string} workspace
 * @param {object} job
 * @param {{ keep?: boolean }} [opts] - keep the worktree to look at or run; discard removes it later
 * @returns {Promise<{ applied: boolean, files: string[], conflicts: string[], kept: boolean, leftover: string|null }>}
 */
export async function applyIsolatedJob(workspace, job, { keep = false } = {}) {
  const worktree = requireWorktree(job);
  if (isolationState(job) !== "pending") throw usageError(`Job ${job.id}'s worktree was already ${isolationState(job)}.`);
  if (!fs.existsSync(worktree.path)) throw usageError(`Job ${job.id}'s worktree is gone: ${worktree.path}.`);
  const diff = await diffJobWorktree(workspace, worktree);
  const result = await applyPatch(workspace, diff, { eolSource: worktree.path });
  if (!result.applied) return { ...result, kept: true, leftover: null };
  markIsolation(workspace, worktree.path, { state: "applied", files: result.files, tree: diff.tree });
  await pinSnapshots(workspace, job.id, { base: worktree.base, tree: diff.tree });
  const { leftover } = keep ? { leftover: null } : await discardJobWorktree(workspace, worktree);
  return { ...result, kept: keep, leftover };
}

/**
 * Remove an isolated job's worktree and branch. A pending worktree's changes
 * are dropped; after apply (--keep) or undo only the leftover folder and
 * branch are removed.
 * @param {string} workspace
 * @param {object} job
 * @returns {Promise<{ files: string[], leftover: string|null, state: string }>} `state` is the state before the call
 */
export async function discardIsolatedJob(workspace, job) {
  const worktree = requireWorktree(job);
  const state = isolationState(job);
  if (state !== "pending") {
    if (!(await worktreeExists(workspace, worktree))) throw usageError(`Job ${job.id}'s worktree was already ${state}.`);
    return { files: [], ...await discardJobWorktree(workspace, worktree), state };
  }
  const files = await worktreeFiles(workspace, job);
  const { leftover } = await discardJobWorktree(workspace, worktree);
  await unpinSnapshots(workspace, markIsolation(workspace, worktree.path, { state: "discarded", files }));
  return { files, leftover, state };
}

/**
 * @typedef {object} UndoResult
 * @property {"discard"|"revert"} action
 * @property {boolean} applied
 * @property {string[]} files - the files reverted (or that would be)
 * @property {string[]} conflicts
 * @property {string[]} [skipped] - files that changed while the job ran, but not by OpenCode; left alone
 * @property {string[]} [ignored] - files OpenCode changed that git ignores; they cannot be restored
 * @property {boolean} [unverified] - the server did not say which files OpenCode changed
 * @property {string|null} [leftover]
 */

/**
 * Revert a job's changes. An isolated job that was not applied is
 * discarded; an applied one has its patch reversed and its kept worktree
 * removed. A job that ran in the workspace has the changes OpenCode made
 * during the run reversed; other changes made meanwhile stay. Nothing is
 * written on a conflict.
 * @param {string} workspace
 * @param {object} job
 * @param {{ dryRun?: boolean }} [opts]
 * @returns {Promise<UndoResult>}
 */
export async function undoJob(workspace, job, { dryRun = false } = {}) {
  if (job.undone) throw usageError(`Job ${job.id} was already undone.`);
  if (job.worktree) {
    const state = isolationState(job);
    if (state === "pending") {
      if (dryRun) return { action: "discard", applied: false, files: await worktreeFiles(workspace, job), conflicts: [] };
      const { files, leftover } = await discardIsolatedJob(workspace, job);
      return { action: "discard", applied: true, files, conflicts: [], leftover };
    }
    if (state !== "applied" || !job.isolation?.tree) throw usageError(`Job ${job.id}'s worktree was already ${state}; nothing to undo.`);
    const result = await applyPatch(workspace, await savedPatch(workspace, job.worktree.base, job.isolation.tree), { reverse: true, checkOnly: dryRun });
    if (!result.applied) return { action: "revert", ...result };
    const ids = markIsolation(workspace, job.worktree.path, { state: "undone" });
    const { leftover } = await worktreeExists(workspace, job.worktree) ? await discardJobWorktree(workspace, job.worktree) : { leftover: null };
    await unpinSnapshots(workspace, ids);
    return { action: "revert", ...result, leftover };
  }
  if (!job.worktreeBefore) {
    throw usageError(`Job ${job.id} has no snapshot from before it ran (it ran outside git or with an older plugin); it cannot be undone safely.`);
  }
  if (!job.worktreeAfter) {
    throw usageError(`Job ${job.id} has no snapshot from when it ended (its worker stopped before it could save one, or it ran with an older plugin); it cannot be undone safely.`);
  }
  const { change, skipped, ignored, unverified } = await ownChanges(workspace, job);
  const result = await applyPatch(workspace, change, { reverse: true, checkOnly: dryRun });
  if (result.applied) {
    updateState(workspace, (state) => {
      const record = state.jobs?.find((j) => j.id === job.id);
      if (record) record.undone = { at: new Date().toISOString(), files: result.files, skipped };
    });
    await unpinSnapshots(workspace, [job.id]);
  }
  return { action: "revert", ...result, skipped, ignored, unverified };
}

/**
 * The part of an in-place job's before/after change that OpenCode made.
 * @param {string} workspace
 * @param {object} job
 * @returns {Promise<{ change: { files: string[], patch: string }, skipped: string[], ignored: string[], unverified: boolean }>}
 */
async function ownChanges(workspace, job) {
  const all = await savedPatch(workspace, job.worktreeBefore, job.worktreeAfter);
  const edited = await jobChangedFiles(workspace, job);
  if (!edited) return { change: all, skipped: [], ignored: [], unverified: true };
  const own = new Set(edited);
  const files = all.files.filter((file) => own.has(file));
  const skipped = all.files.filter((file) => !own.has(file));
  const change = skipped.length === 0 ? all : await savedPatch(workspace, job.worktreeBefore, job.worktreeAfter, files);
  const ignored = await ignoredFiles(workspace, edited.filter((file) => !all.files.includes(file)));
  return { change, skipped, ignored, unverified: false };
}

/**
 * @param {string} workspace
 * @param {string} from
 * @param {string} to
 * @param {string[]} [paths]
 */
async function savedPatch(workspace, from, to, paths) {
  try {
    return await snapshotPatch(workspace, from, to, paths);
  } catch (error) {
    throw new CompanionError(`The job's snapshots are no longer in the repository: ${error.message}`);
  }
}

/**
 * The files git ignores, which snapshots do not hold.
 * @param {string} workspace
 * @param {string[]} files
 * @returns {Promise<string[]>}
 */
async function ignoredFiles(workspace, files) {
  if (files.length === 0) return [];
  const { stdout } = await runCommand("git", ["check-ignore", "-z", "--stdin"], { cwd: workspace, input: files.join("\0") });
  return stdout.split("\0").filter(Boolean);
}
