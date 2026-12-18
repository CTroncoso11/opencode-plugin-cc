// `task --estimate` and `task --dry-run`: show what a run would cost and do,
// then stop before anything starts.

import { Console, Effect, Layer } from "effect";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { UsageError, type CompanionFailure } from "../errors.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { TokenEstimator, TokenEstimatorWithServer } from "../services/TokenEstimator.ts";
import { dryRunOf, renderDryRun } from "./dry-run.ts";
import { estimatePrompt, promptOf, renderEstimate } from "./estimate.ts";

export interface PreviewInput {
  readonly raw: Readonly<Record<string, unknown>>;
  readonly positional: ReadonlyArray<string>;
  readonly workspace: string;
}

const stringList = (value: unknown): ReadonlyArray<string> => (Array.isArray(value) ? value.map(String) : []);
const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

export const preview = ({ raw, positional, workspace }: PreviewInput): Effect.Effect<ExitCode, CompanionFailure, Settings | TokenEstimator | Process> =>
  Effect.gen(function* () {
    const prompt = yield* promptOf(raw, positional);
    if (!prompt) return yield* new UsageError({ message: "No task text. Pass the prompt as text, or with --prompt-file <path>." });
    const files = stringList(raw["file"]);
    const model = stringOf(raw["model"]);
    const json = raw["json"] === true;
    if (raw["dry-run"] === true) {
      const report = yield* dryRunOf({ command: "task", workspace, tasks: [{ prompt, model }], files });
      yield* Console.log(json ? JSON.stringify(report, null, 2) : renderDryRun(report));
      return EXIT.OK;
    }
    const estimate = yield* estimatePrompt({ workspace, prompt, files, model });
    yield* Console.log(json ? JSON.stringify(estimate, null, 2) : renderEstimate(estimate));
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(TokenEstimatorWithServer, SettingsLive, ProcessLive);
