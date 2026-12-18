import "./fixtures/fast-polling.ts";
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { JobContext, JobHook, RunResult } from "../../../plugins/opencode/src/core/domain/hooks.ts";
import type { JobRecord } from "../../../plugins/opencode/src/core/domain/job.ts";
import type { Usage } from "../../../plugins/opencode/src/core/domain/usage.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { listJobHooks } from "../../../plugins/opencode/src/lib/job-hooks.ts";
import "../../../plugins/opencode/src/lib/job-hooks/cost-limits.ts";
import type { SessionResult } from "../../../plugins/opencode/src/lib/opencode-server.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { serveV2 } from "../../v2-fixture.mjs";
import { dataDir, tmpWorkspace, useEnv } from "./fixtures/env.ts";

const hook = (): JobHook => {
  const found = listJobHooks().find((candidate) => candidate.id === "cost-limits");
  assert.ok(found);
  return found;
};

interface Recorded {
  readonly ctx: JobContext;
  readonly aborts: string[];
  readonly updates: Array<Partial<JobRecord>>;
  readonly logs: string[];
}

interface ContextOptions {
  readonly flags?: Record<string, string>;
  readonly failMessages?: boolean;
  readonly resume?: string | null;
  readonly cost?: number;
  /** When the message was created; after the run started by default. */
  readonly created?: number;
}

async function context(t: TestContext, { flags = {}, failMessages = false, resume = null, cost, created }: ContextOptions = {}): Promise<Recorded> {
  const messages = cost === undefined ? [] : [{
    id: "msg_1", type: "assistant", time: { created: created ?? Date.now() + 1_000 }, cost, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    model: { providerID: "vendor", id: "requested" }, content: [{ type: "text", text: "step" }],
  }];
  const server = await serveV2(t, { active: true, messages });
  const aborts: string[] = [];
  const updates: Array<Partial<JobRecord>> = [];
  const logs: string[] = [];
  const workspace = tmpWorkspace(t);
  const jobId = createJobRecord(workspace, "task", {}).id;
  const client = failMessages
    ? {
      ...server.client,
      getMessagePage: async (): Promise<never> => {
        throw new Error("messages offline");
      },
    }
    : server.client;
  const ctx: JobContext = {
    job: { id: jobId },
    workspace,
    directory: workspace,
    client,
    sessionId: server.sessionID,
    options: { flags, resumeSessionId: resume },
    prompt: "go",
    files: [],
    promptOptions: {},
    signal: new AbortController().signal,
    stopReason: null,
    abort: (reason) => void aborts.push(reason),
    update: (fields) => void updates.push(fields),
    log: (message) => void logs.push(message),
  };
  return { ctx, aborts, updates, logs };
}

const ok: RunResult = { ok: true };

const snapshot: SessionResult = {
  terminal: false, outcome: undefined, completed: 0, message: undefined, text: "", finish: undefined, error: undefined, lastUpdatedAt: 0,
};

const usage = (costUSD: number, steps: number): Usage => ({
  costUSD, steps, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, cacheHitRatio: null,
});

const warningsOf = (updates: ReadonlyArray<Partial<JobRecord>>) => updates.filter((update) => "limitWarnings" in update);

describe("the cost-limits hook called directly", () => {
  it("sets a completion timeout with a grace period when --timeout is given", async (t) => {
    dataDir(t);
    const { ctx, updates } = await context(t, { flags: { timeout: "2m", "max-steps": "3" } });
    await hook().onBeforePrompt?.(ctx);
    assert.equal(ctx.timeoutMs, 120_000 + 60_000);
    assert.deepEqual(updates, [{ limits: { maxSteps: 3, timeoutMs: 120_000 } }]);
  });

  it("leaves the completion timeout alone without --timeout, and records no limits", async (t) => {
    dataDir(t);
    const { ctx, updates } = await context(t);
    await hook().onBeforePrompt?.(ctx);
    assert.equal(ctx.timeoutMs, undefined);
    assert.deepEqual(updates, []);
  });

  it("works for a request without flags", async (t) => {
    dataDir(t);
    const { ctx, aborts } = await context(t);
    const bare: JobContext = { ...ctx, options: {} };
    await hook().onBeforePrompt?.(bare);
    await hook().onProgress?.(bare, snapshot);
    assert.deepEqual(aborts, []);
  });

  it("ignores progress for a run it did not see start", async (t) => {
    dataDir(t);
    const { ctx, aborts, logs } = await context(t, { failMessages: true });
    await hook().onProgress?.(ctx, snapshot);
    assert.deepEqual([aborts, logs], [[], []]);
  });

  it("does not check the session more often than the interval", async (t) => {
    dataDir(t);
    useEnv(t, { OPENCODE_WATCHDOG_INTERVAL_MS: undefined });
    const { ctx, aborts, logs } = await context(t, { flags: { "max-cost": "0.1" }, failMessages: true });
    await hook().onBeforePrompt?.(ctx);
    await hook().onProgress?.(ctx, snapshot);
    assert.deepEqual([aborts, logs], [[], []]);
  });

  it("logs and skips a check that cannot read the session, then keeps watching", async (t) => {
    dataDir(t);
    useEnv(t, { OPENCODE_WATCHDOG_INTERVAL_MS: "0" });
    const { ctx, aborts, logs, updates } = await context(t, { flags: { "max-cost": "0.1" }, failMessages: true });
    await hook().onBeforePrompt?.(ctx);
    await hook().onProgress?.(ctx, snapshot);
    await hook().onProgress?.(ctx, snapshot);
    assert.deepEqual(aborts, []);
    assert.deepEqual(logs, ["[watchdog] check skipped: messages offline", "[watchdog] check skipped: messages offline"]);
    assert.deepEqual(updates, [{ limits: { maxCostUSD: 0.1 } }]);
  });

  it("aborts with the first breached limit and saves the usage it saw", async (t) => {
    dataDir(t);
    useEnv(t, { OPENCODE_WATCHDOG_INTERVAL_MS: "0" });
    const { ctx, aborts, updates } = await context(t, { flags: { "max-cost": "0.1", "max-steps": "1" }, cost: 0.5 });
    await hook().onBeforePrompt?.(ctx);
    await hook().onProgress?.(ctx, snapshot);
    assert.deepEqual(aborts, ["budget: job cost $0.50 passed the limit of $0.10"]);
    assert.equal(updates.length, 2);
    assert.equal(updates.at(-1)?.usage?.costUSD, 0.5);
  });

  it("aborts on the timeout before it reads any usage", async (t) => {
    dataDir(t);
    useEnv(t, { OPENCODE_WATCHDOG_INTERVAL_MS: "0" });
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const { ctx, aborts, logs } = await context(t, { flags: { timeout: "1ms", "max-cost": "9" }, failMessages: true });
    await hook().onBeforePrompt?.(ctx);
    t.mock.timers.tick(5);
    await hook().onProgress?.(ctx, snapshot);
    assert.deepEqual(aborts, ["timeout: the task ran longer than 1ms"]);
    assert.deepEqual(logs, []);
  });

  it("does not check a run that watches only the timeout", async (t) => {
    dataDir(t);
    useEnv(t, { OPENCODE_WATCHDOG_INTERVAL_MS: "0" });
    const { ctx, aborts, logs } = await context(t, { flags: { timeout: "10m" }, failMessages: true });
    await hook().onBeforePrompt?.(ctx);
    await hook().onProgress?.(ctx, snapshot);
    assert.deepEqual([aborts, logs], [[], []]);
  });

  it("aborts before the prompt when today's spend already reached the daily budget", async (t) => {
    dataDir(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 1);
    const { ctx, aborts } = await context(t, { flags: { timeout: "1m" } });
    upsertJob(ctx.workspace, { id: ctx.job.id, status: "completed", completedAt: new Date().toISOString(), usage: usage(2, 1) });
    const { recordAudit } = await import("../../../plugins/opencode/src/lib/audit.ts");
    recordAudit(ctx.workspace, ctx.job.id);
    await hook().onBeforePrompt?.(ctx);
    assert.equal(aborts.length, 1);
    assert.match(aborts[0] ?? "", /already reached the daily budget of \$1\.00/);
    assert.equal(ctx.timeoutMs, undefined);
  });

  it("does not look at a failed run, or at a run it did not see start", async (t) => {
    dataDir(t);
    const { ctx, updates, logs } = await context(t, { flags: { "max-steps": "1" } });
    upsertJob(ctx.workspace, { id: ctx.job.id, usage: usage(1, 5) });
    await hook().onAfterRun?.(ctx, ok);
    await hook().onBeforePrompt?.(ctx);
    await hook().onAfterRun?.(ctx, { ok: false });
    assert.deepEqual(warningsOf(updates), []);
    assert.deepEqual(logs, []);
  });

  it("warns, and logs, about every limit a finished run passed", async (t) => {
    dataDir(t);
    const { ctx, updates, logs } = await context(t, { flags: { "max-steps": "1", "max-cost": "0.5" } });
    upsertJob(ctx.workspace, { id: ctx.job.id, usage: usage(1, 5) });
    await hook().onBeforePrompt?.(ctx);
    await hook().onAfterRun?.(ctx, ok);
    const warnings = ["budget: job cost $1.00 passed the limit of $0.50", "budget: 5 steps passed the limit of 1"];
    assert.deepEqual(updates.at(-1), { limitWarnings: warnings });
    assert.deepEqual(logs, [`[watchdog] limits passed: ${warnings.join("; ")}`]);
  });

  it("does not warn about a run within its limits, or one without a stored usage", async (t) => {
    dataDir(t);
    const { ctx, updates } = await context(t, { flags: { "max-steps": "9" } });
    await hook().onBeforePrompt?.(ctx);
    await hook().onAfterRun?.(ctx, ok);
    upsertJob(ctx.workspace, { id: ctx.job.id, usage: usage(1, 2) });
    await hook().onAfterRun?.(ctx, ok);
    assert.deepEqual(warningsOf(updates), []);
  });

  it("measures the changes itself after the run when the job has none stored, and tolerates a failure", async (t) => {
    dataDir(t);
    const { ctx, updates } = await context(t, { flags: { "max-files": "1" } });
    await hook().onBeforePrompt?.(ctx);
    await hook().onAfterRun?.(ctx, ok);
    assert.deepEqual(warningsOf(updates), []);
  });

  it("uses the changes stored on the job over a new measurement", async (t) => {
    dataDir(t);
    const { ctx, updates } = await context(t, { flags: { "max-files": "1", "max-lines": "5" }, failMessages: true });
    upsertJob(ctx.workspace, { id: ctx.job.id, filesChanged: { files: ["a", "b"], lines: 9 } });
    await hook().onBeforePrompt?.(ctx);
    await hook().onAfterRun?.(ctx, ok);
    assert.deepEqual(updates.at(-1), { limitWarnings: ["size: 2 files changed, more than the limit of 1", "size: 9 lines changed, more than the limit of 5"] });
  });

  it("counts a resumed session only from the moment the run started", async (t) => {
    dataDir(t);
    useEnv(t, { OPENCODE_WATCHDOG_INTERVAL_MS: "0" });
    const { ctx, aborts } = await context(t, { flags: { "max-cost": "0.1" }, resume: "ses_old", cost: 50, created: 1 });
    await hook().onBeforePrompt?.(ctx);
    await hook().onProgress?.(ctx, snapshot);
    assert.deepEqual(aborts, []);
  });

  it("counts a new session whole", async (t) => {
    dataDir(t);
    useEnv(t, { OPENCODE_WATCHDOG_INTERVAL_MS: "0" });
    const { ctx, aborts } = await context(t, { flags: { "max-cost": "0.1" }, cost: 50, created: 1 });
    await hook().onBeforePrompt?.(ctx);
    await hook().onProgress?.(ctx, snapshot);
    assert.equal(aborts.length, 1);
  });
});
