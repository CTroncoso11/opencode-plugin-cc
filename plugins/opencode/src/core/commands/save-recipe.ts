import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { applyRecipe, BUILTIN_RECIPES } from "../../lib/recipes.ts";
import { commandInput } from "../cli.ts";
import { GLOBAL_SCOPE, type Recipe } from "../domain/config.ts";
import { SaveRecipeOptions } from "../domain/ux-flags.ts";
import { UsageError } from "../errors.ts";
import { requireJob } from "../job-lookup.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

const RECIPE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const usage = (message: string) => new UsageError({ message });

export const saveRecipe = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, SaveRecipeOptions);
    const [ref, name] = positional;
    if (!ref || !name) return yield* usage("Usage: save-recipe <job> <recipe-name> [--global] [--force].");
    if (!RECIPE_NAME.test(name)) return yield* usage(`A recipe name uses letters, digits, "-" and "_", not "${name}".`);
    const { job } = yield* requireJob(ref, workspace);
    const settings = yield* Settings;
    const known: Readonly<Record<string, Recipe>> = { ...BUILTIN_RECIPES, ...(yield* settings.get(workspace)).recipes };
    const task = job.request?.taskText?.trim();
    if (!task) return yield* usage(`Job ${job.id} has no prompt to save (only task jobs have one).`);
    if (Object.hasOwn(known, name) && options.force !== true) {
      return yield* usage(`Recipe "${name}" already exists; pass --force to replace it.`);
    }
    const base = job.recipe && Object.hasOwn(known, job.recipe) ? known[job.recipe] : undefined;
    const model = job.model ?? undefined;
    const agent = job.agent ?? job.request?.agentName ?? undefined;
    const recipe: Recipe = {
      prompt: base ? applyRecipe(base.prompt, task) : task,
      ...(model ? { model } : {}),
      ...(agent ? { agent } : {}),
    };
    const scope = options.global === true ? GLOBAL_SCOPE : workspace;
    yield* settings.set(scope, ["recipes", name], recipe);
    yield* Console.log(options.json
      ? JSON.stringify({ job: job.id, name, scope: options.global === true ? "global" : "workspace", recipe })
      : `Saved recipe "${name}" from job ${job.id} (${options.global === true ? "all workspaces" : workspace}). Use it with: task --recipe ${name} "<task>".`);
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(SettingsLive, StateStoreWithLock, WorkspaceOnGit);
