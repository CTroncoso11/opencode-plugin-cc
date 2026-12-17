import { Option, Schema } from "effect";
import { ACTIVE_STATUSES } from "../../../scripts/lib/state.mjs";

const Text = Schema.optional(Schema.NullOr(Schema.String));

export const FilesChanged = Schema.Struct({
  files: Schema.Array(Schema.String),
  stat: Schema.NullOr(Schema.String),
});
export type FilesChanged = typeof FilesChanged.Type;

/** A job record as stored in a workspace's state.json. */
export const StoredJob = Schema.Struct({
  id: Schema.String,
  type: Text,
  status: Text,
  phase: Text,
  agent: Text,
  model: Text,
  workspace: Text,
  opencodeSessionId: Text,
  sessionId: Text,
  createdAt: Text,
  updatedAt: Text,
  completedAt: Text,
  errorMessage: Text,
  logFile: Text,
  filesChanged: Schema.optional(Schema.NullOr(FilesChanged)),
});
export type StoredJob = typeof StoredJob.Type;

export const WorkspaceConfig = Schema.Struct({ reviewGate: Schema.optional(Schema.Boolean) });
export type WorkspaceConfig = typeof WorkspaceConfig.Type;

export interface WorkspaceState {
  readonly config: WorkspaceConfig;
  readonly jobs: ReadonlyArray<StoredJob>;
}

export interface WorkspaceJobs {
  readonly workspace: string;
  readonly jobs: ReadonlyArray<StoredJob>;
}

const RawState = Schema.Struct({
  config: Schema.optional(Schema.Unknown),
  jobs: Schema.optional(Schema.Array(Schema.Unknown)),
});
const decodeRawState = Schema.decodeUnknownOption(RawState);
const decodeJob = Schema.decodeUnknownOption(StoredJob);
const decodeConfig = Schema.decodeUnknownOption(WorkspaceConfig);

/**
 * Decode state.json leniently: a record that does not match its schema is
 * left out instead of failing the whole read, and a missing file is empty.
 */
export function decodeWorkspaceState(raw: unknown): WorkspaceState {
  const state = Option.getOrUndefined(decodeRawState(raw));
  return {
    config: Option.getOrElse(decodeConfig(state?.config ?? {}), () => ({})),
    jobs: decodeJobs(state?.jobs ?? []),
  };
}

export function decodeJobs(raw: ReadonlyArray<unknown>): ReadonlyArray<StoredJob> {
  return raw.flatMap((job) => Option.toArray(decodeJob(job)));
}

/** A stored job plus the values computed for display. */
export interface EnrichedJob extends StoredJob {
  readonly elapsedMs?: number;
  readonly elapsed?: string;
  readonly progressPreview?: string;
  readonly breadcrumb?: string;
}

/** The public shape of a job in `status --json` (schema version 1). */
export interface JobView {
  readonly id: string;
  readonly type: string | null;
  readonly status: string | null;
  readonly phase: string | null;
  readonly agent: string | null;
  readonly model: string | null;
  readonly workspace: string;
  readonly opencodeSessionId: string | null;
  readonly claudeSessionId: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly completedAt: string | null;
  readonly elapsedMs: number | null;
  readonly elapsed: string | null;
  readonly filesChanged: FilesChanged | null;
  readonly errorMessage: string | null;
  readonly logFile: string;
  readonly progressPreview: string | null;
  readonly breadcrumb: string | null;
}

export interface StatusSnapshot<J> {
  readonly running: ReadonlyArray<J>;
  readonly latestFinished: J | null;
  readonly recent: ReadonlyArray<J>;
}

export interface JobMatch<J> {
  readonly job: J | null;
  readonly ambiguous: boolean;
}

export function isActiveJob(job: { readonly status?: string | null | undefined }): boolean {
  return ACTIVE_STATUSES.has(job.status ?? "");
}

const time = (iso: string | null | undefined): number => new Date(iso ?? Number.NaN).getTime();

export function sortNewestFirst<J extends StoredJob>(jobs: ReadonlyArray<J>): J[] {
  return [...jobs].sort((a, b) => time(b.updatedAt) - time(a.updatedAt));
}

/** Find one job by exact ID, else by a unique ID prefix. */
export function matchJobReference<J extends StoredJob>(jobs: ReadonlyArray<J>, ref: string): JobMatch<J> {
  if (!ref) return { job: null, ambiguous: false };
  const exact = jobs.find((job) => job.id === ref);
  if (exact) return { job: exact, ambiguous: false };
  const matches = jobs.filter((job) => job.id.startsWith(ref));
  if (matches.length > 1) return { job: null, ambiguous: true };
  return { job: matches[0] ?? null, ambiguous: false };
}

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

export const PHASE_LOG_LINES = 20;
const PREVIEW_LOG_LINES = 3;

/**
 * Add elapsed time and, for a running job, the log preview and inferred phase.
 * @param logTail the last PHASE_LOG_LINES non-empty lines of the job log
 */
export function enrichJob(job: StoredJob, now: number, logTail: ReadonlyArray<string>): EnrichedJob {
  const enriched: { -readonly [K in keyof EnrichedJob]: EnrichedJob[K] } = { ...job };
  if (job.createdAt) {
    const end = job.completedAt ? time(job.completedAt) : now;
    enriched.elapsedMs = end - time(job.createdAt);
    enriched.elapsed = formatDuration(enriched.elapsedMs);
  }
  if (isActiveJob(job)) {
    const preview = logTail.slice(-PREVIEW_LOG_LINES);
    if (preview.length > 0) enriched.progressPreview = preview.join("\n");
    if (!job.phase) enriched.phase = inferPhase(logTail);
  }
  return enriched;
}

export function toJobView(job: EnrichedJob, workspace: string, logFile: string): JobView {
  return {
    id: job.id,
    type: job.type ?? null,
    status: job.status ?? null,
    phase: job.phase ?? null,
    agent: job.agent ?? null,
    model: job.model ?? null,
    workspace: job.workspace ?? workspace,
    opencodeSessionId: job.opencodeSessionId ?? null,
    claudeSessionId: job.sessionId ?? null,
    createdAt: job.createdAt ?? null,
    updatedAt: job.updatedAt ?? null,
    completedAt: job.completedAt ?? null,
    elapsedMs: job.elapsedMs ?? null,
    elapsed: job.elapsed ?? null,
    filesChanged: job.filesChanged ?? null,
    errorMessage: job.errorMessage ?? null,
    logFile: job.logFile ?? logFile,
    progressPreview: job.progressPreview ?? null,
    breadcrumb: job.breadcrumb ?? null,
  };
}

const RECENT_JOBS = 5;

/** Split enriched jobs, newest first, into running, latest finished and recent. */
export function buildSnapshot<J extends EnrichedJob>(jobs: ReadonlyArray<J>): StatusSnapshot<J> {
  const finished = jobs.filter((job) => !isActiveJob(job));
  return {
    running: jobs.filter(isActiveJob),
    latestFinished: finished[0] ?? null,
    recent: finished.slice(0, RECENT_JOBS),
  };
}

export const Activity = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("tool"),
    tool: Schema.String,
    command: Schema.String,
    ageSec: Schema.NullOr(Schema.Number),
  }),
  Schema.Struct({ kind: Schema.Literal("text"), text: Schema.String, ageSec: Schema.NullOr(Schema.Number) }),
  Schema.Struct({ kind: Schema.Literal("none"), ageSec: Schema.NullOr(Schema.Number) }),
]);
export type Activity = typeof Activity.Type;

/** The one-line "what is it doing now" text of a running job. */
export function breadcrumbOf(activity: Activity): string | undefined {
  const age = activity.ageSec !== null ? ` (${activity.ageSec}s ago)` : "";
  switch (activity.kind) {
    case "tool":
      return `running — ${activity.tool}${activity.command ? `: ${activity.command}` : ""}${age}`;
    case "text":
      return `running — "${activity.text}"${age}`;
    case "none":
      return undefined;
  }
}
