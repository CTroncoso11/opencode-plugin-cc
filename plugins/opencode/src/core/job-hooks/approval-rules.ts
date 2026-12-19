// Policy pack: approvalRules turn into edit permission rules of the run's
// session (the registration is in src/lib/job-hooks/approval-rules.ts).

import { Effect } from "effect";
import { approvalSessionRules, replaceApprovalRules } from "../../lib/approval-rules.ts";
import { getConfig } from "../../lib/config.ts";
import { workspaceJobs } from "../../lib/job-control.ts";
import { isStringArray } from "../../lib/json.ts";
import { permissionRules, type PermissionRule } from "../../lib/path-rules.ts";
import type { JobContext } from "../domain/hooks.ts";
import { sessionOf, setPermissions } from "./client.ts";

/** The approval rules an earlier run added to the same OpenCode session. */
const previousRules = (ctx: JobContext): PermissionRule[] =>
  workspaceJobs(ctx.workspace)
    .filter((job) => job.id !== ctx.job.id && job.opencodeSessionId === ctx.sessionId)
    .flatMap((job) => permissionRules(job["policyRules"]));

/** Put the settings' approval rules on the run's session, in place of the rules an earlier run added. */
export const applyApprovalRules = (ctx: JobContext) =>
  Effect.gen(function* () {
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
    const session = yield* sessionOf(ctx);
    yield* setPermissions(ctx, replaceApprovalRules(session.permissions ?? [], previous, rules));
    ctx.update({ policyRules: rules });
    if (rules.length > 0) ctx.log(`Approval rules: ${rules.length} edit rule(s) from the settings`);
  });
