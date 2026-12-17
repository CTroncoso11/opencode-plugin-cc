// Live progress for status, the session's background jobs, and a light prune
// of old jobs after each task run.

import { registerJobHook } from "../job-hooks.mjs";
import { collectProgress, fetchBackgroundJobs, mergeBackgroundJobs, messageReader, progressFromUsage } from "../progress.mjs";
import { findJob } from "../job-control.mjs";
import { autoPrune } from "../prune.mjs";

const PROGRESS_INTERVAL_MS = Number(process.env.OPENCODE_PROGRESS_INTERVAL_MS) || 2_000;

function runtimeState(ctx) {
  ctx.runtime ??= {
    readMessages: messageReader(ctx.client, ctx.sessionId, ctx.options.resumeSessionId ? Date.now() : 0),
    measuredAt: 0, message: null, timer: null, running: null, dirty: false, done: false,
  };
  return ctx.runtime;
}

function save(ctx, { progress, backgroundJobs }) {
  ctx.update(backgroundJobs ? { progress, backgroundJobs: mergeBackgroundJobs(ctx.job.backgroundJobs, backgroundJobs) } : { progress });
}

async function measure(ctx) {
  const state = runtimeState(ctx);
  state.measuredAt = Date.now();
  state.dirty = false;
  try {
    const measured = await collectProgress(ctx.client, ctx.sessionId, {
      readMessages: state.readMessages, message: state.message, directory: ctx.directory,
    });
    if (!ctx.signal.aborted && !state.done) save(ctx, measured);
  } catch (error) {
    ctx.log(`[progress] not measured: ${error.message}`);
  }
}

// One measurement at a time, at most every PROGRESS_INTERVAL_MS, and off the
// wait loop's path; activity during a measurement is measured after it.
function schedule(ctx) {
  const state = runtimeState(ctx);
  if (state.done || state.timer || state.running) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    state.running = measure(ctx).finally(() => {
      state.running = null;
      if (state.dirty) schedule(ctx);
    });
  }, Math.max(0, state.measuredAt + PROGRESS_INTERVAL_MS - Date.now()));
  state.timer.unref();
}

// The recorded outcome when there is one, so the final progress matches the
// report; else one last measurement. Progress that cannot be measured is cleared.
async function finalProgress(ctx, state) {
  const recorded = findJob(ctx.workspace, ctx.job.id);
  if (recorded?.usage) {
    const progress = progressFromUsage(recorded.usage, recorded.filesChanged?.files ?? null);
    return { progress, backgroundJobs: await fetchBackgroundJobs(ctx.client, ctx.sessionId) };
  }
  const measured = await collectProgress(ctx.client, ctx.sessionId, { readMessages: state.readMessages, directory: ctx.directory });
  return measured.progress.steps == null ? { ...measured, progress: null } : measured;
}

registerJobHook({
  id: "runtime",
  onBeforePrompt(ctx) {
    runtimeState(ctx);
  },
  onProgress(ctx, snapshot) {
    const state = runtimeState(ctx);
    if (snapshot?.message) state.message = snapshot.message;
    state.dirty = true;
    schedule(ctx);
  },
  async onAfterRun(ctx) {
    const state = runtimeState(ctx);
    state.done = true;
    clearTimeout(state.timer);
    await state.running;
    try {
      save(ctx, await finalProgress(ctx, state));
    } catch (error) {
      ctx.log(`[progress] final progress not saved: ${error.message}`);
    }
    autoPrune(ctx.workspace);
  },
});
