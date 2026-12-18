import { Schema } from "effect";
import { isActiveJob, jobTitle, watchdogStopKind } from "../../lib/jobs.ts";
import { InboxItem } from "./inbox.ts";
import { Escalation, FilesChanged, PlanApproval, Routing, type EnrichedJob } from "./job.ts";
import { Limits, WatchdogKind } from "./limits.ts";
import type { QueueFile } from "./parallel.ts";
import { BackgroundJob, JobProgress } from "./progress.ts";
import { Usage } from "./usage.ts";
import { IsolationInfo, UndoneInfo, WorktreeInfo } from "./worktree.ts";

export const STATUS_SCHEMA_VERSION = 3;

/** Where a job sits in its workspace's queue; null for a job that is not part of one. */
export const QueueState = Schema.Struct({
  /** The job runs the queue (`queue run`). */
  runner: Schema.Boolean,
  itemId: Schema.NullOr(Schema.String),
  itemStatus: Schema.NullOr(Schema.String),
  /** 1-based index of the item in the queue file. */
  position: Schema.NullOr(Schema.Number),
  /** Items still waiting for the runner. */
  queued: Schema.Number,
});
export type QueueState = typeof QueueState.Type;

export const VerifyState = Schema.Literals(["passed", "failed", "pending"]);
export type VerifyState = typeof VerifyState.Type;

/** The last `--verify` outcome without the command output (see `result`). */
export const VerifyView = Schema.Struct({
  cmd: Schema.String,
  state: VerifyState,
  passed: Schema.NullOr(Schema.Boolean),
  attempts: Schema.Number,
  retries: Schema.Number,
});
export type VerifyView = typeof VerifyView.Type;

/** Limits, spend against them (`usage.costUSD`, or the live `progress.costUSD` of a running job) and why a watchdog stopped the job. */
export const BudgetView = Schema.Struct({
  limits: Schema.NullOr(Limits),
  warnings: Schema.Array(Schema.String),
  stopReason: Schema.NullOr(Schema.String),
  stopKind: Schema.NullOr(WatchdogKind),
  spentUSD: Schema.NullOr(Schema.Number),
  remainingUSD: Schema.NullOr(Schema.Number),
});
export type BudgetView = typeof BudgetView.Type;

/** The public shape of a job in `status --json`; the single source of truth for docs/v3-contract.md. */
export const JobViewSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  parentJobId: Schema.NullOr(Schema.String),
  status: Schema.NullOr(Schema.String),
  phase: Schema.NullOr(Schema.String),
  agent: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  workspace: Schema.String,
  opencodeSessionId: Schema.NullOr(Schema.String),
  claudeSessionId: Schema.NullOr(Schema.String),
  createdAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
  elapsedMs: Schema.NullOr(Schema.Number),
  elapsed: Schema.NullOr(Schema.String),
  filesChanged: Schema.NullOr(FilesChanged),
  errorMessage: Schema.NullOr(Schema.String),
  logFile: Schema.String,
  progressPreview: Schema.NullOr(Schema.String),
  breadcrumb: Schema.NullOr(Schema.String),
  progress: Schema.NullOr(JobProgress),
  backgroundJobs: Schema.NullOr(Schema.Array(BackgroundJob)),
  inbox: Schema.Array(InboxItem),
  // Added in schema version 3.
  usage: Schema.NullOr(Usage),
  profile: Schema.NullOr(Schema.String),
  routing: Schema.NullOr(Routing),
  escalation: Schema.NullOr(Escalation),
  worktree: Schema.NullOr(WorktreeInfo),
  isolation: Schema.NullOr(IsolationInfo),
  undone: Schema.NullOr(UndoneInfo),
  queue: Schema.NullOr(QueueState),
  verify: Schema.NullOr(VerifyView),
  planApproval: Schema.NullOr(PlanApproval),
  budget: BudgetView,
  // Added with job labels (--name, --tag).
  name: Schema.NullOr(Schema.String),
  tags: Schema.Array(Schema.String),
});
export type JobView = typeof JobViewSchema.Type;

/** The keys of a job in `status --json`, in output order. */
export const JOB_VIEW_KEYS = Object.keys(JobViewSchema.fields);

/** The queue state of `job` in the queue of its workspace. */
export function queueStateOf(job: { readonly id: string }, queue: QueueFile): QueueState | null {
  const queued = queue.items.filter((item) => item.status === "queued").length;
  if (queue.runner === job.id) return { runner: true, itemId: null, itemStatus: null, position: null, queued };
  const index = queue.items.findIndex((item) => item.jobId === job.id);
  const item = queue.items[index];
  return item ? { runner: false, itemId: item.id, itemStatus: item.status, position: index + 1, queued } : null;
}

const verifyViewOf = (job: EnrichedJob): VerifyView | null => {
  const { verify } = job;
  if (!verify) return null;
  const state: VerifyState = verify.passed === null ? "pending" : verify.passed ? "passed" : "failed";
  return { cmd: verify.cmd, state, passed: verify.passed, attempts: verify.attempts, retries: Math.max(verify.attempts - 1, 0) };
};

const budgetViewOf = (job: EnrichedJob): BudgetView => {
  const spentUSD = job.usage?.costUSD ?? job.progress?.costUSD ?? null;
  const max = job.limits?.maxCostUSD;
  return {
    limits: job.limits ?? null,
    warnings: job.limitWarnings ?? [],
    stopReason: job.stopReason ?? null,
    stopKind: watchdogStopKind(job.stopReason),
    spentUSD,
    remainingUSD: max === undefined || spentUSD === null ? null : Math.max(max - spentUSD, 0),
  };
};

export function toJobView(job: EnrichedJob, workspace: string, logFile: string, queue: QueueState | null = null): JobView {
  const routing = job.routing ?? null;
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
    usage: job.usage ?? null,
    profile: routing?.profile ?? job.request?.profile ?? null,
    routing,
    escalation: routing?.escalation ?? null,
    worktree: job.worktree ?? null,
    isolation: job.isolation ?? null,
    undone: job.undone ?? null,
    queue,
    verify: verifyViewOf(job),
    planApproval: job.planApproval ?? null,
    budget: budgetViewOf(job),
    name: job.name ?? null,
    tags: job.tags ?? [],
  };
}
