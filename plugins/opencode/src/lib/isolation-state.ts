// What a job record says about isolation, and the choices that need no git:
// where a task runs, and which jobs share the workspace. The programs that
// make and record worktrees are in src/core/task-isolation.ts.

import path from "node:path";
import type { IsolationInfo, WorktreeInfo } from "../core/domain/worktree.ts";
import { usageError } from "./errors.ts";
import { isActiveJob, readJob, workspaceJobs, type StoredJob } from "./job-control.ts";
import { isRecord, isStringArray, stringField } from "./json.ts";
import { stateRoot, type JobData } from "./state.ts";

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

/** The job record fields that make a new task isolated. */
export interface TaskIsolation {
  readonly id?: string;
  readonly worktree?: WorktreeInfo;
}

/** The active task jobs that write in the workspace itself. */
export const inPlaceWriters = (workspace: string): StoredJob[] =>
  workspaceJobs(workspace).filter((job) => job.type === "task" && !job.worktree && job.agent !== "plan" && isActiveJob(job));

export const isAutoInPlace = ({ mode = "none", isWrite = true, resumeSessionId = null }: TaskIsolationRequest): boolean =>
  mode === "auto" && isWrite && !resumeSessionId;

export const createdFirst = (a: StoredJob, b: StoredJob): number =>
  String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) || a.id.localeCompare(b.id);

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
 * The files OpenCode itself changed, from the assistant steps of a session:
 * every step reports the files its snapshot saw change. Null when the
 * messages hold no step snapshots.
 */
export function stepSnapshotFiles(messages: ReadonlyArray<unknown>): string[] | null {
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
