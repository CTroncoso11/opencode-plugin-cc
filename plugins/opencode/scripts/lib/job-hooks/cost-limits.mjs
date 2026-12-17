// Watchdogs for task runs: --max-cost, --max-steps, the daily budget,
// --max-files, --max-lines and --timeout. The timeout is checked on each
// progress poll, so it cannot fire after OpenCode has answered.

import { extendOptions } from "../args.mjs";
import { registerJobHook } from "../job-hooks.mjs";
import { getConfig } from "../config.mjs";
import { findJob } from "../job-control.mjs";
import { usageForSession } from "../usage.mjs";
import {
  LIMIT_FLAGS, validateLimitFlags, resolveLimits, measureChanges, limitBreaches, timeoutReason, dailyBudget,
} from "../limits.mjs";

const TIMEOUT_GRACE_MS = 60_000;

for (const command of ["task", "run"]) extendOptions(command, { valueOptions: LIMIT_FLAGS, validate: validateLimitFlags });

const watchInterval = () => Number(process.env.OPENCODE_WATCHDOG_INTERVAL_MS ?? 10_000);
const runs = new WeakMap();

const watchesUsage = (watch) => Boolean(watch.limits.maxCostUSD || watch.limits.maxSteps || watch.dailyUSD);
const watchesSize = (watch) => Boolean(watch.limits.maxFiles || watch.limits.maxLines);

/**
 * @param {import("../job-hooks.mjs").JobContext} ctx
 * @param {object} watch
 */
const changesOf = (ctx, watch) => measureChanges({
  directory: ctx.directory, before: ctx.job.worktreeBefore, client: ctx.client, sessionId: ctx.sessionId, sinceMs: watch.sinceMs,
});

/**
 * What the run has used and changed so far, for the limits it watches.
 * @param {import("../job-hooks.mjs").JobContext} ctx
 * @param {object} watch
 */
async function observe(ctx, watch) {
  const usage = watchesUsage(watch) ? await usageForSession(ctx.client, ctx.sessionId, watch.sinceMs) : null;
  const size = watchesSize(watch) ? await changesOf(ctx, watch) : null;
  return { usage, size, dailyUSD: watch.dailyUSD, spentBeforeUSD: watch.spentBeforeUSD };
}

registerJobHook({
  id: "cost-limits",

  onBeforePrompt(ctx) {
    const limits = resolveLimits(ctx.options.flags ?? {}, getConfig(ctx.workspace));
    const budget = dailyBudget(ctx.workspace);
    const watch = {
      limits,
      dailyUSD: budget.dailyUSD,
      spentBeforeUSD: budget.spentUSD,
      sinceMs: ctx.options.resumeSessionId ? Date.now() : 0,
      startedAt: Date.now(),
      checkedAt: Date.now(),
    };
    runs.set(ctx, watch);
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
    let seen;
    try {
      seen = await observe(ctx, watch);
    } catch (error) {
      ctx.log(`[watchdog] check skipped: ${error.message}`);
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
    const size = watchesSize(watch) ? job?.filesChanged ?? await changesOf(ctx, watch).catch(() => null) : null;
    const warnings = limitBreaches(watch.limits, { usage: job?.usage ?? null, size, dailyUSD: watch.dailyUSD, spentBeforeUSD: watch.spentBeforeUSD });
    if (warnings.length > 0) {
      ctx.update({ limitWarnings: warnings });
      ctx.log(`[watchdog] limits passed: ${warnings.join("; ")}`);
    }
  },
});
