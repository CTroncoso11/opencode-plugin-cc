// Plumbing shared by the companion subcommands.

import { WAITING_STATUS } from "./inbox.ts";
import { formatJobReport } from "./report-summary.ts";
import { commandSchema, parseArgs, workspaceOption, type OptionSchema, type ParsedOptions } from "./args.ts";
import { commandName, setCommandName } from "./command-name.ts";
import { CompanionError, EXIT, oneLine, type ExitCode } from "./errors.ts";
import { readJson } from "./fs.ts";
import { enrichJob, findJob, locateJob, type StoredJob } from "./job-control.ts";
import { jobReferenceMiss, watchdogStopKind } from "./jobs.ts";
import { isRecord, stringField } from "./json.ts";
import { connect, parseModel, validateAgent, validateModel, type ConnectedClient } from "./opencode-server.ts";
import { jobDataPath } from "./state.ts";
import { resolveJobWorkspace, resolveWorkspace } from "./workspace.ts";

export { commandName, setCommandName };

let currentOptions: ParsedOptions = {};

export interface CommandContext {
  readonly options: ParsedOptions;
  readonly positional: string[];
  readonly workspace: string;
}

/** Whether a command starts a job: always, or decided by its parsed options. */
export type StartsJob = boolean | ((options: CommandContext["options"]) => boolean);

/**
 * Parse a subcommand's arguments, including options added with
 * extendOptions, and resolve its workspace. Validators run after the
 * workspace is known and receive it as their third argument. `command` names
 * the subcommand whose extensions apply, when another subcommand shares its
 * options. With `startsJob`, a missing --cwd means the git root of the process folder.
 */
export async function commandContext(
  argv: ReadonlyArray<string>,
  schema: OptionSchema,
  command: string = commandName(),
  { startsJob = false }: { readonly startsJob?: StartsJob } = {},
): Promise<CommandContext> {
  const full = commandSchema(command, schema);
  const { options, positional } = parseArgs(argv, full);
  currentOptions = options;
  const resolve = (typeof startsJob === "function" ? startsJob(options) : startsJob) ? resolveJobWorkspace : resolveWorkspace;
  const workspace = await resolve(workspaceOption(options));
  for (const validate of full.validators) validate(options, positional, workspace);
  return { options, positional, workspace };
}

/** Connect to OpenCode and reject an unknown model or agent before any job is created. */
export async function connectChecked(workspace: string, model: string | undefined, { agent }: { readonly agent?: string | undefined } = {}): Promise<ConnectedClient> {
  if (model) parseModel(model);
  const client = await connect({ cwd: workspace });
  if (model) await validateModel(client, model);
  if (agent) await validateAgent(client, agent);
  return client;
}

/**
 * Print the terminal report for a finished job. Returns 0 when the job
 * completed, 5 when it waits for input, 6 when the budget stopped it, 1 when it failed or was cancelled.
 */
export function printJobReport(workspace: string, jobId: string): ExitCode {
  const job = findJob(workspace, jobId);
  if (!job) throw new CompanionError(`Job ${jobId} is no longer in ${workspace}.`, EXIT.NOT_FOUND);
  const data = readJson(jobDataPath(workspace, jobId));
  console.log(formatJobReport(workspace, enrichJob(job, workspace), isRecord(data) ? data : undefined, currentOptions));
  const status = stringField(job, "status");
  if (status === "completed") return EXIT.OK;
  if (status === WAITING_STATUS) {
    console.error(`opencode-companion ${commandName()}: job ${jobId} is waiting for input; reply with answer ${jobId} <answer>.`);
    return EXIT.WAITING;
  }
  console.error(`opencode-companion ${commandName()}: job ${jobId} ${status}: ${oneLine(stringField(job, "errorMessage") ?? "no details")}`);
  return status === "failed" && watchdogStopKind(job["stopReason"]) === "budget" ? EXIT.BUDGET : EXIT.FAILED;
}

export interface LocatedJob {
  readonly job: StoredJob;
  readonly workspace: string;
}

/** Find a job by reference in the workspace or, failing that, anywhere. */
export function requireJob(ref: string, workspace: string): LocatedJob {
  const located = locateJob(ref, workspace);
  if (located.ambiguous || !located.job) throw new CompanionError(jobReferenceMiss(ref, located.ambiguous), EXIT.NOT_FOUND);
  return { ...located, job: located.job };
}
