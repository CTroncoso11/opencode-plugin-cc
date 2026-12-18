// A per-workspace queue of tasks that one runner job runs one after another.

import path from "node:path";
import { readJson, writeJson } from "./fs.mjs";
import { withFileLock } from "./file-lock.mjs";
import { isProcessAlive } from "./process.mjs";
import { generateJobId, stateRoot } from "./state.mjs";
import { findJob, isActiveJob } from "./job-control.mjs";
import { escalationPending, latestAttempt } from "./model-routing.mjs";

/**
 * @typedef {{ id: string, title: string, request: object, status: string, jobId: string|null, addedAt: string, startedAt: string|null, finishedAt: string|null }} QueueItem
 * @typedef {{ items: QueueItem[], runner: string|null }} Queue
 */

/**
 * @param {string} workspace
 * @returns {string}
 */
export function queueFile(workspace) {
  return path.join(stateRoot(workspace), "queue.json");
}

/**
 * @param {string} workspace
 * @returns {Queue}
 */
export function readQueue(workspace) {
  const queue = readJson(queueFile(workspace));
  return { items: queue?.items ?? [], runner: queue?.runner ?? null };
}

/**
 * Change the queue under its lock.
 * @template T
 * @param {string} workspace
 * @param {(queue: Queue) => T} mutator
 * @returns {T}
 */
export function updateQueue(workspace, mutator) {
  const file = queueFile(workspace);
  return withFileLock(`${file}.lock`, () => {
    const queue = readQueue(workspace);
    const result = mutator(queue);
    writeJson(file, queue);
    return result;
  });
}

/**
 * Whether a runner job is still working on the queue.
 * @param {string} workspace
 * @param {string|null} runnerId
 * @returns {boolean}
 */
export function isRunnerAlive(workspace, runnerId) {
  const runner = runnerId ? findJob(workspace, runnerId) : null;
  return isActiveJob(runner) && (!runner.pid || isProcessAlive(runner.pid));
}

/**
 * Bring items in line with their jobs: a running item whose job finished
 * (with the last attempt of an --escalate chain) takes the job's status.
 * The runner claims an item and creates its job under the queue lock, so
 * only an item from an older queue file can run without a job; it goes back
 * to queued.
 * @param {string} workspace
 * @param {Queue} queue - changed in place
 */
export function reconcileQueue(workspace, queue) {
  for (const item of queue.items) {
    if (item.status !== "running") continue;
    if (!item.jobId) {
      item.status = "queued";
      continue;
    }
    const first = findJob(workspace, item.jobId);
    const job = first ? latestAttempt(workspace, first) : null;
    if (isActiveJob(job) || escalationPending(job)) continue;
    item.status = job?.status ?? "failed";
    item.finishedAt = item.finishedAt ?? job?.completedAt ?? new Date().toISOString();
  }
}

/**
 * Add a task to the end of the queue.
 * @param {string} workspace
 * @param {{ title: string, request: object }} task
 * @returns {{ item: QueueItem, position: number }}
 */
export function enqueue(workspace, { title, request }) {
  const item = {
    id: generateJobId("item"), title, request, status: "queued", jobId: null,
    addedAt: new Date().toISOString(), startedAt: null, finishedAt: null,
  };
  return updateQueue(workspace, (queue) => {
    queue.items.push(item);
    return { item, position: queue.items.filter((i) => i.status === "queued").length };
  });
}

/**
 * Find one item by id or unique id prefix.
 * @param {Queue} queue
 * @param {string} ref
 * @returns {QueueItem|null}
 */
export function findItem(queue, ref) {
  const exact = queue.items.find((item) => item.id === ref);
  if (exact) return exact;
  const matches = queue.items.filter((item) => item.id.startsWith(ref));
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Take the next queued item for a runner, or null when the runner no longer
 * owns the queue or nothing is queued. `createJob` makes the item's job in
 * the same critical section, so no other call sees a running item without
 * its job.
 * @template T
 * @param {string} workspace
 * @param {string} runnerId
 * @param {(item: QueueItem) => T & { jobId: string }} createJob
 * @returns {{ item: QueueItem, job: T }|null}
 */
export function claimNextItem(workspace, runnerId, createJob) {
  return updateQueue(workspace, (queue) => {
    if (queue.runner !== runnerId) return null;
    const item = queue.items.find((i) => i.status === "queued");
    if (!item) return null;
    const job = createJob({ ...item });
    Object.assign(item, { status: "running", startedAt: new Date().toISOString(), jobId: job.jobId });
    return { item: { ...item }, job };
  });
}

/**
 * @param {string} workspace
 * @param {string} itemId
 * @param {Partial<QueueItem>} fields
 */
export function updateItem(workspace, itemId, fields) {
  updateQueue(workspace, (queue) => {
    const item = queue.items.find((i) => i.id === itemId);
    if (item) Object.assign(item, fields);
  });
}
