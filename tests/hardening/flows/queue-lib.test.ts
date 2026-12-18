import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import {
  claimIn, decodeQueue, enqueueIn, findItem, isRunnerAlive, newItem, queueFile, readQueue, reconcileQueue, updateItemIn,
  type QueueFile, type QueueItem,
} from "../../../plugins/opencode/src/lib/queue.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { field } from "../../support.ts";
import { useWorkspace } from "./helpers.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const item = (id: string, fields: Partial<QueueItem> = {}): QueueItem => ({ ...newItem(id, {}, NOW), id, ...fields });
const queueOf = (items: QueueItem[], runner: string | null = null): QueueFile => ({ items, runner });

describe("decodeQueue", () => {
  it("returns an empty queue for anything that is not an object", () => {
    for (const raw of [null, undefined, "x", 4, []]) assert.deepEqual(decodeQueue(raw), { items: [], runner: null });
  });

  it("keeps unknown fields and fills defaults, and drops items that have no id", () => {
    const queue = decodeQueue({
      extra: 1, runner: "queue-1",
      items: [{ id: "item-a", future: true }, { title: "no id" }, null, "text", { id: "item-b", title: "B", request: { a: 1 }, status: "done", jobId: "j", addedAt: "a", startedAt: "s", finishedAt: "f" }],
    });
    assert.equal(queue.runner, "queue-1");
    assert.equal(field(queue, "extra"), 1);
    assert.deepEqual(queue.items.map((i) => i.id), ["item-a", "item-b"]);
    assert.deepEqual(queue.items[0], { id: "item-a", future: true, title: "item-a", request: {}, status: "queued", jobId: null, addedAt: "", startedAt: null, finishedAt: null });
    assert.deepEqual(queue.items[1], { id: "item-b", title: "B", request: { a: 1 }, status: "done", jobId: "j", addedAt: "a", startedAt: "s", finishedAt: "f" });
  });

  it("treats a bad items field and a bad runner as empty", () => {
    assert.deepEqual(decodeQueue({ items: "nope", runner: 5 }), { items: [], runner: null });
    assert.deepEqual(decodeQueue({ items: [{ id: "i", request: "x", title: 4 }] }).items[0]?.request, {});
  });
});

describe("queue file", () => {
  it("reads an empty queue when the file is missing or damaged, and the stored one otherwise", (t) => {
    const workspace = useWorkspace(t);
    assert.deepEqual(readQueue(workspace), { items: [], runner: null });
    mkdirSync(path.dirname(queueFile(workspace)), { recursive: true });
    writeFileSync(queueFile(workspace), "{ broken");
    assert.deepEqual(readQueue(workspace), { items: [], runner: null });
    writeFileSync(queueFile(workspace), JSON.stringify({ runner: "r", items: [{ id: "item-1" }] }));
    assert.equal(readQueue(workspace).items[0]?.id, "item-1");
    assert.equal(path.basename(queueFile(workspace)), "queue.json");
  });
});

describe("enqueueIn and findItem", () => {
  it("numbers the position among the queued items only", () => {
    const queue = queueOf([item("item-run", { status: "running" }), item("item-done", { status: "completed" })]);
    assert.equal(enqueueIn(queue, item("item-1")).position, 1);
    assert.equal(enqueueIn(queue, item("item-2")).position, 2);
    assert.equal(queue.items.length, 4);
  });

  it("finds an item by id, by a unique prefix, and not by an ambiguous or unknown one", () => {
    const queue = queueOf([item("item-abc-1"), item("item-abd-2"), item("item-abc")]);
    assert.equal(findItem(queue, "item-abc")?.id, "item-abc", "an exact id wins over the longer ids with the same prefix");
    assert.equal(findItem(queue, "item-abd")?.id, "item-abd-2");
    assert.equal(findItem(queue, "item-ab"), null, "ambiguous");
    assert.equal(findItem(queue, "zzz"), null);
  });
});

describe("claimIn", () => {
  const job = (item: QueueItem) => ({ jobId: `job-for-${item.id}` });

  it("takes the first queued item for the runner that owns the queue", () => {
    const queue = queueOf([item("item-a", { status: "completed" }), item("item-b"), item("item-c")], "runner-1");
    const claimed = claimIn(queue, "runner-1", job, NOW);
    assert.equal(claimed?.item.id, "item-b");
    assert.equal(claimed?.job.jobId, "job-for-item-b");
    assert.deepEqual([queue.items[1]?.status, queue.items[1]?.startedAt, queue.items[1]?.jobId], ["running", NOW, "job-for-item-b"]);
    assert.equal(queue.items[2]?.status, "queued");
  });

  it("claims one item per call until the queue is empty, never twice", () => {
    const queue = queueOf([item("item-a"), item("item-b")], "r");
    assert.equal(claimIn(queue, "r", job)?.item.id, "item-a");
    assert.equal(claimIn(queue, "r", job)?.item.id, "item-b");
    assert.equal(claimIn(queue, "r", job), null);
  });

  it("claims nothing for a runner that no longer owns the queue", () => {
    const queue = queueOf([item("item-a")], "other");
    assert.equal(claimIn(queue, "r", job), null);
    assert.equal(queue.items[0]?.status, "queued");
    assert.equal(claimIn(queueOf([item("item-a")], null), "r", job), null);
  });

  it("changes nothing when creating the job throws", () => {
    const queue = queueOf([item("item-a")], "r");
    assert.throws(() => claimIn(queue, "r", () => {
      throw new Error("no job");
    }), /no job/);
    assert.deepEqual([queue.items[0]?.status, queue.items[0]?.jobId], ["queued", null]);
  });

  it("hands the job a copy, so it cannot change the item", () => {
    const queue = queueOf([item("item-a")], "r");
    claimIn(queue, "r", (copy) => {
      Object.assign(copy, { title: "changed" });
      return { jobId: "j" };
    });
    assert.equal(queue.items[0]?.title, "item-a");
  });
});

describe("updateItemIn", () => {
  it("changes the named fields of one item and ignores an unknown id", () => {
    const queue = queueOf([item("item-a"), item("item-b")]);
    updateItemIn(queue, "item-b", { status: "failed", finishedAt: NOW });
    updateItemIn(queue, "item-zzz", { status: "failed" });
    assert.deepEqual(queue.items.map((i) => i.status), ["queued", "failed"]);
    assert.equal(queue.items[1]?.finishedAt, NOW);
  });
});

describe("reconcileQueue", () => {
  it("puts a running item without a job back in the queue", (t) => {
    const workspace = useWorkspace(t);
    const queue = queueOf([item("item-a", { status: "running", jobId: null })]);
    reconcileQueue(workspace, queue, NOW);
    assert.equal(queue.items[0]?.status, "queued");
  });

  it("gives a finished job's status and time to its item, and leaves a running job alone", (t) => {
    const workspace = useWorkspace(t);
    const done = createJobRecord(workspace, "task", { status: "completed" });
    upsertJob(workspace, { id: done.id, completedAt: "2026-02-02T00:00:00.000Z" });
    const failed = createJobRecord(workspace, "task", { status: "failed" });
    const running = createJobRecord(workspace, "task", { status: "running" });
    const queue = queueOf([
      item("item-done", { status: "running", jobId: done.id }),
      item("item-failed", { status: "running", jobId: failed.id, finishedAt: "kept" }),
      item("item-running", { status: "running", jobId: running.id }),
      item("item-queued"),
    ]);
    reconcileQueue(workspace, queue, NOW);
    assert.deepEqual(queue.items.map((i) => i.status), ["completed", "failed", "running", "queued"]);
    assert.equal(queue.items[0]?.finishedAt, "2026-02-02T00:00:00.000Z");
    assert.equal(queue.items[1]?.finishedAt, "kept");
    assert.equal(queue.items[2]?.finishedAt, null);
    assert.equal(findJob(workspace, done.id)?.status, "completed");
  });

  it("marks an item failed when its job is gone, with the time of the call", (t) => {
    const workspace = useWorkspace(t);
    const queue = queueOf([item("item-a", { status: "running", jobId: "task-vanished" })]);
    reconcileQueue(workspace, queue, NOW);
    assert.deepEqual([queue.items[0]?.status, queue.items[0]?.finishedAt], ["failed", NOW]);
    reconcileQueue(workspace, queue);
    assert.equal(queue.items[0]?.finishedAt, NOW, "a second pass keeps the time");
  });

  it("follows an --escalate chain to its last attempt, and waits for a retry about to start", (t) => {
    const workspace = useWorkspace(t);
    const first = createJobRecord(workspace, "task", { status: "failed" });
    const retry = createJobRecord(workspace, "task", { status: "completed" });
    upsertJob(workspace, { id: first.id, routing: { escalation: { to: retry.id } } });
    const queue = queueOf([item("item-a", { status: "running", jobId: first.id })]);
    reconcileQueue(workspace, queue, NOW);
    assert.equal(queue.items[0]?.status, "completed");

    const retrying = createJobRecord(workspace, "task", { status: "running" });
    upsertJob(workspace, { id: first.id, routing: { escalation: { to: retrying.id } } });
    const again = queueOf([item("item-b", { status: "running", jobId: first.id })]);
    reconcileQueue(workspace, again, NOW);
    assert.equal(again.items[0]?.status, "running");
  });
});

describe("isRunnerAlive", () => {
  it("is false without a runner or for a runner job that is gone or finished", (t) => {
    const workspace = useWorkspace(t);
    assert.equal(isRunnerAlive(workspace, null), false);
    assert.equal(isRunnerAlive(workspace, "queue-missing"), false);
    const done = createJobRecord(workspace, "queue", { status: "completed" });
    assert.equal(isRunnerAlive(workspace, done.id), false);
  });

  it("is true for an active runner without a pid or with a live pid, false for a dead one", (t) => {
    const workspace = useWorkspace(t);
    const noPid = createJobRecord(workspace, "queue", { status: "running" });
    assert.equal(isRunnerAlive(workspace, noPid.id), true);
    const alive = createJobRecord(workspace, "queue", { status: "running", pid: process.pid });
    assert.equal(isRunnerAlive(workspace, alive.id), true);
    const dead = createJobRecord(workspace, "queue", { status: "running", pid: 2_147_483_000 });
    assert.equal(isRunnerAlive(workspace, dead.id), false);
  });
});
