// Lifecycle hooks for task runs: watchdogs, verification, notification, audit.
// Packs register them from src/lib/job-hooks/*.ts; with no hook registered a
// task runs as before.

import type { JobContext, JobHook, JobHookEvent, ProgressSnapshot, RunResult } from "../core/domain/hooks.ts";
import type { JobRecord } from "../core/domain/job.ts";
import type { CompanionClient } from "./opencode-server.ts";
import { upsertJob } from "./state.ts";

export type { JobContext, JobHook, JobHookEvent, ProgressSnapshot, RunResult };

const EVENTS: ReadonlyArray<JobHookEvent> = ["onBeforePrompt", "onProgress", "onAfterRun"];
const hooks = new Map<string, JobHook>();

/** Stops a task run on behalf of a hook. Its message is the stop reason. */
export class JobAbortError extends Error {
  readonly stopReason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "JobAbortError";
    this.stopReason = reason;
  }
}

/**
 * Register a hook, or replace the hook with the same id. Hooks run in
 * registration order, `late` hooks after the others, and are awaited. A hook that throws fails the job. An
 * onAfterRun hook may instead set result.ok = false and result.error: the
 * later hooks still run, and the job fails after the last one.
 */
export function registerJobHook(hook: JobHook): void {
  if (!hook?.id || !EVENTS.some((event) => typeof hook[event] === "function")) {
    throw new TypeError(`A job hook needs an id and at least one of ${EVENTS.join(", ")}.`);
  }
  hooks.set(hook.id, hook);
}

/** Whether a hook was removed. */
export function unregisterJobHook(id: string): boolean {
  return hooks.delete(id);
}

/** Every hook, or only the hooks that handle `event`. */
export function listJobHooks(event?: JobHookEvent): JobHook[] {
  const all = [...hooks.values()].sort((a, b) => Number(a.late === true) - Number(b.late === true));
  return event ? all.filter((hook) => typeof hook[event] === "function") : all;
}

export interface JobContextInit {
  readonly job: JobRecord;
  readonly workspace: string;
  readonly directory?: string;
  readonly client: CompanionClient;
  readonly sessionId: string;
  readonly options: JobContext["options"];
  readonly log?: (message: string) => void;
  /** Called once, with the error, when a hook aborts the run. */
  readonly onAbort?: (error: JobAbortError) => void;
  /** Aborts the context's signal too: the run was interrupted. */
  readonly interrupt?: AbortSignal;
  readonly watchTurn?: JobContext["watchTurn"];
}

const unwatchedTurn: JobContext["watchTurn"] = (turn, signal) => turn(signal);

export function createJobContext({
  job, workspace, directory = workspace, client, sessionId, options, log = () => {}, onAbort, interrupt, watchTurn = unwatchedTurn,
}: JobContextInit): JobContext {
  const controller = new AbortController();
  interrupt?.addEventListener("abort", () => controller.abort(interrupt.reason), { once: true });
  const ctx: JobContext = {
    job, workspace, directory, client, sessionId, options, log,
    prompt: options.taskText ?? "",
    files: [],
    promptOptions: {},
    signal: controller.signal,
    stopReason: null,
    watchTurn,
    update(fields) {
      Object.assign(job, fields);
      upsertJob(workspace, { ...fields, id: job.id });
    },
    abort(reason) {
      if (controller.signal.aborted) return;
      const stopReason = String(reason);
      ctx.stopReason = stopReason;
      ctx.update({ stopReason });
      log(`[stopped] ${stopReason}`);
      const error = new JobAbortError(stopReason);
      controller.abort(error);
      onAbort?.(error);
    },
  };
  return ctx;
}

/** Run every hook registered for `event`, then stop if one of them aborted. */
export async function runJobHooks(event: "onBeforePrompt", ctx: JobContext): Promise<void>;
export async function runJobHooks(event: "onProgress", ctx: JobContext, snapshot: ProgressSnapshot): Promise<void>;
export async function runJobHooks(event: "onAfterRun", ctx: JobContext, result: RunResult): Promise<void>;
export async function runJobHooks(event: JobHookEvent, ctx: JobContext, payload?: ProgressSnapshot | RunResult): Promise<void> {
  for (const hook of listJobHooks(event)) {
    if (event === "onBeforePrompt") await hook.onBeforePrompt?.(ctx);
    else if (event === "onProgress" && payload !== undefined && "terminal" in payload) await hook.onProgress?.(ctx, payload);
    else if (event === "onAfterRun" && payload !== undefined && "ok" in payload) await hook.onAfterRun?.(ctx, payload);
  }
  ctx.signal.throwIfAborted();
}

/**
 * Run every onAfterRun hook, also after one of them throws: a thrown error
 * fails the run like `result.ok = false`, and the later hooks see it. The
 * first error is kept in `result.error`.
 */
export async function runAfterRunHooks(ctx: JobContext, result: RunResult): Promise<void> {
  for (const hook of listJobHooks("onAfterRun")) {
    try {
      await hook.onAfterRun?.(ctx, result);
    } catch (error) {
      result.error ??= error instanceof Error ? error : new Error(String(error));
      result.ok = false;
    }
  }
  ctx.signal.throwIfAborted();
}
