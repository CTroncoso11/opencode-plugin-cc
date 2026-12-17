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
import { approvalPrompt, assertApprovablePlan, DEFAULT_APPROVAL_NOTE, liftPlanRestrictions, markPlanApproved, planPrompt } from "../plan-first.mjs";
import { describeVerifyFailure, runVerifyCommand, validateVerifyOptions, verifyRetryPrompt } from "../verify.mjs";

function validatePlanOptions(options, positional) {
  if (options["plan-first"] && options.approve) throw usageError("Use --plan-first or --approve, not both.");
  if ((options["plan-first"] || options.approve) && options.agent !== undefined && options.agent !== "build") {
    throw usageError(`--${options.approve ? "approve" : "plan-first"} builds with the build agent; leave out --agent ${options.agent}.`);
  }
  if (!options.approve) return;
  const ref = options["resume-job"];
  if (!ref) throw usageError("--approve needs --resume-job <plan-job-id>, or use: approve <plan-job-id>.");
  const located = locateJob(String(ref), path.resolve(workspaceOption(options) ?? process.cwd()));
  if (!located.job) throw usageError(`No plan job found for "${ref}".`);
  assertApprovablePlan(located.job, located.workspace);
  if (located.job.worktree) throw usageError(`Job ${located.job.id} planned in an isolated worktree; approve it with: approve ${located.job.id}`);
  if (options["prompt-file"] === undefined && positional.length === 0) positional.push(DEFAULT_APPROVAL_NOTE);
}

extendOptions("task", {
  valueOptions: ["verify", "verify-retries"],
  booleanOptions: ["plan-first", "approve"],
  validate: (options, positional) => {
    validateVerifyOptions(options);
    validatePlanOptions(options, positional);
  },
});
extendOptions("approve", { valueOptions: ["verify", "verify-retries"], validate: validateVerifyOptions });

const isPlanPhase = (ctx) => !!ctx.options.flags?.["plan-first"];

registerJobHook({
  id: "plan-first",
  async onBeforePrompt(ctx) {
    const flags = ctx.options.flags ?? {};
    if (flags["plan-first"]) {
      ctx.options.agentName = "plan";
      ctx.options.isWrite = false;
      ctx.prompt = planPrompt(ctx.prompt);
      ctx.update({ agent: "plan", planApproval: { status: "planning", approvedBy: null } });
      ctx.log("[planning] Plan first: the plan agent plans; approve the plan to build it");
    } else if (flags.approve) {
      const plan = ctx.job.parentJobId
        ? findJob(ctx.workspace, ctx.job.parentJobId)
        : matchJobReference(loadState(ctx.workspace).jobs ?? [], String(flags["resume-job"] ?? "")).job;
      ctx.prompt = approvalPrompt(ctx.prompt);
      await liftPlanRestrictions(ctx.client, ctx.sessionId);
      if (plan) {
        markPlanApproved(ctx.workspace, plan.id, ctx.job.id);
        if (!ctx.job.parentJobId) ctx.update({ parentJobId: plan.id });
        ctx.log(`[building] Building the approved plan of job ${plan.id}`);
      }
    }
  },
  onAfterRun(ctx, result) {
    if (result.ok && isPlanPhase(ctx)) ctx.update({ planApproval: { status: "pending", approvedBy: null } });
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
    let failure = null;
    let retried = false;
    for (let attempt = 1; ; attempt++) {
      ctx.update({ phase: "verifying" });
      ctx.log(`[verifying] Running ${cmd} (attempt ${attempt} of ${retries + 1})`);
      const run = await runVerifyCommand(cmd, { cwd: ctx.directory, signal: ctx.signal });
      ctx.update({ verify: { cmd, passed: run.passed, attempts: attempt, output: run.output } });
      ctx.log(`[verifying] ${run.passed ? "Passed" : `Failed: ${describeVerifyFailure(cmd, run)}`}`);
      if (run.passed) break;
      if (attempt > retries) {
        failure = `Verify failed after ${attempt} attempt(s): ${describeVerifyFailure(cmd, run)}.`;
        break;
      }
      ctx.update({ phase: "investigating" });
      ctx.log("[investigating] Sending the verify failure back to OpenCode");
      retried = true;
      const response = await ctx.client.sendPrompt(ctx.sessionId, verifyRetryPrompt(cmd, run, { attempt, retries }), {
        agent: ctx.options.agentName,
        model: retryModel(ctx),
        readOnly: !ctx.options.isWrite,
        signal: ctx.signal,
        onProgress,
      });
      result.response = response;
      result.text = extractResponseText(response);
    }
    if (retried) {
      await recordOutcome(ctx.workspace, ctx.job.id, {
        client: ctx.client, sessionId: ctx.sessionId, response: result.response, before: findJob(ctx.workspace, ctx.job.id)?.worktreeBefore ?? null,
        request: ctx.options, directory: ctx.directory, sinceMs: ctx.options.resumeSessionId ? runStarts.get(ctx) ?? 0 : 0,
      });
    }
    if (failure) throw new Error(failure);
  },
});
