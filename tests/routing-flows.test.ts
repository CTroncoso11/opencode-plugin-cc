import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createGitRepo } from "./helpers.mjs";
import { runCommand } from "../plugins/opencode/src/lib/process.ts";
import { field, jsonField, records, verdictText } from "./support.ts";
import { cli, serveV2, type CliRunner, type RecordedCall, type V2Fixture, type V2Options } from "./v2-fixture.mjs";

const CHEAP = { providerID: "vendor", id: "requested" };
const SMART = { providerID: "vendor", id: "model/name", variant: "high" };
const SETTINGS = ["profiles.smart=vendor/model/name#high", "escalate=smart", "routing.cheapModel=vendor/requested"];

interface Routed extends V2Fixture {
  readonly run: CliRunner;
}

async function routed(t: TestContext, fixture: V2Options = {}, settings: ReadonlyArray<string> = SETTINGS): Promise<Routed> {
  const server = await serveV2(t, fixture);
  const run = cli(t, server.baseUrl);
  for (const setting of settings) {
    const set = await run("config", "--set", setting);
    assert.equal(set.exitCode, 0, set.stderr);
  }
  return { ...server, run };
}

const modelSwitches = (calls: ReadonlyArray<RecordedCall>): unknown[] =>
  calls.filter((c) => c.path.endsWith("/model") && field(c.body, "model")).map((c) => field(c.body, "model"));

const FAIL_ONCE = `node -e "const f=require('fs');if(!f.existsSync('verified')){f.writeFileSync('verified','1');process.exit(1)}"`;

test("cheap-first runs the cheap model, and a failed verify moves up to the escalate list", async (t) => {
  const { run, calls } = await routed(t);
  const result = await run("task", "--cheap-first", "--verify", FAIL_ONCE, "Add a feature");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(modelSwitches(calls), [CHEAP, SMART]);
  assert.match(result.stdout, /\*\*Escalated From\*\*: task-/);
  const first = jsonField((await run("status", "--json")).stdout, "recent");
  assert.ok(records(first).some((job) => field(job, "routing", "tier") === "cheap"));
});

test("cheap-first that passes verify never calls the stronger model", async (t) => {
  const { run, calls } = await routed(t);
  const result = await run("task", "--cheap-first", "--verify", `node -e "0"`, "Add a feature");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(modelSwitches(calls), [CHEAP]);
  assert.match(result.stdout, /\*\*Routed\*\*: cheap: cheap-first/);
});

test("cheap-first needs --verify, a cheap model and stronger models, and --model wins", async (t) => {
  const { run } = await routed(t);
  const noVerify = await run("task", "--cheap-first", "Add a feature");
  assert.equal(noVerify.exitCode, 3);
  assert.match(noVerify.stderr, /needs --verify/);
  const withModel = await run("task", "--cheap-first", "--model", "vendor/requested", "--verify", "node -e 0", "Add a feature");
  assert.equal(withModel.exitCode, 3);
  assert.match(withModel.stderr, /leave out --model/);

  const bare = await routed(t, {}, []);
  const noModel = await bare.run("task", "--cheap-first", "--verify", "node -e 0", "Add a feature");
  assert.equal(noModel.exitCode, 3);
  assert.match(noModel.stderr, /routing\.cheapModel/);
});

test("cheap-first from the settings applies to every task with --verify, and --no-cheap-first turns it off", async (t) => {
  const { run, calls } = await routed(t, {}, [...SETTINGS, "routing.cheapFirst=true"]);
  assert.equal((await run("task", "--verify", "node -e 0", "Add a feature")).exitCode, 0);
  assert.equal((await run("task", "--no-cheap-first", "--verify", "node -e 0", "Add a feature")).exitCode, 0);
  assert.equal((await run("task", "Add a feature")).exitCode, 0);
  assert.deepEqual(modelSwitches(calls), [CHEAP]);
});

test("a rate limit moves a task to the fallback list; another failure does not", async (t) => {
  const limited = await routed(t, { onPrompt: (text) => (text.includes("did not finish") ? undefined : { error: "429 Too Many Requests", status: 429 }) }, ["profiles.smart=vendor/model/name#high", "routing.fallback=smart"]);
  const result = await limited.run("task", "Fix the bug");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /\*\*Escalated From\*\*: task-/);
  assert.deepEqual(modelSwitches(limited.calls).at(-1), SMART);

  const broken = await routed(t, { onPrompt: () => ({ error: "boom", status: 400 }) }, ["profiles.smart=vendor/model/name#high", "routing.fallback=smart"]);
  const failed = await broken.run("task", "Fix the bug");
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stdout, /\*\*Not Escalated\*\*: the failure is not a rate limit or a provider outage/);
});

test("plan-first plans with the plan model and builds the approved plan with the build model", async (t) => {
  const { run, calls } = await routed(t, {}, ["routing.planModel=vendor/requested", "routing.buildModel=vendor/model/name#high"]);
  const plan = await run("task", "--plan-first", "--background", "Add a feature");
  assert.equal(plan.exitCode, 0, plan.stderr);
  const id = /background: (\S+)/.exec(plan.stdout)?.[1];
  assert.ok(id, plan.stdout);
  const waited = await run("wait-and-result", id, "--max-wait", "20");
  assert.equal(waited.exitCode, 0, waited.stderr);
  assert.deepEqual(modelSwitches(calls), [CHEAP]);
  const built = await run("approve", id);
  assert.equal(built.exitCode, 0, built.stderr);
  assert.deepEqual(modelSwitches(calls), [CHEAP, SMART]);
});

test("a trivial task runs on the local model, other tasks keep the default", async (t) => {
  const { run, calls } = await routed(t, {}, ["routing.localModel=vendor/requested"]);
  assert.equal((await run("task", "Fix the typo in the README")).exitCode, 0);
  assert.equal((await run("task", "Rework the parser to handle nested quotes and escapes")).exitCode, 0);
  assert.deepEqual(modelSwitches(calls), [CHEAP]);
});

test("an explicit --model beats every routing rule", async (t) => {
  const { run, calls } = await routed(t, {}, ["routing.localModel=vendor/requested"]);
  assert.equal((await run("task", "--model", "vendor/model/name#high", "Fix the typo in the README")).exitCode, 0);
  assert.deepEqual(modelSwitches(calls), [SMART]);
});

test("finished runs feed adaptive routing, which then picks the model that succeeds", async (t) => {
  const { run, calls } = await routed(t, { outcome: "succeeded" }, [...SETTINGS, "routing.adaptive=true"]);
  const statsFile = path.join(run.dataDir, "routing-stats.json");
  fs.writeFileSync(statsFile, JSON.stringify({ version: 1, models: { "vendor/requested": { feature: { ok: 0, failed: 4 } }, "vendor/model/name#high": { feature: { ok: 4, failed: 0 } } } }));
  const result = await run("task", "Add a feature for exports");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(modelSwitches(calls), [SMART]);
  assert.match(result.stdout, /\*\*Routed\*\*: adaptive: vendor\/model\/name#high succeeded 100% of 4 feature tasks/);
  const recorded: unknown = JSON.parse(fs.readFileSync(statsFile, "utf8"));
  assert.deepEqual(field(recorded, "models", "vendor/model/name#high", "feature"), { ok: 5, failed: 0 });
  const stats = await run("route", "stats");
  assert.match(stats.stdout, /vendor\/model\/name#high \| feature \| 5 \| 0 \| 100%/);
});

async function dirtyRepo(t: TestContext, lines: number, file = "app.js"): Promise<string> {
  const repo = await createGitRepo(t, { files: { "app.js": "one\n" } });
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), "line\n".repeat(lines));
  await runCommand("git", ["add", file], { cwd: repo });
  return repo;
}

test("the review model follows the size and the risk of the diff", async (t) => {
  const settings = ["routing.reviewSmallModel=vendor/requested", "routing.reviewLargeModel=vendor/model/name#high", "routing.reviewLargeLines=50"];
  const small = await routed(t, {}, settings);
  const smallRun = await small.run.exec({ cwd: await dirtyRepo(t, 5) }, "review", "--wait");
  assert.equal(smallRun.exitCode, 0, smallRun.stderr);
  assert.deepEqual(modelSwitches(small.calls).at(-1), CHEAP);
  assert.match(smallRun.stdout, /\*\*Routed\*\*: review: review model for a small diff: 6 changed lines/);

  const large = await routed(t, {}, settings);
  assert.equal((await large.run.exec({ cwd: await dirtyRepo(t, 80) }, "review", "--wait")).exitCode, 0);
  assert.deepEqual(modelSwitches(large.calls).at(-1), SMART);

  const risky = await routed(t, {}, settings);
  const riskyRun = await risky.run.exec({ cwd: await dirtyRepo(t, 2, "auth/login.js") }, "review", "--wait");
  assert.equal(riskyRun.exitCode, 0, riskyRun.stderr);
  assert.deepEqual(modelSwitches(risky.calls).at(-1), SMART);
  assert.match(riskyRun.stdout, /risky path auth\/login\.js/);

  const explicit = await routed(t, {}, settings);
  assert.equal((await explicit.run.exec({ cwd: await dirtyRepo(t, 80) }, "review", "--wait", "--model", "vendor/requested")).exitCode, 0);
  assert.deepEqual(modelSwitches(explicit.calls).at(-1), CHEAP);
});

test("a review asks for a verdict, stores it and shows it in the report", async (t) => {
  const { run, calls } = await routed(t, { text: verdictText("needs-attention") });
  const result = await run.exec({ cwd: await dirtyRepo(t, 5) }, "review", "--wait", "--focus", "bugs");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /\*\*Verdict\*\*: needs-attention, 1 finding \(app\.js:3\)/);
  assert.doesNotMatch(result.stdout, /Warning/);
  const prompt = String(field(calls.find((c) => c.path.endsWith("/prompt"))?.body, "text"));
  assert.match(prompt, /tagged `verdict`/);
});

test("an adversarial review that disagrees gets a warning, unless warnDisagreement is off", async (t) => {
  const text = (prompts: number): string => (prompts <= 1 ? verdictText("approve") : verdictText("needs-attention"));
  const warned = await routed(t, { text });
  const result = await warned.run.exec({ cwd: await dirtyRepo(t, 5) }, "review", "--wait", "--adversarial", "--focus", "bugs");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /\*\*Verdict\*\*: approve, 0 findings/);
  assert.match(result.stdout, /\*\*Adversarial Verdict\*\*: needs-attention/);
  assert.match(result.stdout, /\*\*Warning\*\*: The reports disagree: one says approve, the other says needs-attention\. Both reviews already ran/);

  const quiet = await routed(t, { text }, [...SETTINGS, "routing.warnDisagreement=false"]);
  const silent = await quiet.run.exec({ cwd: await dirtyRepo(t, 5) }, "review", "--wait", "--adversarial", "--focus", "bugs");
  assert.match(silent.stdout, /\*\*Adversarial Verdict\*\*/);
  assert.doesNotMatch(silent.stdout, /Warning\*\*: The reports disagree/);
});

test("a best-of candidate runs on its own model, not on the cheap or the local one", async (t) => {
  const { run, calls } = await routed(t);
  const repo = await createGitRepo(t);
  assert.equal((await run("config", "--set", "routing.cheapFirst=true")).exitCode, 0);
  assert.equal((await run("config", "--set", "routing.localModel=vendor/requested")).exitCode, 0);
  const result = await run("best-of", "--cwd", repo, "--models", "vendor/requested,cfg/agent-model", "--verify", `node -e "0"`, "Fix the typo in the README");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(modelSwitches(calls).map((model) => field(model, "providerID")).sort(), ["cfg", "vendor"]);
});
