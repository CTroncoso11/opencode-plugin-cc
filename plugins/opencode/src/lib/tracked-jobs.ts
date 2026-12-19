// Job lifecycle tracking and progress reporting for the OpenCode companion.
// The programs live in src/core/tracked-jobs.ts; the listeners, records and
// types are here.

import path from "node:path";
import type { JobFinishedListener } from "../core/domain/hooks.ts";
import { getClaudeSessionId } from "./claude-session.ts";
import { messageOf } from "./errors.ts";
import { auditJobIn } from "./audit.ts";
import { ensureDir } from "./fs.ts";
import { findJob, type StoredJob } from "./job-control.ts";
import { jobLabels } from "./job-labels.ts";
import { appendLogLine } from "./log-rotation.ts";
import { isRecord, type JsonRecord } from "./json.ts";
import type { CompanionClient, SessionMessage } from "./opencode-server.ts";
import {
  generateJobId, jobLogPath, JOB_FIELD_DEFAULTS, updateState, upsertJob, upsertJobIn, upsertJobWhen, type JobData, type StateData,
} from "./state.ts";

export { getClaudeSessionId };

/** How long an interrupted session may take to go idle (ms). */
export const settleTimeout = (): number => Number(process.env["OPENCODE_SETTLE_TIMEOUT_MS"] ?? 5_000);

const finished = new Set<JobFinishedListener>();
const waiting = new Set<JobFinishedListener>();

/**
 * Call `listener(job, workspace)` with the stored record each time a tracked
 * job (task or review) ends: completed, failed at any step, or cancelled.
 * Listener errors are ignored. Returns a function that removes the listener.
 */
export function onJobFinished(listener: JobFinishedListener): () => boolean {
  finished.add(listener);
  return () => finished.delete(listener);
}

/** Like `onJobFinished`, for the moment a job starts to wait for an answer or a checkpoint. */
export function onJobWaiting(listener: JobFinishedListener): () => boolean {
  waiting.add(listener);
  return () => waiting.delete(listener);
}

/** The `onJobFinished` listeners registered now, in registration order. */
export const finishedListeners = (): ReadonlyArray<JobFinishedListener> => [...finished];

/** The `onJobWaiting` listeners registered now, in registration order. */
export const waitingListeners = (): ReadonlyArray<JobFinishedListener> => [...waiting];

/** A new pending job record, not stored yet. */
export function newJobRecord(workspace: string, type: string, meta: JsonRecord = {}): JobData {
  const request = meta["request"];
  return {
    id: generateJobId(type),
    type,
    status: "pending",
    sessionId: getClaudeSessionId(),
    workspace,
    ...structuredClone(JOB_FIELD_DEFAULTS),
    ...jobLabels(isRecord(request) ? request["flags"] : undefined),
    ...meta,
  };
}

/** Create and store a new job record. */
export function createJobRecord(workspace: string, type: string, meta: JsonRecord = {}): JobData {
  const job = newJobRecord(workspace, type, meta);
  upsertJob(workspace, job);
  return job;
}

/** What a tracked run writes to its log, and the phase it reports. */
export interface JobLog {
  readonly log: (message: string) => void;
  readonly report: (phase: string, message: string) => void;
}

export function jobLog(workspace: string, jobId: string): JobLog {
  const logFile = jobLogPath(workspace, jobId);
  ensureDir(path.dirname(logFile));
  const log = (message: string): void => appendLogLine(logFile, `[${new Date().toISOString()}] ${message}`);
  return {
    log,
    report: (phase, message) => {
      log(`[${phase}] ${message}`);
      upsertJob(workspace, { id: jobId, phase });
    },
  };
}

/** Mark a job running in this process; a job cancelled before it started is refused. */
const notCancelled = (job: JobData | undefined): boolean => job?.["status"] !== "cancelled";

/** A cancel wins over a run that ends, and a completed job is never marked failed afterwards. */
const stillOpen = (job: JobData | undefined): boolean => notCancelled(job) && job?.["status"] !== "completed";

/** Whether a job was cancelled; the cancel then audits it, once the session stopped and its usage is known. */
export const jobCancelled = (workspace: string, jobId: string): boolean => findJob(workspace, jobId)?.status === "cancelled";

export function startTrackedJob(workspace: string, jobId: string): JobLog {
  if (!upsertJobWhen(workspace, { id: jobId, status: "running", pid: process.pid }, notCancelled)) {
    throw new Error(`Job ${jobId} was cancelled before it started.`);
  }
  return jobLog(workspace, jobId);
}

/**
 * Mark a job completed, unless it was cancelled meanwhile: a cancel wins over
 * a run that ends while it stops the worker. Changes `state` in place and
 * returns whether the job was marked completed.
 */
export function completeJobIn(state: StateData, jobId: string, summary: string | null, now: string): boolean {
  const record = state.jobs?.find((job) => job.id === jobId);
  if (record?.["status"] === "cancelled") return false;
  if (record) Object.assign(record, { status: "completed", phase: "completed", completedAt: now, result: summary, updatedAt: now });
  return true;
}

export const cancelledBeforeFinish = (jobId: string): Error => new Error(`Job ${jobId} was cancelled before it finished.`);

/** The result of a tracked run: saved as the job's data file; `summary` becomes `job.result`. */
export interface TrackedResult extends JsonRecord {
  readonly summary?: string | null;
}

export const summaryOf = (result: TrackedResult | null | undefined): string | null =>
  typeof result?.summary === "string" ? result.summary : null;

/**
 * Mark a job failed with the error's message, unless it was cancelled or
 * already completed. The audit line is written in the same state update, so
 * no one sees the job failed without it.
 */
export function failTrackedJob(workspace: string, jobId: string, error: unknown, { log }: JobLog): void {
  const message = messageOf(error);
  updateState(workspace, (state) => {
    if (!stillOpen(state.jobs?.find((job) => job.id === jobId))) return;
    const now = new Date().toISOString();
    upsertJobIn(state, { id: jobId, status: "failed", phase: "failed", completedAt: now, errorMessage: message }, now);
    auditJobIn(workspace, state, jobId);
  });
  if (findJob(workspace, jobId)?.status !== "completed") log(`[failed] Job ${jobId} failed: ${message}`);
}

export interface OutcomeRequest {
  readonly model?: string | null | undefined;
  readonly agentName?: string | null | undefined;
}

export interface RunOutcome {
  readonly client: CompanionClient;
  readonly sessionId: string;
  /** The final message; absent for a failed, cancelled or healed run. */
  readonly response?: SessionMessage | null | undefined;
  readonly before: string | null | undefined;
  readonly request: OutcomeRequest;
  readonly directory?: string | undefined;
  readonly sinceMs?: number | undefined;
}

/** When a stored job's usage starts: a resumed session counts only from the job (epoch ms), else 0. */
export function jobUsageSince(job: Pick<StoredJob, "resumeSessionId" | "createdAt">): number {
  return job.resumeSessionId ? Date.parse(job.createdAt ?? "") || 0 : 0;
}
