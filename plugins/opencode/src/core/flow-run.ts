// Run a flow file: its steps in order, stopping at the first one that fails.

import { Clock, Effect } from "effect";
import { EXIT } from "../lib/errors.ts";
import { budgetFlags, type FlowFile, type FlowStep, type StepKind } from "./domain/flow.ts";
import { implementPrompt, planPrompt, reviewPrompt } from "./domain/flow-prompts.ts";
import type { CompanionFailure } from "./errors.ts";
import { lastLabel, runTask } from "./flow-task.ts";
import { FlowHost } from "./services/FlowHost.ts";

export const DEFAULT_VERIFY_RETRIES = 2;
const SKIPPED = "skipped";

export interface StepOutcome {
  readonly step: StepKind;
  readonly status: "passed" | "failed" | typeof SKIPPED;
  readonly model: string | null;
  readonly jobId: string | null;
  readonly durationMs: number;
  readonly detail: string;
}

export interface FlowReport {
  readonly name: string | null;
  readonly ok: boolean;
  readonly steps: ReadonlyArray<StepOutcome>;
  /** The build job; its worktree holds the changes until they are applied or discarded. */
  readonly buildJobId: string | null;
  readonly applied: boolean;
}

interface Progress {
  plan: string | null;
  buildJobId: string | null;
  verified: string | null;
  applied: boolean;
}

type Result = Pick<StepOutcome, "status" | "jobId" | "detail">;

const passed = (detail: string, jobId: string | null = null): Result => ({ status: "passed", jobId, detail });
const failed = (detail: string, jobId: string | null = null): Result => ({ status: "failed", jobId, detail });
const lines = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter(Boolean);
const firstLine = (text: string): string => lines(text)[0] ?? "";
const lastLine = (text: string): string => lines(text).at(-1) ?? "";

const modelOf = (flow: FlowFile, step: FlowStep): string | undefined => step.model ?? flow.model;

const runStep = (flow: FlowFile, step: FlowStep, workspace: string, progress: Progress): Effect.Effect<Result, CompanionFailure, FlowHost> =>
  Effect.gen(function* () {
    const host = yield* FlowHost;
    const model = modelOf(flow, step);
    const limits = budgetFlags(step.budget);
    switch (step.step) {
      case "plan": {
        const outcome = yield* runTask({ cwd: workspace, prompt: planPrompt(flow.task, step.prompt), agent: "plan", model, flags: limits, title: "flow plan" });
        if (!outcome.ok) return failed(`the planner job failed (exit ${outcome.exitCode})`, outcome.jobId);
        progress.plan = outcome.text;
        return passed("plan written", outcome.jobId);
      }
      case "implement": {
        const verify = flow.verify ? ["--verify", flow.verify, "--verify-retries", String(step.retries ?? DEFAULT_VERIFY_RETRIES)] : [];
        const outcome = yield* runTask({
          cwd: workspace, prompt: implementPrompt(flow.task, progress.plan, step.prompt), model, agent: "build", title: flow.name ?? "flow build",
          flags: ["--isolate", ...verify, ...limits],
        });
        progress.buildJobId = outcome.jobId;
        if (outcome.ok && flow.verify) progress.verified = flow.verify;
        return outcome.ok ? passed("built in an isolated worktree", outcome.jobId) : failed(`the build job failed (exit ${outcome.exitCode})`, outcome.jobId);
      }
      case "verify": {
        const jobId = progress.buildJobId ?? "";
        const change = yield* host.change(workspace, jobId);
        if (!change) return failed("the build left no worktree to check", jobId);
        const command = step.command ?? flow.verify ?? "";
        if (command === progress.verified) return passed(`\`${command}\` already passed in the build`, jobId);
        const run = yield* host.verify(command, change.path);
        return run.passed ? passed(`\`${command}\` passed`, jobId) : failed(`\`${command}\` failed: ${lastLine(run.output)}`, jobId);
      }
      case "review": {
        const jobId = progress.buildJobId ?? "";
        const change = yield* host.change(workspace, jobId);
        if (!change?.patch) return failed("the build changed nothing to review", jobId);
        const outcome = yield* runTask({
          cwd: workspace, prompt: reviewPrompt(flow.task, change.stat, change.patch, step.prompt), model, agent: "plan", flags: limits, title: "flow review",
        });
        if (!outcome.ok) return failed(`the review job failed (exit ${outcome.exitCode})`, outcome.jobId);
        const verdict = lastLabel(outcome.text, "VERDICT");
        return verdict === "PASS" ? passed("review passed", outcome.jobId) : failed(verdict === "FAIL" ? "review found blocking problems" : "the review gave no VERDICT line", outcome.jobId);
      }
      case "apply": {
        const jobId = progress.buildJobId ?? "";
        const applied = yield* host.run("apply", [jobId, ...(step.keep ? ["--keep"] : [])], { cwd: workspace });
        if (applied.exitCode !== EXIT.OK) return failed(firstLine(applied.stderr || applied.stdout) || "apply failed", jobId);
        progress.applied = true;
        return passed(firstLine(applied.stdout) || "applied", jobId);
      }
    }
  });

/** Run the steps in order; after a failed step the others are reported as skipped. */
export const runFlow = (flow: FlowFile, workspace: string): Effect.Effect<FlowReport, CompanionFailure, FlowHost> =>
  Effect.gen(function* () {
    const progress: Progress = { plan: null, buildJobId: null, verified: null, applied: false };
    const steps: StepOutcome[] = [];
    let stopped = false;
    for (const step of flow.steps) {
      const model = modelOf(flow, step) ?? null;
      if (stopped) {
        steps.push({ step: step.step, status: SKIPPED, model, jobId: null, durationMs: 0, detail: "an earlier step failed" });
        continue;
      }
      const startedAt = yield* Clock.currentTimeMillis;
      const result = yield* runStep(flow, step, workspace, progress).pipe(
        Effect.catch((error: CompanionFailure) => Effect.succeed(failed(`${error._tag}: ${error.message}`))),
      );
      steps.push({ step: step.step, model, durationMs: (yield* Clock.currentTimeMillis) - startedAt, ...result });
      stopped = result.status === "failed";
    }
    return { name: flow.name ?? null, ok: !stopped, steps, buildJobId: progress.buildJobId, applied: progress.applied };
  });

const seconds = (ms: number): string => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;

/** The text report of a flow run. */
export function describeFlow(report: FlowReport): string {
  const rows = report.steps.map((outcome, index) => {
    const mark = outcome.status === "passed" ? "ok" : outcome.status === "failed" ? "FAILED" : "skipped";
    const job = outcome.jobId ? ` [${outcome.jobId}]` : "";
    const model = outcome.model ? ` (${outcome.model})` : "";
    return `${index + 1}. ${outcome.step}${model}: ${mark}${outcome.status === SKIPPED ? "" : `, ${seconds(outcome.durationMs)}`}${job} - ${outcome.detail}`;
  });
  const header = `Flow${report.name ? ` ${report.name}` : ""}: ${report.ok ? "passed" : "failed"}`;
  const keep = report.buildJobId && !report.applied ? [`The changes are in the worktree of ${report.buildJobId}: apply ${report.buildJobId} or discard ${report.buildJobId}.`] : [];
  return [header, ...rows, ...keep].join("\n");
}
