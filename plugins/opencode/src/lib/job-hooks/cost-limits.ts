// Watchdogs for task runs: --max-cost, --max-steps, the daily budget,
// --max-files, --max-lines and --timeout. The timeout is checked on each
// progress poll, so it cannot fire after OpenCode has answered.

import { jobChanges } from "../../../scripts/lib/session-diff.mjs";
import type { JobContext } from "../../core/domain/hooks.ts";
import type { Limits } from "../../core/domain/limits.ts";
import type { Usage } from "../../core/domain/usage.ts";
import { extendOptions } from "../args.ts";
import { getConfig } from "../config.ts";
import { messageOf } from "../errors.ts";
import { findJob } from "../job-control.ts";
import { registerJobHook } from "../job-hooks.ts";
import {
  changeSizeOf, dailyBudget, LIMIT_FLAGS, limitBreaches, resolveLimits, runUsageOf, timeoutReason, validateLimitFlags,
  type ChangeSize, type Observed,
} from "../limits.ts";
import { usageForSession } from "../usage.ts";

const TIMEOUT_GRACE_MS = 60_000;

for (const command of ["task", "run"]) extendOptions(command, { valueOptions: LIMIT_FLAGS, validate: validateLimitFlags });

const watchInterval = (): number => Number(process.env["OPENCODE_WATCHDOG_INTERVAL_MS"] ?? 10_000);

interface Watch {
  readonly limits: Limits;
  readonly dailyUSD: number | null;
  readonly spentBeforeUSD: number;
  readonly sinceMs: number;
  readonly startedAt: number;
  checkedAt: number;
}

const runs = new WeakMap<JobContext, Watch>();

const watchesUsage = (watch: Watch): boolean => Boolean(watch.limits.maxCostUSD || watch.limits.maxSteps || watch.dailyUSD);
const watchesSize = (watch: Watch): boolean => Boolean(watch.limits.maxFiles || watch.limits.maxLines);

async function changesOf(ctx: JobContext, watch: Watch): Promise<ChangeSize | null> {
  const changes: unknown = await jobChanges({
    directory: ctx.directory, before: ctx.job.worktreeBefore ?? null, client: ctx.client, sessionId: ctx.sessionId, sinceMs: watch.sinceMs,
  });
  return changeSizeOf(changes);
}

interface Seen extends Observed {
  readonly usage: Usage | null;
}

/** What the run has used and changed so far, for the limits it watches. */
async function observe(ctx: JobContext, watch: Watch): Promise<Seen> {
  const usage = watchesUsage(watch) ? await usageForSession(ctx.client, ctx.sessionId, watch.sinceMs) : null;
  const size = watchesSize(watch) ? await changesOf(ctx, watch) : null;
  return { usage, size, dailyUSD: watch.dailyUSD, spentBeforeUSD: watch.spentBeforeUSD };
}

registerJobHook({
  id: "cost-limits",

  onBeforePrompt(ctx) {
    const limits = resolveLimits(ctx.options.flags ?? {}, getConfig(ctx.workspace));
    const budget = dailyBudget(ctx.workspace);
    const now = Date.now();
    runs.set(ctx, {
      limits,
      dailyUSD: budget.dailyUSD,
      spentBeforeUSD: budget.spentUSD,
      sinceMs: ctx.options.resumeSessionId ? now : 0,
      startedAt: now,
      checkedAt: now,
    });
    if (Object.keys(limits).length > 0) ctx.update({ limits });
    if (budget.reason) {
      ctx.abort(budget.reason);
      return;
    }
    if (limits.timeoutMs) ctx.timeoutMs = limits.timeoutMs + TIMEOUT_GRACE_MS;
  },

  async onProgress(ctx) {
    const watch = runs.get(ctx);
    if (!watch) return;
    if (watch.limits.timeoutMs && Date.now() - watch.startedAt > watch.limits.timeoutMs) {
      ctx.abort(timeoutReason(watch.limits.timeoutMs));
      return;
    }
    if (!watchesUsage(watch) && !watchesSize(watch)) return;
    if (Date.now() - watch.checkedAt < watchInterval()) return;
    watch.checkedAt = Date.now();
    let seen: Seen;
    try {
      seen = await observe(ctx, watch);
    } catch (error) {
      ctx.log(`[watchdog] check skipped: ${messageOf(error)}`);
      return;
    }
    if (seen.usage) ctx.update({ usage: seen.usage });
    const [reason] = limitBreaches(watch.limits, seen);
    if (reason) ctx.abort(reason);
  },

  async onAfterRun(ctx, result) {
    const watch = runs.get(ctx);
    if (!result.ok || !watch) return;
    const job = findJob(ctx.workspace, ctx.job.id);
    const size = watchesSize(watch) ? changeSizeOf(job?.["filesChanged"]) ?? await changesOf(ctx, watch).catch(() => null) : null;
    const usage = runUsageOf(job?.["usage"]);
    const warnings = limitBreaches(watch.limits, { usage, size, dailyUSD: watch.dailyUSD, spentBeforeUSD: watch.spentBeforeUSD });
    if (warnings.length > 0) {
      ctx.update({ limitWarnings: warnings });
      ctx.log(`[watchdog] limits passed: ${warnings.join("; ")}`);
    }
  },
});
