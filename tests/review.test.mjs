import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { cli, runStopHook, serveV2 } from "./v2-fixture.mjs";
import { runCommand } from "../plugins/opencode/scripts/lib/process.mjs";
import { updateState, loadState } from "../plugins/opencode/scripts/lib/state.mjs";
import { setConfigValue, GLOBAL_SCOPE } from "../plugins/opencode/scripts/lib/config.mjs";
import {
  addUsage, adversarialModel, buildAdversarialPrompt, buildReviewPrompt, renderReview, resolveReviewTarget,
  reviewCacheKey, readReviewCache, writeReviewCache, usesNativeReview,
} from "../plugins/opencode/scripts/lib/review.mjs";
import { emptyUsage } from "../plugins/opencode/scripts/lib/usage.mjs";

async function gitRepo(t, branch = "main") {
  const dir = createTmpDir("opencode-review-repo");
  t.after(() => cleanupTmpDir(dir));
  for (const args of [["init", "-q", "-b", branch], ["config", "user.email", "t@t"], ["config", "user.name", "T"], ["config", "core.autocrlf", "false"]]) {
    await runCommand("git", args, { cwd: dir });
  }
  fs.writeFileSync(path.join(dir, "app.js"), "export const one = 1;\n");
  await runCommand("git", ["add", "."], { cwd: dir });
  await runCommand("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return fs.realpathSync(dir);
}

function withDataDir(t) {
  const dataDir = createTmpDir("opencode-review-data");
  const previous = process.env.OPENCODE_COMPANION_DATA;
  process.env.OPENCODE_COMPANION_DATA = dataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCODE_COMPANION_DATA;
    else process.env.OPENCODE_COMPANION_DATA = previous;
    cleanupTmpDir(dataDir);
  });
  return dataDir;
}

const fakeClient = ({ status = [], base = null } = {}) => ({
  vcsStatus: async () => status,
  vcsBase: async () => {
    if (base instanceof Error) throw base;
    return base;
  },
});

const commandCalls = (calls) => calls.filter((c) => c.path.endsWith("/command"));
const promptCalls = (calls) => calls.filter((c) => c.path.endsWith("/prompt"));

test("review target: explicit base, staged, dirty tree and base branch", async (t) => {
  const repo = await gitRepo(t, "feature");
  assert.deepEqual(await resolveReviewTarget(fakeClient(), repo, { base: "develop" }),
    { kind: "branch", label: "branch diff against develop", commandText: "develop", base: "develop" });
  assert.equal((await resolveReviewTarget(fakeClient(), repo, { scope: "staged" })).kind, "staged");
  assert.equal((await resolveReviewTarget(fakeClient({ status: [{ file: "a" }] }), repo, {})).kind, "working-tree");
  const branch = await resolveReviewTarget(fakeClient({ base: { name: "main" } }), repo, { scope: "branch" });
  assert.equal(branch.commandText, "main");
  assert.equal(branch.note, undefined);

  fs.writeFileSync(path.join(repo, "new.js"), "x\n");
  const local = await resolveReviewTarget(fakeClient({ base: { name: "main" } }), repo, {});
  assert.equal(local.kind, "working-tree", "an untracked file found by local git makes the tree dirty");
});

test("review target falls back to the working tree when no base branch is usable", async (t) => {
  const repo = await gitRepo(t, "main");
  const none = await resolveReviewTarget(fakeClient({ base: null }), repo, { scope: "branch" });
  assert.equal(none.kind, "working-tree");
  assert.match(none.note, /no base branch was detected/);
  const failing = await resolveReviewTarget(fakeClient({ base: new Error("no vcs") }), repo, {});
  assert.match(failing.note, /no base branch was detected/);
  const same = await resolveReviewTarget(fakeClient({ base: { name: "main" } }), repo, {});
  assert.equal(same.kind, "working-tree");
  assert.match(same.note, /current branch is the base branch main/);
  assert.match(renderReview("Looks fine.", same), /Target: working tree changes\nNote: Fell back/);
});

test("review prompts carry the target commands, focus and first review", () => {
  const staged = { kind: "staged", label: "staged changes", commandText: "" };
  assert.equal(usesNativeReview(staged, null), false);
  assert.equal(usesNativeReview({ kind: "working-tree", label: "", commandText: "" }, null), true);
  assert.equal(usesNativeReview({ kind: "working-tree", label: "", commandText: "" }, "auth"), false);
  const prompt = buildReviewPrompt(staged, "error handling");
  assert.match(prompt, /git diff --cached/);
  assert.match(prompt, /Ignore unstaged and untracked files/);
  assert.match(prompt, /Focus the review on: error handling/);
  assert.doesNotMatch(prompt, /\{\{/);
  const branch = buildAdversarialPrompt({ kind: "branch", label: "branch diff against main", commandText: "main", base: "main" }, null, "No issues.");
  assert.match(branch, /git diff main\.\.\.HEAD/);
  assert.match(branch, /<first_review>\nNo issues\.\n<\/first_review>/);
  assert.doesNotMatch(branch, /\{\{|Focus the review/);
});

test("adversarial model: adversarial profile, then a different escalate profile, then the same model", (t) => {
  withDataDir(t);
  const workspace = createTmpDir("opencode-review-ws");
  t.after(() => cleanupTmpDir(workspace));
  assert.deepEqual(adversarialModel(workspace, "vendor/a"), { model: "vendor/a", source: "same model as the review" });
  setConfigValue(GLOBAL_SCOPE, "profiles", { a: "vendor/a", b: "vendor/b" });
  setConfigValue(GLOBAL_SCOPE, "escalate", ["a", "b"]);
  assert.deepEqual(adversarialModel(workspace, "vendor/a"), { model: "vendor/b", source: "escalate profile b" });
  setConfigValue(GLOBAL_SCOPE, "profiles.adversarial", "vendor/c");
  assert.deepEqual(adversarialModel(workspace, "vendor/a"), { model: "vendor/c", source: "profile adversarial" });
});

test("review cache keys follow the changes, model and focus", async (t) => {
  withDataDir(t);
  const repo = await gitRepo(t);
  const tree = { kind: "working-tree", label: "working tree changes", commandText: "" };
  const parts = { model: "vendor/a", focus: null, adversarial: false };
  const first = await reviewCacheKey(repo, tree, parts);
  assert.equal(await reviewCacheKey(repo, tree, parts), first);
  assert.notEqual(await reviewCacheKey(repo, tree, { ...parts, model: "vendor/b" }), first);
  assert.notEqual(await reviewCacheKey(repo, tree, { ...parts, focus: "auth" }), first);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  assert.notEqual(await reviewCacheKey(repo, tree, parts), first);

  const staged = { kind: "staged", label: "staged changes", commandText: "" };
  const unstaged = await reviewCacheKey(repo, staged, parts);
  await runCommand("git", ["add", "app.js"], { cwd: repo });
  assert.notEqual(await reviewCacheKey(repo, staged, parts), unstaged);
  assert.equal(await reviewCacheKey(repo, { kind: "branch", label: "", commandText: "nope", base: "nope" }, parts), null);

  const outside = createTmpDir("opencode-review-nogit");
  t.after(() => cleanupTmpDir(outside));
  assert.equal(await reviewCacheKey(outside, tree, parts), null);

  writeReviewCache(repo, first, { jobId: "review-1", model: "vendor/a", agent: "plan", rendered: "R", summary: "S", usage: null });
  assert.equal(readReviewCache(repo, first).jobId, "review-1");
  assert.equal(readReviewCache(repo, "0".repeat(32)), null);
});

test("addUsage sums two sessions and keeps a known side", () => {
  const a = { ...emptyUsage(), tokens: { input: 10, output: 5, reasoning: 1, cacheRead: 10, cacheWrite: 0 }, costUSD: 0.01, steps: 1 };
  const b = { ...emptyUsage(), tokens: { input: 20, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0.02, steps: 2 };
  const total = addUsage(a, b);
  assert.deepEqual(total.tokens, { input: 30, output: 10, reasoning: 1, cacheRead: 10, cacheWrite: 0 });
  assert.equal(total.steps, 3);
  assert.ok(Math.abs(total.costUSD - 0.03) < 1e-9);
  assert.equal(total.cacheHitRatio, 0.25);
  assert.equal(addUsage(null, b), b);
  assert.equal(addUsage(null, null), null);
});

test("review --focus and --scope staged send the companion's review prompt instead of /review", async (t) => {
  const repo = await gitRepo(t);
  const fixture = await serveV2(t, { text: "Focused findings" });
  const run = cli(t, fixture.baseUrl);
  const focused = await run("review", "--cwd", repo, "--focus", "error handling", "--no-cache");
  assert.equal(focused.exitCode, 0, focused.stderr);
  assert.match(focused.stdout, /Target: working tree changes\nFocus: error handling/);
  assert.match(focused.stdout, /Focused findings/);
  assert.equal(commandCalls(fixture.calls).length, 0);
  assert.match(promptCalls(fixture.calls)[0].body.text, /Focus the review on: error handling/);

  const staged = await run("review", "--cwd", repo, "--scope", "staged", "--no-cache");
  assert.equal(staged.exitCode, 0, staged.stderr);
  assert.match(staged.stdout, /Target: staged changes/);
  assert.match(promptCalls(fixture.calls)[1].body.text, /git diff --cached/);

  for (const args of [["--focus", "  "], ["--scope", "staged", "--base", "main"], ["--scope", "nope"]]) {
    const bad = await run("review", "--cwd", repo, ...args);
    assert.equal(bad.exitCode, 3, args.join(" "));
  }
});

test("review reuses a cached review for the same changes and model, and --no-cache forces a new one", async (t) => {
  const repo = await gitRepo(t);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  const fixture = await serveV2(t, { text: "Cached findings" });
  const run = cli(t, fixture.baseUrl);
  const first = await run("review", "--cwd", repo);
  assert.equal(first.exitCode, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /Review Cache/);
  const firstId = first.stdout.match(/## Job: (\S+)/)[1];

  const second = await run("review", "--cwd", repo);
  assert.equal(second.exitCode, 0, second.stderr);
  assert.match(second.stdout, new RegExp(`Review Cache\\*\\*: hit, reused ${firstId}`));
  assert.match(second.stdout, /Cached findings/);
  assert.equal(commandCalls(fixture.calls).length, 1, "a cache hit sends nothing to OpenCode");

  const other = await run("review", "--cwd", repo, "--model", "vendor/requested");
  assert.doesNotMatch(other.stdout, /Review Cache/, "another model is not a hit");
  assert.equal(commandCalls(fixture.calls).length, 2);

  const forced = await run("review", "--cwd", repo, "--no-cache");
  assert.match(forced.stdout, /Review Cache\*\*: skipped \(--no-cache\)/);
  assert.equal(commandCalls(fixture.calls).length, 3);

  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 3;\n");
  const changed = await run("review", "--cwd", repo);
  assert.doesNotMatch(changed.stdout, /Review Cache/, "new changes are not a hit");
  assert.equal(commandCalls(fixture.calls).length, 4);
});

test("review --adversarial challenges the first review with the adversarial profile", async (t) => {
  const repo = await gitRepo(t);
  const fixture = await serveV2(t, { text: "VERDICT: SHIP WITH FIXES" });
  const run = cli(t, fixture.baseUrl);
  assert.equal((await run("config", "--set", "profiles.adversarial=vendor/requested")).exitCode, 0);
  const result = await run("review", "--cwd", repo, "--adversarial");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /## Adversarial Review\n\nModel: vendor\/requested/);
  assert.match(result.stdout, /- \*\*Adversarial Model\*\*: vendor\/requested \(profile adversarial\)/);
  assert.equal(commandCalls(fixture.calls).length, 1);
  const challenge = promptCalls(fixture.calls)[0].body.text;
  assert.match(challenge, /adversarial reviewer/);
  assert.match(challenge, /<first_review>\nVERDICT: SHIP WITH FIXES\n<\/first_review>/);
  const switched = fixture.calls.filter((c) => c.path.startsWith("/api/session/") && c.path.endsWith("/model")).map((c) => c.body.model);
  assert.deepEqual(switched.at(-1), { providerID: "vendor", id: "requested" });

  const unknown = await run("config", "--set", "profiles.adversarial=nobody/model");
  assert.equal(unknown.exitCode, 0);
  const rejected = await run("review", "--cwd", repo, "--adversarial", "--no-cache");
  assert.equal(rejected.exitCode, 3);
  assert.match(rejected.stderr, /Unknown provider "nobody"/);
});

const stopHook = (baseUrl, dataDir, workspace) =>
  runStopHook(baseUrl, { dataDir, workspace, input: { last_assistant_message: "Edited app.js." } });

test("stop gate skips an unchanged tree, reviews changes with the gate model, and re-reviews after a block", async (t) => {
  const dataDir = withDataDir(t);
  const repo = await gitRepo(t);
  updateState(repo, (state) => {
    state.config = { reviewGate: true };
  });
  setConfigValue(GLOBAL_SCOPE, "profiles.cheap", "vendor/requested");
  setConfigValue(GLOBAL_SCOPE, "gate.model", "cheap");
  const allow = await serveV2(t, { text: "ALLOW: fine" });

  const clean = await stopHook(allow.baseUrl, dataDir, repo);
  assert.equal(clean.exitCode, 0, clean.stderr);
  assert.equal(clean.stdout, "");
  assert.match(clean.stderr, /skipped: git shows no uncommitted change/);
  assert.equal(promptCalls(allow.calls).length, 0);

  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  const changed = await stopHook(allow.baseUrl, dataDir, repo);
  assert.equal(changed.stdout, "");
  assert.equal(promptCalls(allow.calls).length, 1);
  assert.deepEqual(allow.calls.find((c) => c.path.startsWith("/api/session/") && c.path.endsWith("/model")).body.model, { providerID: "vendor", id: "requested" });
  assert.ok(loadState(repo).gateLast.tree);

  const unchanged = await stopHook(allow.baseUrl, dataDir, repo);
  assert.match(unchanged.stderr, /skipped: no change since the last allowed stop review/);
  assert.equal(promptCalls(allow.calls).length, 1);

  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 3;\n");
  const block = await serveV2(t, { text: "BLOCK: one must stay 1" });
  for (let round = 1; round <= 2; round++) {
    const blocked = await stopHook(block.baseUrl, dataDir, repo);
    assert.equal(JSON.parse(blocked.stdout).decision, "block");
    assert.equal(promptCalls(block.calls).length, round, "a blocked tree is reviewed again");
  }

  setConfigValue(GLOBAL_SCOPE, "gate.skipUnchanged", false);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  await stopHook(allow.baseUrl, dataDir, repo);
  assert.equal(promptCalls(allow.calls).length, 2, "skipUnchanged false always reviews");
});
