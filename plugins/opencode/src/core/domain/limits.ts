import { Schema } from "effect";
import { WATCHDOG_KINDS } from "../../lib/jobs.ts";

/** The watchdog limits of one task (`job.limits`). */
export const Limits = Schema.Struct({
  maxCostUSD: Schema.optional(Schema.Number),
  maxSteps: Schema.optional(Schema.Number),
  maxFiles: Schema.optional(Schema.Number),
  maxLines: Schema.optional(Schema.Number),
  timeoutMs: Schema.optional(Schema.Number),
});
export type Limits = typeof Limits.Type;

/** A watchdog stop reason starts with its kind: "budget: ...", "size: ...", "timeout: ...". */
export const WatchdogKind = Schema.Literals(WATCHDOG_KINDS);
export type WatchdogKind = typeof WatchdogKind.Type;

export { watchdogStopKind } from "../../lib/jobs.ts";

/** What `dailyBudget(workspace)` reports before new work starts. */
export interface DailyBudget {
  readonly dailyUSD: number | null;
  readonly spentUSD: number;
  readonly reason: string | null;
}
