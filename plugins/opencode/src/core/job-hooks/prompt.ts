// Prompt pack, first part: what a finished run leaves behind (the
// registration is in src/lib/job-hooks/prompt.ts): its result for reuse, and
// the session it hands to the next small queued task.

import { Effect, Layer, Option } from "effect";
import { getConfig } from "../../lib/config.ts";
import { findJob } from "../../lib/job-control.ts";
import { stringField } from "../../lib/json.ts";
import { batchable } from "../domain/prompt-helpers.ts";
import type { JobContext, RunResult } from "../domain/hooks.ts";
import { defectsAsFailures } from "../errors.ts";
import { batchMarkOrNull, chainNextQueued } from "../queue-batch.ts";
import { ResultCacheLive, saveResult } from "../result-cache.ts";
import { FileLockLive } from "../services/FileLock.ts";
import { SettingsLive } from "../services/Settings.ts";

const saveForReuse = (ctx: JobContext, result: RunResult) =>
  Effect.gen(function* () {
    if ((getConfig(ctx.workspace).cache.resultTtlMs ?? 0) <= 0 || ctx.options.isWrite) return;
    const saved = yield* saveResult({
      workspace: ctx.workspace, jobId: ctx.job.id, request: ctx.options, tree: stringField(ctx.job, "worktreeBefore") ?? null, text: result.text ?? "",
    }).pipe(Effect.provide(Layer.mergeAll(ResultCacheLive, SettingsLive)));
    if (saved) ctx.log("[reuse] Result saved: the same read-only prompt on the same tree reuses it");
  });

const chainQueued = (ctx: JobContext) =>
  Effect.gen(function* () {
    if (!getConfig(ctx.workspace).batch.enabled || !ctx.job.parentJobId) return;
    if (findJob(ctx.workspace, ctx.job.parentJobId)?.type !== "queue") return;
    const index = batchMarkOrNull(ctx.options)?.index ?? 0;
    const shareable = ctx.directory === ctx.workspace && batchable({ taskText: ctx.options.taskText, flags: ctx.options.flags });
    const chained = yield* chainNextQueued({ workspace: ctx.workspace, sessionId: ctx.sessionId, index, shareable }).pipe(
      Effect.provide(Layer.mergeAll(FileLockLive, SettingsLive)),
    );
    if (Option.isSome(chained)) ctx.log(`[batch] The next queued task continues session ${ctx.sessionId} (task ${chained.value.index + 1} of the batch)`);
  });

/** After a run that worked: save its result for reuse, and chain the next queued task. Each failure is logged and does not fail the run. */
export const leaveForNext = (ctx: JobContext, result: RunResult) =>
  Effect.gen(function* () {
    if (!result.ok) return;
    yield* defectsAsFailures(saveForReuse(ctx, result)).pipe(
      Effect.catch((failure) => Effect.sync(() => ctx.log(`[reuse] Result not saved: ${failure.message}`))),
    );
    yield* defectsAsFailures(chainQueued(ctx)).pipe(
      Effect.catch((failure) => Effect.sync(() => ctx.log(`[batch] Next queued task not chained: ${failure.message}`))),
    );
  });
