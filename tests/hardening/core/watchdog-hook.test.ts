import "./fast-env.ts";
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { createClient } from "../../../plugins/opencode/src/lib/opencode-server.ts";
import {
  createJobContext, JobAbortError, listJobHooks, registerJobHook, runAfterRunHooks, runJobHooks, unregisterJobHook, type JobContext, type RunResult,
} from "../../../plugins/opencode/src/lib/job-hooks.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { appendAudit } from "../../../plugins/opencode/src/lib/audit.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { serveV2 } from "../../v2-fixture.mjs";
import { isolatedData, tempDir } from "./harness.ts";

before(async () => {
  await import("../../../plugins/opencode/src/lib/job-hooks/cost-limits.ts");
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const PROGRESS = { terminal: false } as never;

interface Harness {
  readonly ctx: JobContext;
  readonly logs: string[];
  readonly aborts: JobAbortError[];
  readonly workspace: string;
}

function harness(t: Parameters<typeof isolatedData>[0], flags: Record<string, unknown>, extra: { readonly resume?: boolean; readonly baseUrl?: string } = {}): Harness {
  isolatedData(t);
  const workspace = tempDir(t, "hard-core-hook-ws");
  const job = createJobRecord(workspace, "task", { status: "running" });
  const logs: string[] = [];
  const aborts: JobAbortError[] = [];
  const ctx = createJobContext({
    job: findJob(workspace, job.id) ?? { id: job.id },
    workspace,
    client: createClient(extra.baseUrl ?? "http://127.0.0.1:1"),
    sessionId: "ses_fixture",
    options: { taskText: "t", flags, ...(extra.resume ? { resumeSessionId: "ses_old" } : {}) },
    log: (message) => void logs.push(message),
    onAbort: (error) => void aborts.push(error),
  });
  return { ctx, logs, aborts, workspace };
}

test("limits resolved from the flags are recorded on the job and extend the prompt timeout", async (t) => {
  const { ctx, workspace } = harness(t, { "max-steps": "3", timeout: "2m" });
  await runJobHooks("onBeforePrompt", ctx);
  assert.deepEqual(findJob(workspace, ctx.job.id)?.["limits"], { maxSteps: 3, timeoutMs: 120_000 });
  assert.equal(ctx.timeoutMs, 120_000 + 60_000);
});

test("without limits nothing is recorded and progress is ignored", async (t) => {
  const { ctx, workspace, aborts } = harness(t, {});
  await runJobHooks("onBeforePrompt", ctx);
  assert.equal(ctx.timeoutMs, undefined);
  assert.equal(findJob(workspace, ctx.job.id)?.["limits"], null);
  await runJobHooks("onProgress", ctx, PROGRESS);
  assert.deepEqual(aborts, []);
});

test("progress of a run the hook never prepared is ignored", async (t) => {
  const { ctx, aborts } = harness(t, { timeout: "1s" });
  await runJobHooks("onProgress", ctx, PROGRESS);
  assert.deepEqual(aborts, []);
});

test("a budget check that cannot read the session never aborts the run", async (t) => {
  const { ctx, aborts } = harness(t, { "max-files": "1", "max-cost": "1" });
  await runJobHooks("onBeforePrompt", ctx);
  await sleep(30);
  await runJobHooks("onProgress", ctx, PROGRESS);
  assert.deepEqual(aborts, []);
});

test("the timeout is checked on every progress poll and aborts exactly once", async (t) => {
  const { ctx, aborts, workspace } = harness(t, { timeout: "1s" });
  await runJobHooks("onBeforePrompt", ctx);
  await runJobHooks("onProgress", ctx, PROGRESS);
  assert.equal(aborts.length, 0);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(1_100);
  await assert.rejects(runJobHooks("onProgress", ctx, PROGRESS), JobAbortError);
  await assert.rejects(runJobHooks("onProgress", ctx, PROGRESS), JobAbortError);
  assert.equal(aborts.length, 1);
  assert.match(aborts[0]?.stopReason ?? "", /^timeout: the task ran longer than/);
  assert.match(String(findJob(workspace, ctx.job.id)?.["stopReason"]), /^timeout:/);
});

test("a spent daily budget aborts before the prompt is sent", async (t) => {
  const { ctx, aborts, workspace } = harness(t, {});
  setConfigValue("global", "budgets.dailyUSD", 0.5);
  appendAudit(workspace, { id: "task-old", completedAt: new Date().toISOString(), usage: { costUSD: 2, steps: 1 } });
  await assert.rejects(runJobHooks("onBeforePrompt", ctx), JobAbortError);
  assert.match(aborts[0]?.stopReason ?? "", /^budget: today's spend/);
});

test("usage over --max-steps aborts a running session", async (t) => {
  const server = await serveV2(t, { active: true, messages: [0, 1, 2].map((n) => ({
    id: `msg_${n}`, type: "assistant", time: { created: Date.now() }, cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    model: { providerID: "vendor", id: "requested" }, content: [{ type: "text", text: "step" }],
  })) });
  const { ctx, aborts, workspace } = harness(t, { "max-steps": "2" }, { baseUrl: server.baseUrl });
  const client = createClient(server.baseUrl, { headers: server.headers, directory: "/workspace" });
  const live = createJobContext({ job: ctx.job, workspace, client, sessionId: server.sessionID, options: ctx.options, onAbort: (error) => void aborts.push(error) });
  await runJobHooks("onBeforePrompt", live);
  await sleep(30);
  await assert.rejects(runJobHooks("onProgress", live, PROGRESS), JobAbortError);
  assert.match(aborts[0]?.stopReason ?? "", /^budget: 3 steps passed the limit of 2/);
});

test("after a run, passed limits are noted as warnings on the job, and a failed run is left alone", async (t) => {
  const { ctx, logs, workspace } = harness(t, { "max-files": "1", "max-cost": "0.01" });
  await runJobHooks("onBeforePrompt", ctx);
  const { upsertJobFields } = { upsertJobFields: (fields: Record<string, unknown>) => ctx.update(fields) };
  upsertJobFields({ filesChanged: { files: ["a.ts", "b.ts"] }, usage: { costUSD: 0.5, steps: 2 } });
  const failed: RunResult = { ok: false, error: new Error("boom") };
  await runJobHooks("onAfterRun", ctx, failed);
  assert.equal(findJob(workspace, ctx.job.id)?.["limitWarnings"], undefined);
  await runJobHooks("onAfterRun", ctx, { ok: true, text: "done" });
  const warnings = findJob(workspace, ctx.job.id)?.["limitWarnings"];
  assert.ok(Array.isArray(warnings) && warnings.length === 2, JSON.stringify(warnings));
  assert.ok(logs.some((line) => /^\[watchdog\] limits passed: /.test(line)));
});

test("an after-run check without recorded changes measures them from the session, tolerating a failure", async (t) => {
  const { ctx, workspace } = harness(t, { "max-lines": "1" });
  await runJobHooks("onBeforePrompt", ctx);
  await runJobHooks("onAfterRun", ctx, { ok: true, text: "done" });
  assert.equal(findJob(workspace, ctx.job.id)?.["limitWarnings"], undefined);
});

test("a resumed session counts usage only from the moment of the resume", async (t) => {
  const { ctx } = harness(t, { "max-steps": "1" }, { resume: true });
  await runJobHooks("onBeforePrompt", ctx);
  assert.deepEqual(ctx.job["limits"], { maxSteps: 1 });
});

test("hook registration validates its input and runs hooks in order", async (t) => {
  const { ctx } = harness(t, {});
  const order: string[] = [];
  assert.throws(() => registerJobHook({ id: "", onProgress: () => {} }), TypeError);
  assert.throws(() => registerJobHook({ id: "empty" }), TypeError);
  registerJobHook({ id: "hard-core-a", onBeforePrompt: () => void order.push("a") });
  registerJobHook({ id: "hard-core-b", onBeforePrompt: () => void order.push("b"), onAfterRun: (_ctx, result) => {
    result.ok = false;
    result.error = new Error("hook says no");
  } });
  registerJobHook({ id: "hard-core-c", onAfterRun: () => {
    throw new Error("second failure");
  } });
  t.after(() => {
    for (const id of ["hard-core-a", "hard-core-b", "hard-core-c"]) unregisterJobHook(id);
  });
  await runJobHooks("onBeforePrompt", ctx);
  assert.deepEqual(order, ["a", "b"]);
  assert.deepEqual(listJobHooks("onAfterRun").map((hook) => hook.id).filter((id) => id.startsWith("hard-core")), ["hard-core-b", "hard-core-c"]);
  const result: RunResult = { ok: true, text: "x" };
  await runAfterRunHooks(ctx, result);
  assert.equal(result.ok, false);
  assert.equal(result.error?.message, "hook says no");
  assert.equal(unregisterJobHook("hard-core-a"), true);
  assert.equal(unregisterJobHook("hard-core-a"), false);
});

test("an abort that lands while the run finishes still fails the after-run step, and every hook sees the result", async (t) => {
  const { ctx, aborts, workspace } = harness(t, {});
  const seen: string[] = [];
  registerJobHook({ id: "hard-core-after-1", onAfterRun: (_ctx, result) => void seen.push(`one:${result.ok}`) });
  registerJobHook({ id: "hard-core-after-2", onAfterRun: () => {
    throw new Error("hook failed");
  } });
  registerJobHook({ id: "hard-core-after-3", onAfterRun: (_ctx, result) => void seen.push(`three:${result.ok}`) });
  t.after(() => {
    for (const id of ["hard-core-after-1", "hard-core-after-2", "hard-core-after-3"]) unregisterJobHook(id);
  });
  ctx.abort("timeout: first");
  ctx.abort("budget: second");
  const result: RunResult = { ok: true, text: "finished first" };
  await assert.rejects(runAfterRunHooks(ctx, result), (error: unknown) => error instanceof JobAbortError && error.stopReason === "timeout: first");
  assert.deepEqual(seen, ["one:true", "three:false"]);
  assert.equal(result.ok, false);
  assert.equal(result.error?.message, "hook failed");
  assert.equal(aborts.length, 1, "the second abort is ignored");
  assert.equal(ctx.stopReason, "timeout: first");
  assert.equal(findJob(workspace, ctx.job.id)?.["stopReason"], "timeout: first");
});

test("a hook that throws before the prompt stops the run with its own error and no abort", async (t) => {
  const { ctx, aborts } = harness(t, {});
  registerJobHook({ id: "hard-core-throws", onBeforePrompt: () => {
    throw new Error("hook exploded");
  } });
  t.after(() => void unregisterJobHook("hard-core-throws"));
  await assert.rejects(runJobHooks("onBeforePrompt", ctx), /hook exploded/);
  assert.deepEqual(aborts, []);
  assert.equal(ctx.signal.aborted, false);
});
