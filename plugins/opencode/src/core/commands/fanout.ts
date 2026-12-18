import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { assertNoSecrets } from "../../../scripts/lib/secret-scan.mjs";
import { readPrompt } from "../../lib/args.ts";
import { errorCode, messageOf, usageError } from "../../lib/errors.ts";
import { isRecord } from "../../lib/json.ts";
import { deriveTitle, describeApply, parentMaxWait, taskRequest, withTaskOptions } from "../../lib/parallel.ts";
import { TASK_SCHEMA } from "../../lib/task-options.ts";
import { FanoutOptions } from "../domain/flags.ts";
import type { ChildSpec } from "../domain/parallel.ts";
import { UsageError } from "../errors.ts";
import { extendedCommandInput, legacy, loadPacks } from "../legacy.ts";
import {
  applyEntries, checkModels, coordinateParent, followUpParent, parentLayer, resolveBase, saveEntries, startParent,
} from "../parallel.ts";

const MAX_TASKS = 16;
const ACTIONS: ReadonlySet<string> = new Set(["apply", "discard", "diff"]);

export interface TaskInput {
  readonly prompt: string;
  readonly title?: string | undefined;
  readonly model?: string | undefined;
  readonly agent?: string | undefined;
}

// JSON starts with "{", or with "[" then a string, an object, a list or "]".
// "[ui] fix the button" is plain text.
const LOOKS_LIKE_JSON = /^\s*(?:\{|\[\s*(?:["{[\]]|$))/;
const TASK_FIELDS = ["title", "model", "agent"] as const;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw usageError(`The tasks file is not valid JSON: ${messageOf(err)}`);
  }
}

const optionalText = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * A tasks file: a JSON list of prompts or of { prompt, title?, model?,
 * agent? } objects, or plain text with one task per block, blocks separated
 * by a line "---". With `json` (a .json file) the file must be JSON.
 */
export function parseTasksFile(text: string, { json = false }: { readonly json?: boolean } = {}): TaskInput[] {
  if (!json && !LOOKS_LIKE_JSON.test(text)) {
    return text.split(/^-{3,}\s*$/m).map((block) => ({ prompt: block.trim() })).filter((task) => task.prompt);
  }
  const list = parseJson(text);
  if (!Array.isArray(list)) throw usageError("A JSON tasks file must be a list of prompts or of { prompt, title?, model?, agent? } objects.");
  return list.map((item: unknown, index): TaskInput => {
    if (typeof item === "string") return { prompt: item.trim() };
    if (!isRecord(item) || typeof item["prompt"] !== "string") throw usageError(`Task ${index + 1} in the tasks file needs a "prompt" string.`);
    for (const key of TASK_FIELDS) {
      if (item[key] !== undefined && typeof item[key] !== "string") throw usageError(`Task ${index + 1}: "${key}" must be a string.`);
    }
    return { prompt: item["prompt"].trim(), title: optionalText(item["title"]), model: optionalText(item["model"]), agent: optionalText(item["agent"]) };
  });
}

function readTasksFile(file: string): string {
  try {
    return (file === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path.resolve(file), "utf8")).replace(/^\uFEFF/, "");
  } catch (err) {
    throw usageError(`Cannot read tasks file ${file}: ${errorCode(err) ?? messageOf(err)}`);
  }
}

/** Tasks from --task (repeatable), --prompt-file (one task) and --tasks-file. */
export function readTasks(options: Readonly<Record<string, unknown>>): TaskInput[] {
  const listed = options["task"];
  const tasks: TaskInput[] = (Array.isArray(listed) ? listed : []).map((prompt) => ({ prompt: String(prompt).trim() }));
  if (options["prompt-file"] !== undefined) tasks.push({ prompt: readPrompt(options, []) });
  const file = options["tasks-file"];
  if (file !== undefined) tasks.push(...parseTasksFile(readTasksFile(String(file)), { json: /\.json$/i.test(String(file)) }));
  if (tasks.length === 0) throw usageError("No tasks. Pass --task <text> (repeatable), --prompt-file <path> or --tasks-file <path>.");
  if (tasks.length > MAX_TASKS) throw usageError(`At most ${MAX_TASKS} tasks per fanout; got ${tasks.length}.`);
  for (const [index, task] of tasks.entries()) {
    if (!task.prompt) throw usageError(`Task ${index + 1} has no prompt.`);
  }
  return tasks;
}

const checkSecrets = (tasks: ReadonlyArray<TaskInput>) => {
  for (const [index, task] of tasks.entries()) {
    assertNoSecrets(task.prompt, { what: `Task ${index + 1}` });
    if (task.title) assertNoSecrets(task.title, { what: `The title of task ${index + 1}` });
  }
};

const coordinate = (workspace: string, parentId: string) =>
  coordinateParent(workspace, parentId, "fanout", (entries, parent) =>
    Effect.gen(function* () {
      const failed = entries.filter((entry) => entry.status !== "completed");
      const lines = [`${entries.length - failed.length} of ${entries.length} tasks completed.`];
      let conflicted = 0;
      const request = parent["request"];
      if (isRecord(request) && request["apply"]) {
        const { entries: next, outcome } = yield* applyEntries(workspace, entries);
        yield* saveEntries(workspace, parentId, next);
        lines.push(...describeApply(outcome, "task"));
        conflicted = outcome.conflicted.length;
      }
      const errors = [
        failed.length > 0 ? `${failed.length} of ${entries.length} tasks did not complete` : null,
        conflicted > 0 ? `${conflicted} task(s) could not be applied because of conflicts` : null,
      ].filter(Boolean);
      return { text: lines.join("\n"), error: errors.length > 0 ? `${errors.join("; ")}.` : undefined };
    }));

export const fanout = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, raw, positional, workspace } = yield* extendedCommandInput(argv, FanoutOptions, withTaskOptions(TASK_SCHEMA, FanoutOptions), "fanout");
    if (options["job-id"]) return yield* coordinate(workspace, options["job-id"]);
    const [first] = positional;
    if (first !== undefined && ACTIONS.has(first)) return yield* followUpParent(positional, workspace, { type: "fanout", noun: "task" });
    if (first !== undefined) {
      return yield* new UsageError({
        message: `Unknown action "${first}". Pass tasks with --task, --tasks-file or --prompt-file, or use apply, discard or diff <fanout-id>.`,
      });
    }

    const tasks = yield* legacy(() => readTasks(raw));
    if (!raw["allow-secrets"]) yield* legacy(() => checkSecrets(tasks));
    const concurrency = options.concurrency === undefined ? tasks.length : Number(options.concurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1) return yield* new UsageError({ message: "--concurrency must be a whole number of 1 or more." });
    const maxWait = yield* legacy(() => parentMaxWait(raw));
    const { base, dirty } = yield* resolveBase(workspace, options.base ?? "HEAD", "fanout");

    const specs = yield* legacy(() => tasks.map((task, index): ChildSpec => {
      const request = taskRequest(workspace, raw, task.prompt, { model: task.model, agent: task.agent });
      const title = task.title ?? deriveTitle(task.prompt, `Task ${index + 1}`);
      return { label: title, title, request };
    }));
    yield* checkModels(workspace, specs.map((spec) => spec.request.model));

    return yield* startParent(workspace, "fanout", {
      title: options.title ?? `Fanout of ${tasks.length} tasks`,
      request: { concurrency, apply: !!options.apply, setup: options.setup ?? null },
      specs,
      base,
      background: !!options.background,
      maxWait,
      describe: (entries) => [
        `Tasks: ${entries.map((entry) => `${entry.n}. ${entry.jobId}`).join(", ")}`,
        `Base: ${base}${dirty ? " (uncommitted changes in the workspace are not in the task worktrees)" : ""}`,
      ],
    });
  });

export const layer = parentLayer;
