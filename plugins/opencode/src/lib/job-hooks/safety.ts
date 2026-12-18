// Safety pack: --isolate, --allow-path, --allow-protected, --allow-secrets,
// and the snapshots that undo needs.

import { extendOptions, readPrompt } from "../args.ts";
import { getConfig } from "../config.ts";
import { messageOf, usageError } from "../errors.ts";
import { hasPendingWorktree, isolationMode, recordJobEnd, sweepSnapshots } from "../isolation.ts";
import { findJob, workspaceJobs } from "../job-control.ts";
import { registerJobHook, type JobContext } from "../job-hooks.ts";
import { isRecord, isStringArray } from "../json.ts";
import { editAllowed, editRulesFor, normalizePathGlob, permissionRules, replaceRules, type EditRules, type PermissionRule } from "../path-rules.ts";
import { assertNoSecrets } from "../secret-scan.ts";
import { retainJobsWhen, type JobData } from "../state.ts";

export const TASK_COMMANDS: ReadonlyArray<string> = ["task", "run"];

const stringList = (value: unknown): string[] => (isStringArray(value) ? value : []);

for (const command of TASK_COMMANDS) {
  extendOptions(command, {
    booleanOptions: ["isolate", "allow-protected", "allow-secrets"],
    valueOptions: ["isolation"],
    listOptions: ["allow-path"],
    validate: (options, positional, workspace) => {
      isolationMode(options);
      const allowPaths = options["allow-path"];
      for (const glob of stringList(allowPaths)) normalizePathGlob(glob, workspace);
      if (allowPaths && options["agent"] === "plan") {
        throw usageError("--allow-path limits edits; the plan agent makes none.");
      }
      if (!options["allow-secrets"]) assertNoSecrets(readPrompt(options, positional));
    },
  });
}

const rulesOf = (job: JobData): PermissionRule[] => permissionRules(isRecord(job["editRules"]) ? job["editRules"]["rules"] : undefined);

/** The edit rules an earlier run added to the same OpenCode session. */
function previousRules(ctx: JobContext): PermissionRule[] {
  return workspaceJobs(ctx.workspace)
    .filter((job) => job.id !== ctx.job.id && job.opencodeSessionId === ctx.sessionId)
    .flatMap(rulesOf);
}

const NO_RULES: Omit<EditRules, "protected"> = { allow: [], allowProtected: false, scope: [], guard: [], rules: [] };

async function applyEditRules(ctx: JobContext): Promise<void> {
  const flags = ctx.options.flags ?? {};
  const previous = previousRules(ctx);
  const edit = ctx.options.isWrite
    ? editRulesFor({
      allowPaths: stringList(flags["allow-path"]),
      protectedPaths: getConfig(ctx.workspace).protectedPaths,
      allowProtected: Boolean(flags["allow-protected"]),
      workspace: ctx.workspace,
      root: ctx.directory,
    })
    : NO_RULES;
  if (edit.rules.length > 0 || previous.length > 0) {
    const session = await ctx.client.getSession(ctx.sessionId);
    await ctx.client.setSessionPermissions(ctx.sessionId, replaceRules(session.permissions ?? [], previous, edit));
  }
  if (!ctx.options.isWrite) return;
  ctx.update({ editRules: { allow: edit.allow, allowProtected: edit.allowProtected, rules: edit.rules } });
  ctx.log(`Edit rules: ${edit.allow.length > 0 ? `only ${edit.allow.join(", ")}` : "any path"}; protected paths ${edit.allowProtected ? "allowed" : "denied"}`);
}

async function recordAfterState(ctx: JobContext): Promise<void> {
  const job: JobData = findJob(ctx.workspace, ctx.job.id) ?? ctx.job;
  const fields = await recordJobEnd(ctx.workspace, job, { client: ctx.client, directory: ctx.directory });
  if (Object.keys(fields).length > 0) ctx.update(fields);
  const filesChanged = job["filesChanged"];
  const changed = fields.editedFiles ?? fields.isolation?.files ?? (isRecord(filesChanged) ? stringList(filesChanged["files"]) : []);
  const outside = changed.filter((file) => !editAllowed(file, rulesOf(job)));
  if (outside.length > 0) {
    ctx.update({ editViolations: outside });
    ctx.log(`Files changed outside the edit rules: ${outside.join(", ")}`);
  }
}

retainJobsWhen(hasPendingWorktree);

registerJobHook({
  id: "safety",
  onBeforePrompt: async (ctx) => {
    assertNoSecrets(ctx.prompt, { allow: Boolean(ctx.options.flags?.["allow-secrets"]) });
    await applyEditRules(ctx);
    await sweepSnapshots(ctx.workspace).catch((error: unknown) => ctx.log(`Could not clean up old job snapshots: ${messageOf(error)}`));
  },
  onAfterRun: async (ctx) => {
    try {
      await recordAfterState(ctx);
    } catch (error) {
      ctx.log(`Could not record the job's changes for undo/apply: ${messageOf(error)}`);
    }
  },
});
