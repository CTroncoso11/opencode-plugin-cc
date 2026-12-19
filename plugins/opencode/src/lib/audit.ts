// Append-only audit log: one JSON line per finished job, one file per
// workspace. The lines form a hash chain (audit-log-chain.ts).

import fs from "node:fs";
import path from "node:path";
import type { AuditEntry, AuditFilter } from "../core/domain/audit.ts";
import type { TokenTotals } from "../core/domain/usage.ts";
import { appendChained, checkLog, type LogReport } from "./audit-log-chain.ts";
import { withFileLock } from "./file-lock.ts";
import { ensureDir } from "./fs.ts";
import { isRecord, isStringArray, numberOrNull, stringOrNull, type JsonRecord } from "./json.ts";
import { startOfDay } from "./local-day.ts";
import { stateBase, stateRoot, updateState, type StateData } from "./state.ts";

export { startOfDay };
export type { AuditEntry, AuditFilter };

const AUDIT_FILE = "audit.jsonl";

/** A parsed audit line with a timestamp; other fields are as written. */
export interface AuditRecord extends JsonRecord {
  readonly ts: string;
}

export function auditLogPath(workspace: string): string {
  return path.join(stateRoot(workspace), AUDIT_FILE);
}


const TOKEN_KEYS = ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const;
const isTokenTotals = (value: unknown): value is TokenTotals =>
  isRecord(value) && TOKEN_KEYS.every((key) => typeof value[key] === "number");

/** The audit line of a finished job (a stored job record, or a job-shaped record). */
export function auditEntry(job: Readonly<JsonRecord>): AuditEntry {
  const createdAt = stringOrNull(job["createdAt"]);
  const completedAt = stringOrNull(job["completedAt"]);
  const started = Date.parse(createdAt ?? "");
  const ended = Date.parse(completedAt ?? "");
  const usage = isRecord(job["usage"]) ? job["usage"] : {};
  const changed = isRecord(job["filesChanged"]) ? job["filesChanged"]["files"] : undefined;
  return {
    ts: completedAt ?? new Date().toISOString(),
    jobId: stringOrNull(job["id"]),
    type: stringOrNull(job["type"]),
    title: stringOrNull(job["title"]),
    workspace: stringOrNull(job["workspace"]),
    model: stringOrNull(job["model"]),
    agent: stringOrNull(job["agent"]),
    outcome: stringOrNull(job["status"]),
    stopReason: stringOrNull(job["stopReason"]),
    costUSD: numberOrNull(usage["costUSD"]) ?? 0,
    tokens: isTokenTotals(usage["tokens"]) ? usage["tokens"] : null,
    steps: numberOrNull(usage["steps"]),
    files: isStringArray(changed) ? changed : [],
    durationMs: Number.isFinite(started) && Number.isFinite(ended) ? ended - started : null,
    parentJobId: stringOrNull(job["parentJobId"]),
    opencodeSessionId: stringOrNull(job["opencodeSessionId"]),
  };
}

/**
 * Append one line to a workspace's audit log, for spend that has no job
 * record (the stop review gate). Never throws; whether a line was written.
 */
export function appendAudit(workspace: string, record: Readonly<JsonRecord>): boolean {
  try {
    const file = auditLogPath(workspace);
    const entry = auditEntry({ id: null, workspace, ...record });
    ensureDir(path.dirname(file));
    withFileLock(`${file}.lock`, () => appendChained(file, { ...entry }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Audit a finished job inside a state update: the job gets `auditedAt` and its
 * line is appended, once per job, before the update is written. A job whose
 * final status and audit line are written together is never seen finished
 * without its line. The audit lock is taken inside the state lock, never the
 * other way round. Never throws: the audit log must not fail a job. Whether a
 * line was written.
 */
export function auditJobIn(workspace: string, state: StateData, jobId: string): boolean {
  try {
    const found = state.jobs?.find((j) => j.id === jobId);
    if (!found || found["auditedAt"]) return false;
    found["auditedAt"] = new Date().toISOString();
    return appendAudit(workspace, { ...found });
  } catch {
    return false;
  }
}

/**
 * Append a finished job to its workspace's audit log, once per job. Never
 * throws: the audit log must not fail a job. Whether a line was written.
 */
export function recordAudit(workspace: string, jobId: string): boolean {
  try {
    let written = false;
    updateState(workspace, (state) => {
      written = auditJobIn(workspace, state, jobId);
    });
    return written;
  } catch {
    return false;
  }
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** One audit log; lines that cannot be parsed or have no timestamp are skipped. */
function readAuditFile(file: string): AuditRecord[] {
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return content.split(/\r?\n/).flatMap((line) => {
    if (!line.trim()) return [];
    const entry = parseLine(line);
    return isRecord(entry) && typeof entry["ts"] === "string" ? [{ ...entry, ts: entry["ts"] }] : [];
  });
}

function auditFiles(workspace: string | undefined): string[] {
  if (workspace) return [auditLogPath(workspace)];
  try {
    return fs.readdirSync(stateBase(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(stateBase(), entry.name, AUDIT_FILE));
  } catch {
    return [];
  }
}

/** Check the hash chain of one workspace's audit log or, without a workspace, of every log. */
export const checkAuditLogs = (workspace?: string): LogReport[] =>
  auditFiles(workspace).filter((file) => fs.existsSync(path.dirname(file))).map((file) => withFileLock(`${file}.lock`, () => checkLog(file)));

/** Audit entries finished in [sinceMs, untilMs), from one workspace or, without a workspace, from every workspace. */
export function readAudit({ workspace, sinceMs = 0, untilMs = Infinity }: AuditFilter = {}): AuditRecord[] {
  return auditFiles(workspace).flatMap(readAuditFile).filter((entry) => {
    const ts = Date.parse(entry.ts);
    return ts >= sinceMs && ts < untilMs;
  });
}

/** The fields of an audit line that its cost reads. */
export interface CostLine {
  readonly ts: string;
  readonly costUSD?: unknown;
}

/** The cost of one audit line in USD; a cost that is not a number counts as 0. */
export const costOf = (entry: CostLine): number => Number(entry.costUSD) || 0;

/** The cost of audit lines in USD. */
export const totalCostUSD = (entries: ReadonlyArray<CostLine>): number =>
  entries.reduce((sum, entry) => sum + costOf(entry), 0);

/** What the plugin's finished jobs cost since `sinceMs`, in every workspace, in USD. */
export function spentSince(sinceMs: number): number {
  return totalCostUSD(readAudit({ sinceMs }));
}
