// `costs dry-run <command> ...`: what a write command would do, without running it.

import { Console, Effect, Layer } from "effect";
import { formatCount, formatUSD } from "../../lib/cost.ts";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { maxCost, outlineOf, probableFiles, totalCost, type DryRunReport, type DryRunTask, type PlannedEscalation, type PlannedModel } from "../domain/dry-run.ts";
import { fromLegacy, UsageError, type CompanionFailure } from "../errors.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { RoutingStats, RoutingStatsWithLock } from "../services/RoutingStats.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { TokenEstimator, TokenEstimatorWithServer } from "../services/TokenEstimator.ts";
import { Workspace, WorkspaceOnGit } from "../services/Workspace.ts";
import { estimatePrompt, parseTokens, promptOf } from "./estimate.ts";
import { DryRunOptions } from "./options.ts";
import { plannedRoute, settingsFlags } from "./planned-route.ts";

export const DRY_RUN_COMMANDS = ["task", "run", "followup", "fanout", "best-of"] as const;
const TITLE_CHARS = 60;

export interface PlannedTask {
  readonly prompt: string;
  readonly title?: string | undefined;
  readonly model?: string | undefined;
  /** The flags of the run; they decide its routing and escalation. */
  readonly flags: Readonly<Record<string, unknown>>;
}

export interface DryRunRequest {
  readonly command: string;
  readonly workspace: string;
  readonly tasks: ReadonlyArray<PlannedTask>;
  readonly files: ReadonlyArray<string>;
  readonly outputTokens?: number | undefined;
  readonly notes?: ReadonlyArray<string>;
}

const titleOf = (prompt: string): string => {
  const line = prompt.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 3)}...` : line;
};

/** The candidates of a best-of: the same task, once on each model. */
export const candidateTasks = (prompt: string, models: ReadonlyArray<string>, flagsFor: (model: string) => PlannedTask["flags"]): ReadonlyArray<PlannedTask> =>
  models.map((model) => ({ prompt, model, title: `${titleOf(prompt)} [${model}]`, flags: flagsFor(model) }));

const trackedFiles = (workspace: string) =>
  Effect.gen(function* () {
    const result = yield* (yield* Process).run("git", ["ls-files"], { cwd: workspace });
    return result.exitCode === 0 ? result.stdout.split(/\r?\n/).filter(Boolean) : null;
  });

/** What the command would do, cost and touch. Nothing is run and no OpenCode session is made. */
export const dryRunOf = (request: DryRunRequest) =>
  Effect.gen(function* () {
    const tracked = yield* trackedFiles(request.workspace);
    const tasks: DryRunTask[] = [];
    for (const task of request.tasks) {
      const { workspace, files: attached, outputTokens } = request;
      const price = (model: string | undefined) => estimatePrompt({ workspace, prompt: task.prompt, files: attached, model, outputTokens });
      const { route, steps, fallbackOnly } = yield* plannedRoute({ workspace, prompt: task.prompt, model: task.model, files: attached.length, flags: task.flags });
      const estimate = yield* price(route.model ?? task.model);
      const escalation: PlannedEscalation[] = [];
      for (const { ref, model } of steps) {
        escalation.push({ ref, model, when: fallbackOnly ? "outage" : "failure", costUSD: (yield* price(model)).costUSD });
      }
      const files = tracked ? probableFiles(`${task.prompt}\n${request.files.join("\n")}`, tracked) : [];
      tasks.push({ title: task.title ?? titleOf(task.prompt), estimate, files, runs: 1, route, escalation });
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
      maxCostUSD: maxCost(tasks),
      totalInputTokens: tasks.reduce((sum, { estimate }) => sum + estimate.tokens.input, 0),
      warnings: [...new Set(warnings)],
    } satisfies DryRunReport;
  });

const routeLine = ({ profile, source, reason }: PlannedModel): string =>
  `  - model chosen by: ${source}${profile ? `, profile ${profile}` : ""}${reason ? ` (${reason})` : ""}`;

const aboutUSD = (costUSD: number | null): string => (costUSD === null ? "cost unknown" : `about ${formatUSD(costUSD)}`);

const escalationLine = ({ ref, model, when, costUSD }: PlannedEscalation): string =>
  `  - ${when === "outage" ? "after a rate limit or an outage" : "if it fails"}: ${ref === model ? model : `${ref} (${model})`}, ${aboutUSD(costUSD)} more`;

export function renderDryRun(report: DryRunReport): string {
  const lines = [`## Dry run: ${report.command} (nothing was run)`, "", "### Plan", "", ...report.plan.map((step, index) => `${index + 1}. ${step}`), "", "### Tasks", ""];
  for (const { title, estimate, files, route, escalation } of report.tasks) {
    lines.push(`- **${title}**: ${aboutUSD(estimate.costUSD)}, ${formatCount(estimate.tokens.input)} input tokens in (${estimate.model ?? "agent default"})`);
    lines.push(routeLine(route), ...escalation.map(escalationLine));
    lines.push(...(files.length > 0 ? files.map((f) => `  - ${f.file} (${f.reason})`) : ["  - no likely files found"]));
  }
  lines.push("", `### Total: ${aboutUSD(report.totalCostUSD)}, ${formatCount(report.totalInputTokens)} input tokens`);
  if (report.tasks.some(({ escalation }) => escalation.length > 0)) lines.push("", `With every escalation step: ${aboutUSD(report.maxCostUSD)}.`);
  if (report.warnings.length > 0) lines.push("", ...report.warnings.map((warning) => `- **Warning**: ${warning}`));
  lines.push("", "The real plan is the agent's: add --plan-first to see it before anything is written.");
  return lines.join("\n");
}

const isDryRunCommand = (name: string): boolean => DRY_RUN_COMMANDS.some((known) => known === name);

export const dryRunCommand = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, RoutingStats | Settings | TokenEstimator | Process | Workspace> =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, DryRunOptions);
    const [command, ...words] = positional;
    if (command === undefined || !isDryRunCommand(command)) {
      return yield* new UsageError({ message: `dry-run needs a command: ${DRY_RUN_COMMANDS.join(", ")}.` });
    }
    const outputTokens = yield* parseTokens(options["output-tokens"], "--output-tokens");
    const { readTasks } = yield* Effect.promise(() => import("../commands/fanout.ts"));
    const { candidateRefs } = yield* Effect.promise(() => import("../commands/best-of.ts"));
    const inputs = command === "fanout"
      ? yield* Effect.try({ try: () => readTasks(options), catch: fromLegacy })
      : [{ prompt: yield* promptOf(options, words), model: options.model }];
    if (inputs.some(({ prompt }) => !prompt)) return yield* new UsageError({ message: "No task text. Pass the prompt as text, or with --prompt-file <path>." });
    const candidates = command === "best-of"
      ? candidateTasks(inputs[0]?.prompt ?? "", yield* Effect.try({ try: () => candidateRefs(options.models), catch: fromLegacy }), () => ({}))
      : inputs;
    const tasks = yield* Effect.forEach(candidates, (task) =>
      Effect.map(settingsFlags(workspace, task.model ?? options.model), (flags): PlannedTask => ({ ...task, model: task.model ?? options.model, flags })));
    const report = yield* dryRunOf({ command, workspace, tasks, files: options.file ?? [], outputTokens });
    yield* Console.log(options.json ? JSON.stringify(report, null, 2) : renderDryRun(report));
    return EXIT.OK;
  });

export const program = dryRunCommand;
export const layer = Layer.mergeAll(TokenEstimatorWithServer, RoutingStatsWithLock, SettingsLive, ProcessLive, WorkspaceOnGit);
