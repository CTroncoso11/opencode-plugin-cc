import { Console, Effect, Layer } from "effect";
import { asExitCode, EXIT, type ExitCode } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { FanoutSplitOptions } from "../domain/flow-flags.ts";
import { scopedPrompt, splitPrompt } from "../domain/flow-prompts.ts";
import { MAX_PARALLEL_TASKS, normalizePath, parseSplitPlan, type SplitPlan } from "../domain/split.ts";
import { CommandFailedError, UsageError, type CompanionFailure } from "../errors.ts";
import { countOption, limitFlags, promptText } from "../flow-options.ts";
import { runTask } from "../flow-task.ts";
import { loadPacks } from "../legacy.ts";
import { FlowHost, FlowHostLive } from "../services/FlowHost.ts";
import { WorkspaceOnGit, type Workspace } from "../services/Workspace.ts";

const DEFAULT_MAX_TASKS = 6;
const PLAN_ATTEMPTS = 2;

/** Ask the planner for disjoint file sets; a refused plan goes back to it once with the reason. */
export const planSplit = (workspace: string, goal: string, maxTasks: number, model: string | undefined, limits: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    let problem: string | null = null;
    for (let attempt = 1; attempt <= PLAN_ATTEMPTS; attempt++) {
      const answer = yield* runTask({ cwd: workspace, prompt: splitPrompt(goal, maxTasks, problem), agent: "plan", model, title: "fanout-split plan", flags: limits });
      if (!answer.ok) return yield* new CommandFailedError({ message: `The planner job ${answer.jobId} failed (exit ${answer.exitCode}).` });
      const plan = yield* parseSplitPlan(answer.text, maxTasks).pipe(
        Effect.catchTag("UsageError", (error) => Effect.sync(() => {
          problem = error.message;
          return null;
        })),
      );
      if (plan) return plan;
    }
    return yield* new UsageError({ message: `The planner gave no usable split after ${PLAN_ATTEMPTS} tries: ${problem ?? "no answer"}` });
  });

/** The fanout tasks file of a plan: each task limited to its own files. */
export const fanoutTasks = (plan: SplitPlan, model: string | undefined) =>
  plan.tasks.map((task, index) => ({
    title: task.title ?? `Part ${index + 1}`,
    prompt: scopedPrompt(task.prompt, task.files.map(normalizePath)),
    ...(model ? { model } : {}),
  }));

export const fanoutSplit = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, Workspace | FlowHost> =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, positional, workspace } = yield* commandInput(argv, FanoutSplitOptions);
    const goal = yield* promptText(options, positional, "goal");
    const maxTasks = yield* countOption("max-tasks", options["max-tasks"], DEFAULT_MAX_TASKS);
    if (maxTasks > MAX_PARALLEL_TASKS) return yield* new UsageError({ message: `--max-tasks is at most ${MAX_PARALLEL_TASKS}.` });
    const host = yield* FlowHost;
    const limits = limitFlags(options);

    const plan = yield* planSplit(workspace, goal, maxTasks, options["planner-model"] ?? options.model, limits);
    const tasks = fanoutTasks(plan, options.model);
    if (options["dry-run"]) {
      yield* Console.log(options.json
        ? JSON.stringify(plan, null, 2)
        : [`Split into ${plan.tasks.length} tasks:`, ...plan.tasks.map((task, index) => `${index + 1}. ${task.title ?? `Part ${index + 1}`}: ${task.files.join(", ")}`)].join("\n"));
      return EXIT.OK;
    }
    const args = [
      "--tasks-file", "-",
      ...(options.title ? ["--title", options.title] : []),
      ...(options.verify ? ["--verify", options.verify] : []),
      ...(options.apply ? ["--apply"] : []),
      ...(options.background ? ["--background"] : []),
      ...limits,
    ];
    const fanout = yield* host.run("fanout", args, { cwd: workspace, input: JSON.stringify(tasks) });
    if (fanout.stdout) yield* Console.log(fanout.stdout.replace(/\s+$/, ""));
    if (fanout.stderr) yield* Console.error(fanout.stderr.replace(/\s+$/, ""));
    return asExitCode(fanout.exitCode);
  });

export const layer = Layer.mergeAll(FlowHostLive, WorkspaceOnGit);
