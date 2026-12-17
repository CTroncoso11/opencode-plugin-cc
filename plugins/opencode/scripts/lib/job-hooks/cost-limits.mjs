// Watchdogs for task runs: --max-cost, --max-steps, the daily budget,
// --max-files, --max-lines and --timeout. Failed runs keep their usage.

import { extendOptions } from "../args.mjs";
import { registerJobHook } from "../job-hooks.mjs";
import { getConfig } from "../config.mjs";
import { findJob } from "../job-control.mjs";
import { worktreeChanges } from "../git.mjs";
import { usageForSession } from "../usage.mjs";
import { sessionUsage, formatUSD } from "../cost.mjs";
import { formatModel } from "../opencode-server.mjs";
import { spentSince, startOfDay } from "../audit.mjs";
import {
  LIMIT_FLAGS, validateLimitFlags, resolveLimits, measureChanges, limitBreaches, timeoutReason,
} from "../limits.mjs";

const TIMEOUT_GRACE_MS = 60_000;

for (const command of ["task", "run"]) extendOptions(command, { valueOptions: LIMIT_FLAGS, validate: validateLimitFlags });

const watchInterval = () => Number(process.env.OPENCODE_WATCHDOG_INTERVAL_MS ?? 10_000);
const runs = new WeakMap();

const watchesUsage = (watch) => Boolean(watch.limits.maxCostUSD || watch.limits.maxSteps || watch.dailyUSD);
const watchesSize = (watch) => Boolean(watch.limits.maxFiles || watch.limits.maxLines);

/**
 * What the run has used and changed so far, for the limits it watches.
 * @param {import("../job-hooks.mjs").JobContext} ctx
 * @param {object} watch
 */
async function observe(ctx, watch) {
  const usage = watchesUsage(watch) ? await usageForSession(ctx.client, ctx.sessionId, watch.sinceMs) : null;
  const size = watchesSize(watch)
    ? await measureChanges({ directory: ctx.directory, before: ctx.job.worktreeBefore, client: ctx.client, sessionId: ctx.sessionId })
    : null;
  return { usage, size, dailyUSD: watch.dailyUSD, spentBeforeUSD: watch.spentBeforeUSD };
}

/**
 * The model of the session's newest assistant message, for a run that failed
 * before OpenCode answered.
 * @param {import("../job-hooks.mjs").JobContext} ctx
 * @returns {Promise<string|null>}
 */
async function lastModel(ctx) {
  try {
    const { data = [] } = await ctx.client.getMessagePage(ctx.sessionId, { limit: 10 });
    return formatModel(data.find((message) => message.type === "assistant")?.model);
  } catch {
    return null;
  }
}

registerJobHook({
  id: "cost-limits",

  onBeforePrompt(ctx) {
    const config = getConfig(ctx.workspace);
    const limits = resolveLimits(ctx.options.flags ?? {}, config);
    const dailyUSD = config.budgets?.dailyUSD > 0 ? config.budgets.dailyUSD : null;
    const watch = {
      limits,
      dailyUSD,
      spentBeforeUSD: dailyUSD ? spentSince(startOfDay()) : 0,
      sinceMs: ctx.options.resumeSessionId ? Date.now() : 0,
      checkedAt: Date.now(),
      timer: null,
    };
    runs.set(ctx, watch);
    if (Object.keys(limits).length > 0) ctx.update({ limits });
    if (dailyUSD && watch.spentBeforeUSD >= dailyUSD) {
      ctx.abort(`budget: today's spend ${formatUSD(watch.spentBeforeUSD)} already reached the daily budget of ${formatUSD(dailyUSD)}`);
      return;
    }
    if (limits.timeoutMs) {
      ctx.timeoutMs = limits.timeoutMs + TIMEOUT_GRACE_MS;
      watch.timer = setTimeout(() => ctx.abort(timeoutReason(limits.timeoutMs)), limits.timeoutMs);
      watch.timer.unref?.();
    }
  },

  async onProgress(ctx) {
    const watch = runs.get(ctx);
    if (!watch || (!watchesUsage(watch) && !watchesSize(watch))) return;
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
    clearTimeout(watch?.timer);
    if (!result.ok) {
      const job = findJob(ctx.workspace, ctx.job.id);
      const model = job?.model ?? await lastModel(ctx);
      const usage = await sessionUsage(ctx.client, ctx.sessionId, watch?.sinceMs ?? 0, model);
      const filesChanged = job?.filesChanged ?? await worktreeChanges(ctx.directory, ctx.job.worktreeBefore).catch(() => null);
      ctx.update({ ...(usage ? { usage } : {}), ...(filesChanged ? { filesChanged } : {}), ...(model ? { model } : {}) });
      return;
    }
    if (!watch) return;
    const usage = findJob(ctx.workspace, ctx.job.id)?.usage ?? null;
    const size = watchesSize(watch)
      ? await measureChanges({ directory: ctx.directory, before: ctx.job.worktreeBefore, client: ctx.client, sessionId: ctx.sessionId }).catch(() => null)
      : null;
    const warnings = limitBreaches(watch.limits, { usage, size, dailyUSD: watch.dailyUSD, spentBeforeUSD: watch.spentBeforeUSD });
    if (warnings.length > 0) {
      ctx.update({ limitWarnings: warnings });
      ctx.log(`[watchdog] limits passed: ${warnings.join("; ")}`);
    }
  },
});
