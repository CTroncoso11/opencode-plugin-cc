// Best-of judging: tests, diff size and a model-checked rubric, as weighted scores from 0 to 1.

import { Effect, Option, Schema } from "effect";
import { UsageError } from "../errors.ts";
import { jsonBlock } from "./split.ts";

export const CRITERIA = ["tests", "size", "rubric"] as const;
export type Criterion = (typeof CRITERIA)[number];
export type Weights = Readonly<Record<Criterion, number>>;

export const DEFAULT_WEIGHTS: Weights = { tests: 5, size: 2, rubric: 3 };
export const DEFAULT_RUBRIC = "It does what the task asks, handles edge cases, matches the style of the code around it, and changes nothing unrelated.";

export interface Candidate {
  readonly n: number;
  readonly label: string;
  /** null: the candidate had no verify command. */
  readonly testsPassed: boolean | null;
  readonly lines: number;
  /** 0 to 10, or null when the model gave no score. */
  readonly rubric: number | null;
}

export interface Ranked extends Candidate {
  readonly scores: Readonly<Partial<Record<Criterion, number>>>;
  readonly total: number;
}

/** `tests=5,size=2,rubric=3` (any subset) over the defaults; a weight is a number of 0 or more and not all zero. */
export const parseWeights = (text: string | undefined): Effect.Effect<Weights, UsageError> =>
  Effect.gen(function* () {
    const weights: Record<Criterion, number> = { ...DEFAULT_WEIGHTS };
    for (const part of (text ?? "").split(",").map((item) => item.trim()).filter(Boolean)) {
      const [name, value] = part.split("=").map((piece) => piece.trim());
      const criterion = CRITERIA.find((candidate) => candidate === name);
      const weight = Number(value);
      if (!criterion || value === undefined || value === "" || !Number.isFinite(weight) || weight < 0) {
        return yield* new UsageError({ message: `Bad weight "${part}"; use ${CRITERIA.map((each) => `${each}=<number>`).join(",")}.` });
      }
      weights[criterion] = weight;
    }
    if (Object.values(weights).every((weight) => weight === 0)) return yield* new UsageError({ message: "At least one weight must be above 0." });
    return weights;
  });

const RubricAnswer = Schema.Struct({
  scores: Schema.Array(Schema.Struct({ n: Schema.Number, score: Schema.Number, reason: Schema.optional(Schema.String) })),
});
const decodeRubric = Schema.decodeUnknownOption(RubricAnswer);

/** The scores of a rubric answer by candidate number, clamped to 0..10; none when the answer is not the JSON asked for. */
export function parseRubricScores(text: string): ReadonlyMap<number, { readonly score: number; readonly reason: string }> | null {
  const answer = decodeRubric(jsonBlock(text));
  if (Option.isNone(answer)) return null;
  return new Map(answer.value.scores.map((item) => [item.n, { score: Math.min(10, Math.max(0, item.score)), reason: item.reason ?? "" }]));
}

/**
 * Rank candidates. A criterion counts only when it has a weight and some
 * candidate has a value for it; a candidate without a value scores 0 there.
 * A candidate whose tests failed ranks below every other; ties go to the
 * smaller diff, then the lower number.
 */
export function rankCandidates(candidates: ReadonlyArray<Candidate>, weights: Weights): Ranked[] {
  const lines = candidates.map((candidate) => candidate.lines);
  const smallest = Math.min(...lines);
  const largest = Math.max(...lines);
  const known: Record<Criterion, boolean> = {
    tests: candidates.some((candidate) => candidate.testsPassed !== null),
    size: true,
    rubric: candidates.some((candidate) => candidate.rubric !== null),
  };
  const active = CRITERIA.filter((criterion) => weights[criterion] > 0 && known[criterion]);
  const totalWeight = active.reduce((sum, criterion) => sum + weights[criterion], 0);
  return candidates.map((candidate): Ranked => {
    const scores: Record<Criterion, number> = {
      tests: candidate.testsPassed ? 1 : 0,
      size: largest === smallest ? 1 : 1 - (candidate.lines - smallest) / (largest - smallest),
      rubric: (candidate.rubric ?? 0) / 10,
    };
    const total = totalWeight === 0 ? 0 : active.reduce((sum, criterion) => sum + weights[criterion] * scores[criterion], 0) / totalWeight;
    return { ...candidate, scores: Object.fromEntries(active.map((criterion) => [criterion, scores[criterion]])), total };
  }).sort((a, b) => Number(a.testsPassed === false) - Number(b.testsPassed === false) || b.total - a.total || a.lines - b.lines || a.n - b.n);
}
