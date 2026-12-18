// The model a task would run on and the models it could move up to, worked
// out from the same flags and settings as a real run, without starting one.

import { Effect } from "effect";
import type { ParsedOptions } from "../../lib/args.ts";
import { escalationChain, remainingEscalations, routedModel, type EscalationStep } from "../../lib/model-routing.ts";
import { applyRoutingFlags, routeTask } from "../../lib/task-routing.ts";
import type { PlannedModel } from "../domain/dry-run.ts";
import { EMPTY_STATS } from "../domain/routing.ts";
import type { CompanionFailure } from "../errors.ts";
import { legacy } from "../legacy.ts";
import { RoutingStats } from "../services/RoutingStats.ts";
import { Settings } from "../services/Settings.ts";

export interface RouteRequest {
  readonly workspace: string;
  readonly prompt: string;
  readonly model: string | undefined;
  readonly files: number;
  /** The task's parsed flags, with what the packs' validators set. */
  readonly flags: Readonly<Record<string, unknown>>;
}

export interface PlannedRoute {
  readonly route: PlannedModel;
  readonly steps: ReadonlyArray<EscalationStep>;
  /** The steps run only after a rate limit or an outage (routing.fallback). */
  readonly fallbackOnly: boolean;
}

/** The flags a task given only as a prompt and a model gets from the settings. */
export const settingsFlags = (workspace: string, model: string | undefined): Effect.Effect<ParsedOptions, CompanionFailure, Settings> =>
  Effect.gen(function* () {
    const config = yield* (yield* Settings).get(workspace);
    const flags: ParsedOptions = model ? { model } : {};
    yield* legacy(() => applyRoutingFlags(flags, config));
    return flags;
  });

export const plannedRoute = ({ workspace, prompt, model, files, flags }: RouteRequest): Effect.Effect<PlannedRoute, CompanionFailure, RoutingStats | Settings> =>
  Effect.gen(function* () {
    const settings = yield* Settings;
    const config = yield* settings.get(workspace);
    const choice = yield* settings.model(model, { workspace, command: "task" });
    const { model: own, routing } = yield* legacy(() => routedModel(choice, () => config.profiles));
    const chosen = routeTask(config, {
      prompt,
      files,
      current: { model: own ?? null, ...routing },
      planFirst: Boolean(flags["plan-first"]),
      building: false,
      cheapFirst: Boolean(flags["cheap-first"]),
      stats: config.routing.adaptive ? yield* (yield* RoutingStats).read : EMPTY_STATS,
    });
    const escalate = flags["escalate"];
    const chain = escalate ? yield* legacy(() => escalationChain(escalate, config)) : [];
    return {
      route: {
        model: chosen.model,
        profile: chosen.profile,
        source: chosen.routed ? `routing ${chosen.tier}` : routing.source,
        reason: chosen.routed ? chosen.reason : null,
      },
      steps: remainingEscalations(chain, chosen),
      fallbackOnly: Boolean(flags["fallback-only"]),
    } satisfies PlannedRoute;
  });
