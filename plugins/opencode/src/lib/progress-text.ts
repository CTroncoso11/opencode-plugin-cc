// Text for the live progress of a running task and its background jobs.

import type { BackgroundJob, JobProgress } from "../core/domain/progress.ts";
import { formatDuration } from "./jobs.ts";

const MAX_LISTED_FILES = 5;
export const MAX_BACKGROUND_JOBS = 20;

const shortCount = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** One line that describes a running task's progress. */
export function describeProgress(progress: JobProgress | null | undefined): string | null {
  if (!progress) return null;
  const parts: string[] = [];
  if (progress.steps != null) parts.push(`step ${progress.steps}`);
  if (progress.tool) parts.push(progress.tool);
  if (progress.files) {
    const listed = progress.files.slice(0, MAX_LISTED_FILES).join(", ");
    const more = progress.files.length > MAX_LISTED_FILES ? `, +${progress.files.length - MAX_LISTED_FILES} more` : "";
    parts.push(progress.files.length ? `${progress.files.length} file(s) touched (${listed}${more})` : "no files touched");
  }
  if (progress.tokens) {
    const input = progress.tokens.input + progress.tokens.cacheRead + progress.tokens.cacheWrite;
    parts.push(`${shortCount(input)} in / ${shortCount(progress.tokens.output + progress.tokens.reasoning)} out tokens`);
  }
  if (progress.costUSD != null) parts.push(`$${progress.costUSD.toFixed(4)}`);
  return parts.length ? parts.join(" · ") : null;
}

/** Lines that list a session's background jobs. */
export function describeBackgroundJobs(jobs: ReadonlyArray<BackgroundJob> | null | undefined, now = Date.now()): string[] {
  return (jobs ?? []).map((job) => {
    const end = job.completedAt ?? (job.status === "running" ? now : null);
    const duration = job.startedAt && end ? ` (${Math.max(0, Math.round((end - job.startedAt) / 1000))}s)` : "";
    const message = job.message ? ` — ${job.message}` : "";
    return `${job.kind} ${job.status}: ${job.title ?? job.id}${duration}${message}`;
  });
}

/** Whether any background job still runs. */
export function hasRunningBackgroundJobs(jobs: ReadonlyArray<{ readonly status?: unknown }> | null | undefined): boolean {
  return (jobs ?? []).some((job) => job.status === "running");
}

/**
 * Merge a fresh background job list into the one saved earlier. OpenCode
 * drops finished jobs from its list, so a saved running job that is gone
 * has ended.
 */
export function mergeBackgroundJobs(previous: ReadonlyArray<BackgroundJob> | null | undefined, current: ReadonlyArray<BackgroundJob>): BackgroundJob[] {
  const fresh = new Set(current.map((job) => job.id));
  const gone = (previous ?? [])
    .filter((job) => !fresh.has(job.id))
    .map((job) => (job.status === "running" ? { ...job, status: "ended" } : job));
  return [...current, ...gone].slice(0, MAX_BACKGROUND_JOBS);
}

export const PROGRESS_INTERVAL_MS = 10_000;

export interface ProgressFlags {
  readonly quiet?: unknown;
  readonly progress?: unknown;
}

/** Whether a blocking wait prints progress lines: --quiet wins, --progress forces them, else only on a terminal. */
export function progressEnabled(flags: ProgressFlags, isTty: boolean): boolean {
  if (flags.quiet) return false;
  return Boolean(flags.progress) || isTty;
}

/** Whether the next progress line is due; the first one comes one interval after the wait starts. */
export const progressDue = (now: number, dueAt: number): boolean => now >= dueAt;

export interface ProgressLineInput {
  readonly elapsedMs: number;
  readonly phase?: string | null | undefined;
  readonly progress?: JobProgress | null | undefined;
}

/** One stderr line for a running job: elapsed time, step or tool, files touched and cost so far. */
export function formatProgressLine({ elapsedMs, phase, progress }: ProgressLineInput): string {
  const parts: string[] = [formatDuration(Math.floor(elapsedMs / 1000) * 1000)];
  if (progress?.steps != null) parts.push(`step ${progress.steps}`);
  if (progress?.tool) parts.push(progress.tool);
  if (!progress?.steps && !progress?.tool) parts.push(phase ?? "running");
  if (progress?.files) parts.push(`${progress.files.length} file(s) touched`);
  if (progress?.costUSD != null) parts.push(`$${progress.costUSD.toFixed(4)}`);
  return `opencode: ${parts.join(" · ")}`;
}
