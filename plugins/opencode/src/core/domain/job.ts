import { Schema } from "effect";
import { isActiveJob, jobTitle, type Enrichment } from "../../lib/jobs.ts";
import { lenientDecoder, optionalLenient } from "./decode.ts";
import { InboxItem } from "./inbox.ts";
import { Limits } from "./limits.ts";
import { BackgroundJob, JobProgress } from "./progress.ts";
import { Usage } from "./usage.ts";
import { VerifyResult } from "./verify.ts";
import { IsolationInfo, UndoneInfo, WorktreeInfo, type ChangeSource } from "./worktree.ts";

export {
  enrichJob, formatDuration, inferPhase, isActiveJob, matchJobReference, PHASE_LOG_LINES, sortNewestFirst, type JobMatch,
} from "../../lib/jobs.ts";

const Text = Schema.optional(Schema.NullOr(Schema.String));
const Rest = [Schema.Record(Schema.String, Schema.Unknown)] as const;
const Loose = <Fields extends Schema.Struct.Fields>(fields: Fields) => Schema.StructWithRest(Schema.Struct(fields), Rest);

/**
 * Files a job changed. Other keys (`lines`, `source` of JobChanges, or keys
 * written by other companion versions) pass through unchecked.
 */
export const FilesChanged = Loose({
  files: Schema.Array(Schema.String),
  stat: Schema.optional(Schema.NullOr(Schema.String)),
});
export type FilesChanged = typeof FilesChanged.Type;

/** What `jobChanges` (src/lib/session-diff.ts) stores in `job.filesChanged`. */
export interface JobChanges {
  readonly files: ReadonlyArray<string>;
  readonly stat: string | null;
  readonly lines: number;
  readonly source: ChangeSource;
}

/** Where an `--escalate` retry went (`to`), or why there was none (`to: null`, `reason`). */
export const Escalation = Loose({
  to: Schema.optional(Schema.NullOr(Schema.String)),
  reason: Schema.optional(Schema.String),
  profile: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
});
export type Escalation = typeof Escalation.Type;

/** How the model of a job was chosen, and its `--escalate` chain. */
export const Routing = Loose({
  profile: Schema.optional(Schema.NullOr(Schema.String)),
  source: Schema.optional(Schema.String),
  from: Schema.optional(Schema.String),
  root: Schema.optional(Schema.String),
  escalation: optionalLenient(Escalation),
  chain: optionalLenient(Loose({ attempts: Schema.Number, usage: Schema.optional(Schema.NullOr(Usage)) })),
});
export type Routing = typeof Routing.Type;

/** What a task asked for; `flags` holds every parsed option of the call. */
export const JobRequest = Loose({
  taskText: Schema.optional(Schema.String),
  agentName: Schema.optional(Schema.NullOr(Schema.String)),
  isWrite: Schema.optional(Schema.Boolean),
  resumeSessionId: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  profile: Schema.optional(Schema.NullOr(Schema.String)),
  flags: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type JobRequest = typeof JobRequest.Type;

/** The approval state of a --plan-first job: planning, pending, approved or superseded. */
export const PlanApproval = Loose({
  status: Schema.String,
  approvedBy: Schema.optional(Schema.NullOr(Schema.String)),
  approvedAt: Text,
  supersededBy: Text,
});
export type PlanApproval = typeof PlanApproval.Type;
export const EditRules = Loose({
  allow: Schema.optional(Schema.Array(Schema.String)),
  allowProtected: Schema.optional(Schema.Boolean),
  rules: Schema.optional(Schema.Array(Schema.Unknown)),
});
export const DismissedInput = Schema.Struct({ id: Schema.String, at: Schema.String });

/**
 * The fields of a job record in a workspace's state.json, v3 included.
 * Readers accept null and records without a field (older companions).
 */
export const JobFieldsSchema = {
  id: Schema.String,
  type: Text,
  status: Text,
  phase: Text,
  title: Text,
  agent: Text,
  model: Text,
  workspace: Text,
  opencodeSessionId: Text,
  sessionId: Text,
  pid: Schema.optional(Schema.NullOr(Schema.Number)),
  createdAt: Text,
  updatedAt: Text,
  completedAt: Text,
  errorMessage: Text,
  logFile: Text,
  auditedAt: Text,
  filesChanged: Schema.optional(Schema.NullOr(FilesChanged)),
  usage: Schema.optional(Schema.NullOr(Usage)),
  limits: Schema.optional(Schema.NullOr(Limits)),
  limitWarnings: Schema.optional(Schema.Array(Schema.String)),
  stopReason: Text,
  worktree: Schema.optional(Schema.NullOr(WorktreeInfo)),
  worktreeBefore: Text,
  worktreeAfter: Text,
  isolation: Schema.optional(Schema.NullOr(IsolationInfo)),
  undone: Schema.optional(Schema.NullOr(UndoneInfo)),
  verify: Schema.optional(Schema.NullOr(VerifyResult)),
  inbox: Schema.optional(Schema.Array(InboxItem)),
  answeredInput: Schema.optional(Schema.Array(Schema.String)),
  dismissedInput: Schema.optional(Schema.NullOr(DismissedInput)),
  parentJobId: Text,
  recipe: Text,
  files: Schema.optional(Schema.Array(Schema.String)),
  routing: Schema.optional(Schema.NullOr(Routing)),
  progress: Schema.optional(Schema.NullOr(JobProgress)),
  backgroundJobs: Schema.optional(Schema.NullOr(Schema.Array(BackgroundJob))),
  request: Schema.optional(Schema.NullOr(JobRequest)),
  planApproval: Schema.optional(Schema.NullOr(PlanApproval)),
  editedFiles: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  editRules: Schema.optional(Schema.NullOr(EditRules)),
  editViolations: Schema.optional(Schema.Array(Schema.String)),
  parallel: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  review: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
} satisfies Schema.Struct.Fields;

/** A job record as stored; keys this version does not know pass through unchanged. */
export const JobRecord = Schema.StructWithRest(Schema.Struct(JobFieldsSchema), Rest);
export type JobRecord = typeof JobRecord.Type;
/** The name the Effect core used before the v3 fields. */
export const StoredJob = JobRecord;
export type StoredJob = JobRecord;

/** The fields every new job record starts with. */
export { JOB_FIELD_DEFAULTS } from "../../lib/state.ts";

export const WorkspaceConfig = Schema.Struct({ reviewGate: Schema.optional(Schema.Boolean) });
export type WorkspaceConfig = typeof WorkspaceConfig.Type;

export interface WorkspaceState {
  readonly config: WorkspaceConfig;
  readonly jobs: ReadonlyArray<JobRecord>;
}

export interface WorkspaceJobs {
  readonly workspace: string;
  readonly jobs: ReadonlyArray<JobRecord>;
}

const decodeJob = lenientDecoder(JobFieldsSchema);
const decodeState = lenientDecoder({
  config: Schema.optional(Schema.Unknown),
  jobs: Schema.optional(Schema.Array(Schema.Unknown)),
});
const decodeConfig = lenientDecoder(WorkspaceConfig.fields);

/**
 * Decode state.json leniently, as the promise-based modules read it: a field
 * that does not match its schema is left out, a record without a string `id`
 * is left out, and a missing file is empty.
 */
export function decodeWorkspaceState(raw: unknown): WorkspaceState {
  const state = decodeState(raw);
  const config = state._tag === "Some" ? decodeConfig(state.value.config ?? {}) : decodeConfig({});
  return {
    config: config._tag === "Some" ? { ...(config.value.reviewGate === undefined ? {} : { reviewGate: config.value.reviewGate }) } : {},
    jobs: decodeJobs(state._tag === "Some" ? state.value.jobs ?? [] : []),
  };
}

export function decodeJobs(raw: ReadonlyArray<unknown>): ReadonlyArray<JobRecord> {
  return raw.flatMap((job) => {
    const decoded = decodeJob(job);
    return decoded._tag === "Some" ? [decoded.value] : [];
  });
}

/** A stored job plus the values computed for display. */
export interface EnrichedJob extends JobRecord, Enrichment {
  readonly breadcrumb?: string;
}

/** The public shape of a job in `status --json` (schema version 2). */
export interface JobView {
  readonly id: string;
  readonly type: string | null;
  readonly title: string | null;
  readonly parentJobId: string | null;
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
  readonly progress: JobProgress | null;
  readonly backgroundJobs: ReadonlyArray<BackgroundJob> | null;
  readonly inbox: ReadonlyArray<InboxItem>;
}

export const STATUS_SCHEMA_VERSION = 2;

export function toJobView(job: EnrichedJob, workspace: string, logFile: string): JobView {
  return {
    id: job.id,
    type: job.type ?? null,
    title: jobTitle(job),
    parentJobId: job.parentJobId ?? null,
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
    progress: job.progress ?? null,
    backgroundJobs: job.backgroundJobs ?? null,
    inbox: isActiveJob(job) ? job.inbox ?? [] : [],
  };
}

export interface StatusSnapshot<J> {
  readonly running: ReadonlyArray<J>;
  readonly latestFinished: J | null;
  readonly recent: ReadonlyArray<J>;
}

const RECENT_JOBS = 5;

/**
 * Split enriched jobs, newest first, into running, latest finished and
 * recent. With `limit`, the caller already kept that many jobs and every
 * finished one is listed.
 */
export function buildSnapshot<J extends EnrichedJob>(jobs: ReadonlyArray<J>, limit?: number): StatusSnapshot<J> {
  const finished = jobs.filter((job) => !isActiveJob(job));
  return {
    running: jobs.filter(isActiveJob),
    latestFinished: finished[0] ?? null,
    recent: limit ? finished : finished.slice(0, RECENT_JOBS),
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
