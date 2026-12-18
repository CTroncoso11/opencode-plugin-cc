// A per-workspace queue of tasks that one runner job runs one after another.
// The changes are pure functions of the queue file; the Effect core applies
// them under the FileLock service, JavaScript with updateQueue.

import path from "node:path";
import { escalationPending } from "../../scripts/lib/model-routing.mjs";
import type { QueueFile, QueueItem } from "../core/domain/parallel.ts";
import { withFileLock } from "./file-lock.ts";
import { readJson, writeJson } from "./fs.ts";
import { findJob, isActiveJob } from "./job-control.ts";
import { isRecord } from "./json.ts";
import { lastAttempt } from "./parallel.ts";
import { isProcessAlive } from "./process.ts";
import { generateJobId, stateRoot } from "./state.ts";

export type { QueueFile, QueueItem };

const nowIso = (): string => new Date().toISOString();

export function queueFile(workspace: string): string {
  return path.join(stateRoot(workspace), "queue.json");
}

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** A stored item; one without an id is left out. */
function readItem(value: unknown): QueueItem | null {
  if (!isRecord(value) || typeof value["id"] !== "string") return null;
  const request = value["request"];
  return {
    id: value["id"],
    title: typeof value["title"] === "string" ? value["title"] : value["id"],
    request: isRecord(request) ? request : {},
    status: typeof value["status"] === "string" ? value["status"] : "queued",
    jobId: textOrNull(value["jobId"]),
    addedAt: typeof value["addedAt"] === "string" ? value["addedAt"] : "",
    startedAt: textOrNull(value["startedAt"]),
    finishedAt: textOrNull(value["finishedAt"]),
  };
}

/** The queue file's contents; empty when it does not exist. */
export function decodeQueue(raw: unknown): QueueFile {
  const items = isRecord(raw) && Array.isArray(raw["items"]) ? raw["items"] : [];
  return { items: items.flatMap((item) => readItem(item) ?? []), runner: isRecord(raw) ? textOrNull(raw["runner"]) : null };
}

export function readQueue(workspace: string): QueueFile {
  return decodeQueue(readJson(queueFile(workspace)));
}

/** Change the queue under its lock. */
export function updateQueue<T>(workspace: string, mutator: (queue: QueueFile) => T): T {
  const file = queueFile(workspace);
  return withFileLock(`${file}.lock`, () => {
    const queue = readQueue(workspace);
    const result = mutator(queue);
    writeJson(file, queue);
    return result;
  });
}

/** Whether a runner job is still working on the queue. */
export function isRunnerAlive(workspace: string, runnerId: string | null): boolean {
  const runner = runnerId ? findJob(workspace, runnerId) : null;
  return isActiveJob(runner) && (!runner?.pid || isProcessAlive(runner.pid));
}

/**
 * Bring items in line with their jobs: a running item whose job finished
 * (with the last attempt of an --escalate chain) takes the job's status.
 * The runner claims an item and creates its job under the queue lock, so
 * only an item from an older queue file can run without a job; it goes back
 * to queued. Changes `queue` in place.
 */
export function reconcileQueue(workspace: string, queue: QueueFile, now: string = nowIso()): void {
  for (const item of queue.items) {
    if (item.status !== "running") continue;
    if (!item.jobId) {
      item.status = "queued";
      continue;
    }
    const first = findJob(workspace, item.jobId);
    const job = first ? lastAttempt(workspace, first) : null;
    if (isActiveJob(job) || (job && escalationPending(job))) continue;
    item.status = job?.status ?? "failed";
    item.finishedAt = item.finishedAt ?? job?.completedAt ?? now;
  }
}

/** A new queued item. */
export function newItem(title: string, request: Readonly<Record<string, unknown>>, now: string = nowIso()): QueueItem {
  return { id: generateJobId("item"), title, request, status: "queued", jobId: null, addedAt: now, startedAt: null, finishedAt: null };
}

export interface Enqueued {
  readonly item: QueueItem;
  readonly position: number;
}

/** Add an item to the end of the queue; its position among the queued items. */
export function enqueueIn(queue: QueueFile, item: QueueItem): Enqueued {
  queue.items.push(item);
  return { item, position: queue.items.filter((i) => i.status === "queued").length };
}

/** Add a task to the end of the queue. */
export function enqueue(workspace: string, { title, request }: { readonly title: string; readonly request: Readonly<Record<string, unknown>> }): Enqueued {
  const item = newItem(title, request);
  return updateQueue(workspace, (queue) => enqueueIn(queue, item));
}

/** Find one item by id or unique id prefix. */
export function findItem(queue: QueueFile, ref: string): QueueItem | null {
  const exact = queue.items.find((item) => item.id === ref);
  if (exact) return exact;
  const matches = queue.items.filter((item) => item.id.startsWith(ref));
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

export interface Claimed<T> {
  readonly item: QueueItem;
  readonly job: T;
}

/**
 * Take the next queued item for a runner, or null when the runner no longer
 * owns the queue or nothing is queued. `createJob` makes the item's job in
 * the same critical section, so no other call sees a running item without
 * its job. Changes `queue` in place.
 */
export function claimIn<T extends { readonly jobId: string }>(queue: QueueFile, runnerId: string, createJob: (item: QueueItem) => T, now: string = nowIso()): Claimed<T> | null {
  if (queue.runner !== runnerId) return null;
  const item = queue.items.find((i) => i.status === "queued");
  if (!item) return null;
  const job = createJob({ ...item });
  Object.assign(item, { status: "running", startedAt: now, jobId: job.jobId });
  return { item: { ...item }, job };
}

/** claimIn on the stored queue. */
export function claimNextItem<T extends { readonly jobId: string }>(workspace: string, runnerId: string, createJob: (item: QueueItem) => T): Claimed<T> | null {
  return updateQueue(workspace, (queue) => claimIn(queue, runnerId, createJob));
}

export type ItemFields = Partial<Pick<QueueItem, "status" | "jobId" | "startedAt" | "finishedAt">>;

/** Change the fields of one item in place. */
export function updateItemIn(queue: QueueFile, itemId: string, fields: ItemFields): void {
  const item = queue.items.find((i) => i.id === itemId);
  if (item) Object.assign(item, fields);
}
