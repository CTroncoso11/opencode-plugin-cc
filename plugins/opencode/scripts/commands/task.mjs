import path from "node:path";
import process from "node:process";
import fs from "node:fs";

import { readPrompt } from "../lib/args.mjs";
import { EXIT, CompanionError, usageError } from "../lib/errors.mjs";
import { commandContext, commandName, connectChecked, printJobReport, requireJob } from "../lib/cli.mjs";
import { getConfig } from "../lib/config.mjs";
import { escalationChain, routeModel, runRoutedTask } from "../lib/model-routing.mjs";
import { spawnOrphan } from "../lib/process.mjs";
import { loadState, upsertJob, jobLogPath } from "../lib/state.mjs";
import { isActiveJob, latestTaskSession } from "../lib/job-control.mjs";
import { createJobRecord, getClaudeSessionId } from "../lib/tracked-jobs.mjs";
import { awaitJobReport, BLOCKING_WAIT_SECONDS, parseMaxWait, RUN_MAX_WAIT_LIMIT } from "../lib/job-wait.mjs";
import { taskIsolation } from "../lib/isolation.mjs";

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(import.meta.dirname, "../..");
const COMPANION_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "opencode-companion.mjs");

export const schema = {
  valueOptions: ["model", "agent", "prompt-file", "resume-job", "max-wait"],
  booleanOptions: ["write", "background", "wait", "resume-last", "fresh"],
};

export async function run(argv) {
  const startedAt = Date.now();
  const { options, positional, workspace } = await commandContext(argv, schema, "task");

  const taskText = readPrompt(options, positional);
  if (!taskText) {
    throw usageError("No task text. Pass the prompt as text, with --prompt-file <path>, or with --prompt-file - to read stdin.");
  }
  if ([options["resume-last"], options["resume-job"], options.fresh].filter(Boolean).length > 1) {
    throw usageError("Use only one of --resume-last, --resume-job and --fresh.");
  }
  if (options.background && options.wait) {
    throw usageError(commandName() === "run"
      ? "run always waits; use task --background to start without waiting."
      : "Use only one of --background and --wait.");
  }
  if (options["max-wait"] !== undefined && !options.wait) throw usageError("--max-wait needs --wait (or the run subcommand).");
  const maxWait = options.wait ? parseMaxWait(options["max-wait"], BLOCKING_WAIT_SECONDS, RUN_MAX_WAIT_LIMIT) : 0;

  const isWrite = options.agent !== "plan";
  const agentName = options.agent ?? "build";
  const { model, routing } = routeModel(options.model, workspace, "task");
  if (options.escalate) escalationChain(options.escalate, getConfig(workspace));
  const resumeSessionId = options["resume-job"]
    ? resumableSession(options["resume-job"], workspace)
    : options["resume-last"]
      ? latestTaskSession(loadState(workspace).jobs, getClaudeSessionId())?.opencodeSessionId ?? null
      : null;
  await connectChecked(workspace, model, { agent: options.agent });

  const request = { taskText, agentName, isWrite, resumeSessionId, model: model ?? null, profile: routing.profile, flags: options };
  const isolation = await taskIsolation(workspace, { isolate: options.isolate === true, resumeSessionId });
  const job = createJobRecord(workspace, "task", { agent: agentName, model: request.model, resumeSessionId, request, routing, ...isolation });

  if (options.background || options.wait) {
    const logFile = jobLogPath(workspace, job.id);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    upsertJob(workspace, { id: job.id, status: "queued", phase: "queued", logFile });
    // The worker reads the prompt from the job record, so the prompt never
    // passes through a command line. It is not a child of this process, so it
    // keeps running when a blocking run call is killed.
    let pid;
    try {
      pid = await spawnOrphan(process.execPath, [COMPANION_SCRIPT, "task-worker", "--job-id", job.id, "--cwd", workspace], {
        cwd: workspace,
        logFile,
      });
    } catch (err) {
      const errorMessage = `Worker did not start: ${err.message}`;
      upsertJob(workspace, { id: job.id, status: "failed", phase: "failed", completedAt: new Date().toISOString(), errorMessage });
      throw new CompanionError(errorMessage, EXIT.FAILED);
    }
    upsertJob(workspace, { id: job.id, pid });
    if (options.wait) {
      console.error(`OpenCode task started: ${job.id}`);
      return awaitJobReport(workspace, job.id, { startedAt, deadline: startedAt + maxWait * 1000 });
    }
    console.log(`OpenCode task started in background: ${job.id}`);
    console.log(`Workspace: ${workspace}`);
    return EXIT.OK;
  }

  const last = await runRoutedTask(workspace, job.id, request);
  return printJobReport(workspace, last.jobId);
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
