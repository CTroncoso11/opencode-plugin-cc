import fs from "node:fs";
import path from "node:path";

import { readPrompt } from "../lib/args.mjs";
import { usageError } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { assertNoSecrets } from "../lib/secret-scan.mjs";
import {
  withTaskOptions, taskRequest, checkModels, resolveBase, startParent, coordinateParent, applyEntries, describeApply,
  saveEntries, followUpParent, deriveTitle, parentMaxWait,
} from "../lib/parallel.mjs";
import { schema as taskSchema } from "./task.mjs";

const MAX_TASKS = 16;
const ACTIONS = new Set(["apply", "discard", "diff"]);

export const schema = {
  valueOptions: ["tasks-file", "concurrency", "base", "title", "verify", "setup", "max-wait", "job-id"],
  booleanOptions: ["apply", "background"],
  listOptions: ["task"],
};

export async function run(argv) {
  const { options, positional, workspace } = await commandContext(argv, withTaskOptions(taskSchema, schema));
  if (options["job-id"]) return coordinate(workspace, String(options["job-id"]));
  if (ACTIONS.has(positional[0])) return followUpParent(positional, workspace, { type: "fanout", noun: "task" });
  if (positional.length > 0) {
    throw usageError(`Unknown action "${positional[0]}". Pass tasks with --task, --tasks-file or --prompt-file, or use apply, discard or diff <fanout-id>.`);
  }

  const tasks = readTasks(options);
  if (!options["allow-secrets"]) {
    for (const [index, task] of tasks.entries()) {
      assertNoSecrets(task.prompt, { what: `Task ${index + 1}` });
      if (task.title) assertNoSecrets(task.title, { what: `The title of task ${index + 1}` });
    }
  }
  const concurrency = options.concurrency === undefined ? tasks.length : Number(options.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw usageError("--concurrency must be a whole number of 1 or more.");
  const maxWait = parentMaxWait(options);
  const { base, dirty } = await resolveBase(workspace, String(options.base ?? "HEAD"), "fanout");

  const specs = tasks.map((task, index) => {
    const request = taskRequest(workspace, options, task.prompt, { model: task.model, agent: task.agent });
    const title = task.title ?? deriveTitle(task.prompt, `Task ${index + 1}`);
    return { label: title, title, request };
  });
  await checkModels(workspace, specs.map((spec) => spec.request.model));

  return startParent(workspace, "fanout", {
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
}

function coordinate(workspace, parentId) {
  return coordinateParent(workspace, parentId, "fanout", async (entries, parent) => {
    const failed = entries.filter((entry) => entry.status !== "completed");
    const lines = [`${entries.length - failed.length} of ${entries.length} tasks completed.`];
    let conflicted = 0;
    if (parent.request?.apply) {
      const outcome = await applyEntries(workspace, entries);
      saveEntries(workspace, parentId, entries);
      lines.push(...describeApply(outcome, "task"));
      conflicted = outcome.conflicted.length;
    }
    const errors = [
      failed.length > 0 ? `${failed.length} of ${entries.length} tasks did not complete` : null,
      conflicted > 0 ? `${conflicted} task(s) could not be applied because of conflicts` : null,
    ].filter(Boolean);
    return { text: lines.join("\n"), error: errors.length > 0 ? `${errors.join("; ")}.` : undefined };
  });
}

/**
 * Tasks from --task (repeatable), --prompt-file (one task) and --tasks-file.
 * A tasks file is a JSON list of prompts or of { prompt, title?, model?,
 * agent? } objects, or plain text with one task per block, blocks separated
 * by a line "---".
 * @param {Record<string, unknown>} options
 * @returns {{ prompt: string, title?: string, model?: string, agent?: string }[]}
 */
export function readTasks(options) {
  const tasks = (options.task ?? []).map((prompt) => ({ prompt: String(prompt).trim() }));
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

function readTasksFile(file) {
  try {
    return (file === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path.resolve(file), "utf8")).replace(/^\uFEFF/, "");
  } catch (err) {
    throw usageError(`Cannot read tasks file ${file}: ${err.code ?? err.message}`);
  }
}

// JSON starts with "{", or with "[" then a string, an object, a list or "]".
// "[ui] fix the button" is plain text.
const LOOKS_LIKE_JSON = /^\s*(?:\{|\[\s*(?:["{[\]]|$))/;

/**
 * @param {string} text
 * @param {{ json?: boolean }} [opts] - json: the file must be JSON (a .json file)
 * @returns {{ prompt: string, title?: string, model?: string, agent?: string }[]}
 */
export function parseTasksFile(text, { json = false } = {}) {
  if (!json && !LOOKS_LIKE_JSON.test(text)) {
    return text.split(/^-{3,}\s*$/m).map((block) => ({ prompt: block.trim() })).filter((task) => task.prompt);
  }
  let list;
  try {
    list = JSON.parse(text);
  } catch (err) {
    throw usageError(`The tasks file is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(list)) throw usageError("A JSON tasks file must be a list of prompts or of { prompt, title?, model?, agent? } objects.");
  return list.map((item, index) => {
    if (typeof item === "string") return { prompt: item.trim() };
    if (!item || typeof item.prompt !== "string") throw usageError(`Task ${index + 1} in the tasks file needs a "prompt" string.`);
    for (const key of ["title", "model", "agent"]) {
      if (item[key] !== undefined && typeof item[key] !== "string") throw usageError(`Task ${index + 1}: "${key}" must be a string.`);
    }
    return { prompt: item.prompt.trim(), title: item.title, model: item.model, agent: item.agent };
  });
}
