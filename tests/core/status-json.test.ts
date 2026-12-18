import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { Schema } from "effect";
import { status } from "../../plugins/opencode/src/core/commands/status.ts";
import type { QueueFile } from "../../plugins/opencode/src/core/domain/parallel.ts";
import { JOB_VIEW_KEYS, JobViewSchema, STATUS_SCHEMA_VERSION, type JobView } from "../../plugins/opencode/src/core/domain/job-view.ts";
import { job, makeWorld, run, WORKSPACE } from "./fakes.ts";

const OLD_KEYS = [
  "id", "type", "title", "parentJobId", "status", "phase", "agent", "model", "workspace", "opencodeSessionId", "claudeSessionId",
  "createdAt", "updatedAt", "completedAt", "elapsedMs", "elapsed", "filesChanged", "errorMessage", "logFile",
  "progressPreview", "breadcrumb", "progress", "backgroundJobs", "inbox",
];

const decodeView = Schema.decodeUnknownSync(JobViewSchema);
const SingleJob = Schema.Struct({ schemaVersion: Schema.Number, workspaceRoot: Schema.String, job: JobViewSchema });
const ListJson = Schema.Struct({
  schemaVersion: Schema.Number,
  workspaceRoot: Schema.String,
  running: Schema.Array(JobViewSchema),
  latestFinished: Schema.NullOr(JobViewSchema),
  recent: Schema.Array(JobViewSchema),
});

const statusOf = async (id: string, jobs: Parameters<typeof makeWorld>[0] = {}): Promise<JobView> => {
  const { layer } = makeWorld(jobs);
  const out = await run(status([id, "--json"]), layer);
  assert.equal(out.value, 0);
  return Schema.decodeUnknownSync(SingleJob)(JSON.parse(out.stdout.join("\n"))).job;
};

const usage = { tokens: { input: 100, output: 50, reasoning: 5, cacheRead: 20, cacheWrite: 3 }, costUSD: 0.4, steps: 7, cacheHitRatio: 0.2 };
const full = job({
  id: "task-full", type: "task", status: "failed", model: "deepseek/deepseek-flash", sessionId: "claude-a",
  usage, limits: { maxCostUSD: 1, maxSteps: 20 }, limitWarnings: ["cost at 80%"], stopReason: "budget: $1.00 spent",
  routing: { profile: "cheap", source: "profile", escalation: { to: "strong/model", reason: "verify failed", profile: "strong" } },
  request: { profile: "requested" },
  worktree: { path: "/wt/task-full", branch: "opencode/task-full", base: "main" },
  isolation: { state: "pending", files: ["a.ts"], stat: "1 file", tree: "abc", patchFile: null, at: "2026-03-01T10:00:00.000Z" },
  undone: { at: "2026-03-01T11:00:00.000Z", files: ["a.ts"] },
  verify: { cmd: "npm test", passed: false, attempts: 3, output: "FAIL" },
  planApproval: { status: "pending" },
});
const old = job({ id: "task-old", type: "task", status: "completed", sessionId: "claude-a" });

test("the schema lists the old keys first, unchanged, then the new ones", () => {
  assert.deepEqual(JOB_VIEW_KEYS.slice(0, OLD_KEYS.length), OLD_KEYS);
  assert.equal(STATUS_SCHEMA_VERSION, 3);
  assert.deepEqual(JOB_VIEW_KEYS.slice(OLD_KEYS.length), [
    "usage", "profile", "routing", "escalation", "worktree", "isolation", "undone", "queue", "verify", "planApproval", "budget", "name", "tags",
  ]);
});

test("status <job> --json exposes cost, tokens, routing, isolation, verify, plan and budget", async () => {
  const view = await statusOf("task-full", { states: { [WORKSPACE]: { jobs: [full] } } });
  assert.deepEqual(view.usage, usage);
  assert.equal(view.model, "deepseek/deepseek-flash");
  assert.equal(view.profile, "cheap");
  assert.equal(view.routing?.source, "profile");
  assert.deepEqual(view.escalation, { to: "strong/model", reason: "verify failed", profile: "strong" });
  assert.deepEqual(view.worktree, { path: "/wt/task-full", branch: "opencode/task-full", base: "main" });
  assert.equal(view.isolation?.state, "pending");
  assert.deepEqual(view.undone, { at: "2026-03-01T11:00:00.000Z", files: ["a.ts"] });
  assert.deepEqual(view.verify, { cmd: "npm test", state: "failed", passed: false, attempts: 3, retries: 2 });
  assert.deepEqual(view.planApproval, { status: "pending" });
  assert.deepEqual(view.budget, {
    limits: { maxCostUSD: 1, maxSteps: 20 },
    warnings: ["cost at 80%"],
    stopReason: "budget: $1.00 spent",
    stopKind: "budget",
    spentUSD: 0.4,
    remainingUSD: 0.6,
  });
});

test("the profile falls back to the requested one, and verify reports passed and pending", async () => {
  const requested = job({ id: "task-req", status: "completed", request: { profile: "requested" }, verify: { cmd: "t", passed: true, attempts: 1, output: "" } });
  const pending = job({ id: "task-pen", status: "running", verify: { cmd: "t", passed: null, attempts: 0, output: "" } });
  const world = { states: { [WORKSPACE]: { jobs: [requested, pending] } } };
  const first = await statusOf("task-req", world);
  assert.equal(first.profile, "requested");
  assert.deepEqual(first.verify, { cmd: "t", state: "passed", passed: true, attempts: 1, retries: 0 });
  assert.deepEqual((await statusOf("task-pen", world)).verify, { cmd: "t", state: "pending", passed: null, attempts: 0, retries: 0 });
});

test("a record without the v3 fields gets null and empty values", async () => {
  const view = await statusOf("task-old", { states: { [WORKSPACE]: { jobs: [old] } } });
  assert.deepEqual(
    [view.usage, view.profile, view.routing, view.escalation, view.worktree, view.isolation, view.undone, view.queue, view.verify, view.planApproval],
    [null, null, null, null, null, null, null, null, null, null],
  );
  assert.deepEqual(view.budget, { limits: null, warnings: [], stopReason: null, stopKind: null, spentUSD: null, remainingUSD: null });
  assert.deepEqual(view.inbox, []);
});

test("a spent budget leaves nothing remaining and a job without a cost limit has no remainder", async () => {
  const over = job({ id: "task-over", status: "failed", usage: { ...usage, costUSD: 2 }, limits: { maxCostUSD: 1 } });
  const free = job({ id: "task-free", status: "completed", usage, limits: { maxSteps: 5 } });
  const world = { states: { [WORKSPACE]: { jobs: [over, free] } } };
  assert.equal((await statusOf("task-over", world)).budget.remainingUSD, 0);
  const noCost = (await statusOf("task-free", world)).budget;
  assert.deepEqual([noCost.spentUSD, noCost.remainingUSD], [0.4, null]);
});

test("the inbox of a job waiting for input lists its pending questions", async () => {
  const waiting = job({
    id: "task-wait", status: "waiting-input",
    inbox: [{ id: "q1", kind: "question", title: "Which db?", fields: [] }],
  });
  const view = await statusOf("task-wait", { states: { [WORKSPACE]: { jobs: [waiting] } } });
  assert.deepEqual(view.inbox.map((item) => item.id), ["q1"]);
});

const queue: QueueFile = {
  runner: "queue-1",
  items: [
    { id: "item-a", title: "A", request: {}, status: "completed", jobId: "task-a", addedAt: "", startedAt: null, finishedAt: null },
    { id: "item-b", title: "B", request: {}, status: "running", jobId: "task-b", addedAt: "", startedAt: null, finishedAt: null },
    { id: "item-c", title: "C", request: {}, status: "queued", jobId: null, addedAt: "", startedAt: null, finishedAt: null },
  ],
};

test("queue jobs report their item, its position and the items still waiting", async () => {
  const world = {
    queues: { [WORKSPACE]: queue },
    states: { [WORKSPACE]: { jobs: [job({ id: "queue-1", type: "queue", status: "running" }), job({ id: "task-b", status: "running" }), job({ id: "task-x", status: "completed" })] } },
  };
  assert.deepEqual((await statusOf("queue-1", world)).queue, { runner: true, itemId: null, itemStatus: null, position: null, queued: 1 });
  assert.deepEqual((await statusOf("task-b", world)).queue, { runner: false, itemId: "item-b", itemStatus: "running", position: 2, queued: 1 });
  assert.equal((await statusOf("task-x", world)).queue, null);
});

test("status --json lists every job with the new keys and decodes with the schema", async () => {
  const { layer } = makeWorld({ claudeSessionId: "claude-a", states: { [WORKSPACE]: { jobs: [full, old] } } });
  const out = await run(status(["--json"]), layer);
  const parsed = Schema.decodeUnknownSync(ListJson)(JSON.parse(out.stdout.join("\n")));
  const listed = [...parsed.running, ...(parsed.latestFinished ? [parsed.latestFinished] : []), ...parsed.recent];
  assert.ok(listed.length >= 2);
  for (const view of listed) assert.deepEqual(Object.keys(decodeView(view)), JOB_VIEW_KEYS);
});

const listOf = async (jobs: ReadonlyArray<ReturnType<typeof job>>, queues: Readonly<Record<string, QueueFile>> = {}) => {
  const { layer } = makeWorld({ claudeSessionId: "claude-a", queues, states: { [WORKSPACE]: { jobs: [...jobs] } } });
  const out = await run(status(["--json"]), layer);
  const parsed = Schema.decodeUnknownSync(ListJson)(JSON.parse(out.stdout.join("\n")));
  return [...parsed.running, ...(parsed.latestFinished ? [parsed.latestFinished] : []), ...parsed.recent];
};

test("status --json reports queue state for listed jobs and null for jobs outside the queue", async () => {
  const listed = await listOf([
    job({ id: "queue-1", type: "queue", status: "running", sessionId: "claude-a" }),
    job({ id: "task-b", status: "running", sessionId: "claude-a" }),
    job({ id: "task-x", status: "completed", sessionId: "claude-a" }),
  ], { [WORKSPACE]: queue });
  const byId = new Map(listed.map((view) => [view.id, view.queue]));
  assert.deepEqual(byId.get("queue-1"), { runner: true, itemId: null, itemStatus: null, position: null, queued: 1 });
  assert.deepEqual(byId.get("task-b"), { runner: false, itemId: "item-b", itemStatus: "running", position: 2, queued: 1 });
  assert.equal(byId.get("task-x"), null);
});

test("an empty queue, or an item without a job, leaves the queue state null", async () => {
  assert.equal((await listOf([job({ id: "task-a", status: "completed", sessionId: "claude-a" })]))[0]?.queue, null);
  const waiting = { runner: null, items: [{ ...queue.items[2]!, id: "item-z" }] } satisfies QueueFile;
  assert.equal((await listOf([job({ id: "task-a", status: "completed", sessionId: "claude-a" })], { [WORKSPACE]: waiting }))[0]?.queue, null);
});

test("a running job reports its live cost as the amount spent", async () => {
  const running = job({
    id: "task-live", status: "running", limits: { maxCostUSD: 1 },
    progress: { updatedAt: "2026-03-01T10:00:00.000Z", steps: 2, tool: null, files: null, tokens: null, costUSD: 0.25 },
  });
  const { budget } = await statusOf("task-live", { states: { [WORKSPACE]: { jobs: [running] } } });
  assert.deepEqual([budget.spentUSD, budget.remainingUSD], [0.25, 0.75]);
});

test("routing and escalation keep a null escalation target", async () => {
  const none = job({ id: "task-none", status: "failed", routing: { profile: "cheap", escalation: { to: null, reason: "no stronger profile" } } });
  const view = await statusOf("task-none", { states: { [WORKSPACE]: { jobs: [none] } } });
  assert.deepEqual(view.escalation, { to: null, reason: "no stronger profile" });
  assert.equal(view.routing?.profile, "cheap");
});

test("a finished job has an empty inbox even when its record kept items", async () => {
  const done = job({ id: "task-done", status: "completed", inbox: [{ id: "q1", kind: "question", title: "Which db?", fields: [] }] });
  assert.deepEqual((await statusOf("task-done", { states: { [WORKSPACE]: { jobs: [done] } } })).inbox, []);
});

test("an old record with a partial routing and verify still decodes", async () => {
  const partial = job({ id: "task-part", status: "completed", routing: { source: "default" }, verify: { cmd: "t", passed: true, attempts: 0, output: "" } });
  const view = await statusOf("task-part", { states: { [WORKSPACE]: { jobs: [partial] } } });
  assert.deepEqual([view.profile, view.escalation], [null, null]);
  assert.equal(view.routing?.source, "default");
  assert.deepEqual(view.verify, { cmd: "t", state: "passed", passed: true, attempts: 0, retries: 0 });
});

test("the contract doc and the result-handling status reference document every key of the schema", () => {
  const docs = [
    fs.readFileSync(new URL("../../docs/v3-contract.md", import.meta.url), "utf8"),
    fs.readFileSync(new URL("../../plugins/opencode/skills/opencode-result-handling/reference/status-json.md", import.meta.url), "utf8"),
  ];
  for (const text of docs) for (const key of JOB_VIEW_KEYS) assert.ok(text.includes(`\`${key}\``), `${key} is not documented`);
});
