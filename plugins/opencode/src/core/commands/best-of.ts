import { Console, Effect } from "effect";
import { readPrompt } from "../../lib/args.ts";
import { EXIT, usageError } from "../../lib/errors.ts";
import { deriveTitle, describeApply, parentMaxWait, taskRequest, withTaskOptions } from "../../lib/parallel.ts";
import { TASK_SCHEMA } from "../../lib/task-options.ts";
import { BestOfOptions } from "../domain/flags.ts";
import type { ChildSpec, ParallelEntry } from "../domain/parallel.ts";
import { UsageError } from "../errors.ts";
import { extendedCommandInput, legacy, loadPacks } from "../legacy.ts";
import {
  applyEntries, checkModels, coordinateParent, discardEntry, followUpParent, parentLayer, resolveBase, saveEntries, startParent,
  type FollowUp,
} from "../parallel.ts";

const MIN_CANDIDATES = 2;
const MAX_CANDIDATES = 5;
const ACTIONS: ReadonlySet<string> = new Set(["pick", "discard", "diff"]);

/**
 * `pick|discard|diff <job> [n ...]` is a follow-up action. With --models
 * the words could be a prompt, so they count as an action only when they
 * look like one: a single job reference, then entry numbers.
 */
export function isFollowUp(positional: ReadonlyArray<string>, options: Readonly<Record<string, unknown>>): boolean {
  const [action, ref, ...rest] = positional;
  if (action === undefined || !ACTIONS.has(action) || options["prompt-file"] !== undefined) return false;
  if (options["models"] === undefined) return true;
  return /^[\w.-]+$/.test(ref ?? "") && rest.every((word) => /^[\d,]+$/.test(word));
}

/** The candidates from --models: 2 to 5 distinct models or profile names, comma-separated or repeated. */
export function candidateRefs(values: ReadonlyArray<string> | undefined): string[] {
  const refs = [...new Set((values ?? []).flatMap((value) => value.split(",")).map((ref) => ref.trim()).filter(Boolean))];
  if (refs.length < MIN_CANDIDATES || refs.length > MAX_CANDIDATES) {
    throw usageError(`best-of needs ${MIN_CANDIDATES} to ${MAX_CANDIDATES} different models or profiles: --models a,b[,c].`);
  }
  return refs;
}

interface Candidate {
  readonly label: string;
  readonly request: { readonly model: string | null };
}

/** Reject two candidates that resolve to the same model, such as a profile and the model it names. */
export function distinctCandidates<C extends Candidate>(specs: ReadonlyArray<C>): C[] {
  const seen = new Map<string, string>();
  for (const spec of specs) {
    const model = spec.request.model ?? "agent default";
    const earlier = seen.get(model);
    if (earlier !== undefined) {
      throw usageError(`"${earlier}" and "${spec.label}" are the same model (${model}); best-of needs different models.`);
    }
    seen.set(model, spec.label);
  }
  return [...specs];
}

const coordinate = (workspace: string, parentId: string) =>
  coordinateParent(workspace, parentId, "best-of", (entries) => {
    const completed = entries.filter((entry) => entry.status === "completed");
    const text = [
      `${completed.length} of ${entries.length} candidates completed.`,
      completed.length > 0 ? `Compare them below, then pick one: best-of pick ${parentId} <n>.` : null,
    ].filter(Boolean).join("\n");
    return Effect.succeed({ text, error: completed.length === 0 ? "No candidate completed." : undefined });
  });

const pick = ({ job, workspace, entries, only }: FollowUp) =>
  Effect.gen(function* () {
    const n = only?.length === 1 ? only[0] : undefined;
    const chosen = entries.find((entry) => entry.n === n);
    if (!chosen) return yield* new UsageError({ message: `Pick one candidate: best-of pick ${job.id} <n>.` });
    if (chosen.status !== "completed") return yield* new UsageError({ message: `Candidate ${chosen.n} did not complete (${chosen.status}).` });
    if (!chosen.worktree) return yield* new UsageError({ message: `Candidate ${chosen.n} has no worktree any more.` });
    const { entries: applied, outcome } = yield* applyEntries(workspace, entries, only);
    if (outcome.applied.length === 0 && outcome.conflicted.length === 0) yield* Console.log(`Candidate ${chosen.n} changed no files; nothing to apply.`);
    const picked = outcome.conflicted.length === 0;
    const next = picked
      ? yield* Effect.forEach(applied, (entry) => {
        const marked: ParallelEntry = entry.n === chosen.n ? { ...entry, picked: true } : entry;
        return marked.worktree ? discardEntry(workspace, marked) : Effect.succeed(marked);
      })
      : applied;
    yield* saveEntries(workspace, job.id, next);
    const lines = describeApply(outcome, "candidate");
    if (lines.length > 0) yield* Console.log(lines.join("\n"));
    if (picked) yield* Console.log("The other candidates' worktrees were removed.");
    return picked ? EXIT.OK : EXIT.FAILED;
  });

export const bestOf = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, raw, positional, workspace } = yield* extendedCommandInput(argv, BestOfOptions, withTaskOptions(TASK_SCHEMA, BestOfOptions), "best-of");
    if (options["job-id"]) return yield* coordinate(workspace, options["job-id"]);
    if (isFollowUp(positional, raw)) {
      return yield* followUpParent(positional, workspace, { type: "best-of", noun: "candidate", actions: { pick } });
    }

    const taskText = yield* legacy(() => readPrompt(raw, positional));
    if (!taskText) return yield* new UsageError({ message: "No task text. Pass the prompt with --prompt-file <path> or as text." });
    const refs = yield* legacy(() => candidateRefs(options.models));
    const maxWait = yield* legacy(() => parentMaxWait(raw));
    const { base, dirty } = yield* resolveBase(workspace, options.base ?? "HEAD", "best-of");

    const specs = yield* legacy(() => distinctCandidates(refs.map((ref): ChildSpec => ({
      label: ref, title: `${deriveTitle(taskText, "Best-of")} [${ref}]`, request: taskRequest(workspace, raw, taskText, { model: ref }),
    }))));
    yield* checkModels(workspace, specs.map((spec) => spec.request.model));

    return yield* startParent(workspace, "best-of", {
      title: options.title ?? deriveTitle(taskText, "Best-of"),
      request: { setup: options.setup ?? null },
      specs,
      base,
      background: !!options.background,
      maxWait,
      describe: (entries) => [
        `Candidates: ${entries.map((entry) => `${entry.n}. ${entry.label} (${entry.jobId})`).join(", ")}`,
        `Base: ${base}${dirty ? " (uncommitted changes in the workspace are not in the candidate worktrees)" : ""}`,
      ],
    });
  });

export const layer = parentLayer;
