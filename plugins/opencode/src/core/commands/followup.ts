// Continue a finished task's OpenCode session with a new message. Runs as a
// `task --resume-job <job>` that keeps the job's agent, model and title, so
// every task option works here too. An explicit --agent or --model, or the
// agent or model of a --recipe, replaces the inherited one.

import path from "node:path";
import { Effect, Layer, Schema } from "effect";
import { commandSchema, parseArgs, workspaceOption, type ParsedOptions } from "../../lib/args.ts";
import { requireJob, setCommandName } from "../../lib/cli.ts";
import type { ExitCode } from "../../lib/errors.ts";
import { stringField } from "../../lib/json.ts";
import { findRecipe } from "../../lib/recipes.ts";
import { TASK_SCHEMA } from "../../lib/task-options.ts";
import { TaskOptions } from "../domain/flags.ts";
import { UsageError, type CompanionFailure } from "../errors.ts";
import { legacy, loadPacks } from "../legacy.ts";
import type { CompanionConfig } from "../services/CompanionConfig.ts";
import type { Settings } from "../services/Settings.ts";
import type { StateStore } from "../services/StateStore.ts";
import { Workspace, WorkspaceOnGit } from "../services/Workspace.ts";
import { layer as taskLayer, task } from "./task.ts";

const SESSION_OPTIONS = ["resume-job", "resume-last", "fresh"] as const;
const WORKSPACE_OPTIONS: ReadonlySet<string> = new Set(["cwd", "workspace"]);

/** Write parsed options back as arguments: `--key=value` for values, one per entry for lists, `--key` for booleans. */
export function toArgv(options: Readonly<ParsedOptions>): string[] {
  return Object.entries(options).flatMap(([key, value]) => {
    if (value === true) return [`--${key}`];
    if (Array.isArray(value)) return value.map((entry) => `--${key}=${entry}`);
    return [`--${key}=${String(value)}`];
  });
}

/** `{ key: value }` when neither the call nor its recipe sets `key` and the job has a value. */
const inherited = (options: Readonly<ParsedOptions>, key: string, value: string | null | undefined, fromRecipe?: string | null): ParsedOptions =>
  options[key] === undefined && !fromRecipe && value ? { [key]: value } : {};

export const followup = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, CompanionConfig | Settings | StateStore | Workspace> =>
  Effect.gen(function* () {
    yield* loadPacks;
    const parsed = yield* legacy(() => parseArgs(argv, commandSchema("task", TASK_SCHEMA)));
    const options = yield* Schema.decodeUnknownEffect(TaskOptions.schema)(parsed.options).pipe(
      Effect.mapError((error) => new UsageError({ message: error.message })),
    );
    const [ref, ...message] = parsed.positional;
    if (!ref) return yield* new UsageError({ message: 'followup needs a job ID and a message: followup <job-id> "<message>".' });
    const conflicting = SESSION_OPTIONS.filter((key) => options[key] !== undefined);
    if (conflicting.length > 0) {
      return yield* new UsageError({ message: `followup continues the job's own session; remove --${conflicting.join(", --")}.` });
    }
    if (message.length === 0 && options["prompt-file"] === undefined) {
      return yield* new UsageError({ message: `followup needs a message for job ${ref}, as text or with --prompt-file.` });
    }

    const requested = workspaceOption(parsed.options);
    const baseDir = yield* Effect.sync(() => path.resolve(requested ?? process.cwd()));
    const cwdWorkspace = yield* (yield* Workspace).resolve(requested);
    const { job, workspace } = yield* legacy(() => requireJob(ref, cwdWorkspace));
    const rest = Object.fromEntries(Object.entries(parsed.options).filter(([key]) => !WORKSPACE_OPTIONS.has(key)));
    const recipeName = options.recipe;
    const recipe = recipeName === undefined ? null : yield* legacy(() => findRecipe(recipeName, workspace));
    const flags: ParsedOptions = {
      ...rest,
      ...inherited(rest, "agent", job.agent ?? stringField(job.request, "agentName"), recipe?.agent),
      ...inherited(rest, "model", job.model, recipe?.model),
      ...inherited(rest, "title", job.title),
      ...(options.file ? { file: options.file.map((file) => path.resolve(baseDir, file)) } : {}),
    };
    yield* Effect.sync(() => setCommandName("task"));
    return yield* task([...toArgv(flags), "--cwd", workspace, "--resume-job", job.id, "--", ...message]);
  });

export const layer = Layer.mergeAll(taskLayer, WorkspaceOnGit);
