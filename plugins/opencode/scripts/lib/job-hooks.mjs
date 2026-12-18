// Lifecycle hooks for task runs: watchdogs, verification, notification, audit.
// With no hook registered a task runs exactly as before.

import { upsertJob } from "./state.mjs";

const EVENTS = ["onBeforePrompt", "onProgress", "onAfterRun"];
const hooks = new Map();

/**
 * Stops a task run on behalf of a hook. Its message is the stop reason.
 */
export class JobAbortError extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super(reason);
    this.name = "JobAbortError";
    this.stopReason = reason;
  }
}

/**
 * @typedef {object} JobContext
 * @property {object} job - the job record when the run started
 * @property {string} workspace - the workspace that owns the job state
 * @property {string} directory - where OpenCode works: the job's worktree, or the workspace
 * @property {object} client - the connected OpenCode client (lib/opencode-server.mjs)
 * @property {string} sessionId
 * @property {object} options - the task request: taskText, agentName, isWrite, model, flags, ...
 * @property {string} prompt - the text that will be sent; onBeforePrompt may change it
 * @property {string[]} files - absolute paths attached to the prompt; onBeforePrompt may add to it
 * @property {object} promptOptions - extra client.sendPrompt options (allowQuestion, relayInput); onBeforePrompt may set them
 * @property {AbortSignal} signal - aborted by abort()
 * @property {string|null} stopReason
 * @property {(reason: string) => void} abort - stop the run; the job fails with this reason
 * @property {(fields: object) => void} update - save fields on the job record
 * @property {(message: string) => void} log - append to the job log
 */

/**
 * Register a hook, or replace the hook with the same id. Hooks run in
 * registration order and are awaited. A hook that throws fails the job. An
 * onAfterRun hook may instead set result.ok = false and result.error: the
 * later hooks still run, and the job fails after the last one.
 * @param {{ id: string, onBeforePrompt?: (ctx: JobContext) => unknown, onProgress?: (ctx: JobContext, snapshot: object) => unknown, onAfterRun?: (ctx: JobContext, result: { ok: boolean, text?: string, response?: object, error?: Error }) => unknown }} hook
 */
export function registerJobHook(hook) {
  if (!hook?.id || !EVENTS.some((event) => typeof hook[event] === "function")) {
    throw new TypeError(`A job hook needs an id and at least one of ${EVENTS.join(", ")}.`);
  }
  hooks.set(hook.id, hook);
}

/**
 * @param {string} id
 * @returns {boolean} whether a hook was removed
 */
export function unregisterJobHook(id) {
  return hooks.delete(id);
}

/**
 * @param {string} [event] - only hooks that handle this event
 * @returns {object[]}
 */
export function listJobHooks(event) {
  const all = [...hooks.values()];
  return event ? all.filter((hook) => typeof hook[event] === "function") : all;
}

/**
 * @param {{ job: object, workspace: string, directory?: string, client: object, sessionId: string, options: object, log?: (message: string) => void }} init
 * @returns {JobContext}
 */
export function createJobContext({ job, workspace, directory = workspace, client, sessionId, options, log = () => {} }) {
  const controller = new AbortController();
  const ctx = {
    job, workspace, directory, client, sessionId, options, log,
    prompt: options.taskText,
    files: [],
    promptOptions: {},
    signal: controller.signal,
    stopReason: null,
    update(fields) {
      Object.assign(ctx.job, fields);
      upsertJob(workspace, { ...fields, id: job.id });
    },
    abort(reason) {
      if (controller.signal.aborted) return;
      ctx.stopReason = String(reason);
      ctx.update({ stopReason: ctx.stopReason });
      log(`[stopped] ${ctx.stopReason}`);
      controller.abort(new JobAbortError(ctx.stopReason));
    },
  };
  return ctx;
}

/**
 * Run every hook registered for `event`, then stop if one of them aborted.
 * @param {"onBeforePrompt"|"onProgress"|"onAfterRun"} event
 * @param {JobContext} ctx
 * @param {...unknown} args
 */
export async function runJobHooks(event, ctx, ...args) {
  for (const hook of listJobHooks(event)) await hook[event](ctx, ...args);
  ctx.signal.throwIfAborted();
}

/**
 * Run every onAfterRun hook, also after one of them throws: a thrown error
 * fails the run like `result.ok = false`, and the later hooks see it. The
 * first error is kept in `result.error`.
 * @param {JobContext} ctx
 * @param {{ ok: boolean, text?: string, response?: object, error?: Error }} result
 */
export async function runAfterRunHooks(ctx, result) {
  for (const hook of listJobHooks("onAfterRun")) {
    try {
      await hook.onAfterRun(ctx, result);
    } catch (error) {
      result.error ??= error;
      result.ok = false;
    }
  }
  ctx.signal.throwIfAborted();
}
