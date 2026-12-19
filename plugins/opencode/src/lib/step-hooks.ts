// Step hooks: packs follow every step of a task run (step start and end,
// tool calls, files changed, tokens, timings) without editing the runner.
// Register from src/lib/job-hooks/<pack>.ts. No Effect import at load time.

import type { JobContext } from "../core/domain/hooks.ts";
import type { StepEvent, StepEventTag } from "../core/domain/step-events.ts";

export type { StepEvent, StepEventTag };

export interface StepHook {
  readonly id: string;
  /** The events the hook wants; every event when unset. */
  readonly events?: ReadonlyArray<StepEventTag>;
  /**
   * Called in registration order and awaited, one event at a time. A hook
   * that throws is logged and the run goes on; stop the run with ctx.abort.
   */
  readonly onStep: (event: StepEvent, ctx: JobContext) => unknown;
}

const hooks = new Map<string, StepHook>();

/** Register a step hook, or replace the hook with the same id. */
export function registerStepHook(hook: StepHook): void {
  if (!hook?.id || typeof hook.onStep !== "function") throw new TypeError("A step hook needs an id and an onStep function.");
  hooks.set(hook.id, hook);
}

export function unregisterStepHook(id: string): boolean {
  return hooks.delete(id);
}

export function listStepHooks(): StepHook[] {
  return [...hooks.values()];
}

/** Whether the hook asked for this event. */
export const wantsEvent = (hook: StepHook, event: StepEvent): boolean => !hook.events || hook.events.includes(event._tag);

/**
 * Run every hook that wants the event; a failing hook is logged. A promise
 * facade of runStepEvent in src/core/step-hooks.ts that never rejects.
 */
export function runStepHooks(event: StepEvent, ctx: JobContext): Promise<void> {
  return import("../core/step-hooks.ts").then(({ runStepEventPromise }) => runStepEventPromise(event, ctx));
}
