import { readPrompt } from "../lib/args.mjs";
import { EXIT, CompanionError, usageError } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { findJob } from "../lib/job-control.mjs";
import { createJobRecord, runTrackedJob } from "../lib/tracked-jobs.mjs";
import { generateJobId } from "../lib/state.mjs";
import { startTaskWorker } from "../lib/task-launch.mjs";
import { runJobs } from "../lib/job-wait.mjs";
import {
  withTaskOptions, taskRequest, checkModels, launchParent, newEntry, saveEntries, inspectEntry, verifyChild, deriveTitle,
} from "../lib/parallel.mjs";
import {
  readQueue, updateQueue, reconcileQueue, isRunnerAlive, enqueue, findItem, claimNextItem, updateItem,
} from "../lib/queue.mjs";
import { schema as taskSchema } from "./task.mjs";

export const schema = {
  valueOptions: ["title", "verify", "job-id"],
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
  console.log("Run the queue with: queue run");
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
  const claim = updateQueue(workspace, (queue) => {
    reconcileQueue(workspace, queue);
    if (isRunnerAlive(workspace, queue.runner)) return { busy: queue.runner };
    const waiting = queue.items.filter((i) => i.status === "queued").length;
    if (waiting === 0) return { empty: true };
    const runner = createJobRecord(workspace, "queue", {
      id: generateJobId("queue"),
      title: `Queue of ${waiting} task(s)`,
      request: { stopOnFailure: !!options["stop-on-failure"] },
      parallel: { kind: "queue", base: null, children: [] },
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
    coordinate: () => runQueue(workspace, claim.runner.id),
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
        const item = claimNextItem(workspace, runnerId);
        if (!item) break;
        const child = createJobRecord(workspace, "task", {
          title: item.title, agent: item.request.agentName, model: item.request.model, request: item.request, parentJobId: runnerId,
        });
        updateItem(workspace, item.id, { jobId: child.id });
        entries.push(newEntry(entries.length + 1, child.id, { label: item.title, title: item.title, request: item.request }));
        saveEntries(workspace, runnerId, entries);
        report("running", `Running ${item.id} as ${child.id}`);
        const [settled] = await runJobs(workspace, [child.id], {
          start: (id) => startTaskWorker(workspace, id), concurrency: 1, shouldStop: cancelled,
        });
        const job = await verifyChild(workspace, settled);
        updateItem(workspace, item.id, { status: job.status, finishedAt: job.completedAt ?? new Date().toISOString() });
        entries[entries.length - 1] = await inspectEntry(workspace, entries[entries.length - 1]);
        saveEntries(workspace, runnerId, entries);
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
