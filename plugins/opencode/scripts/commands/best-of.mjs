import { readPrompt } from "../lib/args.mjs";
import { EXIT, usageError } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import {
  withTaskOptions, taskRequest, checkModels, resolveBase, startParent, coordinateParent, applyEntries, describeApply,
  saveEntries, discardEntry, followUpParent, deriveTitle, parentMaxWait,
} from "../lib/parallel.mjs";
import { schema as taskSchema } from "./task.mjs";

const MIN_CANDIDATES = 2;
const MAX_CANDIDATES = 5;
const ACTIONS = new Set(["pick", "discard", "diff"]);

export const schema = {
  valueOptions: ["base", "title", "verify", "setup", "max-wait", "job-id"],
  booleanOptions: ["background", "isolate"],
  listOptions: ["models"],
};

export async function run(argv) {
  const { options, positional, workspace } = await commandContext(argv, withTaskOptions(taskSchema, schema));
  if (options["job-id"]) return coordinate(workspace, String(options["job-id"]));
  if (isFollowUp(positional, options)) {
    return followUpParent(positional, workspace, { type: "best-of", noun: "candidate", actions: { pick } });
  }

  const taskText = readPrompt(options, positional);
  if (!taskText) throw usageError("No task text. Pass the prompt with --prompt-file <path> or as text.");
  const refs = candidateRefs(options.models);
  const maxWait = parentMaxWait(options);
  const { base, dirty } = await resolveBase(workspace, String(options.base ?? "HEAD"), "best-of");

  const specs = distinctCandidates(refs.map((ref) => {
    const request = taskRequest(workspace, options, taskText, { model: ref });
    return { label: ref, title: `${deriveTitle(taskText, "Best-of")} [${ref}]`, request };
  }));
  await checkModels(workspace, specs.map((spec) => spec.request.model));

  return startParent(workspace, "best-of", {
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
}

/**
 * `pick|discard|diff <job> [n ...]` is a follow-up action. With --models
 * the words could be a prompt, so they count as an action only when they
 * look like one: a single job reference, then entry numbers.
 * @param {string[]} positional
 * @param {Record<string, unknown>} options
 * @returns {boolean}
 */
export function isFollowUp(positional, options) {
  if (!ACTIONS.has(positional[0]) || options["prompt-file"] !== undefined) return false;
  if (options.models === undefined) return true;
  const [, ref, ...rest] = positional;
  return /^[\w.-]+$/.test(ref ?? "") && rest.every((word) => /^[\d,]+$/.test(word));
}

/**
 * The candidates from --models: 2 to 5 distinct models or profile names,
 * comma-separated or repeated.
 * @param {string[]|undefined} values
 * @returns {string[]}
 */
export function candidateRefs(values) {
  const refs = [...new Set((values ?? []).flatMap((value) => String(value).split(",")).map((ref) => ref.trim()).filter(Boolean))];
  if (refs.length < MIN_CANDIDATES || refs.length > MAX_CANDIDATES) {
    throw usageError(`best-of needs ${MIN_CANDIDATES} to ${MAX_CANDIDATES} different models or profiles: --models a,b[,c].`);
  }
  return refs;
}

/**
 * Reject two candidates that resolve to the same model, such as a profile
 * and the model it names.
 * @param {{ label: string, request: { model: string|null } }[]} specs
 * @returns {{ label: string, request: { model: string|null } }[]}
 */
export function distinctCandidates(specs) {
  const seen = new Map();
  for (const spec of specs) {
    const model = spec.request.model ?? "agent default";
    if (seen.has(model)) {
      throw usageError(`"${seen.get(model)}" and "${spec.label}" are the same model (${model}); best-of needs different models.`);
    }
    seen.set(model, spec.label);
  }
  return specs;
}

function coordinate(workspace, parentId) {
  return coordinateParent(workspace, parentId, "best-of", async (entries) => {
    const completed = entries.filter((entry) => entry.status === "completed");
    const text = [
      `${completed.length} of ${entries.length} candidates completed.`,
      completed.length > 0 ? `Compare them below, then pick one: best-of pick ${parentId} <n>.` : null,
    ].filter(Boolean).join("\n");
    return { text, error: completed.length === 0 ? "No candidate completed." : undefined };
  });
}

async function pick({ job, workspace, entries, only }) {
  if (!only || only.length !== 1) throw usageError(`Pick one candidate: best-of pick ${job.id} <n>.`);
  const chosen = entries.find((e) => e.n === only[0]);
  if (chosen.status !== "completed") throw usageError(`Candidate ${chosen.n} did not complete (${chosen.status}).`);
  if (!chosen.worktree) throw usageError(`Candidate ${chosen.n} has no worktree any more.`);
  const outcome = await applyEntries(workspace, entries, only);
  if (outcome.applied.length === 0 && outcome.conflicted.length === 0) console.log(`Candidate ${chosen.n} changed no files; nothing to apply.`);
  if (outcome.conflicted.length === 0) {
    chosen.picked = true;
    for (const entry of entries.filter((e) => e.worktree)) await discardEntry(workspace, entry);
  }
  saveEntries(workspace, job.id, entries);
  const lines = describeApply(outcome, "candidate");
  if (lines.length > 0) console.log(lines.join("\n"));
  if (outcome.conflicted.length === 0) console.log("The other candidates' worktrees were removed.");
  return outcome.conflicted.length > 0 ? EXIT.FAILED : EXIT.OK;
}
