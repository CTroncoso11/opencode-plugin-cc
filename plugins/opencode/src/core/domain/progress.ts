import { Schema } from "effect";
import { TokenTotals } from "./usage.ts";

/** Live progress of a running task (`job.progress`). */
export const JobProgress = Schema.Struct({
  updatedAt: Schema.String,
  steps: Schema.NullOr(Schema.Number),
  tool: Schema.NullOr(Schema.String),
  files: Schema.NullOr(Schema.Array(Schema.String)),
  tokens: Schema.NullOr(TokenTotals),
  costUSD: Schema.NullOr(Schema.Number),
});
export type JobProgress = typeof JobProgress.Type;

/** A shell, subagent or media job a session runs in the background (`job.backgroundJobs`). */
export const BackgroundJob = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  title: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.Number),
  completedAt: Schema.NullOr(Schema.Number),
  message: Schema.NullOr(Schema.String),
});
export type BackgroundJob = typeof BackgroundJob.Type;
