// What a write command would do, worked out without running it: its plan,
// what it would cost and the files it would probably touch.

import type { Estimate } from "./estimate.ts";

export interface ProbableFile {
  readonly file: string;
  readonly score: number;
  readonly reason: string;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "then", "than", "make", "sure", "should", "would", "could", "have", "will",
  "add", "fix", "update", "change", "use", "using", "new", "all", "any", "not", "are", "was", "has", "its", "also", "each", "only", "must",
  "test", "tests", "file", "files", "code", "function", "class", "method", "please", "need", "needs",
]);
const SKIPPED_FILE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$|\.(png|jpe?g|gif|svg|ico|woff2?|ttf|pdf|zip|lock|map)$/i;
const MAX_FILE_LIST = 5000;
const PATH_SCORE = 10;
const NAME_SCORE = 6;
const STEM_SCORE = 2;

const words = (text: string): string[] =>
  text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 4 && !STOP_WORDS.has(word));

const normal = (text: string): string => text.replaceAll("\\", "/").toLowerCase();

/** The files of `files` the prompt names, or shares words with, best first. */
export function probableFiles(prompt: string, files: ReadonlyArray<string>, limit = 8): ReadonlyArray<ProbableFile> {
  const lowered = normal(prompt);
  const promptWords = new Set(words(prompt));
  const scored = files.slice(0, MAX_FILE_LIST).flatMap((file): ProbableFile[] => {
    if (SKIPPED_FILE.test(file)) return [];
    const path = normal(file);
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (lowered.includes(path)) return [{ file, score: PATH_SCORE, reason: "named in the prompt" }];
    if (name.includes(".") && lowered.includes(name)) return [{ file, score: NAME_SCORE, reason: "its name is in the prompt" }];
    const stem = new Set(words(name.replace(/\.[^.]*$/, "")));
    const shared = new Set(words(file).filter((word) => promptWords.has(word)));
    const score = [...shared].reduce((sum, word) => sum + (stem.has(word) ? STEM_SCORE : 1), 0);
    return score > 0 ? [{ file, score, reason: `shares ${[...shared].join(", ")}` }] : [];
  });
  return scored.sort((a, b) => b.score - a.score || a.file.length - b.file.length).slice(0, limit);
}

/** The model a task would start on, and what chose it. */
export interface PlannedModel {
  readonly model: string | null;
  readonly profile: string | null;
  readonly source: string;
  /** The routing rule's reason; null when no rule applied. */
  readonly reason: string | null;
}

/** A model the task could move up to, and what its attempt would cost. */
export interface PlannedEscalation {
  readonly ref: string;
  readonly model: string;
  readonly when: "failure" | "outage";
  readonly costUSD: number | null;
}

export interface DryRunTask {
  readonly title: string;
  readonly estimate: Estimate;
  readonly files: ReadonlyArray<ProbableFile>;
  /** How many times the task runs (best-of runs it once per model). */
  readonly runs: number;
  /** Null for a fanout or best-of child. */
  readonly route: PlannedModel | null;
  readonly escalation: ReadonlyArray<PlannedEscalation>;
}

export interface DryRunReport {
  readonly command: string;
  readonly writes: boolean;
  readonly plan: ReadonlyArray<string>;
  readonly tasks: ReadonlyArray<DryRunTask>;
  readonly totalCostUSD: number | null;
  /** The cost when every escalation step runs too; null when a model has no price. */
  readonly maxCostUSD: number | null;
  readonly totalInputTokens: number;
  readonly warnings: ReadonlyArray<string>;
}

/** The steps an OpenCode run of this command goes through; the real plan is the agent's (`--plan-first`). */
export function outlineOf(command: string, writes: boolean, tasks: number): ReadonlyArray<string> {
  const run = writes
    ? ["Read the files the task touches", "Edit them and run the checks", "Report the changes; nothing is applied to your tree without you"]
    : ["Read the code", "Answer; no file is written"];
  if (command === "fanout") return [`Start ${tasks} tasks, each in its own git worktree`, ...run, "Check the results for conflicts"];
  if (command === "best-of") return [`Run the task in ${tasks} separate git worktrees, one per model`, ...run, "Compare the results; you pick one"];
  return run;
}

const sumOrNull = (costs: ReadonlyArray<number | null>): number | null =>
  costs.reduce((sum: number | null, cost) => (sum === null || cost === null ? null : sum + cost), 0);

const runCost = ({ estimate, runs }: DryRunTask): number | null => (estimate.costUSD === null ? null : estimate.costUSD * runs);

/** The sum of the task costs; null when a task has no price. */
export const totalCost = (tasks: ReadonlyArray<DryRunTask>): number | null => sumOrNull(tasks.map(runCost));

/** The sum when every escalation step of every task runs; null when a model has no price. */
export const maxCost = (tasks: ReadonlyArray<DryRunTask>): number | null =>
  sumOrNull(tasks.flatMap((task) => [runCost(task), ...task.escalation.map(({ costUSD }) => costUSD)]));
