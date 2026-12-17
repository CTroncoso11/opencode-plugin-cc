// Continue a finished task's OpenCode session with a new message. Runs as a
// `task --resume-job <job>` that keeps the job's agent, model and title, so
// every task option works here too. An explicit --agent or --model, or the
// agent or model of a --recipe, replaces the inherited one.

import path from "node:path";

import { commandSchema, parseArgs, workspaceOption } from "../lib/args.mjs";
import { usageError } from "../lib/errors.mjs";
import { requireJob, setCommandName } from "../lib/cli.mjs";
import { resolveWorkspace } from "../lib/workspace.mjs";
import { findRecipe } from "../lib/recipes.mjs";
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
  const recipe = rest.recipe === undefined ? null : findRecipe(String(rest.recipe), workspace);
  const inherit = (key, value) => (rest[key] === undefined && !recipe?.[key] && value ? { [key]: value } : {});
  const flags = {
    ...rest,
    ...inherit("agent", job.agent ?? job.request?.agentName),
    ...inherit("model", job.model),
    ...inherit("title", job.title),
    ...(rest.file ? { file: rest.file.map((file) => path.resolve(baseDir, file)) } : {}),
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
