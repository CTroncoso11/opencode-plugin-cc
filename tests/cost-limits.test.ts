import { describe, it, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Cause, Effect, Exit, Option } from "effect";
import { createTmpDir, cleanupTmpDir, createGitRepo } from "./helpers.mjs";
import { field, jsonField } from "./support.ts";
import type { cli as Cli, serveV2 as ServeV2, V2Options } from "./v2-fixture.mjs";
import type { StatsQuery } from "../plugins/opencode/src/core/spend.ts";
import { decodeJobs } from "../plugins/opencode/src/core/domain/job.ts";
import * as pricing from "../plugins/opencode/src/core/domain/pricing.ts";
import type { ReportJob } from "../plugins/opencode/src/core/domain/report.ts";
import type { Usage } from "../plugins/opencode/src/core/domain/usage.ts";

let dataDir: string;
let serveV2: typeof ServeV2;
let cli: typeof Cli;

// Read when src/lib/opencode-server.ts loads, so every module that imports it loads below.
const load = async () => {
  const modules = {
    ...await import("../plugins/opencode/src/lib/tracked-jobs.ts"),
    ...await import("../plugins/opencode/src/lib/job-control.ts"),
    ...await import("../plugins/opencode/src/lib/state.ts"),
    ...await import("../plugins/opencode/src/lib/limits.ts"),
    ...await import("../plugins/opencode/src/lib/cost.ts"),
    ...await import("../plugins/opencode/src/lib/local-day.ts"),
    ...await import("../plugins/opencode/src/lib/audit.ts"),
    ...await import("../plugins/opencode/src/lib/render.ts"),
    ...await import("../plugins/opencode/src/lib/config.ts"),
    ...await import("../plugins/opencode/src/lib/report-sections/cost-limits.ts"),
    ...await import("../plugins/opencode/src/lib/session-changes.ts"),
    ...await import("../plugins/opencode/src/lib/auto-heal.ts"),
    ...await import("../plugins/opencode/src/core/spend.ts"),
    ...await import("../plugins/opencode/src/core/services/AuditLog.ts"),
    ...await import("./promise-api/jobs.ts"),
    ...await import("./promise-api/opencode.ts"),
    ...await import("./promise-api/worktrees.ts"),
  };
  await import("../plugins/opencode/src/lib/job-hooks/cost-limits.ts");
  return modules;
};
let lib: Awaited<ReturnType<typeof load>>;

const ENV_KEYS = [
  "OPENCODE_COMPANION_DATA", "OPENCODE_SERVER_URL", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME",
  "OPENCODE_COMPLETION_POLL_MS", "OPENCODE_PROMPT_TIMEOUT_MS", "OPENCODE_WATCHDOG_INTERVAL_MS", "OPENCODE_SETTLE_TIMEOUT_MS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

before(async () => {
  dataDir = createTmpDir("opencode-cost");
  process.env["OPENCODE_COMPANION_DATA"] = dataDir;
  process.env["OPENCODE_SERVER_PASSWORD"] = "fixture";
  process.env["OPENCODE_SERVER_USERNAME"] = "opencode";
  process.env["OPENCODE_COMPLETION_POLL_MS"] = "10";
  process.env["OPENCODE_PROMPT_TIMEOUT_MS"] = "5000";
  process.env["OPENCODE_WATCHDOG_INTERVAL_MS"] = "0";
  process.env["OPENCODE_SETTLE_TIMEOUT_MS"] = "100";
  ({ serveV2, cli } = await import("./v2-fixture.mjs"));
  lib = await load();
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  cleanupTmpDir(dataDir);
});

const DEFAULT_TOKENS = { input: 100, output: 10, reasoning: 0, cache: { read: 900, write: 0 } };

const step = (cost: number, tokens: object = DEFAULT_TOKENS) => ({
  id: `msg_${Math.random()}`, type: "assistant", time: { created: Date.now() }, cost, tokens,
  model: { providerID: "vendor", id: "requested" }, content: [{ type: "text", text: "step" }],
});

function workspaceDir(t: TestContext): string {
  const dir = fs.realpathSync(createTmpDir("cost-workspace"));
  t.after(() => cleanupTmpDir(dir));
  return dir;
}

const gitRepo = (t: TestContext): Promise<string> => createGitRepo(t);

interface FixtureTask {
  readonly workspace: string;
  readonly flags?: Readonly<Record<string, string>>;
  readonly fixture?: V2Options;
}

async function runFixtureTask(t: TestContext, { workspace, flags = {}, fixture = {} }: FixtureTask) {
  const server = await serveV2(t, fixture);
  process.env["OPENCODE_SERVER_URL"] = server.baseUrl;
  const request = { taskText: "Do it", agentName: "build", isWrite: true, resumeSessionId: null, model: null, flags };
  const job = lib.createJobRecord(workspace, "task", { request });
  const error: unknown = await lib.runTask(workspace, job.id, request).then(() => null, (err: unknown) => err);
  const stored = lib.findJob(workspace, job.id);
  assert.ok(stored, "the job is stored");
  return { ...server, job: stored, error };
}

const auditOf = (workspace: string) => lib.readAudit({ workspace });

describe("limits", () => {
  it("parses durations", () => {
    assert.equal(lib.parseDuration("90s"), 90_000);
    assert.equal(lib.parseDuration("10m"), 600_000);
    assert.equal(lib.parseDuration("1h30m"), 5_400_000);
    assert.equal(lib.parseDuration("500ms"), 500);
    assert.equal(lib.parseDuration("120"), 120_000);
    assert.equal(lib.parseDuration("soon"), null);
    assert.equal(lib.parseDuration("0s"), null);
  });

  it("rejects bad flag values", () => {
    assert.throws(() => lib.validateLimitFlags({ "max-cost": "0" }), /--max-cost/);
    assert.throws(() => lib.validateLimitFlags({ "max-steps": "1.5" }), /--max-steps/);
    assert.throws(() => lib.validateLimitFlags({ "max-files": "-1" }), /--max-files/);
    assert.throws(() => lib.validateLimitFlags({ timeout: "later" }), /--timeout/);
    lib.validateLimitFlags({ "max-cost": "0.25", "max-steps": "3", "max-lines": "40", timeout: "5m" });
  });

  it("rejects repeated or unordered units, endless costs and timeouts a timer cannot hold", (t) => {
    assert.equal(lib.parseDuration("1m1m"), null);
    assert.equal(lib.parseDuration("2h1d"), null);
    assert.equal(lib.parseDuration("1d2h"), 93_600_000);
    assert.equal(lib.parseDuration("5m500ms"), 300_500);
    assert.throws(() => lib.validateLimitFlags({ "max-cost": "Infinity" }), /--max-cost/);
    assert.throws(() => lib.validateLimitFlags({ timeout: "1m1m" }), /--timeout needs a duration/);
    assert.throws(() => lib.validateLimitFlags({ timeout: "30d" }), /--timeout can be at most 24d/);
    lib.validateLimitFlags({ timeout: "24d" });
    assert.deepEqual(lib.resolveLimits({}, { limits: { timeoutMs: 2 ** 40 } }), { timeoutMs: lib.MAX_TIMEOUT_MS });
    assert.ok(lib.MAX_TIMEOUT_MS + 60_000 < 2 ** 31);
    assert.throws(() => lib.setConfigValue(workspaceDir(t), "limits.timeoutMs", 2 ** 31), /a whole number from 0 to/);
  });

  it("takes flags first, then settings, and treats 0 as no limit", () => {
    const config = { budgets: { perJobUSD: 1 }, limits: { maxSteps: 50, maxFiles: 0, timeoutMs: 60_000 } };
    assert.deepEqual(lib.resolveLimits({ "max-cost": "0.5", timeout: "2m" }, config), { maxCostUSD: 0.5, maxSteps: 50, timeoutMs: 120_000 });
    assert.deepEqual(lib.resolveLimits({}, {}), {});
  });

  it("lists every passed limit", () => {
    const limits = { maxCostUSD: 0.1, maxSteps: 2, maxFiles: 1, maxLines: 10 };
    const reasons = lib.limitBreaches(limits, {
      usage: { costUSD: 0.2, steps: 3 }, size: { files: ["a", "b"], lines: 11 }, dailyUSD: 1, spentBeforeUSD: 0.9,
    });
    assert.equal(reasons.length, 5);
    assert.match(reasons[0] ?? "", /^budget: job cost \$0\.20 passed the limit of \$0\.10$/);
    assert.match(reasons[2] ?? "", /^budget: today's spend/);
    assert.match(reasons[3] ?? "", /^size: 2 files changed/);
    assert.deepEqual(lib.limitBreaches(limits, { usage: { costUSD: 0.1, steps: 2 }, size: { files: ["a"], lines: 10 } }), []);
  });
});

describe("changes outside git", () => {
  it("counts the completed edit and write tool calls", () => {
    const dir = path.resolve("/ws");
    const tool = (name: string, status: string, input: object, metadata?: object) =>
      ({ type: "tool", name, state: { status, input, ...(metadata ? { metadata } : {}) } });
    const patch = "Index: b.js\n===================================================================\n--- b.js\n+++ b.js\n@@ -1,2 +1,2 @@\n keep\n-x\n+y\n";
    const messages = [{ type: "assistant", content: [
      tool("write", "completed", { path: path.join(dir, "a.txt"), content: "1\n2\n" }),
      tool("edit", "completed", { path: path.join(dir, "b.js"), oldString: "x", newString: "y" }, { files: [{ file: "b.js", patch }] }),
      tool("read", "completed", { path: path.join(dir, "c.txt") }),
      tool("write", "error", { path: path.join(dir, "d.txt"), content: "z" }),
    ] }];
    assert.deepEqual(lib.toolChanges(messages, dir), { files: ["a.txt", "b.js"], stat: null, lines: 4 });
    assert.equal(lib.patchLines(patch), 2);
  });
});

describe("cost helpers", () => {
  it("formats amounts and prices cache savings from the model list", () => {
    assert.equal(lib.formatUSD(0), "$0.00");
    assert.equal(lib.formatUSD(0.00001), "<$0.0001");
    assert.equal(lib.formatUSD(0.0003), "$0.0003");
    assert.equal(lib.formatUSD(0.05), "$0.05");
    assert.equal(lib.formatUSD(2.5), "$2.50");
    const models = [{ providerID: "p", id: "m", cost: [{ tier: { type: "context", size: 200000 }, input: 9, output: 9, cache: { read: 9, write: 0 } }, { input: 1, output: 2, cache: { read: 0.1, write: 0 } }] }];
    const table = pricing.buildPriceTable(pricing.pricesFromModels(models), [], 0, false);
    const price = pricing.lookupPrice(table, "p/m#high");
    assert.equal(price?.input, 1);
    assert.equal(pricing.lookupPrice(table, "p/other"), null);
    assert.ok(price && Math.abs(pricing.cacheSavings(price, 1_000_000) - 0.9) < 1e-9);
  });

  it("splits a range into local days", () => {
    const from = new Date(2026, 0, 30).getTime();
    const days = lib.dayRanges(from, new Date(2026, 1, 2, 12).getTime());
    assert.deepEqual(days.map((d) => d.date), ["2026-01-30", "2026-01-31", "2026-02-01", "2026-02-02"]);
    assert.equal(days.at(-1)?.to, new Date(2026, 1, 2, 12).getTime());
  });

  it("groups audit entries by day, model and workspace", () => {
    const at = (day: number) => new Date(2026, 0, day, 12).toISOString();
    const summary = lib.summarizeAudit([
      { ts: at(1), model: "a/x", workspace: "/w1", costUSD: 0.5, tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 } },
      { ts: at(1), model: "b/y", workspace: "/w2", costUSD: 1, tokens: null },
      { ts: at(2), model: null, workspace: "/w1", costUSD: 0.25 },
    ]);
    assert.equal(summary.costUSD, 1.75);
    assert.equal(summary.jobs, 3);
    assert.equal(summary.tokens, 15);
    assert.deepEqual(summary.byDay.map((g) => [g.key, g.jobs]), [["2026-01-01", 2], ["2026-01-02", 1]]);
    assert.deepEqual(summary.byModel.map((g) => g.key), ["b/y", "a/x", "agent default"]);
    assert.deepEqual(summary.byWorkspace.map((g) => [g.key, g.costUSD]), [["/w2", 1], ["/w1", 0.75]]);
  });

  it("adds the server's statistics per day, project and model", async () => {
    const requests: StatsQuery[] = [];
    const client = {
      sessionStats: async (input: StatsQuery) => {
        requests.push(input);
        return {
          sessions: 1, steps: 2, cost: 0.5, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          models: [{ model: { providerID: "p", id: "m", variant: "default" }, steps: 2, cost: 0.5, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }],
        };
      },
      listProjects: async () => [{ id: "prj_1", canonical: "/repo/" }, { id: "prj_2", canonical: "/other" }],
    };
    assert.deepEqual(await Effect.runPromise(lib.workspaceProjects(client, "/repo")), ["prj_1"]);
    const days = lib.dayRanges(new Date(2026, 0, 1).getTime(), new Date(2026, 0, 3).getTime());
    const spend = await Effect.runPromise(lib.serverSpend(client, { days, projects: ["prj_1"], timezone: "UTC" }));
    assert.equal(spend.costUSD, 1);
    assert.equal(spend.sessions, 2);
    assert.deepEqual(spend.byDay.map((d) => d.key), ["2026-01-01", "2026-01-02"]);
    assert.deepEqual(spend.byModel, [{ key: "p/m", costUSD: 1, steps: 4, tokens: 4 }]);
    assert.ok(requests.every((r) => r.project === "prj_1" && r.timezone === "UTC" && r.tools === "none"));
    const byProject = await Effect.runPromise(lib.serverSpendByProject(client, { from: 1, to: 2 }));
    assert.deepEqual(byProject.map((g) => [g.key, g.costUSD, g.sessions]), [["/other", 0.5, 1], ["/repo/", 0.5, 1]]);
  });

  it("reads server statistics leniently, fails on a response of the wrong shape and bounds the requests in flight", async () => {
    let inFlight = 0;
    let most = 0;
    const client = {
      sessionStats: async () => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return {
          sessions: "1", steps: 2, cost: 0.5, tokens: { input: 1, output: "x" },
          models: [{ model: "p/m", steps: 2, cost: 0.5 }, null, { model: { providerID: "p", id: "m" }, cost: "0.5", steps: 1 }],
        };
      },
      listProjects: async () => [{ id: "prj_1", canonical: 7 }, "junk", { id: "prj_2", canonical: "/other" }],
    };
    const days = lib.dayRanges(new Date(2026, 0, 1).getTime(), new Date(2026, 0, 21).getTime());
    const spend = await Effect.runPromise(lib.serverSpend(client, { days }));
    assert.equal(most, lib.STATS_CONCURRENCY);
    assert.equal(spend.costUSD, 10);
    assert.equal(spend.sessions, 0);
    assert.equal(spend.tokens, 0);
    assert.deepEqual(spend.byModel, [{ key: "unknown", costUSD: 10, steps: 40, tokens: 0 }, { key: "p/m", costUSD: 0, steps: 20, tokens: 0 }]);
    const byProject = await Effect.runPromise(lib.serverSpendByProject(client, { from: 1, to: 2 }));
    assert.deepEqual(byProject.map((g) => g.key), ["/other", "prj_1"]);

    const broken = { sessionStats: async () => null, listProjects: async () => ({ data: [] }) };
    for (const effect of [Effect.asVoid(lib.serverSpend(broken, { days })), Effect.asVoid(lib.workspaceProjects(broken, "/repo"))]) {
      const exit = await Effect.runPromiseExit(effect);
      assert.ok(Exit.isFailure(exit));
      const error = Cause.findErrorOption(exit.cause);
      assert.ok(Option.isSome(error));
      assert.equal(error.value._tag, "OpenCodeError");
      assert.match(error.value.message, /^the OpenCode server sent (session statistics|projects) of an unexpected shape$/);
    }
  });
});

describe("audit log", () => {
  it("writes one line per finished job and sums today's spend", (t) => {
    const workspace = workspaceDir(t);
    const job = lib.createJobRecord(workspace, "task", { title: "Fix it", model: "p/m" });
    lib.upsertJob(workspace, {
      id: job.id, status: "completed", completedAt: new Date().toISOString(),
      usage: { costUSD: 0.25, steps: 2, tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 } },
      filesChanged: { files: ["a.js"], stat: null },
    });
    const spentBefore = lib.spentSince(lib.startOfDay());
    assert.equal(lib.recordAudit(workspace, job.id), true);
    assert.equal(lib.recordAudit(workspace, job.id), false, "a job is audited once");
    const [entry] = auditOf(workspace);
    assert.ok(entry);
    assert.equal(entry["jobId"], job.id);
    assert.equal(entry["title"], "Fix it");
    assert.equal(entry["outcome"], "completed");
    assert.equal(entry["costUSD"], 0.25);
    assert.deepEqual(entry["files"], ["a.js"]);
    assert.equal(entry["workspace"], workspace);
    assert.ok(Number(entry["durationMs"]) >= 0);
    assert.ok(Math.abs(lib.spentSince(lib.startOfDay()) - spentBefore - 0.25) < 1e-9);
    fs.appendFileSync(lib.auditLogPath(workspace), "not json\n");
    assert.equal(auditOf(workspace).length, 1);
  });

  it("reads every line with a timestamp for spend reports, as the daily budget counts it", async (t) => {
    const workspace = workspaceDir(t);
    const ts = new Date().toISOString();
    const lines = [
      { ts, jobId: "task-1", type: "task", workspace, costUSD: 0.25, tokens: { input: 1, output: 2, cache: { read: 3, write: 4 } } },
      { ts, jobId: "task-2", type: "task", workspace, costUSD: 0.1 },
      { ts, jobId: "task-3", workspace, model: 5, costUSD: "0.05", tokens: "many" },
    ];
    const spentBefore = lib.spentSince(lib.startOfDay());
    fs.mkdirSync(path.dirname(lib.auditLogPath(workspace)), { recursive: true });
    fs.appendFileSync(lib.auditLogPath(workspace), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    const read = Effect.gen(function* () {
      return yield* (yield* lib.AuditLog).read({ workspace });
    });
    const entries = await Effect.runPromise(read.pipe(Effect.provide(lib.AuditLogLive)));
    const summary = lib.summarizeAudit(entries);
    assert.equal(summary.jobs, 3);
    assert.equal(summary.tokens, 10);
    assert.deepEqual(summary.byModel.map((g) => g.key), ["agent default"]);
    assert.ok(Math.abs(summary.costUSD - 0.4) < 1e-9);
    assert.ok(Math.abs(lib.spentSince(lib.startOfDay()) - spentBefore - summary.costUSD) < 1e-9);
  });
});

describe("auto-heal", () => {
  it("stores the usage of a job whose worker died", async (t) => {
    const workspace = workspaceDir(t);
    const fixture = await serveV2(t, { messages: [step(0.05)] });
    const job = lib.createJobRecord(workspace, "task", { opencodeSessionId: fixture.sessionID, status: "running" });
    lib.upsertJob(workspace, { id: job.id, startedAt: new Date(fixture.now).toISOString() });
    const running = lib.findJob(workspace, job.id);
    assert.ok(running);
    const healed = await lib.autoHealJob(workspace, running, fixture);
    assert.equal(healed.action, "healed-completed");
    assert.equal(field(lib.findJob(workspace, job.id), "usage", "costUSD"), 0.05);
    const [entry] = auditOf(workspace);
    assert.equal(entry?.["costUSD"], 0.05);
    assert.equal(entry?.["model"], "cfg/agent-model");
  });
});

const fullUsage = (fields: Partial<Usage>): Usage => ({
  tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0, steps: 0, cacheHitRatio: null, ...fields,
});

describe("report sections", () => {
  it("show usage, cache savings, limits and watchdog stops", () => {
    const job: ReportJob = {
      id: "task-1", status: "failed", errorMessage: "budget: job cost $0.20 passed the limit of $0.10",
      stopReason: "budget: job cost $0.20 passed the limit of $0.10",
      limits: { maxCostUSD: 0.1, timeoutMs: 600_000 },
      limitWarnings: ["size: 3 files changed, more than the limit of 2"],
      usage: { costUSD: 0.2, steps: 3, cacheHitRatio: 0.5, cacheSavingsUSD: 0.01, tokens: { input: 1000, output: 20, reasoning: 5, cacheRead: 1000, cacheWrite: 0 } },
    };
    const report = lib.renderResult(job, null);
    assert.match(report, /### Usage\n\n- \*\*Cost\*\*: \$0\.20\n- \*\*Tokens\*\*: 1,000 input · 20 output · 5 reasoning · 1,000 cache read · 0 cache write\n- \*\*Steps\*\*: 3\n- \*\*Cache\*\*: 50% of prompt tokens read from cache, saved about \$0\.01/);
    assert.match(report, /- \*\*Set\*\*: max cost \$0\.10 · timeout 10m/);
    assert.match(report, /- \*\*Stopped\*\*: budget: job cost/);
    assert.match(report, /- \*\*Passed after the run\*\*: size: 3 files/);
    assert.ok(report.indexOf("### Usage") > report.indexOf("### Error"));
  });

  it("label watchdog stops in the status line and the report", () => {
    const job: ReportJob = { id: "task-2", type: "task", status: "failed", stopReason: "budget: x", errorMessage: "budget: x", elapsed: "1s" };
    assert.match(lib.renderStatus({ running: [], latestFinished: job, recent: [] }), /task-2\*\* \(task\) — failed \(stopped: budget\) — 1s/);
    assert.match(lib.renderResult(job, null), /- \*\*Status\*\*: failed \(stopped: budget\)/);
    assert.match(lib.renderResult({ ...job, stopReason: "Protected path" }, null), /- \*\*Status\*\*: failed\n/);
  });

  it("say when the size limits could not be checked with git", () => {
    const limits = { maxFiles: 2 };
    assert.match(lib.renderLimits({ limits, filesChanged: null }) ?? "", /Size check\*\*: the changes could not be measured/);
    assert.match(lib.renderLimits({ limits, filesChanged: { files: [], source: "tools" } }) ?? "", /Size check\*\*: no git repository/);
    assert.doesNotMatch(lib.renderLimits({ limits, filesChanged: { files: [], source: "git" } }) ?? "", /Size check/);
  });

  it("leave out empty usage and stop reasons of other packs", () => {
    assert.equal(lib.renderUsage(null), null);
    assert.equal(lib.renderUsage(fullUsage({})), null);
    assert.equal(lib.renderLimits({ stopReason: "Protected path" }), null);
  });
});

describe("watchdogs", () => {
  it("--max-cost interrupts the session and keeps the usage", async (t) => {
    const workspace = workspaceDir(t);
    const { job, calls } = await runFixtureTask(t, { workspace, flags: { "max-cost": "0.10" }, fixture: { active: true, messages: [step(0.3)] } });
    assert.equal(job.status, "failed");
    assert.equal(job.stopReason, "budget: job cost $0.30 passed the limit of $0.10");
    assert.deepEqual(job["limits"], { maxCostUSD: 0.1 });
    assert.equal(field(job, "usage", "costUSD"), 0.3);
    assert.equal(job.model, "vendor/requested");
    assert.ok(calls.some((c) => c.path.endsWith("/interrupt")));
    const [entry] = auditOf(workspace);
    assert.equal(entry?.["outcome"], "failed");
    assert.equal(entry?.["costUSD"], 0.3);
    assert.match(String(entry?.["stopReason"]), /^budget:/);
  });

  it("--max-steps stops a long session", async (t) => {
    const workspace = workspaceDir(t);
    const { job } = await runFixtureTask(t, { workspace, flags: { "max-steps": "2" }, fixture: { active: true, messages: [step(0), step(0), step(0)] } });
    assert.equal(job.stopReason, "budget: 3 steps passed the limit of 2");
  });

  it("--timeout stops the run", async (t) => {
    const workspace = workspaceDir(t);
    const { job, error } = await runFixtureTask(t, { workspace, flags: { timeout: "200ms" }, fixture: { active: true } });
    assert.ok(error);
    assert.equal(job.stopReason, "timeout: the task ran longer than 200ms");
  });

  it("the daily budget stops a task before the prompt is sent", async (t) => {
    const workspace = workspaceDir(t);
    const done = lib.createJobRecord(workspace, "task", {});
    lib.upsertJob(workspace, { id: done.id, status: "completed", completedAt: new Date().toISOString(), usage: { costUSD: 5, steps: 1, tokens: null } });
    lib.recordAudit(workspace, done.id);
    lib.setConfigValue(workspace, "budgets.dailyUSD", 1);
    const { job, calls } = await runFixtureTask(t, { workspace });
    assert.equal(job.status, "failed");
    assert.match(job.stopReason ?? "", /^budget: today's spend \$\d+\.\d\d already reached the daily budget of \$1\.00$/);
    assert.equal(calls.some((c) => c.path.endsWith("/prompt")), false);
  });

  it("--max-files stops a run that changes too many files", async (t) => {
    const workspace = await gitRepo(t);
    const write = () => {
      for (const name of ["a.txt", "b.txt", "c.txt"]) fs.writeFileSync(path.join(workspace, name), "x\n");
    };
    const { job } = await runFixtureTask(t, { workspace, flags: { "max-files": "2" }, fixture: { active: true, onPrompt: write } });
    assert.equal(job.stopReason, "size: 3 files changed, more than the limit of 2");
    assert.deepEqual(field(job, "filesChanged", "files"), ["a.txt", "b.txt", "c.txt"]);
  });

  it("--max-files stops a run outside git, counted from OpenCode's edit tools", async (t) => {
    const workspace = workspaceDir(t);
    const write = (name: string) => ({
      ...step(0),
      content: [{ type: "tool", name: "write", state: { status: "completed", input: { path: path.join(workspace, name), content: "x\n" } } }],
    });
    const { job } = await runFixtureTask(t, { workspace, flags: { "max-files": "1" }, fixture: { active: true, diff: [], messages: [write("a.txt"), write("b.txt")] } });
    assert.equal(job.stopReason, "size: 2 files changed, more than the limit of 1");
    assert.deepEqual(job["filesChanged"], { files: ["a.txt", "b.txt"], stat: null, lines: 2, source: "tools" });
    const [record] = decodeJobs([job]);
    assert.ok(record);
    assert.match(lib.renderResult(record, null), /- \*\*Status\*\*: failed \(stopped: size\)/);
  });

  it("flags limits passed by a run that finished between checks", async (t) => {
    const workspace = await gitRepo(t);
    const write = () => fs.writeFileSync(path.join(workspace, "big.txt"), "1\n2\n3\n4\n");
    process.env["OPENCODE_WATCHDOG_INTERVAL_MS"] = "600000";
    t.after(() => { process.env["OPENCODE_WATCHDOG_INTERVAL_MS"] = "0"; });
    const { job, error } = await runFixtureTask(t, { workspace, flags: { "max-lines": "3", "max-cost": "5" }, fixture: { onPrompt: write, messages: [step(0.01)] } });
    assert.equal(error, null);
    assert.equal(job.status, "completed");
    assert.deepEqual(job["limitWarnings"], ["size: 4 lines changed, more than the limit of 3"]);
    assert.equal(field(job, "usage", "costUSD"), 0.01);
  });
});

describe("cost CLI", () => {
  it("reports plugin and server spend, and rejects bad ranges", async (t) => {
    const stats = () => ({
      sessions: 2, steps: 4, cost: 0.5, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      models: [{ model: { providerID: "vendor", id: "requested" }, steps: 4, cost: 0.5, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } }],
    });
    const { baseUrl } = await serveV2(t, { stats, messages: [step(0.02)] });
    const run = cli(t, baseUrl);
    const task = await run("task", "--max-cost", "1", "Do it");
    assert.equal(task.exitCode, 0, task.stderr);
    assert.match(task.stdout, /### Usage\n\n- \*\*Cost\*\*: \$0\.02/);
    assert.match(task.stdout, /- \*\*Set\*\*: max cost \$1\.00/);

    const text = await run("cost", "--all", "--days", "2");
    assert.equal(text.exitCode, 0, text.stderr);
    assert.match(text.stdout, /Total: \$0\.02 · 1 job\(s\)/);
    assert.match(text.stdout, /### OpenCode server \(every session\)\n\nTotal: \$1\.00 · 4 session\(s\)/);
    assert.match(text.stdout, /- vendor\/requested: \$1\.00 \(8 steps/);

    const json = (await run("cost", "--json", "--days", "1")).stdout;
    assert.equal(jsonField(json, "scope"), "workspace");
    assert.equal(jsonField(json, "plugin", "jobs"), 1);
    assert.equal(jsonField(json, "server", "costUSD"), 0, "no OpenCode project matches the workspace");
    assert.ok(Math.abs(Number(jsonField(json, "budget", "spentTodayUSD")) - 0.02) < 1e-9);

    assert.equal((await run("cost", "--days", "0")).exitCode, 3);
    assert.equal((await run("cost", "--days", "2", "--since", "2026-01-01")).exitCode, 3);
    const impossible = await run("cost", "--since", "2026-02-31");
    assert.equal(impossible.exitCode, 3);
    assert.match(impossible.stderr, /--since needs a past date/);
    const bad = await run("task", "--max-cost", "free", "Do it");
    assert.equal(bad.exitCode, 3);
    assert.match(bad.stderr, /--max-cost needs an amount/);
  });

  it("splits the server spend by workspace with --all", async (t) => {
    const stats = (query: Readonly<Record<string, string>>) => ({
      sessions: 1, steps: 1, cost: query["project"] === "prj_a" ? 0.3 : 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, models: [],
    });
    const { baseUrl } = await serveV2(t, { stats, projects: [{ id: "prj_a", canonical: "/work/a" }, { id: "prj_b", canonical: "/work/b" }] });
    const out = await cli(t, baseUrl)("cost", "--all", "--days", "1");
    assert.equal(out.exitCode, 0, out.stderr);
    assert.match(out.stdout, /By workspace:\n- \/work\/a: \$0\.30 \(1 sessions, 1 steps\)\n- \/work\/b: \$0\.00 \(1 sessions, 1 steps\)/);
  });

  it("the daily budget also stops reviews, and a failed review keeps its usage", async (t) => {
    const failing = await serveV2(t, { outcome: "failed", messages: [step(0.03)] });
    const run = cli(t, failing.baseUrl);
    const failed = await run("review");
    assert.equal(failed.exitCode, 1);
    assert.match(failed.stdout, /### Usage\n\n- \*\*Cost\*\*: \$0\.03/);
    assert.equal(jsonField((await run("cost", "--json", "--days", "1")).stdout, "plugin", "costUSD"), 0.03);

    assert.equal((await run("config", "--set", "budgets.dailyUSD=0.01")).exitCode, 0);
    const prompts = failing.calls.filter((c) => c.path.endsWith("/prompt")).length;
    const blocked = await run("review");
    assert.equal(blocked.exitCode, 6);
    assert.match(blocked.stdout, /- \*\*Status\*\*: failed \(stopped: budget\)/);
    assert.match(blocked.stdout, /already reached the daily budget of \$0\.01/);
    assert.equal(failing.calls.filter((c) => c.path.endsWith("/prompt")).length, prompts);
  });

  it("cancel stores the usage of the cancelled job", async (t) => {
    const { baseUrl } = await serveV2(t, { active: true, messages: [step(0.04)] });
    const run = cli(t, baseUrl);
    const started = await run("task", "--background", "Never finishes");
    const jobID = /background: (\S+)/.exec(started.stdout)?.[1] ?? "";
    for (let i = 0; i < 100; i++) {
      if (jsonField((await run("status", jobID, "--json")).stdout, "job", "opencodeSessionId")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal((await run("cancel", jobID)).exitCode, 0);
    const report = await run("result", jobID);
    assert.match(report.stdout, /- \*\*Status\*\*: cancelled/);
    assert.match(report.stdout, /### Usage\n\n- \*\*Cost\*\*: \$0\.04/);
    assert.equal(jsonField((await run("cost", "--json", "--days", "1")).stdout, "plugin", "costUSD"), 0.04);
  });

  it("says when the server statistics are not available", async (t) => {
    const { baseUrl } = await serveV2(t);
    const out = await cli(t, baseUrl)("cost", "--all");
    assert.equal(out.exitCode, 0, out.stderr);
    assert.match(out.stdout, /Not available: /);
  });
});
