// Job lifecycle tracking and progress reporting for the OpenCode companion.

import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ensureDir, appendLine, writeJson } from "./fs.mjs";
import { generateJobId, upsertJob, loadState, updateState, jobLogPath, jobDataPath, JOB_FIELD_DEFAULTS } from "./state.mjs";
import { jobChanges } from "./session-diff.mjs";
import { sessionMessages } from "./usage.mjs";
import { formatModel } from "./opencode-server.mjs";
import { sessionUsage } from "./cost.mjs";
import { recordAudit } from "./audit.mjs";

const SESSION_ID_ENV = "OPENCODE_COMPANION_SESSION_ID";
const settleTimeout = () => Number(process.env.OPENCODE_SETTLE_TIMEOUT_MS ?? 5_000);

/**
 * Get the current Claude session ID from environment.
 * @returns {string|undefined}
 */
export function getClaudeSessionId() {
  return process.env[SESSION_ID_ENV] || process.env.CLAUDE_SESSION_ID;
}

function storedJob(workspacePath, jobId) {
  return loadState(workspacePath).jobs?.find((j) => j.id === jobId);
}

function currentStatus(workspacePath, jobId) {
  return storedJob(workspacePath, jobId)?.status;
}

const finishListeners = new Set();

/**
 * Call `listener(job, workspace)` with the stored record each time a tracked
 * job (task or review) ends: completed, failed at any step, or cancelled.
 * Listener errors are ignored.
 * @param {(job: object, workspace: string) => unknown} listener
 * @returns {() => boolean} removes the listener
 */
export function onJobFinished(listener) {
  finishListeners.add(listener);
  return () => finishListeners.delete(listener);
}

async function announceFinished(workspacePath, jobId) {
  const job = storedJob(workspacePath, jobId);
  if (!job) return;
  for (const listener of finishListeners) {
    try {
      await listener(job, workspacePath);
    } catch {
      // A listener never changes the job's outcome.
    }
  }
}

/**
 * Create a new job record.
 * @param {string} workspacePath
 * @param {string} type - "review" | "task"
 * @param {object} [meta] - additional metadata
 * @returns {object} the created job
 */
export function createJobRecord(workspacePath, type, meta = {}) {
  const job = {
    id: generateJobId(type),
    type,
    status: "pending",
    sessionId: getClaudeSessionId(),
    workspace: workspacePath,
    ...structuredClone(JOB_FIELD_DEFAULTS),
    ...meta,
  };
  upsertJob(workspacePath, job);
  return job;
}

/**
 * Mark a job completed under the state lock, unless it was cancelled
 * meanwhile: a cancel wins over a run that ends while it stops the worker.
 * @param {string} workspacePath
 * @param {string} jobId
 * @param {string|null} summary
 * @returns {boolean} whether the job was marked completed
 */
function markCompleted(workspacePath, jobId, summary) {
  let completed = false;
  updateState(workspacePath, (state) => {
    const record = state.jobs?.find((j) => j.id === jobId);
    if (record?.status === "cancelled") return;
    completed = true;
    if (!record) return;
    const now = new Date().toISOString();
    Object.assign(record, { status: "completed", phase: "completed", completedAt: now, result: summary, updatedAt: now });
  });
  return completed;
}

/**
 * Run a tracked job with full lifecycle management. Progress goes to the
 * job log only; stdout and stderr stay free for the caller.
 * @param {string} workspacePath
 * @param {{ id: string }} job
 * @param {(ctx: { report: Function, log: Function }) => Promise<object>} runner
 * @returns {Promise<object>} the job result
 */
export async function runTrackedJob(workspacePath, job, runner) {
  if (currentStatus(workspacePath, job.id) === "cancelled") {
    throw new Error(`Job ${job.id} was cancelled before it started.`);
  }
  upsertJob(workspacePath, { id: job.id, status: "running", pid: process.pid });

  const logFile = jobLogPath(workspacePath, job.id);
  ensureDir(path.dirname(logFile));

  const log = (message) => {
    appendLine(logFile, `[${new Date().toISOString()}] ${message}`);
  };
  const report = (phase, message) => {
    log(`[${phase}] ${message}`);
    upsertJob(workspacePath, { id: job.id, phase });
  };

  try {
    report("starting", `Job ${job.id} started`);
    const result = await runner({ report, log });

    writeJson(jobDataPath(workspacePath, job.id), result);

    if (!markCompleted(workspacePath, job.id, result?.summary ?? null)) {
      throw new Error(`Job ${job.id} was cancelled before it finished.`);
    }
    log(`[completed] Job ${job.id} completed`);
    await announceFinished(workspacePath, job.id);
    return result;
  } catch (err) {
    if (currentStatus(workspacePath, job.id) !== "cancelled") {
      upsertJob(workspacePath, {
        id: job.id,
        status: "failed",
        phase: "failed",
        completedAt: new Date().toISOString(),
        errorMessage: err.message,
      });
    }
    log(`[failed] Job ${job.id} failed: ${err.message}`);
    await announceFinished(workspacePath, job.id);
    throw err;
  } finally {
    recordAudit(workspacePath, job.id);
  }
}

/**
 * The model of the session's newest assistant message, for a run that ended
 * before OpenCode answered.
 * @param {object} client
 * @param {string} sessionId
 * @returns {Promise<string|null>}
 */
async function lastModel(client, sessionId) {
  try {
    const { data = [] } = await client.getMessagePage(sessionId, { limit: 10 });
    return formatModel(data.find((message) => message.type === "assistant")?.model);
  } catch {
    return null;
  }
}

/**
 * Wait a short time for an interrupted session to go idle: OpenCode stores the
 * cost of the step that was running only when that step ends.
 * @param {object} client
 * @param {string} sessionId
 */
async function settleSession(client, sessionId) {
  const deadline = Date.now() + settleTimeout();
  while (Date.now() < deadline) {
    const result = await client.readSessionResult(sessionId, 0, AbortSignal.timeout(Math.max(1, deadline - Date.now()))).catch(() => null);
    if (!result || result.terminal) return;
    await delay(250);
  }
}

/**
 * Store what the job really used and changed: the model, its usage and the
 * files it changed. Without `response` (a failed, cancelled or healed run) the
 * session is first given a moment to settle, and the model comes from the
 * request or the session.
 * @param {string} workspace
 * @param {string} jobId
 * @param {{ client: object, sessionId: string, response?: object|null, before: string|null|undefined, request: { model?: string|null, agentName?: string|null }, directory?: string, sinceMs?: number }} outcome
 */
export async function recordOutcome(workspace, jobId, { client, sessionId, response = null, before, request, directory = workspace, sinceMs = 0 }) {
  if (!response) await settleSession(client, sessionId);
  const model = formatModel(response?.model) ?? request.model ?? await lastModel(client, sessionId);
  const messages = await sessionMessages(client, sessionId, sinceMs).catch(() => null);
  const filesChanged = await jobChanges({ directory, before, client, sessionId, sinceMs, ...(messages ? { messages } : {}) }).catch(() => null);
  upsertJob(workspace, {
    id: jobId,
    model,
    agent: response?.agent ?? request.agentName ?? null,
    filesChanged,
    usage: await sessionUsage(client, sessionId, sinceMs, model, messages),
  });
}

/**
 * When a stored job's usage starts: a resumed session counts only from the job.
 * @param {object} job
 * @returns {number} epoch ms, or 0 for the whole session
 */
export function jobUsageSince(job) {
  return job.resumeSessionId ? Date.parse(job.createdAt) || 0 : 0;
}

/**
 * recordOutcome for a stored job whose runner did not finish it (cancel,
 * auto-heal). Never throws.
 * @param {string} workspace
 * @param {object} job
 * @param {object} client
 * @param {object|null} [response]
 */
export async function recordJobOutcome(workspace, job, client, response = null) {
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
