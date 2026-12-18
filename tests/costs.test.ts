// The costs pack through the shipped companion and the job hooks.

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { valueAt } from "./core/costs-support.ts";
import { field, jsonField } from "./support.ts";
import type { cli as Cli, serveV2 as ServeV2 } from "./v2-fixture.mjs";
import type { NotifierHandle } from "../plugins/opencode/src/lib/notify.ts";

let dataDir: string;
let workspace: string;
let serveV2: typeof ServeV2;
let cli: typeof Cli;
let notifier: NotifierHandle;
const sent: string[] = [];

// Read when src/lib/opencode-server.ts loads, so every module that imports it loads below.
const load = async () => ({
  ...await import("../plugins/opencode/src/lib/task-runner.ts"),
  ...await import("../plugins/opencode/src/lib/tracked-jobs.ts"),
  ...await import("../plugins/opencode/src/lib/job-control.ts"),
  ...await import("../plugins/opencode/src/lib/config.ts"),
  ...await import("../plugins/opencode/src/lib/state.ts"),
});
let lib: Awaited<ReturnType<typeof load>>;

const ENV_KEYS = [
  "OPENCODE_COMPANION_DATA", "OPENCODE_SERVER_URL", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME",
  "OPENCODE_COMPLETION_POLL_MS", "OPENCODE_PROMPT_TIMEOUT_MS", "OPENCODE_SETTLE_TIMEOUT_MS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

before(async () => {
  dataDir = createTmpDir("opencode-costs");
  workspace = createTmpDir("costs-workspace");
  process.env["OPENCODE_COMPANION_DATA"] = dataDir;
  process.env["OPENCODE_SERVER_PASSWORD"] = "fixture";
  process.env["OPENCODE_SERVER_USERNAME"] = "opencode";
  process.env["OPENCODE_COMPLETION_POLL_MS"] = "10";
  process.env["OPENCODE_PROMPT_TIMEOUT_MS"] = "5000";
  process.env["OPENCODE_SETTLE_TIMEOUT_MS"] = "100";
  ({ serveV2, cli } = await import("./v2-fixture.mjs"));
  await import("../plugins/opencode/src/lib/job-hooks/costs.ts");
  ({ notifier } = await import("../plugins/opencode/src/lib/notify.ts"));
  notifier.send = (title, body) => {
    sent.push(`${title}: ${body}`);
    return true;
  };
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

const step = (cost: number) => ({
  id: `msg_${Math.random()}`, type: "assistant", time: { created: Date.now() }, cost,
  tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
  model: { providerID: "vendor", id: "requested" }, content: [{ type: "text", text: "step" }],
});

const FALLBACK = '[{"model":"vendor/requested","input":1,"output":4}]';

describe("costs pack: job hooks", () => {
  it("alerts when a finished job passes the weekly budget, once, counting the job's own cost", async (t) => {
    const server = await serveV2(t, { messages: [step(2)] });
    process.env["OPENCODE_SERVER_URL"] = server.baseUrl;
    lib.setConfigValue(workspace, "budgets.weeklyUSD", 3);
    lib.setConfigValue(workspace, "budgets.alertPercents", [50, 100]);
    lib.setConfigValue(workspace, "notify", true);
    const request = { taskText: "Do it", agentName: "build", isWrite: true, resumeSessionId: null, model: null, flags: {} };

    const first = lib.createJobRecord(workspace, "task", { request });
    await lib.runTask(workspace, first.id, request);
    const log = (id: string) => fs.readFileSync(lib.jobLogPath(workspace, id), "utf8");
    assert.match(log(first.id), /\[budget\] weekly budget 50% reached: \$2\.00 of \$3\.00/);
    assert.equal(sent.length, 1);
    assert.match(sent[0] ?? "", /^OpenCode budget alert: weekly budget 50% reached/);

    const second = lib.createJobRecord(workspace, "task", { request });
    await lib.runTask(workspace, second.id, request);
    assert.match(log(second.id), /\[budget\] weekly budget 100% reached: \$4\.00 of \$3\.00/);
    assert.doesNotMatch(log(second.id), /50% reached/);

    const third = lib.createJobRecord(workspace, "task", { request });
    await lib.runTask(workspace, third.id, request);
    assert.doesNotMatch(log(third.id), /\[budget\]/);
    assert.equal(sent.length, 2);
  });

  it("warns in the job log when the estimate passes estimate.warnTokens", async (t) => {
    const server = await serveV2(t, { messages: [step(0.01)] });
    process.env["OPENCODE_SERVER_URL"] = server.baseUrl;
    lib.setConfigValue(workspace, "estimate.warnTokens", 10);
    const request = { taskText: "x".repeat(400), agentName: "build", isWrite: true, resumeSessionId: null, model: null, flags: {} };
    const job = lib.createJobRecord(workspace, "task", { request });
    await lib.runTask(workspace, job.id, request);
    assert.match(fs.readFileSync(lib.jobLogPath(workspace, job.id), "utf8"), /\[estimate\] estimated input 100 tokens reaches estimate\.warnTokens 10/);
    assert.deepEqual(lib.findJob(workspace, job.id)?.["estimateWarnings"], ["estimated input 100 tokens reaches estimate.warnTokens 10"]);
  });
});

describe("costs pack: companion", () => {
  it("task --estimate and --dry-run print and start nothing", async (t) => {
    const { baseUrl, calls } = await serveV2(t, {});
    const run = cli(t, baseUrl);
    fs.writeFileSync(path.join(run.dataDir, "README.md"), "# repo\n");
    spawnSync("git", ["add", "README.md"], { cwd: run.dataDir });
    assert.equal((await run("config", "--set", `pricing.fallback=${FALLBACK}`)).exitCode, 0);
    const estimate = await run("task", "--estimate", "--model", "vendor/requested", "Rename the helper in util.ts");
    assert.equal(estimate.exitCode, 0, estimate.stderr);
    assert.match(estimate.stdout, /^## Estimate/);
    assert.match(estimate.stdout, /\*\*Model\*\*: vendor\/requested/);
    assert.match(estimate.stdout, /\*\*Cost\*\*: about \$0\.00\d+ at \$1\/M input, \$4\/M output/);

    const dry = await run("task", "--dry-run", "--model", "vendor/requested", "Rename the helper in README.md");
    assert.equal(dry.exitCode, 0, dry.stderr);
    assert.match(dry.stdout, /^## Dry run: task \(nothing was run\)/);
    assert.match(dry.stdout, /README\.md \(named in the prompt\)/);

    for (const setting of ["profiles.cheap=vendor/requested", "profiles.smart=vendor/model/name#high", "escalate=cheap,smart", "routing.cheapModel=cheap"]) {
      assert.equal((await run("config", "--set", setting)).exitCode, 0);
    }
    const routed = await run("task", "--dry-run", "--cheap-first", "--verify", "npm test", "Rework the parser");
    assert.equal(routed.exitCode, 0, routed.stderr);
    assert.match(routed.stdout, /\(vendor\/requested\)\n {2}- model chosen by: routing cheap, profile cheap/);
    assert.match(routed.stdout, /if it fails: smart \(vendor\/model\/name#high\)/);
    const refused = await run("task", "--dry-run", "--model", "nope", "Rework the parser");
    assert.equal(refused.exitCode, 3);
    assert.match(refused.stderr, /Unknown model or profile "nope"/);

    assert.equal(calls.filter((call) => call.method === "POST").length, 0, "no session or prompt was sent");
    const status: unknown = JSON.parse((await run("status", "--json")).stdout);
    assert.deepEqual([field(status, "running"), field(status, "recent"), field(status, "latestFinished")], [[], [], null]);
    const none = await run("task", "--estimate");
    assert.equal(none.exitCode, 3);
  });

  it("costs subcommands run through the launcher", async (t) => {
    const { baseUrl } = await serveV2(t, {});
    const run = cli(t, baseUrl, { ANTHROPIC_ADMIN_KEY: "", OPENAI_ADMIN_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" });
    assert.equal((await run("costs")).exitCode, 3);
    assert.match((await run("costs", "nope")).stderr, /costs needs a subcommand: estimate, dry-run, budget, report, wizard, batch, billing/);

    const estimate = await run("costs", "estimate", "--json", "hello");
    assert.equal(estimate.exitCode, 0, estimate.stderr);
    assert.equal(jsonField(estimate.stdout, "kind"), "task");

    const set = await run("costs", "budget", "--set-weekly", "5", "--json");
    assert.equal(set.exitCode, 0, set.stderr);
    const stored: unknown = JSON.parse(set.stdout);
    assert.equal(valueAt(stored, "statuses", 0, "limitUSD"), 5);
    assert.match((await run("costs", "budget")).stdout, /\*\*Weekly\*\* \(since \d{4}-\d{2}-\d{2}\): \$0\.00 of \$5\.00/);

    const csv = await run("costs", "report", "--csv", "--by", "model,week");
    assert.equal(csv.exitCode, 0, csv.stderr);
    assert.equal(csv.stdout.trim(), "model,week,cost_usd,jobs,tokens");

    const billing = await run("costs", "billing");
    assert.equal(billing.exitCode, 0, billing.stderr);
    assert.match(billing.stdout, /\*\*anthropic\*\*: not available/);

    const batch = await run("costs", "batch", "submit", "--kind", "review", "--model", "anthropic/claude-x");
    assert.equal(batch.exitCode, 1);
    assert.match(batch.stderr, /Batch is not available: batch is off/);
    assert.equal((await run("costs", "wizard", "--apply", "cheap")).exitCode, 3);
  });
});
