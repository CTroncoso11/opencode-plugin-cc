// Policy pack: approvalRules turn into edit permission rules of the run's
// session, so an edit under a listed path waits for an answer (ask), is
// refused (deny) or goes ahead (allow).

import { approvalSessionRules, replaceApprovalRules } from "../approval-rules.ts";
import { getConfig } from "../config.ts";
import { isStringArray } from "../json.ts";
import { registerJobHook, type JobContext } from "../job-hooks.ts";
import { workspaceJobs } from "../job-control.ts";
import { permissionRules, type PermissionRule } from "../path-rules.ts";

/** The approval rules an earlier run added to the same OpenCode session. */
const previousRules = (ctx: JobContext): PermissionRule[] =>
  workspaceJobs(ctx.workspace)
    .filter((job) => job.id !== ctx.job.id && job.opencodeSessionId === ctx.sessionId)
    .flatMap((job) => permissionRules(job["policyRules"]));

async function applyApprovalRules(ctx: JobContext): Promise<void> {
  if (!ctx.options.isWrite) return;
  const allowPaths = ctx.options.flags?.["allow-path"];
  const rules = approvalSessionRules({
    rules: getConfig(ctx.workspace).approvalRules,
    workspace: ctx.workspace,
    root: ctx.directory,
    scoped: isStringArray(allowPaths) && allowPaths.length > 0,
  });
  const previous = previousRules(ctx);
  if (rules.length === 0 && previous.length === 0) return;
  const session = await ctx.client.getSession(ctx.sessionId);
  await ctx.client.setSessionPermissions(ctx.sessionId, replaceApprovalRules(session.permissions ?? [], previous, rules));
  ctx.update({ policyRules: rules });
  if (rules.length > 0) ctx.log(`Approval rules: ${rules.length} edit rule(s) from the settings`);
}

registerJobHook({ id: "approval-rules", onBeforePrompt: applyApprovalRules });
