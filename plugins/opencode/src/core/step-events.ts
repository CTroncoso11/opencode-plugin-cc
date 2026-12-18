// Streams the per-step events of a task run to the step hooks
// (src/lib/step-hooks.ts): the session's server events, turned into
// StepEvents by the pure tracker in domain/step-events.ts.

import { Clock, Effect, Exit, Stream } from "effect";
import { listStepHooks, runStepHooks } from "../lib/step-hooks.ts";
import type { CompanionClient } from "../lib/opencode-server.ts";
import type { JobContext } from "./domain/hooks.ts";
import { initialStepState, STEP_EVENT_TYPES, StepEvent, trackStep } from "./domain/step-events.ts";
import { OpenCode } from "./services/OpenCode.ts";

export interface StepRun {
  readonly jobId: string;
  readonly sessionId: string;
}

/** The step events of raw server events; `Clock` times an event without its own time. */
export const stepEventStream = <E, R>(events: Stream.Stream<unknown, E, R>, run: StepRun): Stream.Stream<StepEvent, E, R> =>
  events.pipe(Stream.mapAccumEffect(() => initialStepState, (state, raw) =>
    Effect.map(Clock.currentTimeMillis, (now) => trackStep(state, raw, run, now))));

const dispatch = (ctx: JobContext) => (event: StepEvent) => Effect.promise(() => runStepHooks(event, ctx));

/** Follow the session's steps until interrupted; a dropped event stream ends it quietly. */
const followSteps = (ctx: JobContext, client: CompanionClient, run: StepRun) =>
  Effect.gen(function* () {
    const events = (yield* OpenCode).sessionEvents(client, run.sessionId, STEP_EVENT_TYPES);
    yield* stepEventStream(events, run).pipe(Stream.runForEach(dispatch(ctx)), Effect.ignore);
  });

/**
 * Run `body` (the prompt) with the step hooks: RunStarted, the steps while it
 * runs, then RunEnded on every ending. Without a step hook, `body` runs alone.
 */
export const withStepEvents = <A, E, R>(ctx: JobContext, client: CompanionClient, body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | OpenCode> =>
  Effect.suspend((): Effect.Effect<A, E, R | OpenCode> => {
    if (listStepHooks().length === 0) return body;
    const run: StepRun = { jobId: ctx.job.id, sessionId: ctx.sessionId };
    return Effect.scoped(Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      yield* dispatch(ctx)(StepEvent.RunStarted({ ...run, at: startedAt }));
      yield* Effect.forkScoped(followSteps(ctx, client, run));
      return yield* body.pipe(Effect.onExit((exit) => Effect.flatMap(Clock.currentTimeMillis, (at) =>
        dispatch(ctx)(StepEvent.RunEnded({ ...run, at, ok: Exit.isSuccess(exit), durationMs: Math.max(0, at - startedAt) })))));
    }));
  });
