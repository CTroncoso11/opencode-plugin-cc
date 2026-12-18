// --plan-first / --approve and --verify / --verify-retries for task runs.

import path from "node:path";
import type { VerifyRun } from "../../core/domain/verify.ts";
import { extendOptions, workspaceOption, type OptionValue, type ParsedOptions } from "../args.ts";
import { getConfig, resolveProfile } from "../config.ts";
import { messageOf, usageError } from "../errors.ts";
import { findJob, locateJob, matchJobReference, workspaceJobs } from "../job-control.ts";
import { listJobHooks, registerJobHook, runJobHooks, type JobContext, type ProgressSnapshot, type RunResult } from "../job-hooks.ts";
import { extractResponseText } from "../opencode-server.ts";
import {
  approvalFlags, approvalPrompt, DEFAULT_APPROVAL_NOTE, liftPlanRestrictions, markPlanApproved, pendingPlans, planApprovalOf, planPrompt,
  revisePlanPrompt, supersedePlans,
} from "../plan-first.ts";
import { recordOutcome } from "../tracked-jobs.ts";
import { describeVerifyFailure, runVerifyCommand, validateVerifyOptions, verifyDirectory, verifyRetryPrompt } from "../verify.ts";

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

const flagsOf = (ctx: JobContext): Readonly<Record<string, unknown>> => ctx.options.flags ?? {};
const isPlanPhase = (ctx: JobContext): boolean => !!flagsOf(ctx)["plan-first"];

async function startPlanOrBuild(ctx: JobContext): Promise<void> {
  const flags = flagsOf(ctx);
  if (flags["plan-first"]) {
    Object.assign(ctx.options, { agentName: "plan", isWrite: false });
    const earlier = ctx.options.resumeSessionId ? pendingPlans(ctx.workspace, ctx.sessionId, ctx.job.id) : [];
    const revisedFrom = earlier.at(-1);
    ctx.prompt = revisedFrom === undefined ? planPrompt(ctx.prompt) : revisePlanPrompt(ctx.prompt);
    if (revisedFrom !== undefined && !ctx.job.parentJobId) ctx.update({ parentJobId: revisedFrom });
    ctx.update({ agent: "plan", planApproval: { status: "planning", approvedBy: null } });
    ctx.log("[planning] Plan first: the plan agent plans; approve the plan to build it");
  } else if (flags["approve"]) {
    const plan = ctx.job.parentJobId
      ? findJob(ctx.workspace, ctx.job.parentJobId)
      : matchJobReference(workspaceJobs(ctx.workspace), String(flags["resume-job"] ?? "")).job;
    ctx.prompt = approvalPrompt(ctx.prompt);
    await liftPlanRestrictions(ctx.client, ctx.sessionId);
    if (plan) {
      if (planApprovalOf(plan["planApproval"])?.approvedBy !== ctx.job.id) markPlanApproved(ctx.workspace, plan.id, ctx.job.id);
      if (!ctx.job.parentJobId) ctx.update({ parentJobId: plan.id });
      ctx.log(`[building] Building the approved plan of job ${plan.id}`);
    }
  }
}

registerJobHook({
  id: "plan-first",
  onBeforePrompt: startPlanOrBuild,
  onAfterRun(ctx: JobContext, result: RunResult) {
    if (!result.ok || !isPlanPhase(ctx)) return;
    if (ctx.options.resumeSessionId) supersedePlans(ctx.workspace, ctx.sessionId, ctx.job.id);
    ctx.update({ planApproval: { status: "pending", approvedBy: null } });
  },
});

const runStarts = new WeakMap<JobContext, number>();

/** The model for fix-up turns: the verify entry of commandModels, else the task's model. */
function retryModel(ctx: JobContext): string | undefined {
  const config = getConfig(ctx.workspace);
  const configured = config.commandModels["verify"];
  return (configured ? resolveProfile(configured, config.profiles).model : ctx.options.model) ?? undefined;
}

/** Send a failed verify run back to the session; the reply becomes the run's result. */
async function sendFix(ctx: JobContext, result: RunResult, cmd: string, retries: number, run: VerifyRun, attempt: number, signal: AbortSignal): Promise<void> {
  ctx.update({ phase: "investigating" });
  ctx.log("[investigating] Sending the verify failure back to OpenCode");
  const onProgress = listJobHooks("onProgress").length > 0
    ? (snapshot: ProgressSnapshot) => runJobHooks("onProgress", ctx, snapshot)
    : undefined;
  const response = await ctx.client.sendPrompt(ctx.sessionId, verifyRetryPrompt(cmd, run, { attempt, retries }), {
    ...ctx.promptOptions,
    agent: ctx.options.agentName,
    model: retryModel(ctx),
    readOnly: !ctx.options.isWrite,
    signal,
    timeoutMs: ctx.timeoutMs,
    onProgress,
  });
  result.response = response;
  result.text = extractResponseText("content" in response ? response : null);
}

async function verifyAfterRun(ctx: JobContext, result: RunResult): Promise<void> {
  const flags = flagsOf(ctx);
  const cmd = typeof flags["verify"] === "string" ? flags["verify"] : null;
  if (!result.ok || !cmd || isPlanPhase(ctx)) return;
  const retries = Number(flags["verify-retries"] ?? 0);
  const cwd = verifyDirectory({ workspace: ctx.workspace, directory: ctx.directory, flags });
  const withJob = (signal: AbortSignal) => AbortSignal.any([signal, ctx.signal]);
  const { runVerifyLoop } = await import("../../core/verify.ts");
  const outcome = await runVerifyLoop({
    cmd,
    retries,
    run: (signal) => runVerifyCommand(cmd, { cwd, signal: withJob(signal) }),
    starting: (attempt) => {
      ctx.update({ phase: "verifying" });
      ctx.log(`[verifying] Running ${cmd} (attempt ${attempt} of ${retries + 1})`);
    },
    finished: (attempt, run) => {
      ctx.update({ verify: { cmd, passed: run.passed, attempts: attempt, output: run.output } });
      ctx.log(`[verifying] ${run.passed ? "Passed" : `Failed: ${describeVerifyFailure(cmd, run)}`}`);
    },
    fix: (run, attempt, signal) => sendFix(ctx, result, cmd, retries, run, attempt, withJob(signal)),
  });
  if (outcome.interrupted && outcome.failure) ctx.log(`[verifying] The verify retry failed: ${messageOf(outcome.failure)}`);
  if (outcome.retried) {
    await recordOutcome(ctx.workspace, ctx.job.id, {
      client: ctx.client, sessionId: ctx.sessionId, response: outcome.interrupted ? null : result.response,
      before: findJob(ctx.workspace, ctx.job.id)?.worktreeBefore ?? null,
      request: ctx.options, directory: ctx.directory, sinceMs: ctx.options.resumeSessionId ? runStarts.get(ctx) ?? 0 : 0,
    }).catch(() => undefined);
  }
  if (outcome.failure) {
    result.ok = false;
    result.error = outcome.failure;
  }
}

registerJobHook({
  id: "verify",
  onBeforePrompt(ctx: JobContext) {
    runStarts.set(ctx, Date.now());
  },
  onAfterRun: verifyAfterRun,
});
