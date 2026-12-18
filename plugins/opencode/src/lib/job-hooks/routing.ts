// Model routing of task runs: cheap-first with escalation after a failed
// verify, a local model for trivial tasks, separate plan and build models,
// adaptive picks from recorded success rates, and a fallback list for rate
// limits and provider outages. Recorded outcomes feed the adaptive pick.

import { extendOptions, type ParsedOptions } from "../args.ts";
import { chooseTaskModel, classifyTask, EMPTY_STATS, isOutageFailure, planRoutingFlags, type RouteChoice } from "../../core/domain/routing.ts";
import type { Config } from "../../core/domain/config.ts";
import { resolveProfile, getConfig, MODEL_ENV } from "../config.ts";
import { registerEscalationGate } from "../escalation-gates.ts";
import { messageOf, usageError } from "../errors.ts";
import { registerJobHook, type JobContext, type RunResult } from "../job-hooks.ts";
import { recordField, stringField } from "../json.ts";
import { routingCandidates } from "../routing-candidates.ts";
import { validateModel } from "../opencode-server.ts";

const flagsOf = (ctx: JobContext): Readonly<Record<string, unknown>> => ctx.options.flags ?? {};

extendOptions("task", {
  booleanOptions: ["cheap-first", "no-cheap-first"],
  validate: (options: ParsedOptions, _positional, workspace) => {
    if (options["approve"]) return;
    const config = getConfig(workspace);
    const plan = planRoutingFlags({
      requested: options["cheap-first"] === true,
      disabled: options["no-cheap-first"] === true,
      hasModel: Boolean(options["model"]),
      hasVerify: Boolean(options["verify"]),
      hasEscalate: options["escalate"] !== undefined,
      routing: config.routing,
      escalateProfiles: config.escalate.length,
    });
    if (plan.problem) throw usageError(plan.problem);
    delete options["cheap-first"];
    if (plan.cheapFirst) options["cheap-first"] = true;
    if (plan.escalate !== null) options["escalate"] = plan.escalate;
    if (plan.fallbackOnly) options["fallback-only"] = true;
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

async function chooseFor(ctx: JobContext, config: Config): Promise<RouteChoice & { readonly type: string }> {
  const flags = flagsOf(ctx);
  const profile = classifyTask(ctx.options.taskText ?? "", { files: ctx.files.length });
  const source = stringField(ctx.job.routing, "source");
  const stats = config.routing.adaptive ? await (await import("../../core/services/RoutingStats.ts")).readRoutingStats() : EMPTY_STATS;
  const choice = chooseTaskModel({
    routing: config.routing,
    profile,
    current: { model: ctx.options.model ?? null, explicit: source === "--model" || source === MODEL_ENV },
    planFirst: Boolean(flags["plan-first"]),
    building: Boolean(flags["approve"]),
    cheapFirst: Boolean(flags["cheap-first"]),
    candidates: routingCandidates(config, profile.trivial),
    stats,
  });
  return { ...choice, type: profile.type };
}

async function routeRun(ctx: JobContext): Promise<void> {
  if (stringField(ctx.job.routing, "source") === "escalation") return;
  const config = getConfig(ctx.workspace);
  const { routing } = config;
  const active = routing.cheapModel || routing.localModel || routing.planModel || routing.buildModel || routing.adaptive;
  if (!active) return;
  const choice = await chooseFor(ctx, config);
  if (!choice.model || choice.tier === "default" || choice.tier === "explicit") return;
  const { model, profile } = resolveProfile(choice.model, config.profiles);
  if (!model || model === ctx.options.model) return;
  try {
    await validateModel(ctx.client, model);
  } catch (error) {
    ctx.log(`[routing] ${choice.tier} model ${model} is not usable, keeping ${ctx.options.model ?? "the agent default"}: ${messageOf(error)}`);
    return;
  }
  ctx.options.model = model;
  ctx.options.profile = profile;
  ctx.update({
    model,
    routing: { ...ctx.job.routing, profile, source: `routing ${choice.tier}`, tier: choice.tier, reason: choice.reason, taskType: choice.type },
  });
  ctx.log(`[routing] ${model}: ${choice.reason}`);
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
