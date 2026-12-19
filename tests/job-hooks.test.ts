import { describe, it, before, after, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { callWhere, field } from "./support.ts";
import { registerJobHook, unregisterJobHook, listJobHooks, createJobContext, JobAbortError } from "../plugins/opencode/src/lib/job-hooks.ts";
import { runJobHooks } from "./promise-api/jobs.ts";
import type { JobRecord } from "../plugins/opencode/src/core/domain/job.ts";
import type { V2Options, serveV2 as ServeV2 } from "./v2-fixture.mjs";

let dataDir: string;
let workspace: string;
let serveV2: typeof ServeV2;

// Read when src/lib/opencode-server.ts loads, so every module that imports it loads below.
const load = async () => ({
  ...await import("../plugins/opencode/src/lib/tracked-jobs.ts"),
  ...await import("../plugins/opencode/src/lib/job-control.ts"),
  ...await import("../plugins/opencode/src/lib/opencode-server.ts"),
  ...await import("./promise-api/jobs.ts"),
  ...await import("./promise-api/opencode.ts"),
});
let lib: Awaited<ReturnType<typeof load>>;

const ENV_KEYS = [
  "OPENCODE_COMPANION_DATA", "OPENCODE_SERVER_URL", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME",
  "OPENCODE_COMPLETION_POLL_MS", "OPENCODE_PROMPT_TIMEOUT_MS", "OPENCODE_SETTLE_TIMEOUT_MS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

before(async () => {
  dataDir = createTmpDir("opencode-hooks");
  workspace = createTmpDir("hooks-workspace");
  process.env["OPENCODE_COMPANION_DATA"] = dataDir;
  process.env["OPENCODE_SERVER_PASSWORD"] = "fixture";
  process.env["OPENCODE_SERVER_USERNAME"] = "opencode";
  process.env["OPENCODE_COMPLETION_POLL_MS"] = "10";
  process.env["OPENCODE_SETTLE_TIMEOUT_MS"] = "100";
  process.env["OPENCODE_PROMPT_TIMEOUT_MS"] = "5000";
  ({ serveV2 } = await import("./v2-fixture.mjs"));
  lib = await load();
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  cleanupTmpDir(dataDir);
  cleanupTmpDir(workspace);
});

afterEach(() => {
  for (const hook of listJobHooks()) unregisterJobHook(hook.id);
});

async function runFixtureTask(t: TestContext, meta: Record<string, unknown> = {}, fixture: V2Options = {}) {
  const server = await serveV2(t, fixture);
  process.env["OPENCODE_SERVER_URL"] = server.baseUrl;
  const request = { taskText: "Do it", agentName: "build", isWrite: true, resumeSessionId: null, model: null, flags: {} };
  const job = lib.createJobRecord(workspace, "task", { request, ...meta });
  const error: unknown = await lib.runTask(workspace, job.id, request).then(() => null, (err: unknown) => err);
  return { ...server, job: lib.findJob(workspace, job.id), error };
}

const promptText = (calls: Parameters<typeof callWhere>[0]): unknown =>
  field(callWhere(calls, (c) => c.path.endsWith("/prompt")).body, "text");

describe("job hooks", () => {
  it("validates hooks and replaces one registered twice", () => {
    assert.throws(() => registerJobHook({ id: "x" }), /at least one of/);
    registerJobHook({ id: "x", onAfterRun() {} });
    registerJobHook({ id: "x", onProgress() {} });
    assert.equal(listJobHooks().length, 1);
    assert.equal(listJobHooks("onAfterRun").length, 0);
  });

  it("runs late hooks after the others, each group in registration order", () => {
    registerJobHook({ id: "estimate", late: true, onBeforePrompt() {} });
    registerJobHook({ id: "routing", onBeforePrompt() {} });
    registerJobHook({ id: "shaping", onBeforePrompt() {} });
    assert.deepEqual(listJobHooks("onBeforePrompt").map((hook) => hook.id), ["routing", "shaping", "estimate"]);
  });

  it("one registry holds the hooks of JavaScript packs and of TypeScript packs", async () => {
    const legacy = await import("../plugins/opencode/src/lib/job-hooks.ts");
    legacy.registerJobHook({ id: "from-js", onAfterRun() {} });
    registerJobHook({ id: "from-ts", onAfterRun() {} });
    assert.deepEqual(listJobHooks("onAfterRun").map((hook) => hook.id), ["from-js", "from-ts"]);
    assert.deepEqual(legacy.listJobHooks().map((hook) => hook.id), ["from-js", "from-ts"]);
  });

  it("a task with no hooks runs as before and records the new job fields and usage", async (t) => {
    const { job, error, calls } = await runFixtureTask(t);
    assert.equal(error, null);
    assert.equal(job?.status, "completed");
    for (const key of ["title", "limits", "stopReason", "worktree", "verify", "parentJobId", "recipe"]) assert.equal(job?.[key], null, key);
    assert.deepEqual(job?.["inbox"], []);
    assert.deepEqual(job?.["files"], []);
    assert.equal(field(job, "usage", "steps"), 1);
    assert.equal(field(job, "usage", "costUSD"), 0);
    assert.equal(promptText(calls), "Do it");
  });

  it("runs every event with the context, and onBeforePrompt may change the prompt", async (t) => {
    const seen: unknown[][] = [];
    registerJobHook({
      id: "audit",
      onBeforePrompt(ctx) {
        seen.push(["before", ctx.sessionId, ctx.options.taskText, typeof ctx.client.sendPrompt, ctx.workspace === workspace]);
        ctx.prompt = `${ctx.prompt}\n\nKeep it short.`;
        ctx.update({ title: "Audited" });
      },
      onProgress(_ctx, snapshot) {
        seen.push(["progress", snapshot.terminal]);
      },
      onAfterRun(_ctx, result) {
        seen.push(["after", result.ok, result.text]);
      },
    });
    const { job, error, calls, sessionID } = await runFixtureTask(t);
    assert.equal(error, null);
    assert.deepEqual(seen[0], ["before", sessionID, "Do it", "function", true]);
    assert.ok(seen.some(([event]) => event === "progress"), "onProgress saw a poll");
    assert.deepEqual(seen.at(-1), ["after", true, "Final V2 output"]);
    assert.equal(promptText(calls), "Do it\n\nKeep it short.");
    assert.equal(job?.title, "Audited");
  });

  it("abort() in onProgress stops the session and fails the job with the stop reason", async (t) => {
    const results: Array<{ ok: boolean }> = [];
    registerJobHook({
      id: "watchdog",
      onProgress: (ctx) => ctx.abort("Budget exceeded: $0.50 > $0.10"),
      onAfterRun: (_ctx, result) => void results.push(result),
    });
    const { job, error, calls } = await runFixtureTask(t, {}, { active: true });
    assert.ok(error instanceof JobAbortError);
    assert.equal(job?.status, "failed");
    assert.equal(job?.stopReason, "Budget exceeded: $0.50 > $0.10");
    assert.equal(job?.errorMessage, "Budget exceeded: $0.50 > $0.10");
    assert.ok(calls.some((c) => c.path.endsWith("/interrupt")));
    assert.equal(results.length, 1);
    assert.equal(results[0]?.ok, false);
  });

  it("abort() in onBeforePrompt sends nothing", async (t) => {
    registerJobHook({ id: "guard", onBeforePrompt: (ctx) => ctx.abort("Protected path") });
    const { job, calls } = await runFixtureTask(t);
    assert.equal(job?.status, "failed");
    assert.equal(job?.stopReason, "Protected path");
    assert.equal(calls.some((c) => c.path.endsWith("/prompt")), false);
  });

  it("runs OpenCode in the job's worktree when it has one", async (t) => {
    const worktree = createTmpDir("hooks-worktree");
    t.after(() => cleanupTmpDir(worktree));
    let directory: string | undefined;
    registerJobHook({ id: "where", onBeforePrompt: (ctx) => { directory = ctx.directory; } });
    const { error, calls } = await runFixtureTask(t, { worktree: { path: worktree, branch: "opencode/x", base: "abc" } });
    assert.equal(error, null);
    assert.equal(directory, worktree);
    assert.equal(callWhere(calls, (c) => c.path === "/api/session" && c.method === "POST").headers["x-opencode-directory"], worktree);
  });

  it("a context outside a run aborts once and keeps the first reason", async () => {
    const job: JobRecord = lib.createJobRecord(workspace, "task", {});
    const ctx = createJobContext({ job, workspace, client: lib.createClient("http://127.0.0.1:9"), sessionId: "s", options: { taskText: "x" } });
    ctx.abort("first");
    ctx.abort("second");
    assert.equal(ctx.stopReason, "first");
    await assert.rejects(runJobHooks("onAfterRun", ctx, { ok: true }), /first/);
    assert.equal(lib.findJob(workspace, job.id)?.stopReason, "first");
  });
});
