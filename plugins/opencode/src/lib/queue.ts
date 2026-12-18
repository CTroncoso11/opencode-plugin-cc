// A per-workspace queue of tasks that one runner job runs one after another.
// The changes are pure functions of the queue file; the Effect core applies
// them under the FileLock service.

import path from "node:path";
import type { QueueFile, QueueItem } from "../core/domain/parallel.ts";
import { lastAttempt, stillRuns } from "./attempts.ts";
import { readJson } from "./fs.ts";
import { findJob, isActiveJob } from "./job-control.ts";
import { isRecord, stringValue } from "./json.ts";
import { isProcessAlive } from "./process.ts";
import { generateJobId, stateRoot } from "./state.ts";

export type { QueueFile, QueueItem };

const nowIso = (): string => new Date().toISOString();

export function queueFile(workspace: string): string {
  return path.join(stateRoot(workspace), "queue.json");
}

/**
 * A stored item. Fields this version does not know are kept, so the next
 * write keeps them; one without an id is left out.
 */
function readItem(value: unknown): QueueItem | null {
  if (!isRecord(value)) return null;
  const { id, request } = value;
  if (typeof id !== "string") return null;
  return {
    ...value,
    id,
    title: stringValue(value["title"]) ?? id,
    request: isRecord(request) ? request : {},
    status: stringValue(value["status"]) ?? "queued",
    jobId: stringValue(value["jobId"]) ?? null,
    addedAt: stringValue(value["addedAt"]) ?? "",
    startedAt: stringValue(value["startedAt"]) ?? null,
    finishedAt: stringValue(value["finishedAt"]) ?? null,
  };
}

/** The queue file's contents, its unknown fields kept; empty when it does not exist. */
export function decodeQueue(raw: unknown): QueueFile {
  if (!isRecord(raw)) return { items: [], runner: null };
  const items = Array.isArray(raw["items"]) ? raw["items"] : [];
  return { ...raw, items: items.flatMap((item) => readItem(item) ?? []), runner: stringValue(raw["runner"]) ?? null };
}

export function readQueue(workspace: string): QueueFile {
  return decodeQueue(readJson(queueFile(workspace)));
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
    if (stillRuns(job)) continue;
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

export type ItemFields = Partial<Pick<QueueItem, "status" | "jobId" | "startedAt" | "finishedAt">>;

/** Change the fields of one item in place. */
export function updateItemIn(queue: QueueFile, itemId: string, fields: ItemFields): void {
  const item = queue.items.find((i) => i.id === itemId);
  if (item) Object.assign(item, fields);
}
