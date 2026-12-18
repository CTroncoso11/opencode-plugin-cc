// Pure job helpers shared by src/lib and the Effect core.
// No Effect import: the hooks and the extension packs load this module.

import { isRecord, type JsonRecord } from "./json.ts";

// "starting", "investigating" and "finalizing" are phases that older records
// stored as statuses; they still mean the job has not finished.
export const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  "pending", "queued", "running", "waiting-input", "starting", "investigating", "finalizing",
]);
export const FINISHED_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** The job fields these helpers read. */
export interface JobFields {
  readonly id: string;
  readonly status?: string | null | undefined;
  readonly phase?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
  readonly updatedAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
}

/** The values enrichJob adds for display. */
export interface Enrichment {
  readonly elapsedMs?: number;
  readonly elapsed?: string;
  readonly progressPreview?: string;
}

export interface JobMatch<J> {
  readonly job: J | null;
  readonly ambiguous: boolean;
}

export const PHASE_LOG_LINES = 20;
const PREVIEW_LOG_LINES = 3;

export function isActiveJob(job: { readonly status?: string | null | undefined } | null | undefined): boolean {
  return ACTIVE_STATUSES.has(job?.status ?? "");
}

const time = (iso: string | null | undefined): number => new Date(iso ?? Number.NaN).getTime();

export function sortNewestFirst<J extends JobFields>(jobs: ReadonlyArray<J>): J[] {
  return [...jobs].sort((a, b) => (time(b.updatedAt) || 0) - (time(a.updatedAt) || 0));
}

/** The job fields a reference can name: ID, status, type and the `--name` label. */
export interface ReferableJob extends JobFields {
  readonly type?: string | null | undefined;
  readonly name?: unknown;
}

/** References to the newest job of any kind. */
export const LATEST_REFERENCES: ReadonlySet<string> = new Set(["last", "@last", "@latest"]);
const STATUS_REFERENCES: Readonly<Record<string, (job: ReferableJob) => boolean>> = {
  "@running": isActiveJob,
  "@failed": (job) => job.status === "failed",
  "@completed": (job) => job.status === "completed",
  "@cancelled": (job) => job.status === "cancelled",
};
const TYPE_PREFIX = "@latest-";

/** Words a `--name` cannot be, because `@<word>` already means something. */
export function isReservedJobName(name: string): boolean {
  const ref = `@${name}`;
  return LATEST_REFERENCES.has(ref) || name === "last" || Object.hasOwn(STATUS_REFERENCES, ref) || ref.startsWith(TYPE_PREFIX);
}

/** The test a symbolic reference (last, @failed, @running, @latest-<type>, @<name>) applies; null for an ID. */
function symbolicTest(ref: string): ((job: ReferableJob) => boolean) | null {
  if (LATEST_REFERENCES.has(ref)) return () => true;
  if (!ref.startsWith("@")) return null;
  const byStatus = Object.hasOwn(STATUS_REFERENCES, ref) ? STATUS_REFERENCES[ref] : undefined;
  if (byStatus) return byStatus;
  if (ref.startsWith(TYPE_PREFIX)) {
    const type = ref.slice(TYPE_PREFIX.length);
    return (job) => job.type === type;
  }
  const name = ref.slice(1);
  return (job) => job.name === name;
}

const startedAt = (job: JobFields): number => time(job.createdAt) || time(job.updatedAt) || 0;

/**
 * Find one job by reference: an exact ID, a symbolic reference (the newest
 * match of last, @failed, @running, @completed, @cancelled, @latest-<type> or
 * @<name>), else a unique ID prefix. `view` reads the job fields of an item.
 */
export function findJobReference<I>(items: ReadonlyArray<I>, ref: string | undefined, view: (item: I) => ReferableJob): JobMatch<I> {
  if (!ref) return { job: null, ambiguous: false };
  const exact = items.find((item) => view(item).id === ref);
  if (exact) return { job: exact, ambiguous: false };
  const test = symbolicTest(ref);
  if (test) {
    const newest = items.filter((item) => test(view(item))).sort((a, b) => startedAt(view(b)) - startedAt(view(a)))[0];
    return { job: newest ?? null, ambiguous: false };
  }
  const matches = items.filter((item) => view(item).id.startsWith(ref));
  if (matches.length > 1) return { job: null, ambiguous: true };
  return { job: matches[0] ?? null, ambiguous: false };
}

/** findJobReference over job records. */
export function matchJobReference<J extends ReferableJob>(jobs: ReadonlyArray<J>, ref: string | undefined): JobMatch<J> {
  return findJobReference(jobs, ref, (job) => job);
}

/** Why a reference found no single job. */
export const jobReferenceMiss = (ref: string, ambiguous: boolean): string =>
  ambiguous ? `Job reference "${ref}" matches more than one job. Use a longer ID.` : `No job found for "${ref}".`;

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const PHASE_KEYWORDS: ReadonlyArray<readonly [phase: string, words: ReadonlyArray<string>]> = [
  ["failed", ["error", "failed"]],
  ["finalizing", ["finalizing", "complete"]],
  ["editing", ["editing", "writing"]],
  ["verifying", ["verifying", "testing"]],
  ["investigating", ["investigating", "analyzing"]],
  ["reviewing", ["reviewing"]],
  ["starting", ["starting", "initializing"]],
];

/** Guess the phase of a running job from the last lines of its log. */
export function inferPhase(logLines: ReadonlyArray<string>): string {
  const text = logLines.join("\n").toLowerCase();
  return PHASE_KEYWORDS.find(([, words]) => words.some((word) => text.includes(word)))?.[0] ?? "running";
}

/**
 * Add elapsed time and, for a running job, the log preview and inferred phase.
 * @param logTail the last PHASE_LOG_LINES non-empty lines of the job log
 */
export function enrichJob<J extends JobFields>(job: J, now: number, logTail: ReadonlyArray<string>): J & Enrichment {
  const extra: { elapsedMs?: number; elapsed?: string; progressPreview?: string; phase?: string } = {};
  if (job.createdAt) {
    const end = job.completedAt ? time(job.completedAt) : now;
    extra.elapsedMs = end - time(job.createdAt);
    extra.elapsed = formatDuration(extra.elapsedMs);
  }
  if (isActiveJob(job)) {
    const preview = logTail.slice(-PREVIEW_LOG_LINES);
    if (preview.length > 0) extra.progressPreview = preview.join("\n");
    if (!job.phase) extra.phase = inferPhase(logTail);
  }
  return { ...job, ...extra };
}

export function isFinishedJob(job: { readonly status?: string | null | undefined } | null | undefined): boolean {
  return FINISHED_STATUSES.has(job?.status ?? "");
}

export const WATCHDOG_KINDS = ["budget", "size", "timeout"] as const;
export type WatchdogKind = (typeof WATCHDOG_KINDS)[number];

/** The watchdog that stopped a job, from its stop reason ("budget: ..."). */
export function watchdogStopKind(reason: unknown): WatchdogKind | null {
  if (typeof reason !== "string") return null;
  return WATCHDOG_KINDS.find((kind) => reason.startsWith(`${kind}:`)) ?? null;
}

/** A job's status for people: a job a watchdog stopped reads "failed (stopped: budget)". */
export function statusLabel(job: { readonly status?: string | null | undefined; readonly stopReason?: unknown } | null | undefined): string | undefined {
  const kind = job?.status === "failed" ? watchdogStopKind(job.stopReason) : null;
  return kind ? `${job?.status} (stopped: ${kind})` : job?.status ?? undefined;
}

/** The job fields jobTitle reads. */
export interface TitledJob {
  readonly title?: unknown;
  readonly recipe?: unknown;
  readonly request?: unknown;
}

/** The flags a job was started with (`job.request.flags`). */
export function requestFlags(request: unknown): JsonRecord {
  const flags = isRecord(request) ? request["flags"] : undefined;
  return isRecord(flags) ? flags : {};
}

const flagOf = (request: unknown, key: string): unknown => requestFlags(request)[key];

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

/**
 * The title of a job: the saved title, else the --title of a job that has
 * not started yet, else its recipe. The prompt text is never used, so it
 * stays out of status output.
 */
export function jobTitle(job: TitledJob | null | undefined): string | null {
  const recipe = job?.recipe ?? flagOf(job?.request, "recipe");
  const named = recipe ? `${String(recipe)} recipe` : null;
  return text(job?.title) ?? text(flagOf(job?.request, "title")) ?? named;
}
