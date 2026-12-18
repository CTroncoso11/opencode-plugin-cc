// `--estimate` and `--dry-run` on task, followup, fanout and best-of: show what a run would cost and do,
// then stop before anything starts.

import { Console, Effect, Layer } from "effect";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { fromLegacy, UsageError, type CompanionFailure } from "../errors.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { RoutingStats, RoutingStatsWithLock } from "../services/RoutingStats.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { TokenEstimator, TokenEstimatorWithServer } from "../services/TokenEstimator.ts";
import { candidateRefs } from "../commands/best-of.ts";
import { readTasks } from "../commands/fanout.ts";
import { dryRunOf, renderDryRun } from "./dry-run.ts";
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

export const preview = ({ command, raw, positional, workspace }: PreviewInput): Effect.Effect<ExitCode, CompanionFailure, RoutingStats | Settings | TokenEstimator | Process> =>
  Effect.gen(function* () {
    if (raw["approve"] === true) {
      return yield* new UsageError({ message: "--approve builds a plan that exists already; there is no new prompt to estimate. Run it without --estimate or --dry-run." });
    }
    const json = raw["json"] === true;
    const files = stringList(raw["file"]);
    const notes = sessionNotes(raw);
    if (command !== "task" || raw["dry-run"] === true) {
      const tasks = command === "fanout"
        ? yield* Effect.try({ try: () => readTasks(raw), catch: fromLegacy })
        : [{ prompt: yield* promptOf(raw, positional), model: stringOf(raw["model"]), ...(command === "task" ? { flags: raw } : {}) }];
      if (tasks.some(({ prompt }) => !prompt)) return yield* new UsageError({ message: "No task text. Pass the prompt as text, or with --prompt-file <path>." });
      const models = command === "best-of" ? yield* Effect.try({ try: () => candidateRefs(stringList(raw["models"])), catch: fromLegacy }) : undefined;
      const report = yield* dryRunOf({ command, workspace, tasks, files, notes, ...(models ? { models } : {}) });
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
