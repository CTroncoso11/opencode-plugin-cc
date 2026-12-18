// --plan-first / --approve and --verify / --verify-retries for task runs.

import path from "node:path";
import { extendOptions, workspaceOption } from "../args.mjs";
import { usageError } from "../errors.mjs";
import { getConfig, resolveProfile } from "../config.mjs";
import { extractResponseText } from "../opencode-server.mjs";
import { findJob, locateJob, matchJobReference } from "../job-control.mjs";
import { loadState } from "../state.mjs";
import { recordOutcome } from "../tracked-jobs.mjs";
import { listJobHooks, registerJobHook, runJobHooks } from "../job-hooks.mjs";
import {
  approvalFlags, approvalPrompt, DEFAULT_APPROVAL_NOTE, liftPlanRestrictions, markPlanApproved, pendingPlans, planPrompt, revisePlanPrompt, supersedePlans,
} from "../plan-first.mjs";
import { describeVerifyFailure, runVerifyCommand, validateVerifyOptions, verifyDirectory, verifyRetryPrompt } from "../verify.mjs";

function validatePlanOptions(options, positional) {
  if (options["plan-first"] && options.approve) throw usageError("Use --plan-first or --approve, not both.");
  if ((options["plan-first"] || options.approve) && options.agent !== undefined && options.agent !== "build") {
    throw usageError(`--${options.approve ? "approve" : "plan-first"} builds with the build agent; leave out --agent ${options.agent}.`);
  }
  if (!options.approve) return;
  if (!options["resume-job"]) throw usageError("--approve needs --resume-job <plan-job-id>, or use: approve <plan-job-id>.");
  if (options["prompt-file"] === undefined && positional.length === 0) positional.push(DEFAULT_APPROVAL_NOTE);
}

function validateTaskVerifyOptions(options) {
  validateVerifyOptions(options, { requireCommand: !options.approve });
  if (options.agent === "plan" && Number(options["verify-retries"] ?? 0) > 0) {
    throw usageError("--verify-retries needs an agent that can edit; the plan agent is read-only. Leave out --verify-retries or --agent plan.");
  }
  // A background worker starts in the workspace root, so the folder the caller
  // named is kept as an absolute path for the verify command.
  for (const key of ["cwd", "workspace"]) {
    if (typeof options[key] === "string" && options[key].trim()) options[key] = path.resolve(options[key]);
  }
}

/**
 * A revision (`--plan-first --resume-job <pending plan>`) keeps the plan's
 * flags and folder unless it gives its own, so approving it builds the same way.
 * @param {Record<string, unknown>} options
 */
function inheritRevisedPlanFlags(options) {
  const ref = options["resume-job"];
  if (!options["plan-first"] || !ref) return;
  const plan = locateJob(String(ref), path.resolve(workspaceOption(options) || process.cwd())).job;
  if (plan?.planApproval?.status !== "pending") return;
  const flags = approvalFlags(plan, {});
  for (const [key, value] of Object.entries(flags)) {
    if (key === "cwd") options.cwd = value;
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

const isPlanPhase = (ctx) => !!ctx.options.flags?.["plan-first"];

registerJobHook({
  id: "plan-first",
  async onBeforePrompt(ctx) {
    const flags = ctx.options.flags ?? {};
    if (flags["plan-first"]) {
      ctx.options.agentName = "plan";
      ctx.options.isWrite = false;
      const earlier = ctx.options.resumeSessionId ? pendingPlans(ctx.workspace, ctx.sessionId, ctx.job.id) : [];
      ctx.prompt = earlier.length > 0 ? revisePlanPrompt(ctx.prompt) : planPrompt(ctx.prompt);
      if (earlier.length > 0 && !ctx.job.parentJobId) ctx.update({ parentJobId: earlier.at(-1) });
      ctx.update({ agent: "plan", planApproval: { status: "planning", approvedBy: null } });
      ctx.log("[planning] Plan first: the plan agent plans; approve the plan to build it");
    } else if (flags.approve) {
      const plan = ctx.job.parentJobId
        ? findJob(ctx.workspace, ctx.job.parentJobId)
        : matchJobReference(loadState(ctx.workspace).jobs ?? [], String(flags["resume-job"] ?? "")).job;
      ctx.prompt = approvalPrompt(ctx.prompt);
      await liftPlanRestrictions(ctx.client, ctx.sessionId);
      if (plan) {
        if (plan.planApproval?.approvedBy !== ctx.job.id) markPlanApproved(ctx.workspace, plan.id, ctx.job.id);
        if (!ctx.job.parentJobId) ctx.update({ parentJobId: plan.id });
        ctx.log(`[building] Building the approved plan of job ${plan.id}`);
      }
    }
  },
  onAfterRun(ctx, result) {
    if (!result.ok || !isPlanPhase(ctx)) return;
    if (ctx.options.resumeSessionId) supersedePlans(ctx.workspace, ctx.sessionId, ctx.job.id);
    ctx.update({ planApproval: { status: "pending", approvedBy: null } });
  },
});

const runStarts = new WeakMap();

/**
 * The model for fix-up turns: the verify entry of commandModels, else the task's model.
 * @param {object} ctx
 * @returns {string|undefined}
 */
function retryModel(ctx) {
  const config = getConfig(ctx.workspace);
  const configured = config.commandModels?.verify;
  return (configured ? resolveProfile(configured, config.profiles).model : ctx.options.model) ?? undefined;
}

registerJobHook({
  id: "verify",
  onBeforePrompt(ctx) {
    runStarts.set(ctx, Date.now());
  },
  async onAfterRun(ctx, result) {
    const flags = ctx.options.flags ?? {};
    const cmd = typeof flags.verify === "string" ? flags.verify : null;
    if (!result.ok || !cmd || isPlanPhase(ctx)) return;
    const retries = Number(flags["verify-retries"] ?? 0);
    const onProgress = listJobHooks("onProgress").length > 0 ? (snapshot) => runJobHooks("onProgress", ctx, snapshot) : undefined;
    const cwd = verifyDirectory({ workspace: ctx.workspace, directory: ctx.directory, flags });
    let failure = null;
    let retried = false;
    let interrupted = false;
    try {
      for (let attempt = 1; ; attempt++) {
        ctx.update({ phase: "verifying" });
        ctx.log(`[verifying] Running ${cmd} (attempt ${attempt} of ${retries + 1})`);
        const run = await runVerifyCommand(cmd, { cwd, signal: ctx.signal });
        ctx.update({ verify: { cmd, passed: run.passed, attempts: attempt, output: run.output } });
        ctx.log(`[verifying] ${run.passed ? "Passed" : `Failed: ${describeVerifyFailure(cmd, run)}`}`);
        if (run.passed) break;
        if (attempt > retries) {
          failure = new Error(`Verify failed after ${attempt} attempt(s): ${describeVerifyFailure(cmd, run)}.`);
          break;
        }
        ctx.update({ phase: "investigating" });
        ctx.log("[investigating] Sending the verify failure back to OpenCode");
        retried = true;
        const response = await ctx.client.sendPrompt(ctx.sessionId, verifyRetryPrompt(cmd, run, { attempt, retries }), {
          ...ctx.promptOptions,
          agent: ctx.options.agentName,
          model: retryModel(ctx),
          readOnly: !ctx.options.isWrite,
          signal: ctx.signal,
          timeoutMs: ctx.timeoutMs,
          onProgress,
        });
        result.response = response;
        result.text = extractResponseText(response);
      }
    } catch (error) {
      failure = error;
      interrupted = true;
      ctx.log(`[verifying] The verify retry failed: ${error.message}`);
    }
    if (retried) {
      await recordOutcome(ctx.workspace, ctx.job.id, {
        client: ctx.client, sessionId: ctx.sessionId, response: interrupted ? null : result.response, before: findJob(ctx.workspace, ctx.job.id)?.worktreeBefore ?? null,
        request: ctx.options, directory: ctx.directory, sinceMs: ctx.options.resumeSessionId ? runStarts.get(ctx) ?? 0 : 0,
      }).catch(() => {});
    }
    if (failure) {
      result.ok = false;
      result.error = failure;
    }
  },
});
