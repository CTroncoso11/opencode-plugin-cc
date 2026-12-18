// File-system-based persistent state for the OpenCode companion: a JSON
// state file per workspace (named by a SHA-256 hash of its path), per-job
// files and logs, and the plugin-wide settings file.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withFileLock } from "./file-lock.ts";
import { readJson, readJsonDetailed, realPathOrResolved, writeJson } from "./fs.ts";
import { ACTIVE_STATUSES } from "./jobs.ts";
import { isRecord, type JsonRecord } from "./json.ts";

export { ACTIVE_STATUSES };

const MAX_JOBS = 50;

/** A job record as JSON. The typed view is JobRecord in src/core/domain/job.ts. */
export interface JobData extends JsonRecord {
  id: string;
}

/** A workspace's state.json. */
export interface StateData extends JsonRecord {
  config?: JsonRecord;
  jobs?: JobData[];
  settings?: JsonRecord;
  workspace?: string;
}

/** The plugin-wide settings file, config.json. */
export type PluginConfigData = JsonRecord;

export interface WorkspaceStateEntry {
  readonly workspace: string;
  readonly jobs: JobData[];
}

/**
 * Fields every new job record starts with, besides id, type, status,
 * sessionId and workspace. Packs fill them in; readers must accept null.
 */
export const JOB_FIELD_DEFAULTS = Object.freeze({
  title: null,
  usage: null,
  limits: null,
  stopReason: null,
  worktree: null,
  verify: null,
  inbox: Object.freeze([]),
  parentJobId: null,
  recipe: null,
  files: Object.freeze([]),
});

/**
 * Derive the opencode-companion's own plugin data directory from the script's
 * install path. Claude Code installs plugins at
 *   <root>/plugins/cache/<owner>-<repo>/<plugin>/<version>/...
 * and assigns per-plugin data at
 *   <root>/plugins/data/<plugin>-<owner>-<repo>/
 * If CLAUDE_PLUGIN_DATA is exported by an UNRELATED plugin (e.g. codex
 * companion), env-based lookup would leak opencode state into that plugin's
 * data dir. Deriving our own path avoids that cross-contamination.
 *
 * Returns null if the path layout doesn't match (e.g. running from repo source).
 */
function deriveOwnDataDir(): string | null {
  try {
    const parts = fileURLToPath(import.meta.url).split(path.sep);
    const cacheIdx = parts.lastIndexOf("cache");
    if (cacheIdx < 1 || cacheIdx + 4 >= parts.length) return null;
    const ownerRepo = parts[cacheIdx + 1] ?? "";
    const pluginName = parts[cacheIdx + 2] ?? "";
    const rootBase = parts.slice(0, cacheIdx).join(path.sep);
    return path.join(rootBase, "data", `${pluginName}-${ownerRepo}`);
  } catch {
    return null;
  }
}

/**
 * The companion's data directory.
 *
 * Priority:
 *   1. Explicit opt-in via OPENCODE_COMPANION_DATA (per-plugin override)
 *   2. Self-derived path from script location (correct under normal install)
 *   3. Only trust CLAUDE_PLUGIN_DATA when it already names our own plugin —
 *      otherwise ignore it (another plugin may have exported it into our env)
 *   4. Fallback: <os tmpdir>/opencode-companion
 */
export function dataRoot(): string {
  if (process.env["OPENCODE_COMPANION_DATA"]) return process.env["OPENCODE_COMPANION_DATA"];
  const own = deriveOwnDataDir();
  if (own) return own;
  const envData = process.env["CLAUDE_PLUGIN_DATA"];
  if (envData && /opencode/i.test(path.basename(envData))) return envData;
  return path.join(os.tmpdir(), "opencode-companion");
}

/** The directory that holds one state folder per workspace. */
export function stateBase(): string {
  return path.join(dataRoot(), "state");
}

/** The state directory of a workspace, keyed by its real path so a short (8.3) or linked path finds the same state. */
export function stateRoot(workspacePath: string): string {
  const hash = crypto.createHash("sha256").update(realPathOrResolved(workspacePath)).digest("hex").slice(0, 16);
  return path.join(stateBase(), hash);
}

const stateFile = (root: string): string => path.join(root, "state.json");

/** The state.json of a workspace. */
export const stateFilePath = (workspacePath: string): string => stateFile(stateRoot(workspacePath));

const emptyState = (): StateData => ({ config: {}, jobs: [] });

const asState = (data: unknown): StateData | null => (isRecord(data) ? data : null);

/**
 * Load the state for a workspace. A reader never blocks on writers: every
 * write replaces the file atomically, so a read sees a whole file.
 */
export function loadState(workspacePath: string): StateData {
  return asState(readJson(stateFile(stateRoot(workspacePath)))) ?? emptyState();
}

/** The state as saveState writes it: it records its workspace. */
export const withWorkspace = (state: StateData, workspacePath: string): StateData => ({ ...state, workspace: workspacePath });

/** Save the state for a workspace. Use updateState for read-modify-write. */
export function saveState(workspacePath: string, state: StateData): void {
  writeJson(stateFilePath(workspacePath), withWorkspace(state, workspacePath));
}

/**
 * Read a JSON file for an update made under its lock. A file that cannot be
 * parsed is moved aside (kept for inspection) instead of being overwritten
 * as if it were empty; a lasting read error throws.
 */
function readForUpdate<T extends JsonRecord>(filePath: string, empty: () => T): T | JsonRecord {
  const read = readJsonDetailed(filePath);
  if (!read.exists) return empty();
  if ("data" in read && isRecord(read.data)) return read.data;
  fs.renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
  return empty();
}

/** Read a workspace's state for an update made under its lock (see readForUpdate). */
export const readStateForUpdate = (workspacePath: string): StateData => readForUpdate(stateFilePath(workspacePath), emptyState);

const jobsOf = (state: StateData | null): JobData[] => state?.jobs ?? [];

/**
 * Read every workspace state under the state base. States written before the
 * workspace path was recorded are skipped: their workspace cannot be known.
 */
export function listWorkspaceStates(): WorkspaceStateEntry[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(stateBase(), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => asState(readJson(stateFile(path.join(stateBase(), entry.name)))))
    .flatMap((state) => (typeof state?.workspace === "string" ? [{ workspace: state.workspace, jobs: jobsOf(state) }] : []));
}

/** Every workspace state, `current` first even when it has no state yet. */
export function workspaceStatesWith(current: string): WorkspaceStateEntry[] {
  const states = listWorkspaceStates();
  const own = states.find((entry) => entry.workspace === current) ?? { workspace: current, jobs: jobsOf(loadState(current)) };
  return [own, ...states.filter((entry) => entry !== own)];
}

/** Path to the plugin-wide settings file (not tied to a workspace). */
function pluginConfigFile(): string {
  return path.join(dataRoot(), "config.json");
}

export function loadPluginConfig(): PluginConfigData {
  const config = readJson(pluginConfigFile());
  return isRecord(config) ? config : {};
}

export function updatePluginConfig(mutator: (config: PluginConfigData) => void): PluginConfigData {
  const file = pluginConfigFile();
  return withFileLock(`${file}.lock`, () => {
    const config = readForUpdate(file, () => ({}));
    mutator(config);
    writeJson(file, config);
    return config;
  });
}

/**
 * Update the state with a mutator. The read, the mutation and the write run
 * under a lock, so concurrent companions (parallel workers, status calls,
 * hooks) never lose each other's updates.
 */
export function updateState(workspacePath: string, mutator: (state: StateData) => void): StateData {
  const file = stateFilePath(workspacePath);
  return withFileLock(`${file}.lock`, () => {
    const state = readStateForUpdate(workspacePath);
    mutator(state);
    saveState(workspacePath, state);
    return state;
  });
}

/** A unique job ID such as "task-mxsal152-d5001105". */
export function generateJobId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
}

/** Insert or update a job in a state read for an update; changes `state` in place. */
export function upsertJobIn(state: StateData, job: JobData, now: string): void {
  const jobs = state.jobs ?? [];
  const idx = jobs.findIndex((j) => j.id === job.id);
  const existing = jobs[idx];
  if (existing) {
    jobs[idx] = { ...existing, ...job, updatedAt: now };
  } else {
    jobs.push({ ...job, createdAt: now, updatedAt: now });
  }
  state.jobs = pruneJobs(jobs, jobLimit(state));
}

/** Insert or update a job in the state. */
export function upsertJob(workspacePath: string, job: JobData): void {
  updateState(workspacePath, (state) => upsertJobIn(state, job, new Date().toISOString()));
}

/**
 * Insert or update a job only when `when` holds for its current record
 * (undefined when there is none), checked under the same lock as the write.
 * Whether the job was written.
 */
export function upsertJobWhen(workspacePath: string, job: JobData, when: (current: JobData | undefined) => boolean): boolean {
  let written = false;
  updateState(workspacePath, (state) => {
    if (!when(state.jobs?.find((j) => j.id === job.id))) return;
    upsertJobIn(state, job, new Date().toISOString());
    written = true;
  });
  return written;
}

const retainers: Array<(job: JobData) => boolean> = [];

/**
 * Never prune a finished job the predicate holds for, for example one whose
 * isolated worktree still waits for apply or discard.
 */
export function retainJobsWhen(predicate: (job: JobData) => boolean): void {
  if (!retainers.includes(predicate)) retainers.push(predicate);
}

const maxJobsOf = (settings: unknown): unknown => {
  const retention = isRecord(settings) ? settings["retention"] : undefined;
  return isRecord(retention) ? retention["maxJobs"] : undefined;
};

/**
 * How many jobs a workspace keeps: `retention.maxJobs` from the workspace
 * overrides, then the global settings, else MAX_JOBS. 0 means no limit.
 */
export function jobLimit(state: StateData): number {
  const limit = maxJobsOf(state.settings) ?? maxJobsOf(loadPluginConfig()) ?? MAX_JOBS;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) return MAX_JOBS;
  return limit === 0 ? Infinity : limit;
}

/**
 * Jobs that are never pruned: active ones, ones whose isolated worktree
 * still exists (its changes may not be applied yet), and ones a
 * retainJobsWhen predicate holds for.
 */
export function isPinnedJob(job: JobData): boolean {
  const status = job["status"];
  const worktree = job["worktree"];
  const worktreePath = isRecord(worktree) ? worktree["path"] : undefined;
  return (typeof status === "string" && ACTIVE_STATUSES.has(status))
    || (typeof worktreePath === "string" && worktreePath !== "" && fs.existsSync(worktreePath))
    || retainers.some((retain) => retain(job));
}

/**
 * The ids of the pinned jobs and of every job they descend from: a fanout or
 * best-of parent stays while a child's worktree waits, so `fanout apply` and
 * `discard` still find it.
 */
export function pinnedJobIds(jobs: ReadonlyArray<JobData>, pinned: (job: JobData) => boolean = isPinnedJob): Set<string> {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const ids = new Set<string>();
  for (const job of jobs.filter(pinned)) {
    for (let current: JobData | undefined = job; current && !ids.has(current.id);) {
      ids.add(current.id);
      const parent: unknown = current["parentJobId"];
      current = typeof parent === "string" ? byId.get(parent) : undefined;
    }
  }
  return ids;
}

const updatedTime = (job: JobData): number => {
  const updated = job["updatedAt"];
  return (typeof updated === "string" || typeof updated === "number" ? new Date(updated).getTime() : Number.NaN) || 0;
};

/**
 * Keep at most `limit` jobs, dropping the oldest unpinned ones first. Pinned
 * jobs and the jobs they descend from are always kept, however many there are.
 */
export function pruneJobs<J extends JobData>(jobs: J[], limit = MAX_JOBS, pinned: (job: JobData) => boolean = isPinnedJob): J[] {
  if (jobs.length <= limit) return jobs;
  const ids = pinnedJobIds(jobs, pinned);
  const removable = jobs.filter((job) => !ids.has(job.id)).sort((a, b) => updatedTime(b) - updatedTime(a));
  const keep = new Set(removable.slice(0, Math.max(0, limit - (jobs.length - removable.length))));
  return jobs.filter((job) => ids.has(job.id) || keep.has(job));
}

const jobFile = (workspacePath: string, name: string): string => path.join(stateRoot(workspacePath), "jobs", name);

export function jobLogPath(workspacePath: string, jobId: string): string {
  return jobFile(workspacePath, `${jobId}.log`);
}

export function jobDataPath(workspacePath: string, jobId: string): string {
  return jobFile(workspacePath, `${jobId}.json`);
}

/** The full report file, written by summary reports. */
export function jobReportPath(workspacePath: string, jobId: string): string {
  return jobFile(workspacePath, `${jobId}.report.md`);
}
