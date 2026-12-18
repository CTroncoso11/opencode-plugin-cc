import "./fixtures/fast-polling.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import "../../../plugins/opencode/src/lib/job-hooks/cost-limits.ts";
import { appendAudit } from "../../../plugins/opencode/src/lib/audit.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import type { JsonRecord } from "../../../plugins/opencode/src/lib/json.ts";
import { runTask } from "../../../plugins/opencode/src/lib/task-runner.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { createGitRepo } from "../../helpers.mjs";
import { field } from "../../support.ts";
import { serveV2, type V2Options } from "../../v2-fixture.mjs";
import { dataDir, tmpWorkspace, useEnv, useFixtureServer } from "./fixtures/env.ts";

const TOKENS = { input: 100, output: 10, reasoning: 0, cache: { read: 900, write: 0 } };
const step = (cost: number) => ({
  id: `msg_${Math.random()}`, type: "assistant", time: { created: Date.now() }, cost, tokens: TOKENS,
  model: { providerID: "vendor", id: "requested" }, content: [{ type: "text", text: "step" }],
});

interface Scenario {
  readonly workspace: string;
  readonly flags?: JsonRecord;
  readonly fixture?: V2Options;
  readonly resume?: boolean;
  readonly interval?: string;
}

async function runScenario(t: TestContext, { workspace, flags = {}, fixture = {}, resume = false, interval = "0" }: Scenario) {
  useEnv(t, { OPENCODE_WATCHDOG_INTERVAL_MS: interval });
  const server = await serveV2(t, fixture);
  useFixtureServer(t, server.baseUrl);
  const request = { taskText: "Do it", agentName: "build", isWrite: true, resumeSessionId: resume ? server.sessionID : null, model: null, flags };
  const job = createJobRecord(workspace, "task", { request });
  const error: unknown = await runTask(workspace, job.id, request).then(() => null, (err: unknown) => err);
  const stored = findJob(workspace, job.id);
  assert.ok(stored);
  return { ...server, job: stored, error };
}

describe("watchdog limits from settings", () => {
  it("applies budgets.perJobUSD and limits.maxSteps when there are no flags", async (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.perJobUSD", 0.1);
    const { job } = await runScenario(t, { workspace, fixture: { active: true, messages: [step(0.3)] } });
    assert.equal(job.stopReason, "budget: job cost $0.30 passed the limit of $0.10");
    assert.deepEqual(job["limits"], { maxCostUSD: 0.1 });

    const stepsWorkspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.perJobUSD", 0);
    setConfigValue(GLOBAL_SCOPE, "limits.maxSteps", 1);
    const steps = await runScenario(t, { workspace: stepsWorkspace, fixture: { active: true, messages: [step(0), step(0)] } });
    assert.equal(steps.job.stopReason, "budget: 2 steps passed the limit of 1");
  });

  it("lets a flag win over the setting", async (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.perJobUSD", 0.01);
    const { job, error } = await runScenario(t, { workspace, flags: { "max-cost": "5" }, fixture: { messages: [step(0.3)] } });
    assert.equal(error, null);
    assert.equal(job.status, "completed");
    assert.equal(job.stopReason ?? null, null);
    assert.deepEqual(job["limits"], { maxCostUSD: 5 });
  });

  it("sets no limits record, and watches nothing, without any limit", async (t) => {
    dataDir(t);
    const { job, error } = await runScenario(t, { workspace: tmpWorkspace(t), fixture: { messages: [step(100)] } });
    assert.equal(error, null);
    assert.equal(job.status, "completed");
    assert.ok(!job["limits"]);
    assert.equal(job["limitWarnings"], undefined);
  });
});

describe("watchdog daily budget", () => {
  it("stops a run that pushes today's spend over the daily budget", async (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 1);
    appendAudit(workspace, { usage: { costUSD: 0.8 }, completedAt: new Date().toISOString() });
    const { job } = await runScenario(t, { workspace, fixture: { active: true, messages: [step(0.5)] } });
    assert.equal(job.status, "failed");
    assert.equal(job.stopReason, "budget: today's spend $1.30 passed the daily budget of $1.00");
  });

  it("does not stop a run that stays under the daily budget", async (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 10);
    const { job, error } = await runScenario(t, { workspace, fixture: { messages: [step(0.5)] } });
    assert.equal(error, null);
    assert.equal(job.status, "completed");
  });

  it("warns after the run when the finished job pushed the day over the budget", async (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 1);
    appendAudit(workspace, { usage: { costUSD: 0.8 }, completedAt: new Date().toISOString() });
    const { job } = await runScenario(t, { workspace, interval: "600000", fixture: { messages: [step(0.5)] } });
    assert.equal(job.status, "completed");
    assert.deepEqual(job["limitWarnings"], ["budget: today's spend $1.30 passed the daily budget of $1.00"]);
  });
});

describe("watchdog resilience", () => {
  it("skips a check that cannot read the session, and logs it", async (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    const { job, calls } = await runScenario(t, { workspace, flags: { "max-cost": "0.1", timeout: "400ms" }, fixture: { active: true, messages: null, onPrompt: () => undefined } });
    assert.ok(calls.some((call) => call.path.endsWith("/message")));
    assert.ok(job.status === "failed" || job.status === "completed");
    assert.equal(job.stopReason, "timeout: the task ran longer than 400ms");
  });

  it("checks only after the interval has passed", async (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    const { job, error } = await runScenario(t, { workspace, interval: "600000", flags: { "max-cost": "0.01" }, fixture: { messages: [step(0.3)] } });
    assert.equal(error, null);
    assert.equal(job.stopReason ?? null, null);
    assert.deepEqual(job["limitWarnings"], ["budget: job cost $0.30 passed the limit of $0.01"]);
  });

  it("gives the completion timeout a grace period over --timeout", async (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    const { job } = await runScenario(t, { workspace, flags: { timeout: "150ms" }, fixture: { active: true } });
    assert.equal(job.stopReason, "timeout: the task ran longer than 150ms");
    assert.equal(job.status, "failed");
  });

  it("counts a resumed session's usage only from when the resume started", async (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    const old = { ...step(9), time: { created: Date.now() - 3_600_000 } };
    const { job, error } = await runScenario(t, { workspace, resume: true, flags: { "max-cost": "1" }, fixture: { messages: [old, step(0.1)] } });
    assert.equal(error, null);
    assert.equal(job.status, "completed");
    assert.equal(job["limitWarnings"], undefined);
  });
});

describe("watchdog size limits", () => {
  const lines = (count: number): string => `${Array.from({ length: count }, (_, i) => String(i)).join("\n")}\n`;

  it("stops a run that changes too many lines", async (t) => {
    dataDir(t);
    const workspace = await createGitRepo(t);
    const write = () => fs.writeFileSync(path.join(workspace, "big.txt"), lines(10));
    const { job } = await runScenario(t, { workspace, flags: { "max-lines": "5" }, fixture: { active: true, onPrompt: write } });
    assert.equal(job.stopReason, "size: 10 lines changed, more than the limit of 5");
    assert.equal(job.status, "failed");
  });

  it("does not stop a run within its size limits, and records no warning", async (t) => {
    dataDir(t);
    const workspace = await createGitRepo(t);
    const write = () => fs.writeFileSync(path.join(workspace, "small.txt"), "x\n");
    const { job, error } = await runScenario(t, { workspace, flags: { "max-files": "2", "max-lines": "5" }, fixture: { onPrompt: write } });
    assert.equal(error, null);
    assert.equal(job.stopReason ?? null, null);
    assert.equal(job["limitWarnings"], undefined);
  });

  it("measures an unmeasurable change as not checked, without stopping", async (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    const { job, error } = await runScenario(t, { workspace, flags: { "max-files": "1" }, fixture: { diff: [], messages: [step(0)] } });
    assert.equal(error, null);
    assert.equal(job.status, "completed");
    assert.equal(field(job, "limitWarnings"), undefined);
  });
});
