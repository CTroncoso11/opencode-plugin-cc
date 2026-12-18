// Plumbing shared by the companion subcommands.

import { commandSchema, parseArgs, workspaceOption } from "./args.mjs";
import { EXIT, CompanionError, oneLine } from "./errors.mjs";
import { resolveWorkspace } from "./workspace.mjs";
import { connect, parseModel, validateAgent, validateModel } from "./opencode-server.mjs";
import { jobDataPath } from "./state.mjs";
import { enrichJob, findJob, locateJob } from "./job-control.mjs";
import { formatJobReport } from "./report-summary.mjs";
import { readJson } from "./fs.mjs";
import { WAITING_STATUS } from "./inbox.mjs";

let currentCommand = "";
let currentOptions = {};

/**
 * Remember the running subcommand, for messages that name it.
 * @param {string} name
 */
export function setCommandName(name) {
  currentCommand = name;
}

/** @returns {string} */
export function commandName() {
  return currentCommand;
}

/**
 * Parse a subcommand's arguments, including options added with
 * extendOptions, and resolve its workspace. Validators run after the
 * workspace is known and receive it as their third argument.
 * @param {string[]} argv
 * @param {import("./args.mjs").OptionSchema} schema
 * @param {string} [command] - whose extensions apply, when another subcommand shares its options
 */
export async function commandContext(argv, schema, command = currentCommand) {
  const full = commandSchema(command, schema);
  const { options, positional } = parseArgs(argv, full);
  currentOptions = options;
  const workspace = await resolveWorkspace(workspaceOption(options));
  for (const validate of full.validators) validate(options, positional, workspace);
  return { options, positional, workspace };
}

/**
 * Connect to OpenCode and reject an unknown model or agent before any job
 * is created.
 * @param {string} workspace
 * @param {string|undefined} model
 * @param {{ agent?: string }} [opts]
 */
export async function connectChecked(workspace, model, { agent } = {}) {
  if (model) parseModel(model);
  const client = await connect({ cwd: workspace });
  if (model) await validateModel(client, model);
  if (agent) await validateAgent(client, agent);
  return client;
}

/**
 * Print the terminal report for a finished job.
 * @param {string} workspace
 * @param {string} jobId
 * @returns {number} 0 when the job completed, 5 when it waits for input, 1 when it failed or was cancelled
 */
export function printJobReport(workspace, jobId) {
  const job = findJob(workspace, jobId);
  if (!job) throw new CompanionError(`Job ${jobId} is no longer in ${workspace}.`, EXIT.NOT_FOUND);
  console.log(formatJobReport(workspace, enrichJob(job, workspace), readJson(jobDataPath(workspace, job.id)), currentOptions));
  if (job.status === "completed") return EXIT.OK;
  if (job.status === WAITING_STATUS) {
    console.error(`opencode-companion ${currentCommand}: job ${job.id} is waiting for input; reply with answer ${job.id} <answer>.`);
    return EXIT.WAITING;
  }
  console.error(`opencode-companion ${currentCommand}: job ${job.id} ${job.status}: ${oneLine(job.errorMessage ?? "no details")}`);
  return EXIT.FAILED;
}

/**
 * Find a job by reference in the workspace or, failing that, anywhere.
 * @param {string} ref
 * @param {string} workspace
 * @returns {{ job: object, workspace: string }}
 */
export function requireJob(ref, workspace) {
  const located = locateJob(ref, workspace);
  if (located.ambiguous) {
    throw new CompanionError(`Job reference "${ref}" matches more than one job. Use a longer ID.`, EXIT.NOT_FOUND);
  }
  if (!located.job) throw new CompanionError(`No job found for "${ref}".`, EXIT.NOT_FOUND);
  return located;
}
