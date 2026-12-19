// Task routing on the settings: the flags routing adds to a task, and the
// model a run gets. The job hook, `route explain` and the dry run share it.

import type { Config, ModelChoice } from "../core/domain/config.ts";
import {
  chooseTaskModel, classifyTask, planRoutingFlags, type RouteChoice, type RoutingStats, type TaskType,
} from "../core/domain/routing.ts";
import type { ParsedOptions } from "./args.ts";
import { MODEL_ENV, resolveProfile } from "./config.ts";
import { usageError } from "./errors.ts";

/** The models adaptive routing picks among, cheapest first: local (trivial tasks only), cheap, then the escalate list. */
export function routingCandidates(config: Config, trivial: boolean): string[] {
  const { routing, escalate, profiles } = config;
  const refs = [trivial ? routing.localModel : undefined, routing.cheapModel, ...escalate];
  const models = refs.flatMap((ref) => (ref ? [resolveProfile(ref, profiles).model ?? ref] : []));
  return [...new Set(models)];
}

/** Whether a model source is the user's own choice for this run, which routing never replaces. */
export const isExplicitSource = (source: string | undefined): boolean => source === "--model" || source === MODEL_ENV;

/** Set the flags routing adds to a task: cheap-first with its escalation, or the fallback list. Throws for a --cheap-first that cannot run. */
export function applyRoutingFlags(options: ParsedOptions, config: Config): void {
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
  if (plan.cheapFirst && plan.escalate !== null) options["cheap-escalate"] = true;
  if (plan.fallbackOnly) options["fallback-only"] = true;
}

export interface TaskRouteRequest {
  readonly prompt: string;
  /** How many files are attached. */
  readonly files: number;
  readonly current: { readonly model: string | null; readonly source: string | undefined; readonly profile: string | null };
  readonly planFirst: boolean;
  readonly building: boolean;
  readonly cheapFirst: boolean;
  readonly stats: RoutingStats;
}

/** The model of one run, with the rule that chose it; `routed` when a rule replaced the command's own model. */
export interface TaskRoute extends RouteChoice, Pick<ModelChoice, "profile"> {
  readonly type: TaskType;
  readonly trivial: boolean;
  readonly routed: boolean;
}

export function routeTask(config: Config, request: TaskRouteRequest): TaskRoute {
  const { current, stats, planFirst, building, cheapFirst } = request;
  const profile = classifyTask(request.prompt, { files: request.files });
  const choice = chooseTaskModel({
    routing: config.routing,
    profile,
    current: { model: current.model, explicit: isExplicitSource(current.source) },
    planFirst,
    building,
    cheapFirst,
    candidates: routingCandidates(config, profile.trivial),
    stats,
  });
  if (choice.tier === "explicit" || choice.tier === "default") return { ...choice, ...profile, profile: current.profile, routed: false };
  const target = resolveProfile(choice.model, config.profiles);
  return { ...choice, ...profile, model: target.model ?? null, profile: target.profile, routed: true };
}
