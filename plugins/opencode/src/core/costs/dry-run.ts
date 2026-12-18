// `costs dry-run <command> ...`: what a write command would do, without running it.

import { Console, Effect, Layer } from "effect";
import { formatCount, formatUSD } from "../../lib/cost.ts";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { outlineOf, probableFiles, totalCost, type DryRunReport, type DryRunTask } from "../domain/dry-run.ts";
import { fromLegacy, UsageError, type CompanionFailure } from "../errors.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { TokenEstimator, TokenEstimatorWithServer } from "../services/TokenEstimator.ts";
import { Workspace, WorkspaceOnGit } from "../services/Workspace.ts";
import { estimatePrompt, parseTokens, promptOf } from "./estimate.ts";
import { DryRunOptions } from "./options.ts";

export const DRY_RUN_COMMANDS = ["task", "run", "followup", "fanout", "best-of"] as const;
const TITLE_CHARS = 60;

export interface PlannedTask {
  readonly prompt: string;
  readonly title?: string | undefined;
  readonly model?: string | undefined;
}

export interface DryRunRequest {
  readonly command: string;
  readonly workspace: string;
  readonly tasks: ReadonlyArray<PlannedTask>;
  /** best-of: the task runs once on each of these. */
  readonly models?: ReadonlyArray<string>;
  readonly files: ReadonlyArray<string>;
  readonly outputTokens?: number | undefined;
  readonly notes?: ReadonlyArray<string>;
}

const titleOf = (prompt: string): string => {
  const line = prompt.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 3)}...` : line;
};

const trackedFiles = (workspace: string) =>
  Effect.gen(function* () {
    const result = yield* (yield* Process).run("git", ["ls-files"], { cwd: workspace });
    return result.exitCode === 0 ? result.stdout.split(/\r?\n/).filter(Boolean) : null;
  });

/** What the command would do, cost and touch. Nothing is run and no OpenCode session is made. */
export const dryRunOf = (request: DryRunRequest) =>
  Effect.gen(function* () {
    const tracked = yield* trackedFiles(request.workspace);
    const planned = request.models
      ? request.models.map((model) => ({ ...request.tasks[0] ?? { prompt: "" }, model }))
      : request.tasks;
    const tasks: DryRunTask[] = [];
    for (const task of planned) {
      const estimate = yield* estimatePrompt({
        workspace: request.workspace, prompt: task.prompt, files: request.files, model: task.model, outputTokens: request.outputTokens,
      });
      const files = tracked ? probableFiles(`${task.prompt}\n${request.files.join("\n")}`, tracked) : [];
      tasks.push({ title: request.models ? `${titleOf(task.prompt)} [${task.model ?? "default"}]` : task.title ?? titleOf(task.prompt), estimate, files, runs: 1 });
    }
    const warnings = [
      ...(request.notes ?? []),
      ...(tracked === null ? ["Not a git repository: the files it would touch cannot be guessed."] : []),
      ...(tasks.some(({ estimate }) => estimate.costUSD === null) ? ["At least one model has no price, so the total cost is unknown."] : []),
      ...tasks.flatMap(({ estimate }) => estimate.warnings),
    ];
    return {
      command: request.command,
      writes: true,
      plan: outlineOf(request.command, true, tasks.length),
      tasks,
      totalCostUSD: totalCost(tasks),
      totalInputTokens: tasks.reduce((sum, { estimate }) => sum + estimate.tokens.input, 0),
      warnings: [...new Set(warnings)],
    } satisfies DryRunReport;
  });

export function renderDryRun(report: DryRunReport): string {
  const lines = [`## Dry run: ${report.command} (nothing was run)`, "", "### Plan", "", ...report.plan.map((step, index) => `${index + 1}. ${step}`), "", "### Tasks", ""];
  for (const { title, estimate, files } of report.tasks) {
    const cost = estimate.costUSD === null ? "cost unknown" : `about ${formatUSD(estimate.costUSD)}`;
    lines.push(`- **${title}**: ${cost}, ${formatCount(estimate.tokens.input)} input tokens in (${estimate.model ?? "agent default"})`);
    lines.push(...(files.length > 0 ? files.map((f) => `  - ${f.file} (${f.reason})`) : ["  - no likely files found"]));
  }
  lines.push("", `### Total: ${report.totalCostUSD === null ? "cost unknown" : `about ${formatUSD(report.totalCostUSD)}`}, ${formatCount(report.totalInputTokens)} input tokens`);
  if (report.warnings.length > 0) lines.push("", ...report.warnings.map((warning) => `- **Warning**: ${warning}`));
  lines.push("", "The real plan is the agent's: add --plan-first to see it before anything is written.");
  return lines.join("\n");
}

const isDryRunCommand = (name: string): boolean => DRY_RUN_COMMANDS.some((known) => known === name);

export const dryRunCommand = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, Settings | TokenEstimator | Process | Workspace> =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, DryRunOptions);
    const [command, ...words] = positional;
    if (command === undefined || !isDryRunCommand(command)) {
      return yield* new UsageError({ message: `dry-run needs a command: ${DRY_RUN_COMMANDS.join(", ")}.` });
    }
    const outputTokens = yield* parseTokens(options["output-tokens"], "--output-tokens");
    const { readTasks } = yield* Effect.promise(() => import("../commands/fanout.ts"));
    const { candidateRefs } = yield* Effect.promise(() => import("../commands/best-of.ts"));
    const tasks = command === "fanout"
      ? yield* Effect.try({ try: () => readTasks(options), catch: fromLegacy })
      : [{ prompt: yield* promptOf(options, words), model: options.model }];
    if (tasks.some(({ prompt }) => !prompt)) return yield* new UsageError({ message: "No task text. Pass the prompt as text, or with --prompt-file <path>." });
    const models = command === "best-of" ? yield* Effect.try({ try: () => candidateRefs(options.models), catch: fromLegacy }) : undefined;
    const report = yield* dryRunOf({ command, workspace, tasks, files: options.file ?? [], outputTokens, ...(models ? { models } : {}) });
    yield* Console.log(options.json ? JSON.stringify(report, null, 2) : renderDryRun(report));
    return EXIT.OK;
  });

export const program = dryRunCommand;
export const layer = Layer.mergeAll(TokenEstimatorWithServer, SettingsLive, ProcessLive, WorkspaceOnGit);
