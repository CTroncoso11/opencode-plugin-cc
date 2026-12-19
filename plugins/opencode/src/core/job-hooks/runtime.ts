// Live progress for status, and the session's background jobs (the
// registration is in src/lib/job-hooks/runtime.ts). A measurement runs on its
// own fiber, one at a time and at most every PROGRESS_INTERVAL_MS, so it is
// never on the wait loop's path; activity during a measurement is measured after it.

import { Clock, Duration, Effect, Fiber } from "effect";
import { findJob } from "../../lib/job-control.ts";
import { isRecord, isStringArray, numberOrNull } from "../../lib/json.ts";
import { mergeBackgroundJobs, progressFromUsage, type MeasuredProgress } from "../../lib/progress.ts";
import { autoPrune } from "../../lib/prune.ts";
import type { JobContext, ProgressSnapshot } from "../domain/hooks.ts";
import { messageOf, type OpenCodeError } from "../errors.ts";
import { collectProgress, fetchBackgroundJobs, messageReader } from "../opencode/progress.ts";
import { request } from "../opencode/request.ts";
import { promiseMessages } from "../opencode/usage.ts";

const PROGRESS_INTERVAL_MS = Number(process.env["OPENCODE_PROGRESS_INTERVAL_MS"]) || 2_000;

interface RuntimeState {
  readonly readMessages: Effect.Effect<unknown[], OpenCodeError>;
  measuredAt: number;
  message: unknown;
  /** A measurement fiber is waiting or measuring. */
  scheduled: boolean;
  worker: Fiber.Fiber<void> | null;
  dirty: boolean;
  done: boolean;
}

type Saved = Omit<MeasuredProgress, "progress"> & { readonly progress: MeasuredProgress["progress"] | null };

const states = new WeakMap<JobContext, RuntimeState>();

const progressSource = (ctx: JobContext) => ({
  listJobs: (sessionId: string) => request(() => ctx.client.listJobs(sessionId)),
  messages: promiseMessages(ctx.client),
});

const runtimeState = (ctx: JobContext, since: number) =>
  Effect.gen(function* () {
    const known = states.get(ctx);
    if (known) return known;
    const state: RuntimeState = {
      readMessages: yield* messageReader(promiseMessages(ctx.client), ctx.sessionId, since),
      measuredAt: 0, message: null, scheduled: false, worker: null, dirty: false, done: false,
    };
    states.set(ctx, state);
    return state;
  });

/** The state of a run whose hooks started it; one that never started is created now. */
const stateOf = (ctx: JobContext) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) => runtimeState(ctx, ctx.options.resumeSessionId ? now : 0));

export const prepareRuntime = (ctx: JobContext): Effect.Effect<void> => Effect.asVoid(stateOf(ctx));

const save = (ctx: JobContext, { progress, backgroundJobs }: Saved): void => {
  ctx.update(backgroundJobs ? { progress, backgroundJobs: mergeBackgroundJobs(ctx.job.backgroundJobs, backgroundJobs) } : { progress });
};

const measure = (ctx: JobContext, state: RuntimeState) =>
  Effect.gen(function* () {
    state.measuredAt = yield* Clock.currentTimeMillis;
    state.dirty = false;
    const measured = yield* collectProgress(progressSource(ctx), ctx.sessionId, { message: state.message, directory: ctx.directory }, state.readMessages);
    if (!ctx.signal.aborted && !state.done) save(ctx, measured);
  }).pipe(Effect.catchDefect((defect) => Effect.sync(() => ctx.log(`[progress] not measured: ${messageOf(defect)}`))));

const measureLoop = (ctx: JobContext, state: RuntimeState): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (;;) {
      const now = yield* Clock.currentTimeMillis;
      yield* Effect.sleep(Duration.millis(Math.max(0, state.measuredAt + PROGRESS_INTERVAL_MS - now)));
      yield* measure(ctx, state);
      if (!state.dirty) return;
    }
  }).pipe(Effect.ensuring(Effect.sync(() => {
    state.scheduled = false;
    state.worker = null;
  })));

/** Note a progress poll and start a measurement unless one is waiting or running. */
export const noteProgress = (ctx: JobContext, snapshot: ProgressSnapshot): Effect.Effect<void> =>
  Effect.gen(function* () {
    const state = yield* stateOf(ctx);
    if (snapshot.message) state.message = snapshot.message;
    state.dirty = true;
    if (state.done || state.scheduled) return;
    state.scheduled = true;
    state.worker = yield* Effect.forkDetach(measureLoop(ctx, state));
  });

/** The steps, tokens and cost a finished job recorded, when it has them. */
function recordedUsage(value: unknown) {
  if (!isRecord(value) || typeof value["steps"] !== "number" || typeof value["costUSD"] !== "number") return null;
  const tokens = value["tokens"];
  if (!isRecord(tokens)) return null;
  const count = (key: string): number => numberOrNull(tokens[key]) ?? 0;
  return {
    steps: value["steps"],
    costUSD: value["costUSD"],
    tokens: { input: count("input"), output: count("output"), reasoning: count("reasoning"), cacheRead: count("cacheRead"), cacheWrite: count("cacheWrite") },
  };
}

// The recorded outcome when there is one, so the final progress matches the
// report; else one last measurement. Progress that cannot be measured is cleared.
const finalProgress = (ctx: JobContext, state: RuntimeState) =>
  Effect.gen(function* () {
    const recorded = findJob(ctx.workspace, ctx.job.id);
    const usage = recordedUsage(recorded?.["usage"]);
    if (usage) {
      const changed = recorded?.["filesChanged"];
      const files = isRecord(changed) && isStringArray(changed["files"]) ? changed["files"] : null;
      const backgroundJobs = yield* fetchBackgroundJobs(progressSource(ctx), ctx.sessionId);
      const saved: Saved = { progress: progressFromUsage(usage, files), backgroundJobs };
      return saved;
    }
    const measured = yield* collectProgress(progressSource(ctx), ctx.sessionId, { directory: ctx.directory }, state.readMessages);
    const saved: Saved = measured.progress.steps == null ? { ...measured, progress: null } : measured;
    return saved;
  });

/** Stop measuring, save the final progress and prune old jobs lightly. */
export const finishRuntime = (ctx: JobContext): Effect.Effect<void> =>
  Effect.gen(function* () {
    const state = yield* stateOf(ctx);
    state.done = true;
    if (state.worker) yield* Fiber.interrupt(state.worker);
    yield* finalProgress(ctx, state).pipe(
      Effect.map((saved) => save(ctx, saved)),
      Effect.catchDefect((defect) => Effect.sync(() => ctx.log(`[progress] final progress not saved: ${messageOf(defect)}`))),
    );
    autoPrune(ctx.workspace);
  });
