import { readPrompt } from "../lib/args.mjs";
import { EXIT, usageError } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { findJob } from "../lib/job-control.mjs";
import { createJobRecord } from "../lib/tracked-jobs.mjs";
import {
  withTaskOptions, taskRequest, checkModels, resolveBase, createChildren, launchParent, coordinateParent,
  applyEntries, describeApply, saveAppliedFiles, saveEntries, discardEntry, discardEntries, requireParent, entryNumbers,
  printDiffs, refreshEntries, deriveTitle,
} from "../lib/parallel.mjs";
import { schema as taskSchema } from "./task.mjs";

const MIN_CANDIDATES = 2;
const MAX_CANDIDATES = 5;
const ACTIONS = new Set(["pick", "discard", "diff"]);

export const schema = {
  valueOptions: ["base", "title", "verify", "job-id"],
  booleanOptions: ["background", "isolate"],
  listOptions: ["models"],
};

export async function run(argv) {
  const { options, positional, workspace } = await commandContext(argv, withTaskOptions(taskSchema, schema));
  if (options["job-id"]) return coordinate(workspace, String(options["job-id"]));
  if (ACTIONS.has(positional[0]) && /^best-of-/.test(positional[1] ?? "") && options["prompt-file"] === undefined) {
    return followUp(positional, workspace);
  }

  const taskText = readPrompt(options, positional);
  if (!taskText) throw usageError("No task text. Pass the prompt with --prompt-file <path> or as text.");
  const refs = candidateRefs(options.models);
  const { base, dirty } = await resolveBase(workspace, String(options.base ?? "HEAD"), "best-of");

  const specs = refs.map((ref) => {
    const request = taskRequest(workspace, options, taskText, { model: ref });
    return { label: ref, title: `${deriveTitle(taskText, "Best-of")} [${ref}]`, request };
  });
  await checkModels(workspace, specs.map((spec) => spec.request.model));

  const parent = createJobRecord(workspace, "best-of", {
    title: options.title ?? deriveTitle(taskText, "Best-of"),
    agent: specs[0].request.agentName,
    model: null,
    request: {},
    parallel: { kind: "best-of", base, children: [] },
  });
  const entries = await createChildren(workspace, parent, specs, base);
  return launchParent(workspace, parent, {
    command: "best-of",
    background: !!options.background,
    coordinate: () => coordinate(workspace, parent.id),
    started: [
      `OpenCode best-of started${options.background ? " in background" : ""}: ${parent.id}`,
      `Candidates: ${entries.map((entry) => `${entry.n}. ${entry.label} (${entry.jobId})`).join(", ")}`,
      `Base: ${base}${dirty ? " (uncommitted changes in the workspace are not in the candidate worktrees)" : ""}`,
    ],
  });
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

async function coordinate(workspace, parentId) {
  const parent = findJob(workspace, parentId);
  if (!parent || parent.type !== "best-of") throw usageError(`No best-of job ${parentId} in ${workspace}.`);
  await coordinateParent(workspace, parentId, async (entries) => {
    const completed = entries.filter((entry) => entry.status === "completed");
    const text = [
      `${completed.length} of ${entries.length} candidates completed.`,
      completed.length > 0 ? `Compare them below, then pick one: best-of pick ${parentId} <n>.` : null,
    ].filter(Boolean).join("\n");
    return { text, error: completed.length === 0 ? "No candidate completed." : undefined };
  });
  return findJob(workspace, parentId)?.status === "completed" ? EXIT.OK : EXIT.FAILED;
}

async function followUp([action, ref, ...rest], cwdWorkspace) {
  const { job, workspace } = requireParent(ref, cwdWorkspace, "best-of");
  const entries = await refreshEntries(workspace, job);
  const only = entryNumbers(rest, entries);
  if (action === "diff") {
    await printDiffs(workspace, entries, only);
    return EXIT.OK;
  }
  if (action === "pick") {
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
    saveAppliedFiles(workspace, job.id, entries);
    const lines = describeApply(outcome, "candidate");
    if (lines.length > 0) console.log(lines.join("\n"));
    if (outcome.conflicted.length === 0) console.log("The other candidates' worktrees were removed.");
    return outcome.conflicted.length > 0 ? EXIT.FAILED : EXIT.OK;
  }
  await discardEntries(workspace, job.id, entries, only, "candidate");
  return EXIT.OK;
}
