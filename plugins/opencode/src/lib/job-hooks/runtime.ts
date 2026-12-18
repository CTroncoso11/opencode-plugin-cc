// Live progress for status, the session's background jobs, and a light prune
// of old jobs after each task run.

import type { JobContext } from "../../core/domain/hooks.ts";
import { messageOf } from "../errors.ts";
import { findJob } from "../job-control.ts";
import { registerJobHook } from "../job-hooks.ts";
import { isRecord, isStringArray } from "../json.ts";
import { collectProgress, fetchBackgroundJobs, mergeBackgroundJobs, messageReader, progressFromUsage, type MeasuredProgress } from "../progress.ts";
import { autoPrune } from "../prune.ts";

const PROGRESS_INTERVAL_MS = Number(process.env["OPENCODE_PROGRESS_INTERVAL_MS"]) || 2_000;

interface RuntimeState {
  readonly readMessages: () => Promise<unknown[]>;
  measuredAt: number;
  message: unknown;
  timer: NodeJS.Timeout | null;
  running: Promise<void> | null;
  dirty: boolean;
  done: boolean;
}

type Saved = Omit<MeasuredProgress, "progress"> & { readonly progress: MeasuredProgress["progress"] | null };

const states = new WeakMap<JobContext, RuntimeState>();

function runtimeState(ctx: JobContext): RuntimeState {
  let state = states.get(ctx);
  if (!state) {
    state = {
      readMessages: messageReader(ctx.client, ctx.sessionId, ctx.options.resumeSessionId ? Date.now() : 0),
      measuredAt: 0, message: null, timer: null, running: null, dirty: false, done: false,
    };
    states.set(ctx, state);
  }
  return state;
}

function save(ctx: JobContext, { progress, backgroundJobs }: Saved): void {
  ctx.update(backgroundJobs ? { progress, backgroundJobs: mergeBackgroundJobs(ctx.job.backgroundJobs, backgroundJobs) } : { progress });
}

async function measure(ctx: JobContext): Promise<void> {
  const state = runtimeState(ctx);
  state.measuredAt = Date.now();
  state.dirty = false;
  try {
    const measured = await collectProgress(ctx.client, ctx.sessionId, {
      readMessages: state.readMessages, message: state.message, directory: ctx.directory,
    });
    if (!ctx.signal.aborted && !state.done) save(ctx, measured);
  } catch (error) {
    ctx.log(`[progress] not measured: ${messageOf(error)}`);
  }
}

// One measurement at a time, at most every PROGRESS_INTERVAL_MS, and off the
// wait loop's path; activity during a measurement is measured after it.
function schedule(ctx: JobContext): void {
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

/** The steps, tokens and cost a finished job recorded, when it has them. */
function recordedUsage(value: unknown) {
  if (!isRecord(value) || typeof value["steps"] !== "number" || typeof value["costUSD"] !== "number") return null;
  const tokens = value["tokens"];
  if (!isRecord(tokens)) return null;
  const count = (key: string): number => {
    const n = tokens[key];
    return typeof n === "number" ? n : 0;
  };
  return {
    steps: value["steps"],
    costUSD: value["costUSD"],
    tokens: { input: count("input"), output: count("output"), reasoning: count("reasoning"), cacheRead: count("cacheRead"), cacheWrite: count("cacheWrite") },
  };
}

// The recorded outcome when there is one, so the final progress matches the
// report; else one last measurement. Progress that cannot be measured is cleared.
async function finalProgress(ctx: JobContext, state: RuntimeState): Promise<Saved> {
  const recorded = findJob(ctx.workspace, ctx.job.id);
  const usage = recordedUsage(recorded?.["usage"]);
  if (usage) {
    const changed = recorded?.["filesChanged"];
    const files = isRecord(changed) && isStringArray(changed["files"]) ? changed["files"] : null;
    return { progress: progressFromUsage(usage, files), backgroundJobs: await fetchBackgroundJobs(ctx.client, ctx.sessionId) };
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
    if (snapshot.message) state.message = snapshot.message;
    state.dirty = true;
    schedule(ctx);
  },
  async onAfterRun(ctx) {
    const state = runtimeState(ctx);
    state.done = true;
    if (state.timer) clearTimeout(state.timer);
    await state.running;
    try {
      save(ctx, await finalProgress(ctx, state));
    } catch (error) {
      ctx.log(`[progress] final progress not saved: ${messageOf(error)}`);
    }
    autoPrune(ctx.workspace);
  },
});
