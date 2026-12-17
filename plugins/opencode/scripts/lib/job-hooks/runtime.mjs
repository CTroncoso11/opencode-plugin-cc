// Live progress for status, the session's background jobs, and a light prune
// of old jobs after each task run.

import { registerJobHook } from "../job-hooks.mjs";
import { collectProgress, fetchBackgroundJobs, mergeBackgroundJobs } from "../progress.mjs";
import { autoPrune } from "../prune.mjs";

const PROGRESS_INTERVAL_MS = Number(process.env.OPENCODE_PROGRESS_INTERVAL_MS) || 2_000;

function runtimeState(ctx) {
  ctx.runtime ??= { since: ctx.options.resumeSessionId ? Date.now() : 0, measuredAt: 0, message: null, timer: null };
  return ctx.runtime;
}

async function measure(ctx) {
  const state = runtimeState(ctx);
  state.measuredAt = Date.now();
  try {
    const { progress, backgroundJobs } = await collectProgress(ctx.client, ctx.sessionId, {
      sinceMs: state.since, message: state.message, directory: ctx.directory,
    });
    if (ctx.signal.aborted || state.done) return;
    ctx.update(backgroundJobs ? { progress, backgroundJobs: mergeBackgroundJobs(ctx.job.backgroundJobs, backgroundJobs) } : { progress });
  } catch (error) {
    ctx.log(`[progress] not measured: ${error.message}`);
  }
}

registerJobHook({
  id: "runtime",
  onBeforePrompt(ctx) {
    runtimeState(ctx);
  },
  // Measures at most every PROGRESS_INTERVAL_MS; activity inside that window
  // is measured when it ends, so status never shows a stale step.
  async onProgress(ctx, snapshot) {
    const state = runtimeState(ctx);
    if (snapshot?.message) state.message = snapshot.message;
    const wait = state.measuredAt + PROGRESS_INTERVAL_MS - Date.now();
    if (wait <= 0) return measure(ctx);
    state.timer ??= setTimeout(() => {
      state.timer = null;
      measure(ctx);
    }, wait).unref();
  },
  async onAfterRun(ctx) {
    const state = runtimeState(ctx);
    state.done = true;
    clearTimeout(state.timer);
    try {
      const backgroundJobs = await fetchBackgroundJobs(ctx.client, ctx.sessionId);
      if (backgroundJobs) ctx.update({ backgroundJobs: mergeBackgroundJobs(ctx.job.backgroundJobs, backgroundJobs) });
    } catch {
      // Background jobs are informational only.
    }
    autoPrune(ctx.workspace);
  },
});
