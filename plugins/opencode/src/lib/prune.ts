// Remove old jobs and their log and result files from the state dir.

import fs from "node:fs";
import path from "node:path";
import type { Config } from "../core/domain/config.ts";
import { getConfig } from "./config.ts";
import { loadState, pinnedJobIds, pruneJobs, stateFilePath, stateRoot, updateState, type JobData, type StateData } from "./state.ts";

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
  /** Audit lines older than the audit retention (`prune` only). */
  readonly auditRemoved?: number;
  /** Job worktree folders no job owns, left by a killed process (`prune` only). */
  readonly orphanWorktrees?: ReadonlyArray<string>;
  /** Lock files of dead holders (`prune` only). */
  readonly staleLocks?: number;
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

/** The jobs a prune keeps and the IDs of those it drops. */
export interface PrunePlan {
  readonly kept: JobData[];
  readonly removedJobs: string[];
}

/** Split a workspace's jobs into the ones the retention keeps and the ones it drops. */
export function planPrune(state: StateData, retention: Retention & { readonly now: number }): PrunePlan {
  const jobs = state.jobs ?? [];
  const kept = selectJobsToKeep(jobs, retention);
  return { kept, removedJobs: jobs.filter((job) => !kept.includes(job)).map((job) => job.id) };
}

/** Whether the workspace has a state.json to prune. */
export const hasState = (workspace: string): boolean => fs.existsSync(stateFilePath(workspace));

/**
 * Delete the files of the dropped jobs, plus files in the jobs folder that no
 * job owns (older than an hour, so a job being created is never touched); a
 * dry run only counts them. `plan` is null when the workspace has no state.
 */
export function removeJobFiles(workspace: string, plan: PrunePlan | null, { dryRun, now }: { readonly dryRun: boolean; readonly now: number }): PruneReport {
  const removedJobs = plan?.removedJobs ?? [];
  const keptIds = new Set(plan?.kept.map((job) => job.id) ?? []);
  const files = jobFilesToRemove(path.join(stateRoot(workspace), "jobs"), keptIds, new Set(removedJobs), now);
  if (!dryRun) for (const { file } of files) fs.rmSync(file, { force: true });
  return {
    workspace, removedJobs, removedFiles: files.length,
    freedBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    keptJobs: keptIds.size, dryRun,
  };
}

/** Drop jobs beyond the retention limits and delete their files and old orphan files. */
export function pruneWorkspace(workspace: string, { days = 0, maxJobs = 0, dryRun = false, now = Date.now() }: PruneOptions = {}): PruneReport {
  let plan: PrunePlan | null = null;
  if (hasState(workspace)) {
    if (dryRun) plan = planPrune(loadState(workspace), { days, maxJobs, now });
    else {
      updateState(workspace, (state) => {
        const next = planPrune(state, { days, maxJobs, now });
        state.jobs = next.kept;
        plan = next;
      });
    }
  }
  return removeJobFiles(workspace, plan, { dryRun, now });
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
