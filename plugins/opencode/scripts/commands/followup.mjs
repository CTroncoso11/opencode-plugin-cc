// Continue a finished task's OpenCode session with a new message. Runs as a
// `task --resume-job <job>` that keeps the job's agent and model, so every
// task option works here too.

import path from "node:path";

import { commandSchema, parseArgs, workspaceOption } from "../lib/args.mjs";
import { usageError } from "../lib/errors.mjs";
import { requireJob, setCommandName } from "../lib/cli.mjs";
import { resolveWorkspace } from "../lib/workspace.mjs";
import * as task from "./task.mjs";

const SESSION_OPTIONS = ["resume-job", "resume-last", "fresh"];

export const schema = task.schema;

export async function run(argv) {
  const { options, positional } = parseArgs(argv, commandSchema("task", task.schema));
  const [ref, ...message] = positional;
  if (!ref) throw usageError('followup needs a job ID and a message: followup <job-id> "<message>".');
  const conflicting = SESSION_OPTIONS.filter((key) => options[key] !== undefined);
  if (conflicting.length > 0) throw usageError(`followup continues the job's own session; remove --${conflicting.join(", --")}.`);
  if (message.length === 0 && options["prompt-file"] === undefined) {
    throw usageError(`followup needs a message for job ${ref}, as text or with --prompt-file.`);
  }

  const baseDir = path.resolve(workspaceOption(options) ?? process.cwd());
  const { job, workspace } = requireJob(ref, await resolveWorkspace(workspaceOption(options)));
  const rest = { ...options };
  delete rest.cwd;
  delete rest.workspace;
  const flags = {
    ...rest,
    ...(rest.agent === undefined && (job.agent ?? job.request?.agentName) ? { agent: job.agent ?? job.request.agentName } : {}),
    ...(rest.model === undefined && job.model ? { model: job.model } : {}),
    ...(rest.title === undefined && job.title ? { title: job.title } : {}),
    ...(rest.file ? { file: rest.file.map((file) => path.resolve(baseDir, file)) } : {}),
    ...(rest["prompt-file"] && rest["prompt-file"] !== "-" ? { "prompt-file": path.resolve(baseDir, rest["prompt-file"]) } : {}),
  };
  setCommandName("task");
  return task.run([...toArgv(flags), "--cwd", workspace, "--resume-job", job.id, "--", ...message]);
}

/**
 * Write parsed options back as arguments: `--key=value` for values, one per
 * entry for lists, `--key` for booleans.
 * @param {Record<string, string|boolean|string[]>} options
 * @returns {string[]}
 */
function toArgv(options) {
  return Object.entries(options).flatMap(([key, value]) => {
    if (value === true) return [`--${key}`];
    if (Array.isArray(value)) return value.map((entry) => `--${key}=${entry}`);
    return [`--${key}=${value}`];
  });
}
