import { Option, Schema } from "effect";
import { isActiveJob, type Enrichment } from "../../lib/jobs.ts";

export {
  enrichJob, formatDuration, inferPhase, isActiveJob, matchJobReference, PHASE_LOG_LINES, sortNewestFirst, type JobMatch,
} from "../../lib/jobs.ts";

const Text = Schema.optional(Schema.NullOr(Schema.String));

/** Keys besides `files` and `stat` (written by other companion versions) pass through. */
export const FilesChanged = Schema.StructWithRest(
  Schema.Struct({
    files: Schema.Array(Schema.String),
    stat: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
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
const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));
const decodeJob = Schema.decodeUnknownOption(StoredJob);
const decodeConfig = Schema.decodeUnknownOption(WorkspaceConfig);
const fieldDecoders = Object.entries(StoredJob.fields).map(([key, field]) =>
  Schema.decodeUnknownOption(Schema.Struct({ [key]: field })));

/**
 * Decode state.json leniently, as the JavaScript commands read it: a field
 * that does not match its schema is left out, a record without a string `id`
 * is left out, and a missing file is empty.
 */
export function decodeWorkspaceState(raw: unknown): WorkspaceState {
  const state = Option.getOrUndefined(decodeRawState(raw));
  return {
    config: Option.getOrElse(decodeConfig(state?.config ?? {}), () => ({})),
    jobs: decodeJobs(state?.jobs ?? []),
  };
}

export function decodeJobs(raw: ReadonlyArray<unknown>): ReadonlyArray<StoredJob> {
  return raw.flatMap((job) => Option.toArray(decodeValidFields(job)));
}

function decodeValidFields(raw: unknown): Option.Option<StoredJob> {
  return Option.flatMap(decodeRecord(raw), (record) =>
    decodeJob(Object.fromEntries(fieldDecoders.flatMap((decode) => Object.entries(Option.getOrElse(decode(record), () => ({})))))));
}

/** A stored job plus the values computed for display. */
export interface EnrichedJob extends StoredJob, Enrichment {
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
