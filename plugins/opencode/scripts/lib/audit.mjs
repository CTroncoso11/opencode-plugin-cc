// Append-only audit log: one JSON line per finished job, one file per workspace.

import fs from "node:fs";
import path from "node:path";
import { appendLine } from "./fs.mjs";
import { stateBase, stateRoot, updateState } from "./state.mjs";

const AUDIT_FILE = "audit.jsonl";

/**
 * @param {string} workspace
 * @returns {string}
 */
export function auditLogPath(workspace) {
  return path.join(stateRoot(workspace), AUDIT_FILE);
}

/**
 * The audit line of a finished job.
 * @param {object} job - a stored job record
 * @returns {object}
 */
export function auditEntry(job) {
  const started = Date.parse(job.createdAt);
  const ended = Date.parse(job.completedAt);
  return {
    ts: job.completedAt ?? new Date().toISOString(),
    jobId: job.id,
    type: job.type ?? null,
    title: job.title ?? null,
    workspace: job.workspace ?? null,
    model: job.model ?? null,
    agent: job.agent ?? null,
    outcome: job.status ?? null,
    stopReason: job.stopReason ?? null,
    costUSD: job.usage?.costUSD ?? 0,
    tokens: job.usage?.tokens ?? null,
    steps: job.usage?.steps ?? null,
    files: job.filesChanged?.files ?? [],
    durationMs: Number.isFinite(started) && Number.isFinite(ended) ? ended - started : null,
    parentJobId: job.parentJobId ?? null,
    opencodeSessionId: job.opencodeSessionId ?? null,
  };
}

/**
 * Append one line to a workspace's audit log, for spend that has no job
 * record (the stop review gate). Never throws.
 * @param {string} workspace
 * @param {object} record - job-shaped: type, model, agent, status, usage, createdAt, completedAt, opencodeSessionId
 * @returns {boolean} whether a line was written
 */
export function appendAudit(workspace, record) {
  try {
    appendLine(auditLogPath(workspace), JSON.stringify(auditEntry({ id: null, workspace, ...record })));
    return true;
  } catch {
    return false;
  }
}

/**
 * Append a finished job to its workspace's audit log, once per job. Never
 * throws: the audit log must not fail a job.
 * @param {string} workspace
 * @param {string} jobId
 * @returns {boolean} whether a line was written
 */
export function recordAudit(workspace, jobId) {
  try {
    let job = null;
    updateState(workspace, (state) => {
      const found = state.jobs?.find((j) => j.id === jobId);
      if (!found || found.auditedAt) return;
      found.auditedAt = new Date().toISOString();
      job = { ...found };
    });
    if (!job) return false;
    return appendAudit(workspace, job);
  } catch {
    return false;
  }
}

/**
 * Read one audit log; lines that cannot be parsed are skipped.
 * @param {string} file
 * @returns {object[]}
 */
function readAuditFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text.split(/\r?\n/).flatMap((line) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

/**
 * Audit entries finished at or after `sinceMs`, from one workspace or, without
 * a workspace, from every workspace.
 * @param {{ workspace?: string, sinceMs?: number, untilMs?: number }} [filter]
 * @returns {object[]}
 */
export function readAudit({ workspace, sinceMs = 0, untilMs = Infinity } = {}) {
  let files;
  if (workspace) {
    files = [auditLogPath(workspace)];
  } else {
    try {
      files = fs.readdirSync(stateBase(), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(stateBase(), entry.name, AUDIT_FILE));
    } catch {
      files = [];
    }
  }
  return files.flatMap(readAuditFile).filter((entry) => {
    const ts = Date.parse(entry.ts);
    return ts >= sinceMs && ts < untilMs;
  });
}

/**
 * Midnight today, local time.
 * @param {number} [now]
 * @returns {number} epoch ms
 */
export function startOfDay(now = Date.now()) {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * What the plugin's finished jobs cost since `sinceMs`, in every workspace.
 * @param {number} sinceMs
 * @returns {number} USD
 */
export function spentSince(sinceMs) {
  return readAudit({ sinceMs }).reduce((sum, entry) => sum + (Number(entry.costUSD) || 0), 0);
}
