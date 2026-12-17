import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";

let dataDir;
let lib;
let serveV2;
let cli;
let runCommand;

const ENV_KEYS = [
  "OPENCODE_COMPANION_DATA", "OPENCODE_SERVER_URL", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME",
  "OPENCODE_COMPLETION_POLL_MS", "OPENCODE_PROMPT_TIMEOUT_MS", "OPENCODE_WATCHDOG_INTERVAL_MS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

before(async () => {
  dataDir = createTmpDir("opencode-cost");
  process.env.OPENCODE_COMPANION_DATA = dataDir;
  process.env.OPENCODE_SERVER_PASSWORD = "fixture";
  process.env.OPENCODE_SERVER_USERNAME = "opencode";
  process.env.OPENCODE_COMPLETION_POLL_MS = "10";
  process.env.OPENCODE_PROMPT_TIMEOUT_MS = "5000";
  process.env.OPENCODE_WATCHDOG_INTERVAL_MS = "0";
  ({ serveV2, cli } = await import("./v2-fixture.mjs"));
  ({ runCommand } = await import("../plugins/opencode/scripts/lib/process.mjs"));
  const scripts = "../plugins/opencode/scripts";
  lib = {
    ...await import(`${scripts}/lib/task-runner.mjs`),
    ...await import(`${scripts}/lib/tracked-jobs.mjs`),
    ...await import(`${scripts}/lib/job-control.mjs`),
    ...await import(`${scripts}/lib/state.mjs`),
    ...await import(`${scripts}/lib/limits.mjs`),
    ...await import(`${scripts}/lib/cost.mjs`),
    ...await import(`${scripts}/lib/audit.mjs`),
    ...await import(`${scripts}/lib/render.mjs`),
    ...await import(`${scripts}/lib/config.mjs`),
    ...await import(`${scripts}/lib/report-sections/cost-limits.mjs`),
  };
  await import(`${scripts}/lib/job-hooks/cost-limits.mjs`);
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  cleanupTmpDir(dataDir);
});

const step = (cost, tokens = { input: 100, output: 10, reasoning: 0, cache: { read: 900, write: 0 } }) => ({
  id: `msg_${Math.random()}`, type: "assistant", time: { created: Date.now() }, cost, tokens,
  model: { providerID: "vendor", id: "requested" }, content: [{ type: "text", text: "step" }],
});

function workspaceDir(t) {
  const dir = fs.realpathSync(createTmpDir("cost-workspace"));
  t.after(() => cleanupTmpDir(dir));
  return dir;
}

async function gitRepo(t) {
  const dir = workspaceDir(t);
  for (const args of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "T"], ["config", "core.autocrlf", "false"]]) {
    await runCommand("git", args, { cwd: dir });
  }
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
  await runCommand("git", ["add", "."], { cwd: dir });
  await runCommand("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

async function runFixtureTask(t, { workspace, flags = {}, fixture = {} }) {
  const server = await serveV2(t, fixture);
  process.env.OPENCODE_SERVER_URL = server.baseUrl;
  const request = { taskText: "Do it", agentName: "build", isWrite: true, resumeSessionId: null, model: null, flags };
  const job = lib.createJobRecord(workspace, "task", { request });
  const error = await lib.runTask(workspace, job.id, request).then(() => null, (err) => err);
  return { ...server, job: lib.findJob(workspace, job.id), error };
}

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
    assert.match(reasons[0], /^budget: job cost \$0\.20 passed the limit of \$0\.10$/);
    assert.match(reasons[2], /^budget: today's spend/);
    assert.match(reasons[3], /^size: 2 files changed/);
    assert.deepEqual(lib.limitBreaches(limits, { usage: { costUSD: 0.1, steps: 2 }, size: { files: ["a"], lines: 10 } }), []);
  });
});

describe("cost helpers", () => {
  it("formats amounts and prices cache savings from the model list", () => {
    assert.equal(lib.formatUSD(0), "$0.00");
    assert.equal(lib.formatUSD(0.0003), "$0.0003");
    assert.equal(lib.formatUSD(0.05), "$0.05");
    assert.equal(lib.formatUSD(2.5), "$2.50");
    const models = [{ providerID: "p", id: "m", cost: [{ tier: { type: "context", size: 200000 }, input: 9, output: 9, cache: { read: 9, write: 0 } }, { input: 1, output: 2, cache: { read: 0.1, write: 0 } }] }];
    const price = lib.modelPrice(models, "p/m#high");
    assert.equal(price.input, 1);
    assert.equal(lib.modelPrice(models, "p/other"), null);
    const usage = { tokens: { cacheRead: 1_000_000 } };
    assert.ok(Math.abs(lib.cacheSavingsUSD(usage, price) - 0.9) < 1e-9);
    assert.equal(lib.cacheSavingsUSD(usage, null), null);
  });

  it("splits a range into local days", () => {
    const from = new Date(2026, 0, 30).getTime();
    const days = lib.dayRanges(from, new Date(2026, 1, 2, 12).getTime());
    assert.deepEqual(days.map((d) => d.date), ["2026-01-30", "2026-01-31", "2026-02-01", "2026-02-02"]);
    assert.equal(days.at(-1).to, new Date(2026, 1, 2, 12).getTime());
  });

  it("groups audit entries by day, model and workspace", () => {
    const at = (day) => new Date(2026, 0, day, 12).toISOString();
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
    const requests = [];
    const client = {
      sessionStats: async (input) => {
        requests.push(input);
        return {
          sessions: 1, steps: 2, cost: 0.5, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          models: [{ model: { providerID: "p", id: "m", variant: "default" }, steps: 2, cost: 0.5, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }],
        };
      },
      listProjects: async () => [{ id: "prj_1", canonical: "/repo/" }, { id: "prj_2", canonical: "/other" }],
    };
    assert.deepEqual(await lib.workspaceProjects(client, "/repo"), ["prj_1"]);
    const days = lib.dayRanges(new Date(2026, 0, 1).getTime(), new Date(2026, 0, 3).getTime());
    const spend = await lib.serverSpend(client, { days, projects: ["prj_1"], timezone: "UTC" });
    assert.equal(spend.costUSD, 1);
    assert.equal(spend.sessions, 2);
    assert.deepEqual(spend.byDay.map((d) => d.key), ["2026-01-01", "2026-01-02"]);
    assert.deepEqual(spend.byModel, [{ key: "p/m", costUSD: 1, steps: 4, tokens: 4 }]);
    assert.ok(requests.every((r) => r.project === "prj_1" && r.timezone === "UTC" && r.tools === "none"));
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
    const [entry] = lib.readAudit({ workspace });
    assert.equal(entry.jobId, job.id);
    assert.equal(entry.title, "Fix it");
    assert.equal(entry.outcome, "completed");
    assert.equal(entry.costUSD, 0.25);
    assert.deepEqual(entry.files, ["a.js"]);
    assert.equal(entry.workspace, workspace);
    assert.ok(entry.durationMs >= 0);
    assert.ok(Math.abs(lib.spentSince(lib.startOfDay()) - spentBefore - 0.25) < 1e-9);
    fs.appendFileSync(lib.auditLogPath(workspace), "not json\n");
    assert.equal(lib.readAudit({ workspace }).length, 1);
  });
});

describe("report sections", () => {
  it("show usage, cache savings, limits and watchdog stops", () => {
    const job = {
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

  it("leave out empty usage and stop reasons of other packs", () => {
    assert.equal(lib.renderUsage(null), null);
    assert.equal(lib.renderUsage({ costUSD: 0, steps: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }), null);
    assert.equal(lib.renderLimits({ stopReason: "Protected path" }), null);
  });
});

describe("watchdogs", () => {
  it("--max-cost interrupts the session and keeps the usage", async (t) => {
    const workspace = workspaceDir(t);
    const { job, calls } = await runFixtureTask(t, { workspace, flags: { "max-cost": "0.10" }, fixture: { active: true, messages: [step(0.3)] } });
    assert.equal(job.status, "failed");
    assert.equal(job.stopReason, "budget: job cost $0.30 passed the limit of $0.10");
    assert.deepEqual(job.limits, { maxCostUSD: 0.1 });
    assert.equal(job.usage.costUSD, 0.3);
    assert.equal(job.model, "vendor/requested");
    assert.ok(calls.some((c) => c.path.endsWith("/interrupt")));
    const [entry] = lib.readAudit({ workspace });
    assert.equal(entry.outcome, "failed");
    assert.equal(entry.costUSD, 0.3);
    assert.match(entry.stopReason, /^budget:/);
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
    assert.match(job.stopReason, /^budget: today's spend \$\d+\.\d\d already reached the daily budget of \$1\.00$/);
    assert.equal(calls.some((c) => c.path.endsWith("/prompt")), false);
  });

  it("--max-files stops a run that changes too many files", async (t) => {
    const workspace = await gitRepo(t);
    const write = () => {
      for (const name of ["a.txt", "b.txt", "c.txt"]) fs.writeFileSync(path.join(workspace, name), "x\n");
    };
    const { job } = await runFixtureTask(t, { workspace, flags: { "max-files": "2" }, fixture: { active: true, onPrompt: write } });
    assert.equal(job.stopReason, "size: 3 files changed, more than the limit of 2");
    assert.deepEqual(job.filesChanged.files, ["a.txt", "b.txt", "c.txt"]);
  });

  it("flags limits passed by a run that finished between checks", async (t) => {
    const workspace = await gitRepo(t);
    const write = () => fs.writeFileSync(path.join(workspace, "big.txt"), "1\n2\n3\n4\n");
    process.env.OPENCODE_WATCHDOG_INTERVAL_MS = "600000";
    t.after(() => { process.env.OPENCODE_WATCHDOG_INTERVAL_MS = "0"; });
    const { job, error } = await runFixtureTask(t, { workspace, flags: { "max-lines": "3", "max-cost": "5" }, fixture: { onPrompt: write, messages: [step(0.01)] } });
    assert.equal(error, null);
    assert.equal(job.status, "completed");
    assert.deepEqual(job.limitWarnings, ["size: 4 lines changed, more than the limit of 3"]);
    assert.equal(job.usage.costUSD, 0.01);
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

    const json = JSON.parse((await run("cost", "--json", "--days", "1")).stdout);
    assert.equal(json.scope, "workspace");
    assert.equal(json.plugin.jobs, 1);
    assert.equal(json.server.costUSD, 0, "no OpenCode project matches the workspace");
    assert.ok(Math.abs(json.budget.spentTodayUSD - 0.02) < 1e-9);

    assert.equal((await run("cost", "--days", "0")).exitCode, 3);
    assert.equal((await run("cost", "--days", "2", "--since", "2026-01-01")).exitCode, 3);
    const bad = await run("task", "--max-cost", "free", "Do it");
    assert.equal(bad.exitCode, 3);
    assert.match(bad.stderr, /--max-cost needs an amount/);
  });

  it("says when the server statistics are not available", async (t) => {
    const { baseUrl } = await serveV2(t);
    const out = await cli(t, baseUrl)("cost", "--all");
    assert.equal(out.exitCode, 0, out.stderr);
    assert.match(out.stdout, /Not available: /);
  });
});
