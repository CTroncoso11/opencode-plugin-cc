import { Schema } from "effect";
import { TokenCounts, TokenTotals } from "./usage.ts";

/** One line of a workspace's audit.jsonl: a finished job, or a stop review gate run. */
export const AuditEntry = Schema.Struct({
  ts: Schema.String,
  jobId: Schema.NullOr(Schema.String),
  type: Schema.NullOr(Schema.String),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  workspace: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  agent: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(Schema.String),
  stopReason: Schema.optional(Schema.NullOr(Schema.String)),
  costUSD: Schema.Number,
  tokens: Schema.NullOr(TokenTotals),
  steps: Schema.NullOr(Schema.Number),
  files: Schema.Array(Schema.String),
  durationMs: Schema.NullOr(Schema.Number),
  parentJobId: Schema.optional(Schema.NullOr(Schema.String)),
  opencodeSessionId: Schema.NullOr(Schema.String),
});
export type AuditEntry = typeof AuditEntry.Type;

const Text = Schema.optional(Schema.NullOr(Schema.String));

/**
 * An audit line as readers see it, from any companion version or a hand
 * edit: only `ts` is required. `costUSD` is kept as written and counted like
 * the daily budget counts it.
 */
export const AuditLine = Schema.Struct({
  ts: Schema.String,
  jobId: Text,
  outcome: Text,
  model: Text,
  workspace: Text,
  costUSD: Schema.optional(Schema.Unknown),
  tokens: Schema.optional(Schema.NullOr(TokenCounts)),
});
export type AuditLine = typeof AuditLine.Type;

export interface AuditFilter {
  readonly workspace?: string;
  readonly sinceMs?: number;
  readonly untilMs?: number;
}
