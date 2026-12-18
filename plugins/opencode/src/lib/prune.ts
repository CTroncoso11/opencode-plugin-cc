// Remove old jobs and their log and result files from the state dir.

import fs from "node:fs";
import path from "node:path";
import type { Config } from "../core/domain/config.ts";
import { getConfig } from "./config.ts";
import { loadState, pinnedJobIds, pruneJobs, stateRoot, updateState, type JobData, type StateData } from "./state.ts";

const DAY_MS = 86_400_000;
const ORPHAN_GRACE_MS = 3_600_000;
const AUTO_PRUNE_INTERVAL_MS = 3_600_000;

/** How many days and jobs a workspace keeps; 0 or unset means no limit. */
export interface Retention {
  readonly days?: number | undefined;
  readonly maxJobs?: number | undefined;
}

export interface PruneOptions extends Retention {
  readonly dryRun?: boolean;
  readonly now?: number;
}

/** What prune did (or, on a dry run, would do) in one workspace. */
export interface PruneReport {
  readonly workspace: string;
  readonly removedJobs: string[];
  readonly removedFiles: number;
  readonly freedBytes: number;
  readonly keptJobs: number;
  readonly dryRun: boolean;
}

const timeOf = (value: unknown): number => (typeof value === "string" || typeof value === "number" ? new Date(value).getTime() || 0 : 0);

function finishedAt(job: JobData): number {
  return timeOf(job["completedAt"] ?? job["updatedAt"] ?? job["createdAt"] ?? 0);
}

/** The jobs to keep. */
export function selectJobsToKeep<J extends JobData>(jobs: J[], { days = 0, maxJobs = 0, now = Date.now() }: Retention & { readonly now?: number }): J[] {
  let kept = jobs;
  if (days > 0) {
    const pinned = pinnedJobIds(jobs);
    kept = kept.filter((job) => pinned.has(job.id) || finishedAt(job) >= now - days * DAY_MS);
  }
  if (maxJobs > 0) kept = pruneJobs(kept, maxJobs);
  return kept;
}

/** The configured retention of a workspace, with overrides. */
export function retentionOf(config: Pick<Config, "retention">, overrides: Retention = {}): Required<Retention> {
  const { days, maxJobs } = config.retention;
  return { days: overrides.days ?? days ?? 0, maxJobs: overrides.maxJobs ?? maxJobs ?? 0 };
}

/** The retention settings of a workspace, with optional overrides. */
export function retentionFor(workspace: string, overrides: Retention = {}): Required<Retention> {
  return retentionOf(getConfig(workspace), overrides);
}

interface JobFile {
  readonly file: string;
  readonly bytes: number;
}

function jobFilesToRemove(dir: string, keptIds: ReadonlySet<string>, removed: ReadonlySet<string>, now: number): JobFile[] {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // No jobs folder yet.
  }
  const files: JobFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const id = entry.name.split(".")[0] ?? "";
    if (keptIds.has(id)) continue;
    const file = path.join(dir, entry.name);
    const stat = fs.statSync(file);
    if (!removed.has(id) && now - stat.mtimeMs < ORPHAN_GRACE_MS) continue;
    files.push({ file, bytes: stat.size });
  }
  return files;
}

/**
 * Drop jobs beyond the retention limits and delete their files, plus files
 * in the jobs folder that no job owns (older than an hour, so a job being
 * created is never touched).
 */
export function pruneWorkspace(workspace: string, { days = 0, maxJobs = 0, dryRun = false, now = Date.now() }: PruneOptions = {}): PruneReport {
  const root = stateRoot(workspace);
  let removedJobs: string[] = [];
  let keptIds = new Set<string>();
  const select = (state: StateData) => {
    const jobs = state.jobs ?? [];
    const kept = selectJobsToKeep(jobs, { days, maxJobs, now });
    removedJobs = jobs.filter((job) => !kept.includes(job)).map((job) => job.id);
    keptIds = new Set(kept.map((job) => job.id));
    if (!dryRun) state.jobs = kept;
  };
  if (fs.existsSync(path.join(root, "state.json"))) {
    if (dryRun) select(loadState(workspace));
    else updateState(workspace, select);
  }

  const files = jobFilesToRemove(path.join(root, "jobs"), keptIds, new Set(removedJobs), now);
  if (!dryRun) for (const { file } of files) fs.rmSync(file, { force: true });
  return {
    workspace, removedJobs, removedFiles: files.length,
    freedBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    keptJobs: keptIds.size, dryRun,
  };
}

/** A light prune with the configured retention, at most once an hour per workspace. Never throws; null when skipped. */
export function autoPrune(workspace: string, now = Date.now()): PruneReport | null {
  try {
    const prunedAt = loadState(workspace)["prunedAt"];
    if (now - (typeof prunedAt === "string" ? Date.parse(prunedAt) || 0 : 0) < AUTO_PRUNE_INTERVAL_MS) return null;
    updateState(workspace, (state) => {
      state["prunedAt"] = new Date(now).toISOString();
    });
    return pruneWorkspace(workspace, { ...retentionFor(workspace), now });
  } catch {
    return null;
  }
}
