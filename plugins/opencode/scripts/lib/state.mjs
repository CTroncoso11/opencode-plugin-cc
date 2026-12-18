// File-system-based persistent state for the OpenCode companion.
// Mirrors the codex-plugin-cc state.mjs pattern: SHA-256 hash of workspace path,
// JSON state file, per-job files and logs.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, readJsonDetailed, writeJson } from "./fs.mjs";
import { withFileLock } from "./file-lock.mjs";

const MAX_JOBS = 50;
// "starting", "investigating" and "finalizing" are phases that older records
// stored as statuses; they still mean the job has not finished.
export const ACTIVE_STATUSES = new Set(["pending", "queued", "running", "waiting-input", "starting", "investigating", "finalizing"]);

/**
 * Fields every new job record starts with, besides id, type, status,
 * sessionId and workspace. Packs fill them in; readers must accept null.
 * @typedef {object} JobRecordFields
 * @property {string|null} title - short label shown in status and reports
 * @property {import("./usage.mjs").SessionUsage|null} usage - tokens, cost and steps of the run
 * @property {{ maxCostUSD?: number, maxSteps?: number, maxFiles?: number, maxLines?: number, timeoutMs?: number }|null} limits - watchdog limits
 * @property {string|null} stopReason - why a hook stopped the run
 * @property {{ path: string, branch: string, base: string }|null} worktree - the isolated git worktree the job ran in
 * @property {{ cmd: string, passed: boolean|null, attempts: number, output: string }|null} verify - the verify command's last outcome
 * @property {object[]} inbox - questions or messages waiting for an answer
 * @property {string|null} parentJobId - the job this one follows up, fans out from or retries
 * @property {string|null} recipe - the recipe name the job came from
 * @property {string[]} files - files attached to the prompt with --file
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
 *   <root>/plugins/cache/<owner>-<repo>/<plugin>/<version>/scripts/lib/state.mjs
 * and assigns per-plugin data at
 *   <root>/plugins/data/<plugin>-<owner>-<repo>/
 * If CLAUDE_PLUGIN_DATA is exported by an UNRELATED plugin (e.g. codex
 * companion), env-based lookup would leak opencode state into that plugin's
 * data dir. Deriving our own path avoids that cross-contamination.
 *
 * Returns null if the path layout doesn't match (e.g. running from repo source).
 */
function deriveOwnDataDir() {
  try {
    const here = fileURLToPath(import.meta.url);
    const parts = here.split(path.sep);
    const cacheIdx = parts.lastIndexOf("cache");
    if (cacheIdx < 1 || cacheIdx + 4 >= parts.length) return null;
    const ownerRepo = parts[cacheIdx + 1];
    const pluginName = parts[cacheIdx + 2];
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
 *
 * @returns {string}
 */
export function dataRoot() {
  if (process.env.OPENCODE_COMPANION_DATA) return process.env.OPENCODE_COMPANION_DATA;
  const own = deriveOwnDataDir();
  if (own) return own;
  const envData = process.env.CLAUDE_PLUGIN_DATA;
  if (envData && /opencode/i.test(path.basename(envData))) return envData;
  return path.join(os.tmpdir(), "opencode-companion");
}

/**
 * The directory that holds one state folder per workspace.
 * @returns {string}
 */
export function stateBase() {
  return path.join(dataRoot(), "state");
}

/**
 * Compute the state directory root for a workspace.
 * @param {string} workspacePath
 * @returns {string}
 */
export function stateRoot(workspacePath) {
  const hash = crypto.createHash("sha256").update(workspacePath).digest("hex").slice(0, 16);
  return path.join(stateBase(), hash);
}

/**
 * Path to the main state.json file.
 * @param {string} root
 * @returns {string}
 */
function stateFile(root) {
  return path.join(root, "state.json");
}

/**
 * Load the state for a workspace. A reader never blocks on writers: every
 * write replaces the file atomically, so a read sees a whole file.
 * @param {string} workspacePath
 * @returns {{ config: object, jobs: object[] }}
 */
export function loadState(workspacePath) {
  const root = stateRoot(workspacePath);
  const data = readJson(stateFile(root));
  return data ?? { config: {}, jobs: [] };
}

/**
 * Save the state for a workspace. Use updateState for read-modify-write.
 * @param {string} workspacePath
 * @param {object} state
 */
export function saveState(workspacePath, state) {
  const root = stateRoot(workspacePath);
  writeJson(stateFile(root), { ...state, workspace: workspacePath });
}

/**
 * Read a JSON file for an update made under its lock. A file that cannot be
 * parsed is moved aside (kept for inspection) instead of being overwritten
 * as if it were empty; a lasting read error throws.
 * @param {string} filePath
 * @param {() => object} empty
 * @returns {object}
 */
function readForUpdate(filePath, empty) {
  const read = readJsonDetailed(filePath);
  if (!read.exists) return empty();
  if ("data" in read && read.data && typeof read.data === "object") return read.data;
  fs.renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
  return empty();
}

/**
 * Read every workspace state under the state base. States written before the
 * workspace path was recorded are skipped: their workspace cannot be known.
 * @returns {{ workspace: string, jobs: object[] }[]}
 */
export function listWorkspaceStates() {
  let entries;
  try {
    entries = fs.readdirSync(stateBase(), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => readJson(stateFile(path.join(stateBase(), entry.name))))
    .filter((state) => typeof state?.workspace === "string")
    .map((state) => ({ workspace: state.workspace, jobs: state.jobs ?? [] }));
}

/**
 * Every workspace state, `current` first even when it has no state yet.
 * @param {string} current
 * @returns {{ workspace: string, jobs: object[] }[]}
 */
export function workspaceStatesWith(current) {
  const states = listWorkspaceStates();
  const own = states.find((entry) => entry.workspace === current) ?? { workspace: current, jobs: loadState(current).jobs ?? [] };
  return [own, ...states.filter((entry) => entry !== own)];
}

/**
 * Path to the plugin-wide settings file (not tied to a workspace).
 * @returns {string}
 */
function pluginConfigFile() {
  return path.join(dataRoot(), "config.json");
}

/**
 * @returns {{ model?: string }}
 */
export function loadPluginConfig() {
  return readJson(pluginConfigFile()) ?? {};
}

/**
 * @param {(config: { model?: string }) => void} mutator
 * @returns {{ model?: string }}
 */
export function updatePluginConfig(mutator) {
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
 * @param {string} workspacePath
 * @param {(state: object) => void} mutator
 * @returns {object} the updated state
 */
export function updateState(workspacePath, mutator) {
  const file = stateFile(stateRoot(workspacePath));
  return withFileLock(`${file}.lock`, () => {
    const state = readForUpdate(file, () => ({ config: {}, jobs: [] }));
    mutator(state);
    saveState(workspacePath, state);
    return state;
  });
}

/**
 * Generate a unique job ID.
 * @param {string} prefix - e.g. "review", "task"
 * @returns {string}
 */
export function generateJobId(prefix) {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString("hex");
  return `${prefix}-${ts}-${rand}`;
}

/**
 * Insert or update a job in the state.
 * @param {string} workspacePath
 * @param {object} job
 */
export function upsertJob(workspacePath, job) {
  updateState(workspacePath, (state) => {
    if (!state.jobs) state.jobs = [];
    const idx = state.jobs.findIndex((j) => j.id === job.id);
    if (idx >= 0) {
      state.jobs[idx] = { ...state.jobs[idx], ...job, updatedAt: new Date().toISOString() };
    } else {
      state.jobs.push({ ...job, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    }
    state.jobs = pruneJobs(state.jobs, jobLimit(state));
  });
}

const retainers = [];

/**
 * Never prune a finished job the predicate holds for, for example one whose
 * isolated worktree still waits for apply or discard.
 * @param {(job: object) => boolean} predicate
 */
export function retainJobsWhen(predicate) {
  if (!retainers.includes(predicate)) retainers.push(predicate);
}

/**
 * How many jobs a workspace keeps: `retention.maxJobs` from the workspace
 * overrides, then the global settings, else MAX_JOBS. 0 means no limit.
 * @param {{ settings?: { retention?: { maxJobs?: number } } }} state
 * @returns {number}
 */
export function jobLimit(state) {
  const limit = state.settings?.retention?.maxJobs ?? loadPluginConfig().retention?.maxJobs ?? MAX_JOBS;
  if (!Number.isInteger(limit) || limit < 0) return MAX_JOBS;
  return limit === 0 ? Infinity : limit;
}

/**
 * Jobs that are never pruned: active ones, ones whose isolated worktree
 * still exists (its changes may not be applied yet), and ones a
 * retainJobsWhen predicate holds for.
 * @param {object} job
 * @returns {boolean}
 */
export function isPinnedJob(job) {
  return ACTIVE_STATUSES.has(job.status)
    || !!(job.worktree?.path && fs.existsSync(job.worktree.path))
    || retainers.some((retain) => retain(job));
}

/**
 * The ids of the pinned jobs and of every job they descend from: a fanout or
 * best-of parent stays while a child's worktree waits, so `fanout apply` and
 * `discard` still find it.
 * @param {object[]} jobs
 * @param {(job: object) => boolean} [pinned]
 * @returns {Set<string>}
 */
export function pinnedJobIds(jobs, pinned = isPinnedJob) {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const ids = new Set();
  for (const job of jobs.filter(pinned)) {
    for (let current = job; current && !ids.has(current.id); current = byId.get(current.parentJobId)) ids.add(current.id);
  }
  return ids;
}

/**
 * Keep at most `limit` jobs, dropping the oldest unpinned ones first. Pinned
 * jobs and the jobs they descend from are always kept, however many there are.
 * @param {object[]} jobs
 * @param {number} [limit]
 * @param {(job: object) => boolean} [pinned]
 * @returns {object[]}
 */
export function pruneJobs(jobs, limit = MAX_JOBS, pinned = isPinnedJob) {
  if (jobs.length <= limit) return jobs;
  const ids = pinnedJobIds(jobs, pinned);
  const time = (job) => new Date(job.updatedAt).getTime() || 0;
  const removable = jobs.filter((job) => !ids.has(job.id)).sort((a, b) => time(b) - time(a));
  const keep = new Set(removable.slice(0, Math.max(0, limit - (jobs.length - removable.length))));
  return jobs.filter((job) => ids.has(job.id) || keep.has(job));
}

/**
 * Get the path for a job's log file.
 * @param {string} workspacePath
 * @param {string} jobId
 * @returns {string}
 */
export function jobLogPath(workspacePath, jobId) {
  return path.join(stateRoot(workspacePath), "jobs", `${jobId}.log`);
}

/**
 * Get the path for a job's data file.
 * @param {string} workspacePath
 * @param {string} jobId
 * @returns {string}
 */
export function jobDataPath(workspacePath, jobId) {
  return path.join(stateRoot(workspacePath), "jobs", `${jobId}.json`);
}

/**
 * Get the path for a job's full report file, written by summary reports.
 * @param {string} workspacePath
 * @param {string} jobId
 * @returns {string}
 */
export function jobReportPath(workspacePath, jobId) {
  return path.join(stateRoot(workspacePath), "jobs", `${jobId}.report.md`);
}
