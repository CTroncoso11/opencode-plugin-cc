// --plan-first / --approve and --verify / --verify-retries for task runs. The
// programs are in core/job-hooks/flows-verify.ts.

import path from "node:path";
import { isPlanPhase, markRunStart, startPlanOrBuild, verifyAfterRun } from "../../core/job-hooks/flows-verify.ts";
import { extendOptions, workspaceOption, type OptionValue, type ParsedOptions } from "../args.ts";
import { usageError } from "../errors.ts";
import { locateJob } from "../job-control.ts";
import { registerJobHook, type JobContext, type RunResult } from "../job-hooks.ts";
import { approvalFlags, DEFAULT_APPROVAL_NOTE, planApprovalOf, supersedePlans } from "../plan-first.ts";
import { validateVerifyOptions } from "../verify.ts";

function validatePlanOptions(options: ParsedOptions, positional: string[]): void {
  if (options["plan-first"] && options["approve"]) throw usageError("Use --plan-first or --approve, not both.");
  const agent = options["agent"];
  if ((options["plan-first"] || options["approve"]) && agent !== undefined && agent !== "build") {
    throw usageError(`--${options["approve"] ? "approve" : "plan-first"} builds with the build agent; leave out --agent ${String(agent)}.`);
  }
  if (!options["approve"]) return;
  if (!options["resume-job"]) throw usageError("--approve needs --resume-job <plan-job-id>, or use: approve <plan-job-id>.");
  if (options["prompt-file"] === undefined && positional.length === 0) positional.push(DEFAULT_APPROVAL_NOTE);
}

function validateTaskVerifyOptions(options: ParsedOptions): void {
  validateVerifyOptions(options, { requireCommand: !options["approve"] });
  if (options["agent"] === "plan" && Number(options["verify-retries"] ?? 0) > 0) {
    throw usageError("--verify-retries needs an agent that can edit; the plan agent is read-only. Leave out --verify-retries or --agent plan.");
  }
  // A background worker starts in the workspace root, so the folder the caller
  // named is kept as an absolute path for the verify command.
  for (const key of ["cwd", "workspace"]) {
    const folder = options[key];
    if (typeof folder === "string" && folder.trim()) options[key] = path.resolve(folder);
  }
}

const isOptionValue = (value: unknown): value is OptionValue =>
  typeof value === "string" || typeof value === "boolean" || (Array.isArray(value) && value.every((item) => typeof item === "string"));

/**
 * A revision (`--plan-first --resume-job <pending plan>`) keeps the plan's
 * flags and folder unless it gives its own, so approving it builds the same way.
 */
function inheritRevisedPlanFlags(options: ParsedOptions): void {
  const ref = options["resume-job"];
  if (!options["plan-first"] || !ref) return;
  const plan = locateJob(String(ref), path.resolve(workspaceOption(options) || process.cwd())).job;
  if (!plan || planApprovalOf(plan["planApproval"])?.status !== "pending") return;
  for (const [key, value] of Object.entries(approvalFlags(plan, {}))) {
    if (!isOptionValue(value)) continue;
    if (key === "cwd") options["cwd"] = value;
    else if (key !== "approve" && key !== "resume-job" && options[key] === undefined) options[key] = value;
  }
}

extendOptions("task", {
  valueOptions: ["verify", "verify-retries"],
  booleanOptions: ["plan-first", "approve"],
  validate: (options, positional) => {
    inheritRevisedPlanFlags(options);
    validateTaskVerifyOptions(options);
    validatePlanOptions(options, positional);
  },
});
extendOptions("approve", { valueOptions: ["verify", "verify-retries"], validate: (options) => validateVerifyOptions(options, { requireCommand: false }) });

registerJobHook({
  id: "plan-first",
  onBeforePrompt: startPlanOrBuild,
  onAfterRun(ctx: JobContext, result: RunResult) {
    if (!result.ok || !isPlanPhase(ctx)) return;
    if (ctx.options.resumeSessionId) supersedePlans(ctx.workspace, ctx.sessionId, ctx.job.id);
    ctx.update({ planApproval: { status: "pending", approvedBy: null } });
  },
});

registerJobHook({ id: "verify", onBeforePrompt: markRunStart, onAfterRun: verifyAfterRun });
