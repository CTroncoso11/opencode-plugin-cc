// Job lifecycle tracking and progress reporting for the OpenCode companion.

import path from "node:path";
import { ensureDir, appendLine, writeJson } from "./fs.mjs";
import { generateJobId, upsertJob, loadState, jobLogPath, jobDataPath, JOB_FIELD_DEFAULTS } from "./state.mjs";
import { worktreeChanges } from "./git.mjs";
import { formatModel } from "./opencode-server.mjs";
import { sessionUsage } from "./cost.mjs";
import { recordAudit } from "./audit.mjs";

const SESSION_ID_ENV = "OPENCODE_COMPANION_SESSION_ID";

/**
 * Get the current Claude session ID from environment.
 * @returns {string|undefined}
 */
export function getClaudeSessionId() {
  return process.env[SESSION_ID_ENV] || process.env.CLAUDE_SESSION_ID;
}

function currentStatus(workspacePath, jobId) {
  return loadState(workspacePath).jobs?.find((j) => j.id === jobId)?.status;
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

    upsertJob(workspacePath, {
      id: job.id,
      status: "completed",
      phase: "completed",
      completedAt: new Date().toISOString(),
      result: result?.summary ?? null,
    });
    log(`[completed] Job ${job.id} completed`);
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
    throw err;
  } finally {
    recordAudit(workspacePath, job.id);
  }
}

/**
 * Store what the job really used and changed, once OpenCode has answered.
 * Outside git, OpenCode's own session diff gives the changed file names.
 * @param {string} workspace
 * @param {string} jobId
 * @param {{ client: object, sessionId: string, response: object, before: string|null, request: { model?: string|null, agentName?: string }, directory?: string, sinceMs?: number }} outcome
 */
export async function recordOutcome(workspace, jobId, { client, sessionId, response, before, request, directory = workspace, sinceMs = 0 }) {
  let filesChanged = await worktreeChanges(directory, before);
  if (!filesChanged && !before) {
    try {
      const diff = await client.getSessionDiff(sessionId);
      filesChanged = { files: (diff ?? []).map((f) => f.file).filter(Boolean), stat: null };
    } catch {
      filesChanged = null;
    }
  }
  upsertJob(workspace, {
    id: jobId,
    model: formatModel(response?.model) ?? request.model ?? null,
    agent: response?.agent ?? request.agentName,
    filesChanged,
    usage: await sessionUsage(client, sessionId, sinceMs, response?.model ?? request.model),
  });
}
