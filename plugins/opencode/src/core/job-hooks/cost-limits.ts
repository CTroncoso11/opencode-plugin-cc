// Watchdogs for task runs: --max-files, --max-lines and --timeout (the
// registration is in src/lib/job-hooks/cost-limits.ts). The timeout is
// checked on each progress poll, so it cannot fire after OpenCode has answered.

import { Clock, Effect } from "effect";
import { getConfig } from "../../lib/config.ts";
import { findJob } from "../../lib/job-control.ts";
import {
  changeSizeOf, dailyBudget, limitBreaches, resolveLimits, runUsageOf, timeoutReason, watchIntervalMs, type ChangeSize,
} from "../../lib/limits.ts";
import { jobChanges } from "../../lib/session-diff.ts";
import type { JobContext, RunResult } from "../domain/hooks.ts";
import type { Limits } from "../domain/limits.ts";
import { attemptPromise } from "../errors.ts";

const TIMEOUT_GRACE_MS = 60_000;

interface Watch {
  readonly limits: Limits;
  readonly dailyUSD: number | null;
  readonly spentBeforeUSD: number;
  readonly sinceMs: number;
  readonly startedAt: number;
  checkedAt: number;
}

const runs = new WeakMap<JobContext, Watch>();

const watchesSize = (watch: Watch): boolean => Boolean(watch.limits.maxFiles || watch.limits.maxLines);

const changesOf = (ctx: JobContext, watch: Watch) =>
  attemptPromise(async (): Promise<ChangeSize | null> => {
    const changes: unknown = await jobChanges({
      directory: ctx.directory, before: ctx.job.worktreeBefore ?? null, client: ctx.client, sessionId: ctx.sessionId, sinceMs: watch.sinceMs,
    });
    return changeSizeOf(changes);
  });

/** Resolve the run's limits from the flags and the settings, record them, and extend the prompt timeout. */
export const startWatch = (ctx: JobContext) =>
  Effect.gen(function* () {
    const limits = resolveLimits(ctx.options.flags ?? {}, getConfig(ctx.workspace));
    const budget = dailyBudget(ctx.workspace);
    const now = yield* Clock.currentTimeMillis;
    runs.set(ctx, {
      limits,
      dailyUSD: budget.dailyUSD,
      spentBeforeUSD: budget.spentUSD,
      sinceMs: ctx.options.resumeSessionId ? now : 0,
      startedAt: now,
      checkedAt: now,
    });
    if (Object.keys(limits).length > 0) ctx.update({ limits });
    if (limits.timeoutMs) ctx.timeoutMs = limits.timeoutMs + TIMEOUT_GRACE_MS;
  });

/** On each progress poll: stop the run past its timeout, or when the changes grew past --max-files or --max-lines. */
export const checkLimits = (ctx: JobContext) =>
  Effect.gen(function* () {
    const watch = runs.get(ctx);
    if (!watch) return;
    const now = yield* Clock.currentTimeMillis;
    if (watch.limits.timeoutMs && now - watch.startedAt > watch.limits.timeoutMs) {
      ctx.abort(timeoutReason(watch.limits.timeoutMs));
      return;
    }
    if (!watchesSize(watch) || now - watch.checkedAt < watchIntervalMs()) return;
    watch.checkedAt = now;
    const size = yield* changesOf(ctx, watch).pipe(
      Effect.catch((failure) => Effect.sync(() => {
        ctx.log(`[watchdog] check skipped: ${failure.message}`);
        return undefined;
      })),
    );
    if (size === undefined) return;
    const [reason] = limitBreaches(watch.limits, { size });
    if (reason) ctx.abort(reason);
  });

/** Report the limits a finished run passed (the cost, step and daily limits are enforced by the budget watch). */
export const reportLimits = (ctx: JobContext, result: RunResult) =>
  Effect.gen(function* () {
    const watch = runs.get(ctx);
    if (!result.ok || !watch) return;
    const job = findJob(ctx.workspace, ctx.job.id);
    const recorded = watchesSize(watch) ? changeSizeOf(job?.["filesChanged"]) : null;
    const size = !watchesSize(watch) ? null : recorded ?? (yield* changesOf(ctx, watch).pipe(Effect.orElseSucceed(() => null)));
    const usage = runUsageOf(job?.["usage"]);
    const warnings = limitBreaches(watch.limits, { usage, size, dailyUSD: watch.dailyUSD, spentBeforeUSD: watch.spentBeforeUSD });
    if (warnings.length > 0) {
      ctx.update({ limitWarnings: warnings });
      ctx.log(`[watchdog] limits passed: ${warnings.join("; ")}`);
    }
  });
