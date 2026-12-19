// The runner of step hooks (registry and contract: src/lib/step-hooks.ts).

import { Effect } from "effect";
import { listStepHooks, wantsEvent } from "../lib/step-hooks.ts";
import type { JobContext } from "./domain/hooks.ts";
import type { StepEvent } from "./domain/step-events.ts";
import { callHook } from "./job-hooks.ts";

/**
 * Run every hook that wants the event, one after another. A hook that fails is
 * logged on the job and the others still run. An interruption stops the rest.
 */
export const runStepEvent = (event: StepEvent, ctx: JobContext): Effect.Effect<void> =>
  Effect.forEach(listStepHooks().filter((hook) => wantsEvent(hook, event)), (hook) =>
    callHook(() => hook.onStep(event, ctx)).pipe(
      Effect.catch((failure) => Effect.sync(() => ctx.log(`[step-hook] ${hook.id} failed on ${event._tag}: ${failure.message}`))),
    ), { discard: true });

/** runStepEvent for promise-based callers; it never rejects. */
export const runStepEventPromise = (event: StepEvent, ctx: JobContext): Promise<void> => Effect.runPromise(runStepEvent(event, ctx));
