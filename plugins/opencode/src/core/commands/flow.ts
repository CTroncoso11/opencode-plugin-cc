import fs from "node:fs";
import path from "node:path";
import { Console, Effect, Layer } from "effect";
import { EXIT, messageOf, type ExitCode } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { budgetFlags, parseFlow, type FlowFile } from "../domain/flow.ts";
import { FlowOptions } from "../domain/flow-flags.ts";
import { UsageError, type CompanionFailure } from "../errors.ts";
import { describeFlow, runFlow } from "../flow-run.ts";
import { loadPacks } from "../legacy.ts";
import { FlowHost, FlowHostLive } from "../services/FlowHost.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import type { Workspace } from "../services/Workspace.ts";

const ACTIONS = ["run", "validate"] as const;

const readFlow = (file: string) =>
  Effect.try({
    try: () => fs.readFileSync(path.resolve(file), "utf8"),
    catch: (cause) => new UsageError({ message: `Cannot read flow file ${file}: ${messageOf(cause)}` }),
  }).pipe(Effect.flatMap(parseFlow));

/** The steps a flow would run, with their model and limits. */
export function describePlan(flow: FlowFile): string {
  const rows = flow.steps.map((step, index) => {
    const model = step.model ?? flow.model;
    const parts = [model ? `model ${model}` : null, step.budget ? budgetFlags(step.budget).join(" ") : null, step.command ? `command ${step.command}` : null].filter(Boolean);
    return `${index + 1}. ${step.step}${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`;
  });
  return [`Flow${flow.name ? ` ${flow.name}` : ""}: ${flow.steps.length} steps`, ...rows].join("\n");
}

export const flow = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, Workspace | FlowHost> =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, positional, workspace } = yield* commandInput(argv, FlowOptions);
    const [action, file] = positional;
    if (!action || !ACTIONS.some((known) => known === action) || !file) {
      return yield* new UsageError({ message: `Usage: flow ${ACTIONS.join("|")} <file.yml> [--dry-run] [--json]` });
    }
    const parsed = yield* readFlow(file);
    if (action === "validate" || options["dry-run"]) {
      yield* Console.log(options.json ? JSON.stringify(parsed, null, 2) : describePlan(parsed));
      return EXIT.OK;
    }
    const report = yield* runFlow(parsed, workspace);
    yield* Console.log(options.json ? JSON.stringify(report, null, 2) : describeFlow(report));
    return report.ok ? EXIT.OK : EXIT.FAILED;
  });

export const layer = Layer.mergeAll(FlowHostLive, WorkspaceOnGit);
