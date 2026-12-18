import { readPrompt } from "../lib/args.mjs";
import { EXIT, CompanionError, usageError } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { findJob } from "../lib/job-control.mjs";
import { createJobRecord, runTrackedJob } from "../lib/tracked-jobs.mjs";
import { generateJobId } from "../lib/state.mjs";
import { startTaskWorker } from "../lib/task-launch.mjs";
import { runJobs } from "../lib/job-wait.mjs";
import {
  withTaskOptions, taskRequest, checkModels, launchParent, createChildJob, saveEntries, settleChild, deriveTitle, parentMaxWait,
} from "../lib/parallel.mjs";
import {
  updateQueue, reconcileQueue, isRunnerAlive, enqueue, findItem, claimNextItem, updateItem,
} from "../lib/queue.mjs";
import { schema as taskSchema } from "./task.mjs";

export const schema = {
  valueOptions: ["title", "verify", "max-wait", "job-id"],
  booleanOptions: ["json", "wait", "stop-on-failure", "all"],
};

const ACTIONS = ["add", "list", "remove", "clear", "run"];

export async function run(argv) {
  const { options, positional, workspace } = await commandContext(argv, withTaskOptions(taskSchema, schema));
  if (options["job-id"]) return runQueue(workspace, String(options["job-id"]));
  const [action = "list", ...rest] = positional;
  if (!ACTIONS.includes(action)) throw usageError(`Unknown queue action "${action}". Use ${ACTIONS.join(", ")}.`);
  if (action === "add") return add(workspace, options, rest);
  if (action === "remove") return remove(workspace, rest[0]);
  if (action === "clear") return clear(workspace, !!options.all);
  if (action === "run") return start(workspace, options);
  return list(workspace, !!options.json);
}

async function add(workspace, options, words) {
  const taskText = readPrompt(options, words);
  if (!taskText) throw usageError("No task text. Pass the prompt with --prompt-file <path> or as text after add.");
  const request = taskRequest(workspace, options, taskText);
  await checkModels(workspace, [request.model]);
  const title = String(options.title ?? deriveTitle(taskText, "Queued task"));
  const { item, position } = enqueue(workspace, { title, request });
  console.log(`Queued ${item.id} (position ${position}): ${title}`);
  console.log(`Run the queue with: queue run --cwd "${workspace}"`);
  return EXIT.OK;
}

function remove(workspace, ref) {
  if (!ref) throw usageError("Name the queue item to remove.");
  const removed = updateQueue(workspace, (queue) => {
    const item = findItem(queue, ref);
    if (!item) throw new CompanionError(`No queue item matches "${ref}".`, EXIT.NOT_FOUND);
    if (item.status !== "queued") throw usageError(`Item ${item.id} is ${item.status}; only queued items can be removed.`);
    queue.items = queue.items.filter((i) => i !== item);
    return item;
  });
  console.log(`Removed ${removed.id}: ${removed.title}`);
  return EXIT.OK;
}

function clear(workspace, all) {
  const count = updateQueue(workspace, (queue) => {
    reconcileQueue(workspace, queue);
    const before = queue.items.length;
    queue.items = queue.items.filter((i) => i.status === "running" || (!all && i.status === "queued"));
    return before - queue.items.length;
  });
  console.log(`Removed ${count} item(s) from the queue${all ? "" : " (finished items only; --all also removes queued items)"}.`);
  return EXIT.OK;
}

function list(workspace, json) {
  const queue = updateQueue(workspace, (q) => {
    reconcileQueue(workspace, q);
    return q;
  });
  const runner = isRunnerAlive(workspace, queue.runner) ? queue.runner : null;
  const items = queue.items.map(({ id, title, status, jobId, addedAt, startedAt, finishedAt }) => ({
    id, title, status, jobId, addedAt, startedAt, finishedAt,
  }));
  if (json) {
    console.log(JSON.stringify({ workspaceRoot: workspace, runner, items }));
    return EXIT.OK;
  }
  if (items.length === 0) {
    console.log("The OpenCode queue is empty.");
    return EXIT.OK;
  }
  console.log(["## OpenCode queue", "", `Runner: ${runner ?? "not running"}`, "", "| # | Item | Status | Title | Job |", "| --- | --- | --- | --- | --- |",
    ...items.map((item, index) => `| ${index + 1} | ${item.id} | ${item.status} | ${item.title.replace(/\|/g, "\\|")} | ${item.jobId ?? "-"} |`),
  ].join("\n"));
  return EXIT.OK;
}

async function start(workspace, options) {
  const maxWait = parentMaxWait(options);
  const claim = updateQueue(workspace, (queue) => {
    reconcileQueue(workspace, queue);
    if (isRunnerAlive(workspace, queue.runner)) return { busy: queue.runner };
    const waiting = queue.items.filter((i) => i.status === "queued").length;
    if (waiting === 0) return { empty: true };
    const runner = createJobRecord(workspace, "queue", {
      id: generateJobId("queue"),
      title: queueTitle(0),
      request: { stopOnFailure: !!options["stop-on-failure"] },
      parallel: { kind: "queue", base: null, children: [] },
      filesChanged: { files: [], stat: null },
    });
    queue.runner = runner.id;
    return { runner, waiting };
  });
  if (claim.busy) {
    console.log(`The queue runner ${claim.busy} is already running; it also takes tasks added later.`);
    return EXIT.OK;
  }
  if (claim.empty) {
    console.log("Nothing is queued.");
    return EXIT.OK;
  }
  return launchParent(workspace, claim.runner, {
    command: "queue",
    background: !options.wait,
    maxWait,
    started: [`OpenCode queue runner started${options.wait ? "" : " in background"}: ${claim.runner.id} (${claim.waiting} task(s) queued)`],
  });
}

async function runQueue(workspace, runnerId) {
  const runner = findJob(workspace, runnerId);
  if (!runner || runner.type !== "queue") throw usageError(`No queue runner ${runnerId} in ${workspace}.`);
  const cancelled = () => findJob(workspace, runnerId)?.status === "cancelled";
  try {
    await runTrackedJob(workspace, { id: runnerId }, async ({ report, log }) => {
      const entries = [];
      let failed = 0;
      while (!cancelled()) {
        const claimed = claimNextItem(workspace, runnerId, (item) =>
          createChildJob(workspace, runnerId, { label: item.title, title: item.title, request: item.request }, entries.length + 1));
        if (!claimed) break;
        const { item, job: entry } = claimed;
        entries.push(entry);
        saveEntries(workspace, runnerId, entries, { title: queueTitle(entries.length) });
        report("running", `Running ${item.id} as ${entry.jobId}`);
        await runJobs(workspace, [entry.jobId], {
          start: (id) => startTaskWorker(workspace, id), concurrency: 1, shouldStop: cancelled,
        });
        const job = await settleChild(workspace, runnerId, entries, entries.length - 1);
        updateItem(workspace, item.id, { jobId: job.id, status: job.status, finishedAt: job.completedAt ?? new Date().toISOString() });
        log(`${item.id} ${job.status}`);
        if (job.status !== "completed") {
          failed += 1;
          if (runner.request?.stopOnFailure) break;
        }
      }
      if (cancelled()) throw new Error("Cancelled by user");
      const text = `Ran ${entries.length} queued task(s): ${entries.length - failed} completed, ${failed} did not.`;
      if (failed > 0) throw new Error(text);
      return { rendered: text, summary: text };
    });
  } catch {
    // The failure is stored in the runner job.
  } finally {
    updateQueue(workspace, (queue) => {
      if (queue.runner === runnerId) queue.runner = null;
    });
  }
  return findJob(workspace, runnerId)?.status === "completed" ? EXIT.OK : EXIT.FAILED;
}

/**
 * @param {number} count - the tasks the runner took so far
 * @returns {string}
 */
function queueTitle(count) {
  return count > 0 ? `Queue run of ${count} task(s)` : "Queue run";
}
