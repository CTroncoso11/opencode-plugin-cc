// Model routing of task runs (the registration is in src/lib/job-hooks/routing.ts).

import { Effect } from "effect";
import { classifyTask, EMPTY_STATS, isOutageFailure } from "../domain/routing.ts";
import { getConfig } from "../../lib/config.ts";
import { stringField } from "../../lib/json.ts";
import { routeTask } from "../../lib/task-routing.ts";
import { messageOf } from "../../lib/errors.ts";
import type { JobContext, RunResult } from "../domain/hooks.ts";
import { validateModel } from "../opencode/models.ts";
import { request } from "../opencode/request.ts";
import { RoutingStats, RoutingStatsWithLock } from "../services/RoutingStats.ts";

const flagsOf = (ctx: JobContext): Readonly<Record<string, unknown>> => ctx.options.flags ?? {};

/** Pick the model of the run by its task type, the plan and build phases and the recorded success rates. */
export const routeRun = (ctx: JobContext) =>
  Effect.gen(function* () {
    if (stringField(ctx.job.routing, "source") === "escalation") return;
    const config = getConfig(ctx.workspace);
    const { routing } = config;
    const active = routing.cheapModel || routing.localModel || routing.planModel || routing.buildModel || routing.adaptive;
    if (!active) return;
    const flags = flagsOf(ctx);
    const stats = routing.adaptive ? yield* (yield* RoutingStats).read : EMPTY_STATS;
    const { model, profile, tier, reason, type, routed } = routeTask(config, {
      prompt: ctx.options.taskText ?? "",
      files: ctx.files.length,
      current: { model: ctx.options.model ?? null, source: stringField(ctx.job.routing, "source"), profile: ctx.options.profile ?? null },
      planFirst: Boolean(flags["plan-first"]),
      building: Boolean(flags["approve"]),
      cheapFirst: Boolean(flags["cheap-first"]),
      stats,
    });
    if (!routed || !model || model === ctx.options.model) return;
    const usable = yield* validateModel((types) => request(() => ctx.client.listModels({ types })), model).pipe(
      Effect.as(true),
      Effect.catch((failure) => Effect.sync(() => {
        ctx.log(`[routing] ${tier} model ${model} is not usable, keeping ${ctx.options.model ?? "the agent default"}: ${failure.message}`);
        return false;
      })),
    );
    if (!usable) return;
    ctx.options.model = model;
    ctx.options.profile = profile;
    ctx.update({
      model,
      routing: { ...ctx.job.routing, profile, source: `routing ${tier}`, tier, reason, taskType: type },
    });
    ctx.log(`[routing] ${model}: ${reason}`);
  }).pipe(Effect.provide(RoutingStatsWithLock));

/** Record how the model did, for the adaptive pick; a failure of the record is logged. */
export const recordRun = (ctx: JobContext, result: RunResult) =>
  Effect.gen(function* () {
    const model = ctx.options.model ?? ctx.job.model;
    if (!model || flagsOf(ctx)["plan-first"] || (!result.ok && isOutageFailure(result.error ? messageOf(result.error) : ""))) return;
    const { type } = classifyTask(ctx.options.taskText ?? "", { files: ctx.files.length });
    yield* (yield* RoutingStats).record(model, type, result.ok);
  }).pipe(
    Effect.provide(RoutingStatsWithLock),
    Effect.catch((failure) => Effect.sync(() => ctx.log(`[routing] outcome not recorded: ${failure.message}`))),
  );
