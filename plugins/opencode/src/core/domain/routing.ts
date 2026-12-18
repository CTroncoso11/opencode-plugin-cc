// Model routing decisions: which model runs a task or a review, from the
// settings, the kind of task, the diff and the recorded success rates. Pure.

import { Schema } from "effect";
import type { RoutingSettings } from "./config.ts";

export const TASK_TYPES = ["docs", "test", "fix", "feature", "refactor", "other"] as const;
export const TaskType = Schema.Literals(TASK_TYPES);
export type TaskType = typeof TaskType.Type;

export interface TaskProfile {
  readonly type: TaskType;
  readonly trivial: boolean;
}

const TYPE_PATTERNS: ReadonlyArray<readonly [TaskType, RegExp]> = [
  ["refactor", /\b(refactor|restructure|migrate|redesign|rewrite|extract)\b/i],
  ["test", /\b(tests?|spec|coverage|assert)\b/i],
  ["docs", /\b(docs?|documentation|readme|comment|changelog|typo|jsdoc)\b/i],
  ["fix", /\b(fix|bug|error|crash|fail(s|ing|ed)?|broken|regression|debug)\b/i],
  ["feature", /\b(add|implement|create|build|support|introduce|new)\b/i],
];
const TRIVIAL_PATTERN = /\b(typo|rename|comment|format|whitespace|readme|changelog|bump|version|import|spelling|lint)\b/i;
const HEAVY_PATTERN = /\b(refactor|migrate|architecture|redesign|security|auth|concurren|race|performance|database|schema)\b/i;

export const TRIVIAL_MAX_CHARS = 280;

export interface TaskShape {
  readonly files?: number;
}

/** The kind of a task, and whether it is small enough for the cheapest tier. */
export function classifyTask(prompt: string, { files = 0 }: TaskShape = {}): TaskProfile {
  const type = TYPE_PATTERNS.find(([, pattern]) => pattern.test(prompt))?.[0] ?? "other";
  const trivial = prompt.length <= TRIVIAL_MAX_CHARS && files <= 1 && TRIVIAL_PATTERN.test(prompt) && !HEAVY_PATTERN.test(prompt);
  return { type, trivial };
}

export const ROUTING_TIERS = ["explicit", "plan", "build", "adaptive", "local", "cheap", "review", "fallback", "default"] as const;
export type RoutingTier = (typeof ROUTING_TIERS)[number];

export interface TaskRouteInput {
  readonly routing: RoutingSettings;
  readonly profile: TaskProfile;
  /** The model the command resolved without routing, with its source. */
  readonly current: { readonly model: string | null; readonly explicit: boolean };
  readonly planFirst: boolean;
  readonly building: boolean;
  readonly cheapFirst: boolean;
  /** Models to pick among by recorded success rate, cheapest first. */
  readonly candidates: ReadonlyArray<string>;
  readonly stats: RoutingStats;
}

export interface RouteChoice {
  readonly model: string | null;
  readonly tier: RoutingTier;
  readonly reason: string;
}

/**
 * The model of one task run. An explicit model always wins; then the plan or
 * build model of plan-first, the adaptive pick, the local model for a
 * trivial task, the cheap model of cheap-first, and last the default.
 */
export function chooseTaskModel(input: TaskRouteInput): RouteChoice {
  const { routing, profile, current, planFirst, building, cheapFirst, candidates, stats } = input;
  if (current.explicit) return { model: current.model, tier: "explicit", reason: "the model was set with --model or the environment" };
  if (planFirst && routing.planModel) return { model: routing.planModel, tier: "plan", reason: "routing.planModel runs the plan phase" };
  if (building && routing.buildModel) return { model: routing.buildModel, tier: "build", reason: "routing.buildModel builds the approved plan" };
  if (routing.adaptive) {
    const pick = pickByRate(candidates, stats, profile.type);
    if (pick) return { model: pick.model, tier: "adaptive", reason: `${pick.model} succeeded ${percent(pick.rate)} of ${pick.samples} ${profile.type} tasks` };
  }
  if (profile.trivial && routing.localModel) return { model: routing.localModel, tier: "local", reason: "a trivial task runs on the local model ($0)" };
  if (cheapFirst && routing.cheapModel) return { model: routing.cheapModel, tier: "cheap", reason: "cheap-first: verify decides if a stronger model must run" };
  return { model: current.model, tier: "default", reason: "no routing rule applies" };
}

const percent = (rate: number): string => `${Math.round(rate * 100)}%`;

export const OutcomeCounts = Schema.Struct({ ok: Schema.Number, failed: Schema.Number });
export type OutcomeCounts = typeof OutcomeCounts.Type;

/** The recorded outcomes by model and task type (`<data dir>/routing-stats.json`). */
export const RoutingStats = Schema.Struct({
  version: Schema.Literal(1),
  models: Schema.Record(Schema.String, Schema.Record(Schema.String, OutcomeCounts)),
});
export type RoutingStats = typeof RoutingStats.Type;

export const EMPTY_STATS: RoutingStats = { version: 1, models: {} };

export const MIN_SAMPLES = 3;
export const GOOD_RATE = 0.8;

export function recordOutcome(stats: RoutingStats, model: string, type: TaskType, ok: boolean): RoutingStats {
  const byType = stats.models[model] ?? {};
  const counts = byType[type] ?? { ok: 0, failed: 0 };
  const next: OutcomeCounts = ok ? { ...counts, ok: counts.ok + 1 } : { ...counts, failed: counts.failed + 1 };
  return { version: 1, models: { ...stats.models, [model]: { ...byType, [type]: next } } };
}

export const samplesOf = ({ ok, failed }: OutcomeCounts): number => ok + failed;
export const rateOf = (counts: OutcomeCounts): number => (samplesOf(counts) === 0 ? 0 : counts.ok / samplesOf(counts));

export interface RatePick {
  readonly model: string;
  readonly rate: number;
  readonly samples: number;
}

/**
 * The first candidate (cheapest first) with enough samples and a good rate,
 * else the one with the best rate; null while no candidate has enough samples.
 */
export function pickByRate(candidates: ReadonlyArray<string>, stats: RoutingStats, type: TaskType): RatePick | null {
  const known = candidates.flatMap((model): RatePick[] => {
    const counts = stats.models[model]?.[type];
    return counts && samplesOf(counts) >= MIN_SAMPLES ? [{ model, rate: rateOf(counts), samples: samplesOf(counts) }] : [];
  });
  const good = known.find((pick) => pick.rate >= GOOD_RATE);
  if (good) return good;
  return known.reduce<RatePick | null>((best, pick) => (!best || pick.rate > best.rate ? pick : best), null);
}

export interface RateRow extends RatePick {
  readonly type: string;
  readonly ok: number;
  readonly failed: number;
}

/** Every recorded model and task type, best rate first. */
export function rateRows(stats: RoutingStats): RateRow[] {
  return Object.entries(stats.models)
    .flatMap(([model, byType]) => Object.entries(byType).map(([type, counts]): RateRow => ({
      model, type, ok: counts.ok, failed: counts.failed, rate: rateOf(counts), samples: samplesOf(counts),
    })))
    .sort((a, b) => b.rate - a.rate || b.samples - a.samples || a.model.localeCompare(b.model));
}

const OUTAGE_PATTERN = /\b(429|502|503|504|529)\b|rate.?limit|too many requests|overloaded|service unavailable|bad gateway|gateway time-?out|capacity|quota|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|provider (is )?(unavailable|down)/i;

/** Whether a failure is a rate limit or a provider outage, which another model can avoid. */
export const isOutageFailure = (message: string): boolean => OUTAGE_PATTERN.test(message);

const RISK_PATH = /(^|\/)(auth|security|crypto|secrets?|payments?|billing|permissions?|migrations?|\.github\/workflows|infra|terraform)(\/|\.|$)|\.env|dockerfile|lock\.json$|\.sql$/i;

export interface DiffShape {
  readonly lines: number;
  readonly files: ReadonlyArray<string>;
}

export const isRiskyPath = (file: string): boolean => RISK_PATH.test(file);

/** The review model for a diff: the large model for a big or risky diff, else the small one. */
export function chooseReviewModel(routing: RoutingSettings, diff: DiffShape): RouteChoice | null {
  const largeAt = routing.reviewLargeLines ?? 400;
  const risky = diff.files.find(isRiskyPath);
  if (routing.reviewLargeModel && (diff.lines >= largeAt || risky)) {
    const why = risky && diff.lines < largeAt ? `touches risky path ${risky}` : `${diff.lines} changed lines (limit ${largeAt})`;
    return { model: routing.reviewLargeModel, tier: "review", reason: `review model for a large or risky diff: ${why}` };
  }
  if (routing.reviewSmallModel) return { model: routing.reviewSmallModel, tier: "review", reason: `review model for a small diff: ${diff.lines} changed lines` };
  return null;
}

/** Parse `git diff --numstat`: changed lines and files; a binary file counts as zero lines. */
export function parseNumstat(output: string): DiffShape {
  const rows = output.split("\n").map((line) => line.split("\t")).filter((cells) => cells.length >= 3);
  const lines = rows.reduce((sum, [added = "0", removed = "0"]) => sum + (Number(added) || 0) + (Number(removed) || 0), 0);
  return { lines, files: rows.map((cells) => cells.slice(2).join("\t")) };
}

export interface FlagInput {
  readonly requested: boolean;
  readonly disabled: boolean;
  readonly hasModel: boolean;
  readonly hasVerify: boolean;
  readonly hasEscalate: boolean;
  readonly routing: RoutingSettings;
  readonly escalateProfiles: number;
}

/** The task flags routing sets: cheap-first with its escalation, or a fallback list. */
export interface FlagPlan {
  readonly cheapFirst: boolean;
  readonly escalate: string | true | null;
  readonly fallbackOnly: boolean;
  /** Why an explicit --cheap-first cannot run; null when it can or was not asked. */
  readonly problem: string | null;
}

/**
 * What cheap-first needs: a cheap model, --verify (it decides when to move
 * up) and models to move up to. A cheap-first from the settings that lacks
 * one is off; an explicit --cheap-first that lacks one is a usage error.
 */
export function planRoutingFlags(input: FlagInput): FlagPlan {
  const { requested, disabled, hasModel, hasVerify, hasEscalate, routing, escalateProfiles } = input;
  const wanted = !disabled && (requested || routing.cheapFirst === true);
  const missing = !wanted ? null
    : hasModel ? "--cheap-first picks the model; leave out --model."
    : !routing.cheapModel ? "--cheap-first needs routing.cheapModel: config --set routing.cheapModel=<provider/model>."
    : !hasVerify ? "--cheap-first needs --verify <command>: the check decides when a stronger model must run."
    : !hasEscalate && escalateProfiles === 0 ? "--cheap-first needs stronger models to move up to: config --set escalate=cheap,smart."
    : null;
  const cheapFirst = wanted && missing === null;
  const problem = requested && !disabled ? missing : null;
  if (cheapFirst) return { cheapFirst, escalate: hasEscalate ? null : true, fallbackOnly: false, problem };
  const fallback = routing.fallback ?? [];
  if (!hasEscalate && fallback.length > 0) return { cheapFirst, escalate: fallback.join(","), fallbackOnly: true, problem };
  return { cheapFirst, escalate: null, fallbackOnly: false, problem };
}
