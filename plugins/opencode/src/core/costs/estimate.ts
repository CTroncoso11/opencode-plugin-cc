// `costs estimate`: what a prompt is expected to cost before it runs, and a
// warning above `estimate.warnUSD` or `estimate.warnTokens`.

import path from "node:path";
import { Console, Effect, Layer } from "effect";
import { formatCount, formatUSD } from "../../lib/cost.ts";
import { readPrompt } from "../../lib/args.ts";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import type { Estimate } from "../domain/estimate.ts";
import { fromLegacy, UsageError, type CompanionFailure } from "../errors.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { RoutingStats, RoutingStatsWithLock } from "../services/RoutingStats.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { TokenEstimator, TokenEstimatorWithServer } from "../services/TokenEstimator.ts";
import { Workspace, WorkspaceOnGit } from "../services/Workspace.ts";
import { checkDiff, readDiff } from "./diff.ts";
import { EstimateOptions } from "./options.ts";
import { plannedRoute, settingsFlags } from "./planned-route.ts";

export const ESTIMATE_KINDS = ["task", "review"] as const;

export interface PromptRequest {
  readonly workspace: string;
  readonly prompt: string;
  readonly files: ReadonlyArray<string>;
  readonly model?: string | undefined;
  readonly outputTokens?: number | undefined;
  readonly context?: ReadonlyArray<string>;
  readonly command?: string;
}

/** The estimate of one prompt on the model a command would use. */
export const estimatePrompt = (request: PromptRequest) =>
  Effect.gen(function* () {
    const { model } = yield* (yield* Settings).model(request.model, { workspace: request.workspace, command: request.command ?? "task" });
    return yield* (yield* TokenEstimator).estimate({
      directory: request.workspace,
      prompt: request.prompt,
      attachments: request.files.map((file) => path.resolve(request.workspace, file)),
      ...(request.context ? { context: request.context } : {}),
      model: model ?? null,
      ...(request.outputTokens === undefined ? {} : { outputTokens: request.outputTokens }),
    });
  });

export const parseTokens = (text: string | undefined, flag: string): Effect.Effect<number | undefined, UsageError> => {
  if (text === undefined) return Effect.succeed(undefined);
  const count = Number(text);
  return Number.isInteger(count) && count >= 0 ? Effect.succeed(count) : Effect.fail(new UsageError({ message: `${flag} needs a whole number, not "${text}".` }));
};

export const promptOf = (options: Readonly<Record<string, unknown>>, positional: ReadonlyArray<string>) =>
  Effect.try({ try: () => readPrompt(options, positional), catch: fromLegacy });

export function renderEstimate(estimate: Estimate, extra: ReadonlyArray<string> = []): string {
  const { tokens, model, costUSD, price, warnings } = estimate;
  const parts = [`prompt ${formatCount(tokens.prompt)}`, `files ${formatCount(tokens.attachments)}`, `context ${formatCount(tokens.context)}`];
  const cost = costUSD !== null ? `about ${formatUSD(costUSD)}` : model ? `unknown: no price for ${model}` : "unknown: no model chosen, so no price";
  return [
    "## Estimate", "",
    `- **Model**: ${model ?? "agent default"}`,
    `- **Input**: about ${formatCount(tokens.input)} tokens (${parts.join(", ")})`,
    `- **Output**: about ${formatCount(tokens.output)} tokens (assumed)`,
    `- **Cost**: ${cost}${price ? ` at $${price.input}/M input, $${price.output}/M output` : ""}`,
    ...extra,
    ...warnings.map((warning) => `- **Warning**: ${warning}`),
    "",
    "Estimates count about 4 characters per token; the real cost varies with how long the agent works.",
  ].join("\n");
}

export const estimateCommand = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, RoutingStats | Settings | TokenEstimator | Process | Workspace> =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, EstimateOptions);
    const kind = options.kind ?? "task";
    if (!ESTIMATE_KINDS.some((known) => known === kind)) return yield* new UsageError({ message: `--kind is task or review, not "${kind}".` });
    const outputTokens = yield* parseTokens(options["output-tokens"], "--output-tokens");
    const review = kind === "review";
    const diff = review ? yield* readDiff(workspace, options.base).pipe(Effect.flatMap((text) => checkDiff(text, "The review range"))) : undefined;
    const prompt = review ? "Review these changes." : yield* promptOf(options, positional);
    if (!prompt) return yield* new UsageError({ message: "Nothing to estimate. Pass the prompt as text, or with --prompt-file <path>." });
    const files = options.file ?? [];
    const routed = review ? null : yield* plannedRoute({ workspace, prompt, model: options.model, files: files.length, flags: yield* settingsFlags(workspace, options.model) });
    const estimate = yield* estimatePrompt({
      workspace, prompt, files, model: routed?.route.model ?? options.model, outputTokens, command: review ? "review" : "task",
      ...(diff === undefined ? {} : { context: [diff] }),
    });
    yield* Console.log(options.json ? JSON.stringify({ kind, ...estimate }, null, 2) : renderEstimate(estimate));
    return EXIT.OK;
  });

export const program = estimateCommand;
export const layer = Layer.mergeAll(TokenEstimatorWithServer, RoutingStatsWithLock, SettingsLive, ProcessLive, WorkspaceOnGit);
