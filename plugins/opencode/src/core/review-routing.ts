// The review model by diff size and risk: routing.reviewSmallModel for a
// small diff, routing.reviewLargeModel for a large or risky one. An explicit
// --model (or the environment model) always wins.

import { Effect } from "effect";
import { getConfig, resolveProfile } from "../lib/config.ts";
import type { JsonRecord } from "../lib/json.ts";
import type { RoutedModel } from "../lib/model-routing.ts";
import { isExplicitSource } from "../lib/task-routing.ts";
import { chooseReviewModel, parseNumstat } from "./domain/routing.ts";
import { UsageError, type CompanionFailure } from "./errors.ts";
import { gitOutput } from "./git.ts";
import { legacy } from "./legacy.ts";
import type { Process } from "./services/Process.ts";

export interface ReviewScope {
  readonly base?: string | undefined;
  readonly scope: string;
}

export interface RoutedReview {
  readonly model: string | undefined;
  readonly routing: JsonRecord & { readonly profile: string | null; readonly source: string };
}

const numstatArgs = ({ base, scope }: ReviewScope): string[] =>
  base ? ["diff", "--numstat", `${base}...HEAD`] : scope === "staged" ? ["diff", "--cached", "--numstat"] : ["diff", "HEAD", "--numstat"];

/** The model of a review: the routed one, or the small or large review model for the diff. */
export const routeReviewModel = (workspace: string, target: ReviewScope, routed: RoutedModel): Effect.Effect<RoutedReview, CompanionFailure, Process> =>
  Effect.gen(function* () {
    if (isExplicitSource(routed.routing.source)) return routed;
    const config = yield* legacy(() => getConfig(workspace));
    if (!config.routing.reviewSmallModel && !config.routing.reviewLargeModel) return routed;
    const output = yield* gitOutput(workspace, numstatArgs(target));
    if (!output) return routed;
    const choice = chooseReviewModel(config.routing, parseNumstat(output));
    if (!choice?.model) return routed;
    const { model, profile } = resolveProfile(choice.model, config.profiles);
    if (!model?.includes("/")) return yield* new UsageError({ message: `routing review model "${choice.model}" is not a profile or provider/model.` });
    return { model, routing: { profile, source: "routing review", tier: choice.tier, reason: choice.reason } };
  });
