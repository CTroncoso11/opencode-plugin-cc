import { Schema } from "effect";
import { InboxItem, WAITING_STATUS } from "./inbox.ts";
import { VerifyView, type JobView } from "./job-view.ts";
import { TokenTotals } from "./usage.ts";
import { WorktreeInfo } from "./worktree.ts";

export const AGENT_RESULT_SCHEMA_VERSION = 1;

const AGENT_STATUSES = ["completed", "failed", "cancelled", "waiting", "running", "unknown"] as const;

export const AgentStatus = Schema.Literals(AGENT_STATUSES);
export type AgentStatus = typeof AgentStatus.Type;

/**
 * What the wrapper agents return with `--json` and `agent-result --json` prints:
 * one record a Workflow script can parse without reading the Markdown report.
 */
export const AgentResult = Schema.Struct({
  schemaVersion: Schema.Literal(AGENT_RESULT_SCHEMA_VERSION),
  jobId: Schema.String,
  /** The job finished and succeeded. */
  ok: Schema.Boolean,
  status: AgentStatus,
  /** The exit code the report command ends with (0 ok, 1 failed or cancelled, 5 waiting, 6 budget). */
  exitCode: Schema.Number,
  title: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  tags: Schema.Array(Schema.String),
  model: Schema.NullOr(Schema.String),
  agent: Schema.NullOr(Schema.String),
  workspace: Schema.String,
  /** OpenCode's final answer, or the error of a failed job; null while it runs. */
  summary: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  files: Schema.Array(Schema.String),
  diffStat: Schema.NullOr(Schema.String),
  costUSD: Schema.NullOr(Schema.Number),
  steps: Schema.NullOr(Schema.Number),
  tokens: Schema.NullOr(TokenTotals),
  elapsedMs: Schema.NullOr(Schema.Number),
  verify: Schema.NullOr(VerifyView),
  /** The isolated worktree of the job and what happened to it (pending, applied, discarded, undone, published). */
  worktree: Schema.NullOr(Schema.Struct({ ...WorktreeInfo.fields, state: Schema.NullOr(Schema.String) })),
  /** Questions and permission requests the job waits on. */
  waiting: Schema.Array(InboxItem),
  reportFile: Schema.NullOr(Schema.String),
});
export type AgentResult = typeof AgentResult.Type;

export const AGENT_RESULT_KEYS = Object.keys(AgentResult.fields);

const STATUS_BY_NAME: Readonly<Record<string, AgentStatus>> = {
  completed: "completed", failed: "failed", cancelled: "cancelled", running: "running", queued: "running", pending: "running",
  [WAITING_STATUS]: "waiting",
};

/** The agent status of a job status; an unrecognised status is `unknown`. */
export const agentStatusOf = (status: string | null): AgentStatus => (status === null ? "unknown" : STATUS_BY_NAME[status] ?? "unknown");

export interface AgentResultInput {
  readonly view: JobView;
  readonly summary: string | null;
  readonly exitCode: number;
  readonly reportFile: string | null;
}

export function agentResultOf({ view, summary, exitCode, reportFile }: AgentResultInput): AgentResult {
  const status = agentStatusOf(view.status);
  return {
    schemaVersion: AGENT_RESULT_SCHEMA_VERSION,
    jobId: view.id,
    ok: status === "completed",
    status,
    exitCode,
    title: view.title,
    name: view.name,
    tags: view.tags,
    model: view.model,
    agent: view.agent,
    workspace: view.workspace,
    summary,
    error: view.errorMessage,
    files: view.filesChanged?.files ?? [],
    diffStat: view.filesChanged?.stat ?? null,
    costUSD: view.usage?.costUSD ?? view.progress?.costUSD ?? null,
    steps: view.usage?.steps ?? null,
    tokens: view.usage?.tokens ?? null,
    elapsedMs: view.elapsedMs,
    verify: view.verify,
    worktree: view.worktree ? { ...view.worktree, state: view.isolation?.state ?? null } : null,
    waiting: view.inbox,
    reportFile,
  };
}
