import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import {
  registerJobHook, unregisterJobHook, listJobHooks, createJobContext, runJobHooks, JobAbortError,
} from "../plugins/opencode/scripts/lib/job-hooks.mjs";

let dataDir;
let workspace;
let lib;
let serveV2;

const ENV_KEYS = [
  "OPENCODE_COMPANION_DATA", "OPENCODE_SERVER_URL", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME",
  "OPENCODE_COMPLETION_POLL_MS", "OPENCODE_PROMPT_TIMEOUT_MS", "OPENCODE_SETTLE_TIMEOUT_MS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

before(async () => {
  dataDir = createTmpDir("opencode-hooks");
  workspace = createTmpDir("hooks-workspace");
  process.env.OPENCODE_COMPANION_DATA = dataDir;
  process.env.OPENCODE_SERVER_PASSWORD = "fixture";
  process.env.OPENCODE_SERVER_USERNAME = "opencode";
  process.env.OPENCODE_COMPLETION_POLL_MS = "10";
  process.env.OPENCODE_SETTLE_TIMEOUT_MS = "100";
  process.env.OPENCODE_PROMPT_TIMEOUT_MS = "5000";
  // Read when lib/opencode-server.mjs loads, so every import below is dynamic.
  ({ serveV2 } = await import("./v2-fixture.mjs"));
  lib = {
    ...await import("../plugins/opencode/scripts/lib/task-runner.mjs"),
    ...await import("../plugins/opencode/scripts/lib/tracked-jobs.mjs"),
    ...await import("../plugins/opencode/scripts/lib/job-control.mjs"),
    ...await import("../plugins/opencode/scripts/lib/state.mjs"),
  };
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

async function runFixtureTask(t, meta = {}, fixture = {}) {
  const server = await serveV2(t, fixture);
  process.env.OPENCODE_SERVER_URL = server.baseUrl;
  const request = { taskText: "Do it", agentName: "build", isWrite: true, resumeSessionId: null, model: null, flags: {} };
  const job = lib.createJobRecord(workspace, "task", { request, ...meta });
  const error = await lib.runTask(workspace, job.id, request).then(() => null, (err) => err);
  return { ...server, job: lib.findJob(workspace, job.id), error };
}

describe("job hooks", () => {
  it("validates hooks and replaces one registered twice", () => {
    assert.throws(() => registerJobHook({ id: "x" }), /at least one of/);
    registerJobHook({ id: "x", onAfterRun() {} });
    registerJobHook({ id: "x", onProgress() {} });
    assert.equal(listJobHooks().length, 1);
    assert.equal(listJobHooks("onAfterRun").length, 0);
  });

  it("a task with no hooks runs as before and records the new job fields and usage", async (t) => {
    const { job, error, calls } = await runFixtureTask(t);
    assert.equal(error, null);
    assert.equal(job.status, "completed");
    for (const key of ["title", "limits", "stopReason", "worktree", "verify", "parentJobId", "recipe"]) assert.equal(job[key], null, key);
    assert.deepEqual(job.inbox, []);
    assert.deepEqual(job.files, []);
    assert.equal(job.usage.steps, 1);
    assert.equal(job.usage.costUSD, 0);
    assert.equal(calls.find((c) => c.path.endsWith("/prompt")).body.text, "Do it");
  });

  it("runs every event with the context, and onBeforePrompt may change the prompt", async (t) => {
    const seen = [];
    registerJobHook({
      id: "audit",
      onBeforePrompt(ctx) {
        seen.push(["before", ctx.sessionId, ctx.options.taskText, typeof ctx.client.sendPrompt, ctx.workspace === workspace]);
        ctx.prompt = `${ctx.prompt}\n\nKeep it short.`;
        ctx.update({ title: "Audited" });
      },
      onProgress(ctx, snapshot) {
        seen.push(["progress", snapshot.terminal]);
      },
      onAfterRun(ctx, result) {
        seen.push(["after", result.ok, result.text]);
      },
    });
    const { job, error, calls, sessionID } = await runFixtureTask(t);
    assert.equal(error, null);
    assert.deepEqual(seen[0], ["before", sessionID, "Do it", "function", true]);
    assert.ok(seen.some(([event]) => event === "progress"), "onProgress saw a poll");
    assert.deepEqual(seen.at(-1), ["after", true, "Final V2 output"]);
    assert.equal(calls.find((c) => c.path.endsWith("/prompt")).body.text, "Do it\n\nKeep it short.");
    assert.equal(job.title, "Audited");
  });

  it("abort() in onProgress stops the session and fails the job with the stop reason", async (t) => {
    const results = [];
    registerJobHook({
      id: "watchdog",
      onProgress: (ctx) => ctx.abort("Budget exceeded: $0.50 > $0.10"),
      onAfterRun: (ctx, result) => results.push(result),
    });
    const { job, error, calls } = await runFixtureTask(t, {}, { active: true });
    assert.ok(error instanceof JobAbortError);
    assert.equal(job.status, "failed");
    assert.equal(job.stopReason, "Budget exceeded: $0.50 > $0.10");
    assert.equal(job.errorMessage, "Budget exceeded: $0.50 > $0.10");
    assert.ok(calls.some((c) => c.path.endsWith("/interrupt")));
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, false);
  });

  it("abort() in onBeforePrompt sends nothing", async (t) => {
    registerJobHook({ id: "guard", onBeforePrompt: (ctx) => ctx.abort("Protected path") });
    const { job, calls } = await runFixtureTask(t);
    assert.equal(job.status, "failed");
    assert.equal(job.stopReason, "Protected path");
    assert.equal(calls.some((c) => c.path.endsWith("/prompt")), false);
  });

  it("runs OpenCode in the job's worktree when it has one", async (t) => {
    const worktree = createTmpDir("hooks-worktree");
    t.after(() => cleanupTmpDir(worktree));
    let directory;
    registerJobHook({ id: "where", onBeforePrompt: (ctx) => { directory = ctx.directory; } });
    const { error, calls } = await runFixtureTask(t, { worktree: { path: worktree, branch: "opencode/x", base: "abc" } });
    assert.equal(error, null);
    assert.equal(directory, worktree);
    assert.equal(calls.find((c) => c.path === "/api/session" && c.method === "POST").headers["x-opencode-directory"], worktree);
  });

  it("a context outside a run aborts once and keeps the first reason", async () => {
    const job = lib.createJobRecord(workspace, "task", {});
    const ctx = createJobContext({ job, workspace, client: {}, sessionId: "s", options: { taskText: "x" } });
    ctx.abort("first");
    ctx.abort("second");
    assert.equal(ctx.stopReason, "first");
    await assert.rejects(runJobHooks("onAfterRun", ctx, { ok: true }), /first/);
    assert.equal(lib.findJob(workspace, job.id).stopReason, "first");
  });
});
