import { readPrompt } from "../lib/args.mjs";
import { commandContext, connectChecked, requireJob } from "../lib/cli.mjs";
import { configuredModel } from "../lib/config.mjs";
import { usageError } from "../lib/errors.mjs";
import { createJobRecord } from "../lib/tracked-jobs.mjs";
import { launchTask } from "../lib/task-launch.mjs";
import { assertApprovablePlan, DEFAULT_APPROVAL_NOTE, inheritedFlags } from "../lib/plan-first.mjs";

export const schema = {
  valueOptions: ["model", "prompt-file"],
  booleanOptions: ["background", "wait"],
};

export async function run(argv) {
  const { options, positional, workspace: cwdWorkspace } = await commandContext(argv, schema);
  const [ref, ...noteWords] = positional;
  if (!ref) throw usageError("approve needs the ID of a --plan-first task.");
  const { job: plan, workspace } = requireJob(ref, cwdWorkspace);
  assertApprovablePlan(plan, workspace);

  const notes = readPrompt(options, noteWords) || DEFAULT_APPROVAL_NOTE;
  const model = options.model
    ? configuredModel(options.model, { workspace, command: "task" }).model ?? null
    : plan.request?.model ?? null;
  await connectChecked(workspace, model ?? undefined);

  const own = Object.fromEntries(["verify", "verify-retries", "model"].filter((key) => options[key] !== undefined).map((key) => [key, options[key]]));
  const flags = { ...inheritedFlags(plan.request?.flags), ...own, approve: true, "resume-job": plan.id };
  const request = {
    taskText: notes, agentName: "build", isWrite: true, resumeSessionId: plan.opencodeSessionId, model, flags,
  };
  const job = createJobRecord(workspace, "task", {
    agent: "build", model, resumeSessionId: plan.opencodeSessionId, request,
    parentJobId: plan.id, title: plan.title ?? null, recipe: plan.recipe ?? null, files: plan.files ?? [], worktree: plan.worktree ?? null,
  });
  return launchTask(workspace, job, { background: !!options.background });
}
