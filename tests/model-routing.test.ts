import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { describe, it, test, type TestContext } from "node:test";
import { parseArgs } from "../plugins/opencode/src/lib/args.ts";
import {
  escalationBlocker, escalationChain, escalationPrompt, nextEscalation, noEscalationReason, remainingLimits,
} from "../plugins/opencode/src/lib/model-routing.ts";
import { type ListedModel } from "../plugins/opencode/src/lib/opencode-server.ts";
import { listModelsSettled, validateModel } from "./promise-api/opencode.ts";
import { usageError } from "../plugins/opencode/src/lib/errors.ts";
import { catalog, formatPrice, formatTokens } from "../plugins/opencode/src/core/commands/models.ts";
import type { ModelEntry } from "../plugins/opencode/src/core/domain/models.ts";
import { runCommand } from "./promise-api/process.ts";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { cli, serveV2, type CliRunner, type RecordedCall, type V2Fixture, type V2Options } from "./v2-fixture.mjs";
import { field, jsonField, records, storedJobs, useDataDir, waitFor } from "./support.ts";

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
    assert.equal(nextEscalation(chain, { profile: "cheap", model: "vendor/cheap" })?.profile, "smart");
    assert.equal(nextEscalation(chain, { profile: null, model: "vendor/smart#high" })?.profile, "review");
    assert.equal(nextEscalation(chain, { profile: null, model: "cfg/agent-model" })?.profile, "cheap");
    assert.equal(nextEscalation(chain, { profile: "review", model: "vendor/review" }), null);
    assert.equal(nextEscalation(chain, { profile: null, model: "x/y" }, ["vendor/cheap"])?.profile, "smart");
  });

  it("says why no step is left", () => {
    const reversed = escalationChain("smart,cheap", config);
    assert.equal(nextEscalation(reversed, { profile: "cheap", model: "vendor/cheap" }), null);
    assert.equal(noEscalationReason(reversed, { profile: "cheap", model: "vendor/cheap" }), "no untried profile after cheap in the escalate list (smart, cheap)");
    assert.equal(noEscalationReason(reversed, { profile: null, model: "x/y" }), "every profile in the escalate list (smart, cheap) was tried");
  });

  it("does not retry cancelled, unstarted or budget-stopped jobs, but retries failed verification", () => {
    const base = { status: "failed", opencodeSessionId: "ses_1" };
    assert.equal(escalationBlocker(base), null);
    assert.match(escalationBlocker({ ...base, status: "cancelled" }) ?? "", /cancelled/);
    assert.match(escalationBlocker({ ...base, opencodeSessionId: null }) ?? "", /never reached OpenCode/);
    assert.match(escalationBlocker({ ...base, stopReason: "stopped: budget" }) ?? "", /stopped: budget/);
    assert.equal(escalationBlocker({ ...base, stopReason: "verify failed", verify: { passed: false } }), null);
  });

  it("does not retry failures another model cannot fix", () => {
    const base = { status: "failed", opencodeSessionId: "ses_1" };
    assert.equal(escalationBlocker(base, new Error("model overloaded")), null);
    assert.match(escalationBlocker(base, Object.assign(new Error("secret found"), { beforePrompt: true })) ?? "", /before the prompt was sent: secret found/);
    assert.match(escalationBlocker(base, usageError("bad --file")) ?? "", /request is not valid: bad --file/);
    assert.match(escalationBlocker(base, new Error("OpenCode needs permission for edit: /etc/hosts. Configure a narrow allow rule.")) ?? "", /needs a permission/);
  });

  it("gives the next attempt only what the chain has left of --max-cost and --max-steps", () => {
    const flags = { escalate: true, "max-cost": "1", "max-steps": "30" };
    assert.deepEqual(remainingLimits(flags, null), { flags, exhausted: null });
    assert.deepEqual(remainingLimits(flags, { costUSD: 0.25, steps: 10 }).flags, { escalate: true, "max-cost": "0.75", "max-steps": "20" });
    assert.match(remainingLimits(flags, { costUSD: 1.2, steps: 3 }).exhausted ?? "", /whole --max-cost \(1\.2 of 1 USD\)/);
    assert.match(remainingLimits({ "max-steps": "5" }, { costUSD: 0, steps: 5 }).exhausted ?? "", /--max-steps/);
    assert.deepEqual(remainingLimits({ escalate: true }, { costUSD: 9, steps: 9 }), { flags: { escalate: true }, exhausted: null });
    assert.deepEqual(remainingLimits({ escalate: true }, { costUSD: 0.5, steps: 1 }, { "max-cost": 2 }).flags, { escalate: true, "max-cost": "1.5" });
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
  const models: ModelEntry[] = [
    { id: "b", providerID: "p", name: "B", enabled: true, type: "chat", status: "active", limit: { context: 1_048_576, output: 32_000 }, cost: [{ input: 0.15, output: 0.6, cache: { read: 0.003 } }], variants: [{ id: "high" }] },
    { id: "a", providerID: "p", name: "A", enabled: true, type: "chat", status: "active", limit: { context: 200_000, output: 8_000 }, cost: [{ input: 0, output: 0, cache: { read: 0 } }], variants: [] },
    { id: "old", providerID: "q", name: "Old", enabled: true, status: "deprecated", variants: [] },
    { id: "off", providerID: "q", name: "Off", enabled: false, variants: [] },
    { id: "emb", providerID: "q", name: "Embed", enabled: true, type: "embedding", variants: [] },
  ];

  it("lists enabled chat models with prices, limits and the profiles that use them", () => {
    const rows = catalog(models, { profiles: { cheap: "p/b#high" }, serverDefault: "p/a" });
    const [first, second] = rows;
    assert.ok(first && second);
    assert.deepEqual(rows.map((r) => r.model), ["p/a", "p/b"]);
    assert.deepEqual(first.usedAs, ["server default"]);
    assert.deepEqual(second.usedAs, ["profile cheap"]);
    assert.equal(formatTokens(second.context), "1M");
    assert.equal(formatTokens(first.context), "200K");
    assert.equal(formatPrice(second.price), "$0.15 / $0.6 / $0.003");
    assert.equal(formatPrice(first.price), "free");
    assert.equal(formatPrice(null), "?");
  });

  it("filters by provider and text, and --all keeps every model", () => {
    assert.equal(catalog(models, { all: true }).length, 5);
    assert.deepEqual(catalog(models, { all: true, provider: "q", search: "EMB" }).map((r) => r.model), ["q/emb"]);
    assert.equal(catalog(models, { all: true, search: "emb" })[0]?.type, "embedding");
  });
});

describe("model list of a folder the server is still loading", () => {
  type ListInput = { readonly types?: ReadonlyArray<string> | undefined } | undefined;
  const model = (providerID: string, id: string): ListedModel => ({ providerID, id });
  const answers = (...lists: ReadonlyArray<ReadonlyArray<ListedModel>>) => {
    const calls: ListInput[] = [];
    return {
      calls,
      listModels: async (input?: ListInput) => {
        calls.push(input);
        return { data: lists[Math.min(calls.length - 1, lists.length - 1)] ?? [] };
      },
    };
  };
  const partial = [model("p", "a")];
  const full = [model("p", "a"), model("q", "b")];

  it("waits until the list stops changing", async () => {
    const client = answers([], partial, full, full);
    assert.deepEqual(await listModelsSettled(client, { types: ["chat", "image"] }), { data: full, settled: true });
    assert.equal(client.calls.length, 4);
    assert.deepEqual(client.calls[0], { types: ["chat", "image"] });
  });

  it("checks a model missing from a partial list again, and reports an unreadable list", async () => {
    assert.equal(await validateModel(answers(partial, full, full), "q/b"), true);
    assert.equal(await validateModel(answers(partial), "p/a"), true);
    await assert.rejects(validateModel(answers([], full, full), "q/missing"), /Provider "q" has no model "missing"/);
    assert.equal(await validateModel(answers([]), "q/b"), false);
  });
});

interface Profiled extends V2Fixture {
  readonly run: CliRunner;
}

async function profiled(t: TestContext, fixture: V2Options = {}, env: Readonly<Record<string, string>> = {}): Promise<Profiled> {
  const server = await serveV2(t, fixture);
  const run = cli(t, server.baseUrl, env);
  for (const setting of ["profiles.cheap=vendor/requested", "profiles.smart=vendor/model/name#high", "escalate=cheap,smart"]) {
    const set = await run("config", "--set", setting);
    assert.equal(set.exitCode, 0, set.stderr);
  }
  return { ...server, run };
}

const modelSwitches = (calls: ReadonlyArray<RecordedCall>): unknown[] =>
  calls.filter((c) => c.path.endsWith("/model") && field(c.body, "model")).map((c) => field(c.body, "model"));

/** The job ID a background start printed. */
function backgroundId(stdout: string): string {
  const id = /background: (\S+)/.exec(stdout)?.[1];
  assert.ok(id, stdout);
  return id;
}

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

  const routing = records(jsonField((await run("config", "--json")).stdout, "routing"));
  assert.deepEqual(routing.find((r) => r["command"] === "task"), {
    command: "task", model: "vendor/model/name#high", source: "config commandModels.task", profile: "smart",
  });
  assert.equal(routing.find((r) => r["command"] === "review")?.["source"], "agent default");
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
  const prompts: string[] = [];
  const { run, calls } = await profiled(t, {
    outcome: (n) => (n === 1 ? "failed" : "succeeded"),
    onPrompt: (text) => prompts.push(text),
  });
  const result = await run("task", "--model", "cheap", "--escalate", "Fix the bug");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /\*\*Profile\*\*: smart \(escalation\)/);
  assert.match(result.stdout, /\*\*Escalated From\*\*: task-/);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1] ?? "", /did not finish this task/);
  assert.ok(prompts[1]?.endsWith("Fix the bug"));
  assert.deepEqual(modelSwitches(calls).at(-1), { providerID: "vendor", id: "model/name", variant: "high" });
  assert.equal(calls.filter((c) => c.path === "/api/session" && c.method === "POST").length, 1);

  assert.match(result.stdout, /\*\*Chain\*\*: 2 attempts, \$0, 1 steps/);

  const status: unknown = JSON.parse((await run("status", "--json")).stdout);
  const latest = field(status, "latestFinished");
  const jobs = [...records(field(status, "running")), ...records([latest]), ...records(field(status, "recent"))];
  const parent = jobs.find((j) => j["status"] === "failed");
  const child = jobs.find((j) => j["status"] === "completed");
  assert.ok(parent && child);
  const parentId = String(parent["id"]);
  const childId = String(child["id"]);
  const statusText = (await run("status")).stdout;
  assert.match(statusText, new RegExp(`${parentId}\\*\\* \\(task\\) — failed — .* — escalated to ${childId}`));
  assert.match(statusText, new RegExp(`${childId}\\*\\* \\(task\\) — completed — .* — retry of ${parentId}`));
  const followed = await run("result", parentId);
  assert.equal(followed.exitCode, 0, followed.stderr);
  assert.match(followed.stdout, new RegExp(`## Job: ${childId}`));
  const parentStatus = await run("status", parentId);
  assert.match(parentStatus.stdout, /escalated to task-/);
});

test("--escalate stops when the list ends, and wait-and-result follows a background chain", async (t) => {
  const { run } = await profiled(t, { outcome: "failed" });
  const result = await run("task", "--model", "cheap", "--escalate", "Fix the bug");
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, /\*\*Not Escalated\*\*: no untried profile after smart in the escalate list \(cheap, smart\)/);

  const started = await run("task", "--background", "--model", "cheap", "--escalate=smart", "Fix it");
  assert.equal(started.exitCode, 0, started.stderr);
  const jobID = backgroundId(started.stdout);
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
  const spaced = await run("task", "--escalate", "cheap,vendor/model#high", "Fix");
  assert.equal(spaced.exitCode, 3);
  assert.match(spaced.stderr, /only as --escalate=cheap,vendor\/model#high/);
});

test("--model with an unknown profile lists the profiles", async (t) => {
  const { run } = await profiled(t);
  for (const command of ["task", "review"]) {
    const bad = await run(command, "--model", "nope", ...(command === "task" ? ["Fix"] : []));
    assert.equal(bad.exitCode, 3);
    assert.match(bad.stderr, /Unknown model or profile "nope" \(--model\)\. .* Profiles: cheap, smart\./);
  }
});

test("cancel with the first task ID stops the running retry of an --escalate chain", async (t) => {
  const { run, calls } = await profiled(t, { outcome: (n) => (n === 1 ? "failed" : "succeeded"), active: (n) => n >= 2 }, { OPENCODE_PROMPT_TIMEOUT_MS: "600000" });
  useDataDir(t, run.dataDir);
  const started = await run("task", "--background", "--model", "cheap", "--escalate", "Fix it");
  assert.equal(started.exitCode, 0, started.stderr);
  const rootID = backgroundId(started.stdout);
  const workspace = /^Workspace: (.+?)\r?$/m.exec(started.stdout)?.[1] ?? "";
  const retry = () => storedJobs(workspace).find((job) => field(job, "routing", "from") === rootID);
  const prompts = () => calls.filter((call) => call.path.endsWith("/prompt")).length;
  await waitFor("the prompt of the retry", () => retry()?.["status"] === "running" && prompts() === 2, 45_000);
  const retryID = String(retry()?.id);
  const waited = await run("wait-and-result", rootID, "--max-wait", "1");
  assert.equal(waited.exitCode, 2, waited.stdout);
  assert.equal(jsonField(waited.stdout, "task_id"), retryID);
  const pending = await run("result", rootID);
  assert.equal(pending.exitCode, 2);
  assert.match(pending.stderr, new RegExp(`Job ${retryID} \\(retry of ${rootID}\\) is still running`));

  const cancelled = await run("cancel", rootID);
  assert.equal(cancelled.exitCode, 0, cancelled.stderr);
  assert.match(cancelled.stdout, new RegExp(`Cancelled job: ${retryID}`));
  const report = await run("result", rootID);
  assert.match(report.stdout, new RegExp(`## Job: ${retryID}[\\s\\S]*\\*\\*Status\\*\\*: cancelled`));
  const again = await run("cancel", rootID);
  assert.match(again.stdout, new RegExp(`Job ${retryID} \\(the last attempt of ${rootID}\\) is already cancelled`));
});

test("models lists the server's models with the profiles that use them", async (t) => {
  const { run } = await profiled(t);
  const json = (await run("models", "--json", "--provider", "vendor")).stdout;
  const listed = records(jsonField(json, "models"));
  assert.deepEqual(listed.map((m) => m["model"]), ["vendor/model/name", "vendor/requested"]);
  assert.deepEqual(listed[0]?.["usedAs"], ["profile smart"]);
  assert.equal(jsonField(json, "serverDefault"), null);
  const text = await run("models", "--search", "requested");
  assert.equal(text.exitCode, 0, text.stderr);
  assert.match(text.stdout, /\| vendor\/requested \| requested \| \? \| \? \| \? \| high \| profile cheap \|/);
  assert.match(text.stdout, /### Model routing/);
});

const stateModule = JSON.stringify(pathToFileURL(path.resolve("plugins/opencode/src/lib/state.ts")).href);

async function runGate(t: TestContext, run: CliRunner, baseUrl: string, settings: ReadonlyArray<string>) {
  const workspace = createTmpDir("opencode-gate");
  t.after(() => cleanupTmpDir(workspace));
  for (const setting of settings) {
    const set = await run("config", "--cwd", workspace, "--scope", "workspace", "--set", setting);
    assert.equal(set.exitCode, 0, set.stderr);
  }
  const env = { ...process.env, OPENCODE_SERVER_URL: baseUrl, OPENCODE_SERVER_PASSWORD: "fixture", OPENCODE_COMPANION_DATA: run.dataDir, OPENCODE_COMPLETION_POLL_MS: "10", OPENCODE_PLUGIN_MODEL: "env/model" };
  const enable = `import { updateState } from ${stateModule};
updateState(process.argv[1], (state) => { state.config = { reviewGate: true }; });`;
  await runCommand(process.execPath, ["--input-type=module", "-e", enable, workspace], { env });
  return { workspace, env, gate: () => runCommand(process.execPath, [path.resolve("plugins/opencode/src/stop-review-gate-hook.ts")], {
    cwd: workspace, env, input: JSON.stringify({ cwd: workspace, last_assistant_message: "Done." }),
  }) };
}

test("the stop review gate uses gate.model, then commandModels.gate, and never the task default", async (t) => {
  const { run, baseUrl, calls } = await profiled(t, { text: "ALLOW: fine" });
  const { gate } = await runGate(t, run, baseUrl, ["commandModels.gate=cheap", "gate.model=smart", "defaultModel=cheap"]);
  const allowed = await gate();
  assert.equal(allowed.exitCode, 0, allowed.stderr);
  assert.equal(allowed.stdout, "");
  assert.deepEqual(modelSwitches(calls), [{ providerID: "vendor", id: "model/name", variant: "high" }]);

  const plain = await runGate(t, run, baseUrl, ["defaultModel=cheap"]);
  assert.equal((await plain.gate()).exitCode, 0);
  assert.deepEqual(modelSwitches(calls).at(-1), { providerID: "cfg", id: "agent-model" }, "without a gate model the plan agent's model reviews");
});

test("a gate model the server cannot use does not block the stop", async (t) => {
  const { run, baseUrl, calls } = await profiled(t, { text: "ALLOW: fine" });
  const { gate, workspace, env } = await runGate(t, run, baseUrl, ["gate.model=vendor/requested"]);
  const drop = `import { updateState } from ${stateModule};
updateState(process.argv[1], (state) => { state.settings.gate.model = "vendor/removed"; });`;
  await runCommand(process.execPath, ["--input-type=module", "-e", drop, workspace], { env });
  const allowed = await gate();
  assert.equal(allowed.exitCode, 0, allowed.stderr);
  assert.equal(allowed.stdout, "");
  assert.match(allowed.stderr, /gate model vendor\/removed \(config gate\.model\) is not available: Unknown model "vendor\/removed"/);
  assert.deepEqual(modelSwitches(calls), [{ providerID: "cfg", id: "agent-model" }]);
});

test("models --all asks the server for every model type", async (t) => {
  const { run, calls } = await profiled(t);
  assert.equal((await run("models", "--all", "--json")).exitCode, 0);
  const typed = calls.filter((c) => c.path === "/api/model").map((c) => c.query.getAll("types").join(",") || c.query.get("types"));
  assert.ok(typed.some((types) => types?.includes("embedding") && types.includes("chat")), JSON.stringify(typed));
});
