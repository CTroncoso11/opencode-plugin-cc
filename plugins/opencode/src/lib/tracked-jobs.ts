// Job lifecycle tracking and progress reporting for the OpenCode companion.
// runTrackedJob runs a promise-based runner; the Effect task runner
// (src/core/task-runner.ts) goes through the same steps.

import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { recordAudit } from "./audit.ts";
import { sessionUsage } from "./cost.ts";
import { jobChanges } from "./session-diff.ts";
import { sessionMessages } from "./usage.ts";
import type { JobFinishedListener } from "../core/domain/hooks.ts";
import { getClaudeSessionId } from "./claude-session.ts";
import { messageOf } from "./errors.ts";
import { ensureDir, writeJson } from "./fs.ts";
import { findJob, type StoredJob } from "./job-control.ts";
import { jobLabels } from "./job-labels.ts";
import { appendLogLine } from "./log-rotation.ts";
import { isRecord, type JsonRecord } from "./json.ts";
import { formatModel, type CompanionClient, type SessionMessage } from "./opencode-server.ts";
import {
  generateJobId, jobDataPath, jobLogPath, JOB_FIELD_DEFAULTS, updateState, upsertJob, upsertJobWhen, type JobData, type StateData,
} from "./state.ts";

export { getClaudeSessionId };

/** How long an interrupted session may take to go idle (ms). */
export const settleTimeout = (): number => Number(process.env["OPENCODE_SETTLE_TIMEOUT_MS"] ?? 5_000);


const finishListeners = new Set<JobFinishedListener>();
const waitingListeners = new Set<JobFinishedListener>();

/**
 * Call `listener(job, workspace)` with the stored record each time a tracked
 * job (task or review) ends: completed, failed at any step, or cancelled.
 * Listener errors are ignored. Returns a function that removes the listener.
 */
export function onJobFinished(listener: JobFinishedListener): () => boolean {
  finishListeners.add(listener);
  return () => finishListeners.delete(listener);
}

/** Like `onJobFinished`, for the moment a job starts to wait for an answer or a checkpoint. */
export function onJobWaiting(listener: JobFinishedListener): () => boolean {
  waitingListeners.add(listener);
  return () => waitingListeners.delete(listener);
}

async function announce(listeners: ReadonlySet<JobFinishedListener>, workspace: string, jobId: string): Promise<void> {
  const job = findJob(workspace, jobId);
  if (!job) return;
  for (const listener of listeners) {
    try {
      await listener(job, workspace);
    } catch {
      // A listener never changes the job's outcome.
    }
  }
}

export const announceFinished = (workspace: string, jobId: string): Promise<void> => announce(finishListeners, workspace, jobId);

export const announceWaiting = (workspace: string, jobId: string): Promise<void> => announce(waitingListeners, workspace, jobId);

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

/** Save the result and mark the job completed; throws when it was cancelled meanwhile. */
function completeTrackedJob(workspace: string, jobId: string, result: TrackedResult, { log }: JobLog): void {
  writeJson(jobDataPath(workspace, jobId), result);
  let completed = false;
  updateState(workspace, (state) => {
    completed = completeJobIn(state, jobId, summaryOf(result), new Date().toISOString());
  });
  if (!completed) throw cancelledBeforeFinish(jobId);
  log(`[completed] Job ${jobId} completed`);
}

/** Mark a job failed with the error's message, unless it was cancelled. */
export function failTrackedJob(workspace: string, jobId: string, error: unknown, { log }: JobLog): void {
  const message = messageOf(error);
  upsertJobWhen(workspace, { id: jobId, status: "failed", phase: "failed", completedAt: new Date().toISOString(), errorMessage: message }, notCancelled);
  log(`[failed] Job ${jobId} failed: ${message}`);
}

/**
 * Run a tracked job with full lifecycle management. Progress goes to the
 * job log only; stdout and stderr stay free for the caller.
 */
export async function runTrackedJob<R extends TrackedResult>(workspace: string, job: { readonly id: string }, runner: (log: JobLog) => Promise<R>): Promise<R> {
  const log = startTrackedJob(workspace, job.id);
  try {
    log.report("starting", `Job ${job.id} started`);
    const result = await runner(log);
    completeTrackedJob(workspace, job.id, result, log);
    await announceFinished(workspace, job.id);
    return result;
  } catch (error) {
    failTrackedJob(workspace, job.id, error, log);
    await announceFinished(workspace, job.id);
    throw error;
  } finally {
    if (!jobCancelled(workspace, job.id)) recordAudit(workspace, job.id);
  }
}

/** The model of the session's newest assistant message, for a run that ended before OpenCode answered. */
async function lastModel(client: CompanionClient, sessionId: string): Promise<string | null> {
  try {
    const { data } = await client.getMessagePage(sessionId, { limit: 10 });
    const last = data.find((message) => message.type === "assistant");
    return formatModel(last && "model" in last ? last.model : null);
  } catch {
    return null;
  }
}

/**
 * Wait a short time for an interrupted session to go idle: OpenCode stores the
 * cost of the step that was running only when that step ends.
 */
async function settleSession(client: CompanionClient, sessionId: string): Promise<void> {
  const deadline = Date.now() + settleTimeout();
  while (Date.now() < deadline) {
    const result = await client.readSessionResult(sessionId, 0, AbortSignal.timeout(Math.max(1, deadline - Date.now()))).catch(() => null);
    if (!result || result.terminal) return;
    await delay(250);
  }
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

const responseField = (response: SessionMessage | null | undefined, key: "model" | "agent"): unknown =>
  response && key in response ? Reflect.get(response, key) : undefined;

/**
 * Store what the job really used and changed: the model, its usage and the
 * files it changed. Without `response` (a failed, cancelled or healed run) the
 * session is first given a moment to settle, and the model comes from the
 * request or the session.
 */
export async function recordOutcome(workspace: string, jobId: string, outcome: RunOutcome): Promise<void> {
  const { client, sessionId, response = null, before, request, directory = workspace, sinceMs = 0 } = outcome;
  if (!response) await settleSession(client, sessionId);
  const answered = responseField(response, "model");
  const model = formatModel(answered && typeof answered === "object" ? answered : null) ?? request.model ?? await lastModel(client, sessionId);
  const messages: unknown = await sessionMessages(client, sessionId, sinceMs).catch(() => null);
  const window = Array.isArray(messages) ? { messages } : {};
  const filesChanged: unknown = await jobChanges({ directory, before: before ?? null, client, sessionId, sinceMs, ...window }).catch(() => null);
  const agent = responseField(response, "agent");
  const usage: unknown = await sessionUsage(client, sessionId, sinceMs, model, Array.isArray(messages) ? messages : null, directory);
  const resolvedAgent = typeof agent === "string" ? agent : request.agentName ?? null;
  const known = (value: unknown): boolean => value !== null && value !== undefined;
  upsertJob(workspace, {
    id: jobId,
    ...(known(model) ? { model } : {}),
    ...(known(resolvedAgent) ? { agent: resolvedAgent } : {}),
    ...(known(filesChanged) ? { filesChanged } : {}),
    ...(known(usage) ? { usage } : {}),
  });
}

/** When a stored job's usage starts: a resumed session counts only from the job (epoch ms), else 0. */
export function jobUsageSince(job: Pick<StoredJob, "resumeSessionId" | "createdAt">): number {
  return job.resumeSessionId ? Date.parse(job.createdAt ?? "") || 0 : 0;
}

/** recordOutcome for a stored job whose runner did not finish it (cancel, auto-heal). Never throws. */
export async function recordJobOutcome(workspace: string, job: StoredJob | null | undefined, client: CompanionClient, response: SessionMessage | null = null): Promise<void> {
  if (!job?.opencodeSessionId) return;
  try {
    await recordOutcome(workspace, job.id, {
      client,
      sessionId: job.opencodeSessionId,
      response,
      before: job.worktreeBefore,
      request: { model: job.model ?? null, agentName: job.agent ?? null },
      directory: job.worktree?.path ?? workspace,
      sinceMs: jobUsageSince(job),
    });
  } catch {
    // The job keeps what it already recorded.
  }
}
