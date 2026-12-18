// Model routing of task runs: cheap-first with escalation after a failed
// verify, a local model for trivial tasks, separate plan and build models,
// adaptive picks from recorded success rates, and a fallback list for rate
// limits and provider outages. Recorded outcomes feed the adaptive pick.

import { extendOptions, type ParsedOptions } from "../args.ts";
import { classifyTask, EMPTY_STATS, isOutageFailure } from "../../core/domain/routing.ts";
import { getConfig } from "../config.ts";
import { registerEscalationGate } from "../escalation-gates.ts";
import { messageOf } from "../errors.ts";
import { registerJobHook, type JobContext, type RunResult } from "../job-hooks.ts";
import { recordField, stringField } from "../json.ts";
import { validateModel } from "../opencode-server.ts";
import { applyRoutingFlags, routeTask } from "../task-routing.ts";

const flagsOf = (ctx: JobContext): Readonly<Record<string, unknown>> => ctx.options.flags ?? {};

extendOptions("task", {
  booleanOptions: ["cheap-first", "no-cheap-first"],
  validate: (options: ParsedOptions, _positional, workspace) => {
    if (!options["approve"]) applyRoutingFlags(options, getConfig(workspace));
  },
});

registerEscalationGate({
  id: "routing-fallback",
  veto: (job, error) => {
    if (!recordField(recordField(job, "request"), "flags")?.["fallback-only"]) return null;
    const message = `${stringField(job, "errorMessage") ?? ""} ${error === undefined ? "" : messageOf(error)}`;
    return isOutageFailure(message) ? null : "the failure is not a rate limit or a provider outage, so the fallback list does not apply";
  },
});

async function routeRun(ctx: JobContext): Promise<void> {
  if (stringField(ctx.job.routing, "source") === "escalation") return;
  const config = getConfig(ctx.workspace);
  const { routing } = config;
  const active = routing.cheapModel || routing.localModel || routing.planModel || routing.buildModel || routing.adaptive;
  if (!active) return;
  const flags = flagsOf(ctx);
  const stats = routing.adaptive ? await (await import("../../core/services/RoutingStats.ts")).readRoutingStats() : EMPTY_STATS;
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
  try {
    await validateModel(ctx.client, model);
  } catch (error) {
    ctx.log(`[routing] ${tier} model ${model} is not usable, keeping ${ctx.options.model ?? "the agent default"}: ${messageOf(error)}`);
    return;
  }
  ctx.options.model = model;
  ctx.options.profile = profile;
  ctx.update({
    model,
    routing: { ...ctx.job.routing, profile, source: `routing ${tier}`, tier, reason, taskType: type },
  });
  ctx.log(`[routing] ${model}: ${reason}`);
}

async function recordRun(ctx: JobContext, result: RunResult): Promise<void> {
  const model = ctx.options.model ?? ctx.job.model;
  if (!model || flagsOf(ctx)["plan-first"] || (!result.ok && isOutageFailure(result.error ? messageOf(result.error) : ""))) return;
  const { type } = classifyTask(ctx.options.taskText ?? "", { files: ctx.files.length });
  await (await import("../../core/services/RoutingStats.ts")).recordRoutingOutcome(model, type, result.ok);
}

registerJobHook({
  id: "routing",
  onBeforePrompt: routeRun,
  onAfterRun: async (ctx, result) => {
    try {
      await recordRun(ctx, result);
    } catch (error) {
      ctx.log(`[routing] outcome not recorded: ${messageOf(error)}`);
    }
  },
});
