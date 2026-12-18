import { Console, Effect, Layer } from "effect";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { findJob } from "../../lib/job-control.ts";
import { recordField, stringField } from "../../lib/json.ts";
import { commandInput } from "../cli.ts";
import { CRITERIA, DEFAULT_RUBRIC, parseRubricScores, parseWeights, rankCandidates, type Candidate, type Ranked, type Weights } from "../domain/judge.ts";
import { JudgeOptions } from "../domain/flow-flags.ts";
import { rubricPrompt } from "../domain/flow-prompts.ts";
import type { ParallelEntry } from "../domain/parallel.ts";
import { UsageError, type CompanionFailure } from "../errors.ts";
import { limitFlags } from "../flow-options.ts";
import { runTask } from "../flow-task.ts";
import { loadPacks } from "../legacy.ts";
import { pickCandidate } from "./best-of.ts";
import { followUpContext, parentLayer, type FollowUp } from "../parallel.ts";
import { FlowHost, FlowHostLive } from "../services/FlowHost.ts";
import { Worktree } from "../services/Worktree.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

const taskOf = (workspace: string, entry: ParallelEntry): string =>
  stringField(recordField(findJob(workspace, entry.jobId), "request"), "taskText") ?? entry.title;

/** The candidates of a best-of that finished and changed files. */
export const judgeable = (entries: ReadonlyArray<ParallelEntry>): ParallelEntry[] =>
  entries.filter((entry) => entry.status === "completed" && entry.files.length > 0 && !entry.discarded);

const asCandidate = (entry: ParallelEntry, rubric: ReadonlyMap<number, { readonly score: number }> | null): Candidate => ({
  n: entry.n,
  label: entry.label,
  testsPassed: entry.verify?.passed ?? null,
  lines: entry.insertions + entry.deletions,
  rubric: rubric?.get(entry.n)?.score ?? null,
});

/** Ask a model to score every candidate's patch; null when it fails or answers badly. */
const rubricScores = (context: FollowUp, candidates: ReadonlyArray<ParallelEntry>, rubric: string, model: string | undefined, limits: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const worktrees = yield* Worktree;
    const patches = yield* Effect.forEach(candidates, (entry) =>
      Effect.gen(function* () {
        const info = findJob(context.workspace, entry.jobId)?.worktree;
        const diff = info ? yield* worktrees.diff(context.workspace, info).pipe(Effect.orElseSucceed(() => null)) : null;
        return { n: entry.n, label: entry.label, patch: diff?.patch ?? "" };
      }));
    const first = candidates[0];
    const task = first ? taskOf(context.workspace, first) : context.job.title ?? "";
    const outcome = yield* runTask({ cwd: context.workspace, prompt: rubricPrompt(task, rubric, patches), agent: "plan", model, title: "judge rubric", flags: limits });
    return outcome.ok ? parseRubricScores(outcome.text) : null;
  });

const cell = (value: number | undefined): string => (value === undefined ? "-" : value.toFixed(2));

/** The ranking as text. */
export function describeRanking(ranked: ReadonlyArray<Ranked>, weights: Weights): string {
  const rows = ranked.map((item, index) => {
    const tests = item.testsPassed === null ? "no verify" : item.testsPassed ? "pass" : "FAIL";
    return `${index + 1}. candidate ${item.n} (${item.label}): ${item.total.toFixed(2)}  tests ${tests}, ${item.lines} lines changed, rubric ${item.rubric === null ? "-" : `${item.rubric}/10`}`;
  });
  const scores = ranked[0]?.scores ?? {};
  const used = CRITERIA.filter((name) => name in scores).map((name) => `${name} ${cell(weights[name])}`).join(", ");
  return [...rows, `Weights: ${used}`].join("\n");
}

export const judge = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, positional, workspace } = yield* commandInput(argv, JudgeOptions);
    const [ref] = positional;
    if (!ref) return yield* new UsageError({ message: "judge needs the best-of job ID: judge <best-of-id> [--weights tests=5,size=2,rubric=3] [--pick]." });
    const weights = yield* parseWeights(options.weights);
    const context = yield* followUpContext(ref, [], workspace, "best-of");
    const candidates = judgeable(context.entries);
    if (candidates.length === 0) return yield* new UsageError({ message: `Job ${context.job.id} has no completed candidate with changes to judge.` });

    const useRubric = !options["no-rubric"] && weights.rubric > 0;
    const rubric = useRubric
      ? yield* rubricScores(context, candidates, options.rubric ?? DEFAULT_RUBRIC, options["rubric-model"], limitFlags(options)).pipe(
        Effect.catch((error: CompanionFailure) => Console.error(`judge: the rubric job failed (${error._tag}: ${error.message}).`).pipe(Effect.as(null))),
      )
      : null;
    if (useRubric && !rubric) yield* Console.error("judge: the rubric is left out; the rubric model gave no usable scores.");
    const ranked = rankCandidates(candidates.map((entry) => asCandidate(entry, rubric)), weights);
    const [best] = ranked;
    if (!best) return EXIT.FAILED;

    yield* Console.log(options.json
      ? JSON.stringify({ job: context.job.id, winner: best.n, weights, ranking: ranked }, null, 2)
      : `${describeRanking(ranked, weights)}\nBest: candidate ${best.n}. ${options.pick ? "" : `Apply it: best-of pick ${context.job.id} ${best.n}`}`.trimEnd());
    if (!options.pick) return EXIT.OK;
    const { outcome, picked } = yield* pickCandidate({ ...context, only: [best.n] });
    if (outcome.conflicted.length > 0) yield* Console.error(`judge: candidate ${best.n} conflicts with the workspace; nothing was applied.`);
    else yield* Console.log(picked ? `Applied candidate ${best.n}; the other worktrees were removed.` : `Candidate ${best.n} was not applied.`);
    return picked ? EXIT.OK : EXIT.FAILED;
  });

export const layer = Layer.mergeAll(parentLayer, FlowHostLive, WorkspaceOnGit);
