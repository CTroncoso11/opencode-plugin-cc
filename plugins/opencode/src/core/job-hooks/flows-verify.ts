// --plan-first / --approve and --verify / --verify-retries for task runs (the
// registration and the option validators are in src/lib/job-hooks/flows-verify.ts).

import { Clock, Effect } from "effect";
import { getConfig, resolveProfile } from "../../lib/config.ts";
import { findJob, matchJobReference, workspaceJobs } from "../../lib/job-control.ts";
import { listJobHooks } from "../../lib/job-hooks.ts";
import { extractResponseText } from "../../lib/opencode-server.ts";
import {
  approvalPrompt, markPlanApproved, pendingPlans, planApprovalOf, planPrompt, revisePlanPrompt,
} from "../../lib/plan-first.ts";
import { describeVerifyFailure, verifyDirectory, verifyRetryPrompt } from "../../lib/verify.ts";
import type { JobContext, ProgressSnapshot, RunResult } from "../domain/hooks.ts";
import type { VerifyRun } from "../domain/verify.ts";
import { commandFailed } from "../errors.ts";
import { runProgress } from "../job-hooks.ts";
import { liftPlanRestrictions } from "../plan-first.ts";
import { settledPromise, toPromise } from "../promise.ts";
import { StateStoreWithLock } from "../services/StateStore.ts";
import { recordOutcome } from "../tracked-jobs.ts";
import { runVerifyCommand, verifyProgram } from "../verify.ts";

const flagsOf = (ctx: JobContext): Readonly<Record<string, unknown>> => ctx.options.flags ?? {};

export const isPlanPhase = (ctx: JobContext): boolean => !!flagsOf(ctx)["plan-first"];

/** The plan agent plans first, or a plan that was approved is built; any other run starts as it is. */
export const startPlanOrBuild = (ctx: JobContext) =>
  Effect.gen(function* () {
    const flags = flagsOf(ctx);
    if (flags["plan-first"]) {
      ctx.options.agentName = "plan";
      ctx.options.isWrite = false;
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
      yield* liftPlanRestrictions(ctx.client, ctx.sessionId);
      if (plan) {
        if (planApprovalOf(plan["planApproval"])?.approvedBy !== ctx.job.id) markPlanApproved(ctx.workspace, plan.id, ctx.job.id);
        if (!ctx.job.parentJobId) ctx.update({ parentJobId: plan.id });
        ctx.log(`[building] Building the approved plan of job ${plan.id}`);
      }
    }
  });

const runStarts = new WeakMap<JobContext, number>();

/** Remember when the run started, for the outcome of a verify retry. */
export const markRunStart = (ctx: JobContext): Effect.Effect<void> =>
  Effect.map(Clock.currentTimeMillis, (now) => void runStarts.set(ctx, now));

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
    ? (snapshot: ProgressSnapshot) => toPromise(runProgress(ctx, snapshot))
    : undefined;
  const response = await ctx.watchTurn((turnSignal) => ctx.client.sendPrompt(ctx.sessionId, verifyRetryPrompt(cmd, run, { attempt, retries }), {
    ...ctx.promptOptions,
    agent: ctx.options.agentName,
    model: retryModel(ctx),
    readOnly: !ctx.options.isWrite,
    signal: turnSignal,
    timeoutMs: ctx.timeoutMs,
    onProgress,
  }), signal);
  result.response = response;
  result.text = extractResponseText("content" in response ? response : null);
}

/** Run the verify command after the run, and send its failures back to the session while --verify-retries allows. A failed verify fails the run. */
export const verifyAfterRun = (ctx: JobContext, result: RunResult) =>
  Effect.gen(function* () {
    const flags = flagsOf(ctx);
    const cmd = typeof flags["verify"] === "string" ? flags["verify"] : null;
    if (!result.ok || !cmd || isPlanPhase(ctx)) return;
    const retries = Number(flags["verify-retries"] ?? 0);
    const cwd = verifyDirectory({ workspace: ctx.workspace, directory: ctx.directory, flags });
    const outcome = yield* verifyProgram({
      cmd,
      retries,
      run: runVerifyCommand(cmd, { cwd }),
      starting: (attempt) => {
        ctx.update({ phase: "verifying" });
        ctx.log(`[verifying] Running ${cmd} (attempt ${attempt} of ${retries + 1})`);
      },
      finished: (attempt, run) => {
        ctx.update({ verify: { cmd, passed: run.passed, attempts: attempt, output: run.output } });
        ctx.log(`[verifying] ${run.passed ? "Passed" : `Failed: ${describeVerifyFailure(cmd, run)}`}`);
      },
      fix: (run, attempt) => settledPromise((signal) => sendFix(ctx, result, cmd, retries, run, attempt, signal), commandFailed),
      signal: ctx.signal,
    });
    if (outcome.interrupted && outcome.failure) ctx.log(`[verifying] The verify retry failed: ${outcome.failure.message}`);
    if (outcome.retried) {
      yield* recordOutcome(ctx.workspace, ctx.job.id, {
        client: ctx.client, sessionId: ctx.sessionId, response: outcome.interrupted ? null : result.response ?? null,
        before: findJob(ctx.workspace, ctx.job.id)?.worktreeBefore ?? null,
        request: ctx.options, directory: ctx.directory, sinceMs: ctx.options.resumeSessionId ? runStarts.get(ctx) ?? 0 : 0,
      }).pipe(Effect.provide(StateStoreWithLock), Effect.ignore);
    }
    if (outcome.failure) {
      result.ok = false;
      result.error = outcome.failure;
    }
  });

