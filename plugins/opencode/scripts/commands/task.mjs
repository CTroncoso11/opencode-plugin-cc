import { readPrompt } from "../lib/args.mjs";
import { EXIT, usageError } from "../lib/errors.mjs";
import { commandContext, connectChecked, printJobReport, requireJob } from "../lib/cli.mjs";
import { configuredModel } from "../lib/config.mjs";
import { startTaskWorker } from "../lib/task-launch.mjs";
import { loadState } from "../lib/state.mjs";
import { isActiveJob, latestTaskSession } from "../lib/job-control.mjs";
import { createJobRecord, getClaudeSessionId } from "../lib/tracked-jobs.mjs";
import { runTask } from "../lib/task-runner.mjs";

export const schema = {
  valueOptions: ["model", "agent", "prompt-file", "resume-job"],
  booleanOptions: ["write", "background", "wait", "resume-last", "fresh"],
};

export async function run(argv) {
  const { options, positional, workspace } = await commandContext(argv, schema);

  const taskText = readPrompt(options, positional);
  if (!taskText) {
    throw usageError("No task text. Pass the prompt as text, with --prompt-file <path>, or with --prompt-file - to read stdin.");
  }
  if ([options["resume-last"], options["resume-job"], options.fresh].filter(Boolean).length > 1) {
    throw usageError("Use only one of --resume-last, --resume-job and --fresh.");
  }

  const isWrite = options.agent !== "plan";
  const agentName = options.agent ?? "build";
  const { model } = configuredModel(options.model, { workspace, command: "task" });
  const resumeSessionId = options["resume-job"]
    ? resumableSession(options["resume-job"], workspace)
    : options["resume-last"]
      ? latestTaskSession(loadState(workspace).jobs, getClaudeSessionId())?.opencodeSessionId ?? null
      : null;
  await connectChecked(workspace, model);

  const request = { taskText, agentName, isWrite, resumeSessionId, model: model ?? null, flags: options };
  const job = createJobRecord(workspace, "task", { agent: agentName, model: request.model, resumeSessionId, request });

  if (options.background) {
    startTaskWorker(workspace, job.id);
    console.log(`OpenCode task started in background: ${job.id}`);
    console.log(`Workspace: ${workspace}`);
    return EXIT.OK;
  }

  try {
    await runTask(workspace, job.id, request);
  } catch {
    // The failure is stored in the job and shown by the report below.
  }
  return printJobReport(workspace, job.id);
}

/**
 * The OpenCode session of an earlier task, for --resume-job. Unlike
 * --resume-last it names one job, so parallel callers never pick up each
 * other's sessions.
 * @param {string} ref - a task ID or unique prefix
 * @param {string} workspace
 * @returns {string}
 */
function resumableSession(ref, workspace) {
  const { job, workspace: owner } = requireJob(ref, workspace);
  if (owner !== workspace) {
    throw usageError(`Job ${job.id} ran in ${owner}; pass --cwd ${owner} to resume it.`);
  }
  if (job.type !== "task" || !job.opencodeSessionId) {
    throw usageError(`Job ${job.id} has no OpenCode task session to resume.`);
  }
  if (isActiveJob(job)) {
    throw usageError(`Job ${job.id} is still ${job.status}; wait for it before resuming its session.`);
  }
  return job.opencodeSessionId;
}
