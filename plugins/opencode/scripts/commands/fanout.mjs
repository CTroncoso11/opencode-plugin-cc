import fs from "node:fs";
import path from "node:path";

import { EXIT, usageError } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { findJob } from "../lib/job-control.mjs";
import { createJobRecord } from "../lib/tracked-jobs.mjs";
import {
  withTaskOptions, taskRequest, checkModels, resolveBase, createChildren, launchParent, coordinateParent,
  applyEntries, describeApply, saveAppliedFiles, saveEntries, discardEntries, requireParent, entryNumbers,
  printDiffs, refreshEntries, deriveTitle,
} from "../lib/parallel.mjs";
import { schema as taskSchema } from "./task.mjs";

const MAX_TASKS = 16;
const ACTIONS = new Set(["apply", "discard", "diff"]);

export const schema = {
  valueOptions: ["tasks-file", "concurrency", "base", "title", "verify", "job-id"],
  booleanOptions: ["apply", "background", "isolate"],
  listOptions: ["task"],
};

export async function run(argv) {
  const { options, positional, workspace } = await commandContext(argv, withTaskOptions(taskSchema, schema));
  if (options["job-id"]) return coordinate(workspace, String(options["job-id"]));
  if (ACTIONS.has(positional[0])) return followUp(positional, workspace);
  if (positional.length > 0) {
    throw usageError(`Unknown action "${positional[0]}". Pass tasks with --task or --tasks-file, or use apply, discard or diff <fanout-id>.`);
  }

  const tasks = readTasks(options);
  const concurrency = options.concurrency === undefined ? tasks.length : Number(options.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw usageError("--concurrency must be a whole number of 1 or more.");
  const { base, dirty } = await resolveBase(workspace, String(options.base ?? "HEAD"), "fanout");

  const specs = tasks.map((task, index) => {
    const request = taskRequest(workspace, options, task.prompt, { model: task.model, agent: task.agent });
    const title = task.title ?? deriveTitle(task.prompt, `Task ${index + 1}`);
    return { label: title, title, request };
  });
  await checkModels(workspace, specs.map((spec) => spec.request.model));

  const parent = createJobRecord(workspace, "fanout", {
    title: options.title ?? `Fanout of ${tasks.length} tasks`,
    agent: specs[0].request.agentName,
    model: null,
    request: { concurrency, apply: !!options.apply },
    parallel: { kind: "fanout", base, children: [] },
  });
  const entries = await createChildren(workspace, parent, specs, base);
  return launchParent(workspace, parent, {
    command: "fanout",
    background: !!options.background,
    coordinate: () => coordinate(workspace, parent.id),
    started: [
      `OpenCode fanout started${options.background ? " in background" : ""}: ${parent.id}`,
      `Tasks: ${entries.map((entry) => `${entry.n}. ${entry.jobId}`).join(", ")}`,
      `Base: ${base}${dirty ? " (uncommitted changes in the workspace are not in the task worktrees)" : ""}`,
    ],
  });
}

async function coordinate(workspace, parentId) {
  const parent = findJob(workspace, parentId);
  if (!parent || parent.type !== "fanout") throw usageError(`No fanout job ${parentId} in ${workspace}.`);
  await coordinateParent(workspace, parentId, async (entries) => {
    const failed = entries.filter((entry) => entry.status !== "completed");
    const lines = [`${entries.length - failed.length} of ${entries.length} tasks completed.`];
    let conflicted = 0;
    if (parent.request?.apply) {
      const outcome = await applyEntries(workspace, entries);
      saveEntries(workspace, parentId, entries);
      saveAppliedFiles(workspace, parentId, entries);
      lines.push(...describeApply(outcome, "task"));
      conflicted = outcome.conflicted.length;
    }
    const errors = [
      failed.length > 0 ? `${failed.length} of ${entries.length} tasks did not complete` : null,
      conflicted > 0 ? `${conflicted} task(s) could not be applied because of conflicts` : null,
    ].filter(Boolean);
    return { text: lines.join("\n"), error: errors.length > 0 ? `${errors.join("; ")}.` : undefined };
  }, { concurrency: parent.request?.concurrency });
  return findJob(workspace, parentId)?.status === "completed" ? EXIT.OK : EXIT.FAILED;
}

async function followUp([action, ref, ...rest], cwdWorkspace) {
  const { job, workspace } = requireParent(ref, cwdWorkspace, "fanout");
  const entries = await refreshEntries(workspace, job);
  const only = entryNumbers(rest, entries);
  if (action === "diff") {
    await printDiffs(workspace, entries, only);
    return EXIT.OK;
  }
  if (action === "discard") {
    await discardEntries(workspace, job.id, entries, only, "task");
    return EXIT.OK;
  }
  const outcome = await applyEntries(workspace, entries, only);
  saveEntries(workspace, job.id, entries);
  saveAppliedFiles(workspace, job.id, entries);
  const lines = describeApply(outcome, "task");
  console.log(lines.length > 0 ? lines.join("\n") : "Nothing to apply.");
  return outcome.conflicted.length > 0 ? EXIT.FAILED : EXIT.OK;
}

/**
 * Tasks from --task (repeatable) and --tasks-file. A tasks file is a JSON
 * list of prompts or of { prompt, title?, model?, agent? } objects, or plain
 * text with one task per block, blocks separated by a line "---".
 * @param {Record<string, unknown>} options
 * @returns {{ prompt: string, title?: string, model?: string, agent?: string }[]}
 */
export function readTasks(options) {
  const tasks = (options.task ?? []).map((prompt) => ({ prompt: String(prompt).trim() }));
  const file = options["tasks-file"];
  if (file !== undefined) tasks.push(...parseTasksFile(readTasksFile(String(file))));
  if (tasks.length === 0) throw usageError("No tasks. Pass --task <text> (repeatable) or --tasks-file <path>.");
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

/**
 * @param {string} text
 * @returns {{ prompt: string, title?: string, model?: string, agent?: string }[]}
 */
export function parseTasksFile(text) {
  if (!text.trim().startsWith("[")) {
    return text.split(/^-{3,}\s*$/m).map((block) => ({ prompt: block.trim() })).filter((task) => task.prompt);
  }
  let list;
  try {
    list = JSON.parse(text);
  } catch (err) {
    throw usageError(`The tasks file is not valid JSON: ${err.message}`);
  }
  return list.map((item, index) => {
    if (typeof item === "string") return { prompt: item.trim() };
    if (!item || typeof item.prompt !== "string") throw usageError(`Task ${index + 1} in the tasks file needs a "prompt" string.`);
    for (const key of ["title", "model", "agent"]) {
      if (item[key] !== undefined && typeof item[key] !== "string") throw usageError(`Task ${index + 1}: "${key}" must be a string.`);
    }
    return { prompt: item.prompt.trim(), title: item.title, model: item.model, agent: item.agent };
  });
}
