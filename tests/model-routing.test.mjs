import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { describe, it, test } from "node:test";
import { parseArgs } from "../plugins/opencode/scripts/lib/args.mjs";
import {
  escalationBlocker, escalationChain, escalationPrompt, nextEscalation,
} from "../plugins/opencode/scripts/lib/model-routing.mjs";
import { catalog, formatPrice, formatTokens } from "../plugins/opencode/scripts/commands/models.mjs";
import { runCommand } from "../plugins/opencode/scripts/lib/process.mjs";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { cli, serveV2 } from "./v2-fixture.mjs";

const config = {
  profiles: { cheap: "vendor/cheap", smart: "vendor/smart#high", review: "vendor/review" },
  escalate: ["cheap", "smart"],
};

describe("escalation chain", () => {
  it("reads an optional-value flag without eating the next word", () => {
    const schema = { optionalValueOptions: ["escalate"] };
    assert.deepEqual(parseArgs(["--escalate", "fix it"], schema), { options: { escalate: true }, positional: ["fix it"] });
    assert.deepEqual(parseArgs(["--escalate=cheap,smart", "go"], schema), { options: { escalate: "cheap,smart" }, positional: ["go"] });
  });

  it("uses the config list, or the flag's own profiles and models", () => {
    assert.deepEqual(escalationChain(true, config).map((s) => s.model), ["vendor/cheap", "vendor/smart#high"]);
    assert.deepEqual(escalationChain("review, other/model", config), [
      { ref: "review", model: "vendor/review", profile: "review" },
      { ref: "other/model", model: "other/model", profile: null },
    ]);
    assert.throws(() => escalationChain("nope", config), /"nope", which is not a profile/);
    assert.throws(() => escalationChain(true, { ...config, escalate: [] }), /needs profiles to try/);
  });

  it("steps to the next untried model after the current profile", () => {
    const chain = escalationChain("cheap,smart,review", config);
    assert.equal(nextEscalation(chain, { profile: "cheap", model: "vendor/cheap" }).profile, "smart");
    assert.equal(nextEscalation(chain, { profile: null, model: "vendor/smart#high" }).profile, "review");
    assert.equal(nextEscalation(chain, { profile: null, model: "cfg/agent-model" }).profile, "cheap");
    assert.equal(nextEscalation(chain, { profile: "review", model: "vendor/review" }), null);
    assert.equal(nextEscalation(chain, { profile: null, model: "x/y" }, ["vendor/cheap"]).profile, "smart");
  });

  it("does not retry cancelled, unstarted or budget-stopped jobs, but retries failed verification", () => {
    const base = { status: "failed", opencodeSessionId: "ses_1" };
    assert.equal(escalationBlocker(base), null);
    assert.match(escalationBlocker({ ...base, status: "cancelled" }), /cancelled/);
    assert.match(escalationBlocker({ ...base, opencodeSessionId: null }), /never reached OpenCode/);
    assert.match(escalationBlocker({ ...base, stopReason: "stopped: budget" }), /stopped: budget/);
    assert.equal(escalationBlocker({ ...base, stopReason: "verify failed", verify: { passed: false } }), null);
  });

  it("tells the next model what failed and repeats the original task", () => {
    const prompt = escalationPrompt(
      { model: "vendor/cheap", errorMessage: "tests failed", verify: { cmd: "npm test", passed: false, output: "1 failing" } },
      { taskText: "retry text", originalTaskText: "Fix the bug" },
      "vendor/smart#high",
    );
    assert.match(prompt, /attempt with vendor\/cheap did not finish this task: tests failed/);
    assert.match(prompt, /`npm test` failed:\n```\n1 failing\n```/);
    assert.match(prompt, /You now run as vendor\/smart#high/);
    assert.ok(prompt.endsWith("Original task:\n\nFix the bug"));
  });
});

describe("model catalog", () => {
  const models = [
    { id: "b", providerID: "p", name: "B", enabled: true, type: "chat", status: "active", limit: { context: 1_048_576, output: 32_000 }, cost: [{ input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } }], variants: [{ id: "high" }] },
    { id: "a", providerID: "p", name: "A", enabled: true, type: "chat", status: "active", limit: { context: 200_000, output: 8_000 }, cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }], variants: [] },
    { id: "old", providerID: "q", name: "Old", enabled: true, status: "deprecated", variants: [] },
    { id: "off", providerID: "q", name: "Off", enabled: false, variants: [] },
    { id: "emb", providerID: "q", name: "Embed", enabled: true, type: "embedding", variants: [] },
  ];

  it("lists enabled chat models with prices, limits and the profiles that use them", () => {
    const rows = catalog(models, { profiles: { cheap: "p/b#high" }, serverDefault: "p/a" });
    assert.deepEqual(rows.map((r) => r.model), ["p/a", "p/b"]);
    assert.deepEqual(rows[0].usedAs, ["server default"]);
    assert.deepEqual(rows[1].usedAs, ["profile cheap"]);
    assert.equal(formatTokens(rows[1].context), "1M");
    assert.equal(formatTokens(rows[0].context), "200K");
    assert.equal(formatPrice(rows[1].price), "$0.15 / $0.6 / $0.003");
    assert.equal(formatPrice(rows[0].price), "free");
    assert.equal(formatPrice(null), "?");
  });

  it("filters by provider and text, and --all keeps every model", () => {
    assert.equal(catalog(models, { all: true }).length, 5);
    assert.deepEqual(catalog(models, { all: true, provider: "q", search: "EMB" }).map((r) => r.model), ["q/emb"]);
  });
});

async function profiled(t, fixture = {}) {
  const server = await serveV2(t, fixture);
  const run = cli(t, server.baseUrl);
  for (const setting of ["profiles.cheap=vendor/requested", "profiles.smart=vendor/model/name#high", "escalate=cheap,smart"]) {
    const set = await run("config", "--set", setting);
    assert.equal(set.exitCode, 0, set.stderr);
  }
  return { ...server, run };
}

const modelSwitches = (calls) => calls.filter((c) => c.path.endsWith("/model") && c.body?.model).map((c) => c.body.model);

test("--model and commandModels accept profile names", async (t) => {
  const { run, calls } = await profiled(t);
  assert.equal((await run("config", "--set", "commandModels.task=smart")).exitCode, 0);

  const routed = await run("task", "Reply");
  assert.equal(routed.exitCode, 0, routed.stderr);
  assert.match(routed.stdout, /\*\*Profile\*\*: smart \(config commandModels\.task\)/);
  const direct = await run("task", "--model", "cheap", "Reply");
  assert.equal(direct.exitCode, 0, direct.stderr);
  assert.match(direct.stdout, /\*\*Profile\*\*: cheap \(--model\)/);
  assert.deepEqual(modelSwitches(calls), [
    { providerID: "vendor", id: "model/name", variant: "high" },
    { providerID: "vendor", id: "requested" },
  ]);

  const shown = JSON.parse((await run("config", "--json")).stdout);
  assert.deepEqual(shown.routing.find((r) => r.command === "task"), {
    command: "task", model: "vendor/model/name#high", source: "config commandModels.task", profile: "smart",
  });
  assert.equal(shown.routing.find((r) => r.command === "review").source, "agent default");
});

test("config --set checks models against the server", async (t) => {
  const { run } = await profiled(t);
  const bad = await run("config", "--set", "profiles.fast=vendor/missing");
  assert.equal(bad.exitCode, 3);
  assert.match(bad.stderr, /Unknown model "vendor\/missing"/);
  const text = await run("config");
  assert.match(text.stdout, /### Model routing/);
  assert.match(text.stdout, /- cheap = vendor\/requested/);
  assert.match(text.stdout, /Escalate list: cheap -> smart/);
});

test("--escalate retries a failed task with the next profile in the same session", async (t) => {
  const prompts = [];
  const { run, calls } = await profiled(t, {
    outcome: (n) => (n === 1 ? "failed" : "succeeded"),
    onPrompt: (text) => prompts.push(text),
  });
  const result = await run("task", "--model", "cheap", "--escalate", "Fix the bug");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /\*\*Profile\*\*: smart \(escalation\)/);
  assert.match(result.stdout, /\*\*Escalated From\*\*: task-/);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /did not finish this task/);
  assert.ok(prompts[1].endsWith("Fix the bug"));
  assert.deepEqual(modelSwitches(calls).at(-1), { providerID: "vendor", id: "model/name", variant: "high" });
  assert.equal(calls.filter((c) => c.path === "/api/session" && c.method === "POST").length, 1);

  const status = JSON.parse((await run("status", "--json")).stdout);
  const jobs = [...status.running, ...(status.latestFinished ? [status.latestFinished] : []), ...status.recent];
  const parent = jobs.find((j) => j.status === "failed");
  assert.ok(parent);
  const parentReport = await run("result", parent.id);
  assert.match(parentReport.stdout, /\*\*Escalated To\*\*: task-\S+ \(profile smart, vendor\/model\/name#high\)/);
});

test("--escalate stops when the list ends, and wait-and-result follows a background chain", async (t) => {
  const { run } = await profiled(t, { outcome: "failed" });
  const result = await run("task", "--model", "cheap", "--escalate", "Fix the bug");
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, /\*\*Not Escalated\*\*: no profile left in the escalate list/);

  const started = await run("task", "--background", "--model", "cheap", "--escalate=smart", "Fix it");
  assert.equal(started.exitCode, 0, started.stderr);
  const jobID = started.stdout.match(/background: (\S+)/)[1];
  const waited = await run("wait-and-result", jobID, "--max-wait", "20");
  assert.equal(waited.exitCode, 1);
  assert.match(waited.stdout, new RegExp(`\\*\\*Escalated From\\*\\*: ${jobID}`));
});

test("--escalate needs a list of profiles", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  const missing = await run("task", "--escalate", "Fix");
  assert.equal(missing.exitCode, 3);
  assert.match(missing.stderr, /needs profiles to try/);
  const unknown = await run("task", "--escalate=nope", "Fix");
  assert.equal(unknown.exitCode, 3);
  assert.match(unknown.stderr, /"nope", which is not a profile/);
});

test("models lists the server's models with the profiles that use them", async (t) => {
  const { run } = await profiled(t);
  const json = JSON.parse((await run("models", "--json", "--provider", "vendor")).stdout);
  assert.deepEqual(json.models.map((m) => m.model), ["vendor/model/name", "vendor/requested"]);
  assert.deepEqual(json.models[0].usedAs, ["profile smart"]);
  assert.equal(json.serverDefault, null);
  const text = await run("models", "--search", "requested");
  assert.equal(text.exitCode, 0, text.stderr);
  assert.match(text.stdout, /\| vendor\/requested \| requested \| \? \| \? \| \? \| high \| profile cheap \|/);
  assert.match(text.stdout, /### Model routing/);
});

test("the stop review gate uses the gate's command model", async (t) => {
  const { run, baseUrl, calls } = await profiled(t, { text: "ALLOW: fine" });
  const workspace = createTmpDir("opencode-gate");
  t.after(() => cleanupTmpDir(workspace));
  assert.equal((await run("config", "--cwd", workspace, "--scope", "workspace", "--set", "commandModels.gate=cheap")).exitCode, 0);
  const env = { ...process.env, OPENCODE_SERVER_URL: baseUrl, OPENCODE_SERVER_PASSWORD: "fixture", OPENCODE_COMPANION_DATA: run.dataDir, OPENCODE_COMPLETION_POLL_MS: "10" };
  const enable = `import { updateState } from ${JSON.stringify(pathToFileURL(path.resolve("plugins/opencode/scripts/lib/state.mjs")).href)};
updateState(process.argv[1], (state) => { state.config = { reviewGate: true }; });`;
  await runCommand(process.execPath, ["--input-type=module", "-e", enable, workspace], { env });
  const gate = await runCommand(process.execPath, [path.resolve("plugins/opencode/scripts/stop-review-gate-hook.mjs")], {
    cwd: workspace, env, input: JSON.stringify({ cwd: workspace, last_assistant_message: "Done." }),
  });
  assert.equal(gate.exitCode, 0, gate.stderr);
  assert.equal(gate.stdout, "");
  assert.deepEqual(modelSwitches(calls), [{ providerID: "vendor", id: "requested" }]);
});
