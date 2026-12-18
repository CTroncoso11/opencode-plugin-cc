// --isolate: a task runs in its own git worktree, and the after-state of every
// task run is recorded so apply, discard and undo (src/core/isolation.ts) can
// move its changes later.

import fs from "node:fs";
import path from "node:path";
import type { MessageClient } from "./session-diff.ts";
import { sessionMessages } from "./usage.ts";
import type { IsolationInfo, WorktreeInfo } from "../core/domain/worktree.ts";
import { healJobs } from "./auto-heal.ts";
import { requireJob, type LocatedJob } from "./cli.ts";
import { CompanionError, EXIT, messageOf, usageError } from "./errors.ts";
import { getGitRoot, snapshotWorktree } from "./git.ts";
import { findJob, isActiveJob, readJob, workspaceJobs, type StoredJob } from "./job-control.ts";
import { isRecord, isStringArray, stringField } from "./json.ts";
import { connect } from "./opencode-server.ts";
import { generateJobId, stateRoot, upsertJob, type JobData } from "./state.ts";
import { createJobWorktree, deleteRefs, diffJobWorktree, pinnedRefs, pinSnapshots, snapshotRefRoot } from "./worktree.ts";


const isolationRecord = (job: JobData) => (isRecord(job["isolation"]) ? job["isolation"] : null);

/** The worktree of an isolated job; null when it ran in the workspace. */
export const jobWorktree = (job: JobData): WorktreeInfo | null => readJob(job).worktree ?? null;

/**
 * Where an isolated job's changes are; a job without a recorded state is
 * pending. A state this plugin does not know is kept, so nothing acts on it.
 */
export function isolationState(job: JobData): string {
  const state = isolationRecord(job)?.["state"];
  return state === undefined || state === null ? "pending" : String(state);
}

/** The files an isolated job changed, as recorded; null when nothing was recorded. */
export function isolationFiles(job: JobData): string[] | null {
  const files = isolationRecord(job)?.["files"];
  return isStringArray(files) ? files : null;
}

/** The tree an isolated job's worktree was recorded as. */
export const isolationTree = (job: JobData): string | null => stringField(isolationRecord(job), "tree") ?? null;

/** Whether a job's isolated worktree still waits for apply or discard. */
export function hasPendingWorktree(job: JobData): boolean {
  return jobWorktree(job) !== null && isolationState(job) === "pending";
}

/** Where the patch of an isolated job is saved. */
export function isolationPatchPath(workspace: string, jobId: string): string {
  return path.join(stateRoot(workspace), "jobs", `${jobId}.patch`);
}

/** Where a task runs: its own worktree, the workspace, or a worktree only when another job is active there. */
export type IsolationMode = "auto" | "worktree" | "none";

const ISOLATION_MODES: ReadonlyArray<string> = ["auto", "worktree", "none"];

const isIsolationMode = (value: string): value is IsolationMode => ISOLATION_MODES.includes(value);

/** The mode --isolate and --isolation ask for; auto without either. */
export function isolationMode(flags: { readonly isolate?: unknown; readonly isolation?: unknown }): IsolationMode {
  const named = flags.isolation;
  if (named !== undefined && (typeof named !== "string" || !isIsolationMode(named))) {
    throw usageError("--isolation must be auto, worktree or none.");
  }
  if (flags.isolate) {
    if (named === "none") throw usageError("--isolate and --isolation none contradict each other.");
    return "worktree";
  }
  return named ?? "auto";
}

export interface TaskIsolationRequest {
  readonly mode?: IsolationMode;
  /** Whether the task may edit files; a read-only task never needs a worktree of its own. */
  readonly isWrite?: boolean;
  readonly resumeSessionId?: string | null | undefined;
}

/** The active task jobs that write in the workspace itself. */
const inPlaceWriters = (workspace: string): StoredJob[] =>
  workspaceJobs(workspace).filter((job) => job.type === "task" && !job.worktree && job.agent !== "plan" && isActiveJob(job));

/** Whether a task job that writes in the workspace itself is active; a job whose worker died is healed first. */
async function writerActiveInPlace(workspace: string): Promise<boolean> {
  const active = inPlaceWriters(workspace);
  if (active.length === 0) return false;
  await healJobs(workspace, active);
  return inPlaceWriters(workspace).length > 0;
}

const isAutoInPlace = ({ mode = "none", isWrite = true, resumeSessionId = null }: TaskIsolationRequest): boolean =>
  mode === "auto" && isWrite && !resumeSessionId;

/**
 * A worktree for an `--isolation auto` job, or null when the workspace is
 * not a git repository or the worktree cannot be made: the job then runs in
 * the workspace.
 */
async function autoWorktree(workspace: string, id: string): Promise<WorktreeInfo | null> {
  if ((await getGitRoot(workspace)) === null) return null;
  try {
    return await createJobWorktree(workspace, id);
  } catch (error) {
    console.error(`--isolation auto: could not create a worktree (${messageOf(error)}); the job runs in ${workspace}.`);
    return null;
  }
}

/** The job record fields that make a new task isolated. */
export interface TaskIsolation {
  readonly id?: string;
  readonly worktree?: WorktreeInfo;
}

/**
 * The job record fields that make a new task isolated: its id and its
 * worktree. A task that resumes an isolated job's session reuses that
 * worktree, because the session works there.
 */
export async function taskIsolation(
  workspace: string,
  { mode = "none", isWrite = true, resumeSessionId = null }: TaskIsolationRequest,
): Promise<TaskIsolation> {
  const forced = mode === "worktree";
  if (resumeSessionId) {
    const owner = workspaceJobs(workspace).findLast((j) => j.opencodeSessionId === resumeSessionId && j.worktree);
    if (owner?.worktree) {
      const state = isolationState(owner);
      if (state !== "pending" || !fs.existsSync(owner.worktree.path)) {
        throw usageError(`Job ${owner.id} ran in an isolated worktree that was ${state === "pending" ? "removed" : state}; start a fresh task instead of resuming it.`);
      }
      return { worktree: owner.worktree };
    }
    if (forced) throw usageError("Worktree isolation (--isolate, --isolation worktree) cannot resume a session that did not run isolated; start a fresh task.");
    return {};
  }
  const id = generateJobId("task");
  if (!forced) {
    const worktree = isAutoInPlace({ mode, isWrite }) && await writerActiveInPlace(workspace) ? await autoWorktree(workspace, id) : null;
    return worktree ? { id, worktree } : {};
  }
  if ((await getGitRoot(workspace)) === null) {
    throw usageError(`Worktree isolation (--isolate, --isolation worktree) needs a git repository; ${workspace} is not one.`);
  }
  try {
    return { id, worktree: await createJobWorktree(workspace, id) };
  } catch (error) {
    throw new CompanionError(`Worktree isolation could not create a worktree: ${messageOf(error)}`);
  }
}

const createdFirst = (a: StoredJob, b: StoredJob): number =>
  String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) || a.id.localeCompare(b.id);

/**
 * Close the race of `--isolation auto` tasks started together: each saw no
 * writer before its record existed. Once the records exist, every in-place
 * writer but the first one created moves to its own worktree before it
 * starts. The job as it will run.
 */
export async function isolateLateWriter<J extends JobData>(workspace: string, job: J, request: TaskIsolationRequest): Promise<J> {
  if (!isAutoInPlace(request) || job["worktree"]) return job;
  const first = inPlaceWriters(workspace).sort(createdFirst)[0];
  if (!first || first.id === job.id) return job;
  const worktree = await autoWorktree(workspace, job.id);
  if (!worktree) return job;
  upsertJob(workspace, { id: job.id, worktree });
  return { ...job, worktree };
}

/** Save the isolated job's diff as a patch file and return its summary. */
export async function captureIsolation(workspace: string, jobId: string, worktree: WorktreeInfo): Promise<IsolationInfo> {
  const diff = await diffJobWorktree(workspace, worktree);
  const patchFile = isolationPatchPath(workspace, jobId);
  fs.mkdirSync(path.dirname(patchFile), { recursive: true });
  fs.writeFileSync(patchFile, diff.patch);
  await pinSnapshots(workspace, jobId, { base: worktree.base, tree: diff.tree });
  return { state: "pending", files: diff.files, stat: diff.stat || null, tree: diff.tree, patchFile, at: new Date().toISOString() };
}

/**
 * Remove the snapshot refs and patch files of jobs that are no longer in the
 * workspace state. Only this workspace's refs are looked at: another
 * worktree of the same repository pins its own jobs.
 */
export async function sweepSnapshots(workspace: string): Promise<void> {
  const known = new Set(workspaceJobs(workspace).map((job) => job.id));
  const byJob = await pinnedRefs(workspace, snapshotRefRoot(workspace));
  await deleteRefs(workspace, [...byJob].filter(([id]) => !known.has(id)).flatMap(([, refs]) => refs));
  const jobsDir = path.join(stateRoot(workspace), "jobs");
  let names: string[] = [];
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
 */
export function runStartMs(job: JobData): number {
  const stored = readJob(job);
  const request = job["request"];
  const resumed = stored.resumeSessionId || (isRecord(request) && request["resumeSessionId"]);
  return resumed ? Date.parse(stored.createdAt ?? "") || 0 : 0;
}

/**
 * The files OpenCode itself changed in a session since `sinceMs`: every
 * assistant step reports the files its snapshot saw change. Changes other
 * people or processes made in the same folder between steps are not in it.
 * Null when the server reports no step snapshots.
 */
export async function sessionChangedFiles(client: MessageClient, sessionId: string, sinceMs: number): Promise<string[] | null> {
  const messages: ReadonlyArray<unknown> = await sessionMessages(client, sessionId, sinceMs);
  const snapshots = messages.flatMap((message) => (isRecord(message) && message["type"] === "assistant" && message["snapshot"] ? [message["snapshot"]] : []));
  if (snapshots.length === 0) return null;
  const files = snapshots
    .flatMap((snapshot): ReadonlyArray<unknown> => {
      const files = isRecord(snapshot) ? snapshot["files"] : undefined;
      return Array.isArray(files) ? files : [];
    })
    .map((file) => String(file).replace(/\\/g, "/").replace(/^\.\//, ""));
  return [...new Set(files)].sort();
}

/** The fields recordJobEnd adds to the job record. */
export type JobEndFields = {
  isolation?: IsolationInfo;
  worktreeAfter?: string;
  editedFiles?: string[] | null;
};

export interface JobEndOptions {
  readonly client?: MessageClient | null;
  /** Where OpenCode worked: the job's worktree, or the workspace. */
  readonly directory?: string;
}

/**
 * Record what a task run left behind: an isolated job's diff and patch, or an
 * in-place job's after-snapshot, plus the files OpenCode changed. Snapshots
 * are pinned so `git gc` keeps them.
 */
export async function recordJobEnd(workspace: string, job: JobData, { client = null, directory }: JobEndOptions = {}): Promise<JobEndFields> {
  const stored = readJob(job);
  const fields: JobEndFields = {};
  if (stored.worktree) {
    if (fs.existsSync(stored.worktree.path)) fields.isolation = await captureIsolation(workspace, stored.id, stored.worktree);
  } else if (stored.worktreeBefore) {
    const after = stringField(job, "worktreeAfter") ?? await snapshotWorktree(directory ?? workspace);
    if (after) {
      fields.worktreeAfter = after;
      await pinSnapshots(workspace, stored.id, { before: stored.worktreeBefore, after });
    }
  }
  if (client && stored.opencodeSessionId) {
    fields.editedFiles = await sessionChangedFiles(client, stored.opencodeSessionId, runStartMs(job)).catch(() => null);
  }
  return fields;
}

/**
 * Record the end state of a job that was stopped from outside (cancel), whose
 * worker never reached its own after-run hooks.
 */
export async function recordStoppedJob(workspace: string, jobId: string): Promise<void> {
  const job = findJob(workspace, jobId);
  if (!job || (!job.worktree && !job.worktreeBefore) || job["worktreeAfter"]) return;
  if (job.worktree && job["isolation"]) return;
  try {
    const client = job.opencodeSessionId ? await connect({ start: false, cwd: job.worktree?.path ?? workspace }).catch(() => null) : null;
    const fields = await recordJobEnd(workspace, job, { client });
    if (Object.keys(fields).length > 0) upsertJob(workspace, { id: job.id, ...fields });
  } catch {
    // Undo then explains that the job has no end snapshot.
  }
}

/**
 * An active job that runs in the same worktree as `job`: an --escalate retry,
 * a follow-up or an approved build. A job whose worker died is healed first.
 */
async function activeWorktreeJob(workspace: string, job: StoredJob): Promise<StoredJob | null> {
  const worktreePath = job.worktree?.path;
  if (!worktreePath) return null;
  const sharing = () => workspaceJobs(workspace).filter((j) => j.id !== job.id && j.worktree?.path === worktreePath && isActiveJob(j));
  const active = sharing();
  if (active.length === 0) return null;
  await healJobs(workspace, active);
  return sharing()[0] ?? null;
}

/**
 * A finished job, found by reference in the workspace or anywhere. A job
 * whose worker died is healed first.
 */
export async function requireFinishedJob(ref: string | undefined, workspace: string): Promise<LocatedJob> {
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
