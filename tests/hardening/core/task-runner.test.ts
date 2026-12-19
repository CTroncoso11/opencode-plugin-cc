import "./fast-env.ts";
import assert from "node:assert/strict";
import { before, test, type TestContext } from "node:test";
import { abortFailure } from "../../../plugins/opencode/src/core/task-runner.ts";
import { runTaskPromise } from "../../promise-api/jobs.ts";
import { BudgetExceededError, CommandFailedError, SizeExceededError, TimeoutExceededError } from "../../../plugins/opencode/src/core/errors.ts";
import { JobAbortError } from "../../../plugins/opencode/src/lib/job-hooks.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { onJobFinished, createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { jobDataPath, upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { readJson } from "../../../plugins/opencode/src/lib/fs.ts";
import { appendAudit, readAudit } from "../../../plugins/opencode/src/lib/audit.ts";
import { watchdogStopKind } from "../../../plugins/opencode/src/lib/jobs.ts";
import { callWhere, field } from "../../support.ts";
import { serveV2, type V2Options } from "../../v2-fixture.mjs";
import { isolatedData, tempDir, withEnv } from "./harness.ts";

before(async () => {
  await import("../../../plugins/opencode/src/lib/job-hooks/cost-limits.ts");
});

const REQUEST = { taskText: "Do it", agentName: "build", isWrite: false, resumeSessionId: null, model: null, flags: {} };

async function setup(t: TestContext, options: V2Options = {}) {
  isolatedData(t);
  const workspace = tempDir(t, "hard-core-ws");
  const server = await serveV2(t, options);
  withEnv(t, {
    OPENCODE_SERVER_URL: server.baseUrl, OPENCODE_SERVER_PASSWORD: "fixture",
  });
  return { workspace, server };
}

const newTask = (workspace: string, request: object = REQUEST) => createJobRecord(workspace, "task", { request });

test("a task runs to completion: result file, completed record, audit line and finished listeners", async (t) => {
  const { workspace, server } = await setup(t);
  const job = newTask(workspace);
  const finished: string[] = [];
  const off = onJobFinished((done) => void finished.push(`${done.id}:${done.status}`));
  t.after(off);
  const result = await runTaskPromise(workspace, job.id, REQUEST);
  assert.equal(result["summary"], "Final V2 output");
  const stored = findJob(workspace, job.id);
  assert.equal(stored?.status, "completed");
  assert.equal(stored?.phase, "completed");
  assert.equal(stored?.opencodeSessionId, server.sessionID);
  assert.equal(field(readJson(jobDataPath(workspace, job.id)), "rendered"), "Final V2 output");
  assert.deepEqual(finished, [`${job.id}:completed`]);
  assert.deepEqual(readAudit({ workspace }).map((entry) => entry["jobId"]), [job.id]);
  assert.ok(callWhere(server.calls, (call) => call.method === "POST" && call.path === "/api/session"));
});

test("a task resumes an existing session instead of creating one", async (t) => {
  const { workspace, server } = await setup(t);
  const request = { ...REQUEST, resumeSessionId: server.sessionID };
  const job = newTask(workspace, request);
  await runTaskPromise(workspace, job.id, request);
  assert.equal(server.calls.some((call) => call.method === "POST" && call.path === "/api/session"), false);
  assert.equal(findJob(workspace, job.id)?.status, "completed");
});

test("a prompt the server rejects fails the job, tells listeners and keeps the message", async (t) => {
  const { workspace } = await setup(t, { onPrompt: () => ({ error: "provider exploded", status: 500 }) });
  const job = newTask(workspace);
  const finished: string[] = [];
  t.after(onJobFinished((done) => void finished.push(String(done.status))));
  await assert.rejects(runTaskPromise(workspace, job.id, REQUEST));
  const stored = findJob(workspace, job.id);
  assert.equal(stored?.status, "failed");
  assert.match(stored?.errorMessage ?? "", /./);
  assert.deepEqual(finished, ["failed"]);
});

test("a request that does not decode is rejected and the job stays pending", async (t) => {
  const { workspace } = await setup(t);
  const job = newTask(workspace);
  await assert.rejects(runTaskPromise(workspace, job.id, { taskText: 5 }), /has no valid request/);
  await assert.rejects(runTaskPromise(workspace, job.id, "nope"), /has no valid request/);
  assert.equal(findJob(workspace, job.id)?.status, "pending");
});

test("a job cancelled before it started never runs", async (t) => {
  const { workspace, server } = await setup(t);
  const job = newTask(workspace);
  upsertJob(workspace, { id: job.id, status: "cancelled" });
  await assert.rejects(runTaskPromise(workspace, job.id, REQUEST), /cancelled before it started/);
  assert.equal(findJob(workspace, job.id)?.status, "cancelled");
  assert.equal(server.calls.some((call) => call.path.endsWith("/prompt")), false);
});

test("an abort signal interrupts the run, interrupts the session and marks the job failed", async (t) => {
  const { workspace, server } = await setup(t, { active: true });
  const job = newTask(workspace);
  const controller = new AbortController();
  const run = runTaskPromise(workspace, job.id, REQUEST, controller.signal);
  const deadline = Date.now() + 15_000;
  while (!server.calls.some((call) => call.path.endsWith("/prompt")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(run, /interrupted/i);
  const stored = findJob(workspace, job.id);
  assert.equal(stored?.status, "failed");
  assert.match(stored?.errorMessage ?? "", /interrupted/i);
  assert.ok(server.calls.some((call) => call.path.endsWith("/interrupt")));
});

test("the timeout watchdog stops a run that outlasts --timeout and records its reason", async (t) => {
  const { workspace, server } = await setup(t, { active: true });
  const request = { ...REQUEST, flags: { timeout: "1s" } };
  const job = newTask(workspace, request);
  const started = Date.now();
  await assert.rejects(runTaskPromise(workspace, job.id, request), /timeout: the task ran longer than/);
  assert.ok(Date.now() - started < 30_000);
  const stored = findJob(workspace, job.id);
  assert.equal(stored?.status, "failed");
  assert.equal(watchdogStopKind(stored?.stopReason), "timeout");
  assert.deepEqual(stored?.["limits"], { timeoutMs: 1_000 });
  assert.ok(server.calls.some((call) => call.path.endsWith("/interrupt")));
});

test("the daily budget stops a run that starts after the budget is spent", async (t) => {
  const { workspace } = await setup(t);
  setConfigValue("global", "budgets.dailyUSD", 1);
  assert.equal(appendAudit(workspace, { id: "task-spent", costUSD: 0, usage: { costUSD: 5, steps: 1 }, completedAt: new Date().toISOString() }), true);
  const job = newTask(workspace);
  await assert.rejects(runTaskPromise(workspace, job.id, REQUEST), /budget: today's spend/);
  assert.equal(watchdogStopKind(findJob(workspace, job.id)?.stopReason), "budget");
});

test("a watchdog stop reason picks the failure tag", () => {
  const failure = (reason: string) => abortFailure(new JobAbortError(reason));
  assert.ok(failure("budget: x") instanceof BudgetExceededError);
  assert.ok(failure("size: x") instanceof SizeExceededError);
  assert.ok(failure("timeout: x") instanceof TimeoutExceededError);
  assert.ok(failure("other: x") instanceof CommandFailedError);
  assert.equal(failure("size: 9 files").message, "size: 9 files");
});
