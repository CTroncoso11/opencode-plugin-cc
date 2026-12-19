// `--estimate` and `--dry-run` on task, followup, fanout and best-of: show what a run would cost and do,
// then stop before anything starts.

import { Console, Effect, Layer } from "effect";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { childFlags } from "../../lib/parallel.ts";
import { fromLegacy, UsageError, type CompanionFailure } from "../errors.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { RoutingStats, RoutingStatsWithLock } from "../services/RoutingStats.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { TokenEstimator, TokenEstimatorWithServer } from "../services/TokenEstimator.ts";
import { candidateRefs } from "../commands/best-of.ts";
import { readTasks } from "../commands/fanout.ts";
import { candidateTasks, dryRunOf, renderDryRun, type PlannedTask } from "./dry-run.ts";
import { estimatePrompt, promptOf, renderEstimate } from "./estimate.ts";
import { plannedRoute } from "./planned-route.ts";

export type PreviewCommand = "task" | "fanout" | "best-of";

export interface PreviewInput {
  readonly command: PreviewCommand;
  readonly raw: Readonly<Record<string, unknown>>;
  readonly positional: ReadonlyArray<string>;
  readonly workspace: string;
}

const stringList = (value: unknown): ReadonlyArray<string> => (Array.isArray(value) ? value.map(String) : []);
const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const sessionNotes = (raw: PreviewInput["raw"]): ReadonlyArray<string> => [
  ...(raw["resume-job"] === undefined ? [] : ["The run continues an earlier session: the estimate counts only the new message, not the session history."]),
  ...(raw["plan-first"] === true ? ["--plan-first adds a planning run before the build; the cost is for one run."] : []),
];

/** The tasks a run would start, each with the model and the flags its job would get. */
const plannedTasks = ({ command, raw, positional, workspace }: PreviewInput): Effect.Effect<ReadonlyArray<PlannedTask>, CompanionFailure, Settings> =>
  Effect.gen(function* () {
    const model = stringOf(raw["model"]);
    if (command === "task") return [{ prompt: yield* promptOf(raw, positional), model, flags: raw }];
    const config = yield* (yield* Settings).get(workspace);
    if (command === "best-of") {
      const prompt = yield* promptOf(raw, positional);
      return yield* Effect.try({
        try: () => candidateTasks(prompt, candidateRefs(stringList(raw["models"])), (ref) => childFlags(raw, ref, () => config)), catch: fromLegacy,
      });
    }
    return yield* Effect.try({
      try: () => readTasks(raw).map((task) => ({ ...task, model: task.model ?? model, flags: childFlags(raw, task.model, () => config) })), catch: fromLegacy,
    });
  });

export const preview = ({ command, raw, positional, workspace }: PreviewInput): Effect.Effect<ExitCode, CompanionFailure, RoutingStats | Settings | TokenEstimator | Process> =>
  Effect.gen(function* () {
    if (raw["approve"] === true) {
      return yield* new UsageError({ message: "--approve builds a plan that exists already; there is no new prompt to estimate. Run it without --estimate or --dry-run." });
    }
    const json = raw["json"] === true;
    const files = stringList(raw["file"]);
    const notes = sessionNotes(raw);
    if (command !== "task" || raw["dry-run"] === true) {
      const tasks = yield* plannedTasks({ command, raw, positional, workspace });
      if (tasks.some(({ prompt }) => !prompt)) return yield* new UsageError({ message: "No task text. Pass the prompt as text, or with --prompt-file <path>." });
      const report = yield* dryRunOf({ command, workspace, tasks, files, notes });
      yield* Console.log(json ? JSON.stringify(report, null, 2) : renderDryRun(report));
      return EXIT.OK;
    }
    const prompt = yield* promptOf(raw, positional);
    if (!prompt) return yield* new UsageError({ message: "No task text. Pass the prompt as text, or with --prompt-file <path>." });
    const model = stringOf(raw["model"]);
    const { route } = yield* plannedRoute({ workspace, prompt, model, files: files.length, flags: raw });
    const estimate = yield* estimatePrompt({ workspace, prompt, files, model: route.model ?? model });
    const noted = { ...estimate, warnings: [...estimate.warnings, ...notes] };
    yield* Console.log(json ? JSON.stringify(noted, null, 2) : renderEstimate(noted));
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(TokenEstimatorWithServer, RoutingStatsWithLock, SettingsLive, ProcessLive);
