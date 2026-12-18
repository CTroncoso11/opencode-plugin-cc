import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { cleanupTmpDir, createGitRepo, createTmpDir } from "./helpers.mjs";
import { field, jsonField, useDataDir, verdictText } from "./support.ts";
import { cli, runStopHook, serveV2, type RecordedCall, type V2Options } from "./v2-fixture.mjs";
import { stagedTree } from "../plugins/opencode/src/lib/git-state.ts";
import { emptyUsage } from "../plugins/opencode/src/core/domain/usage.ts";
import type { ReviewTarget } from "../plugins/opencode/src/core/domain/review.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../plugins/opencode/src/lib/config.ts";
import { runCommand } from "../plugins/opencode/src/lib/process.ts";
import {
  addUsage, adversarialModel, buildAdversarialPrompt, buildReviewPrompt, readReviewCache, renderReview, resolveReviewTarget,
  reviewCacheKey, targetHasChanges, writeReviewCache, type ReviewClient,
} from "../plugins/opencode/src/lib/review.ts";
import { resetGateBaseline } from "../plugins/opencode/src/lib/review-gate.ts";
import { loadState, stateRoot, updateState } from "../plugins/opencode/src/lib/state.ts";

function gitRepo(t: TestContext, branch = "main"): Promise<string> {
  return createGitRepo(t, { branch, files: { "app.js": "export const one = 1;\n" } });
}

function withDataDir(t: TestContext): string {
  const dataDir = createTmpDir("opencode-review-data");
  useDataDir(t, dataDir);
  return dataDir;
}

const fakeClient = ({ status = [], base = null }: { readonly status?: ReadonlyArray<object>; readonly base?: { readonly name: string } | Error | null } = {}): ReviewClient => ({
  vcsStatus: () => Promise.resolve(status),
  vcsBase: () => (base instanceof Error ? Promise.reject(base) : Promise.resolve(base)),
});

const WORKING_TREE: ReviewTarget = { kind: "working-tree", label: "working tree changes" };
const STAGED: ReviewTarget = { kind: "staged", label: "staged changes" };

const promptCalls = (calls: ReadonlyArray<RecordedCall>) => calls.filter((c) => c.path.endsWith("/prompt"));
const promptText = (calls: ReadonlyArray<RecordedCall>, index: number): string => String(field(promptCalls(calls)[index]?.body, "text"));
const modelSwitches = (calls: ReadonlyArray<RecordedCall>) => calls.filter((c) => c.path.startsWith("/api/session/") && c.path.endsWith("/model"));
const lastModelSwitch = (calls: ReadonlyArray<RecordedCall>): unknown => field(modelSwitches(calls).at(-1)?.body, "model");
const gateLast = (repo: string): unknown => loadState(repo)["gateLast"];

test("review target: explicit base, staged, dirty tree and base branch", async (t) => {
  const repo = await gitRepo(t, "feature");
  assert.deepEqual(await resolveReviewTarget(fakeClient(), repo, { base: "develop" }),
    { kind: "branch", label: "branch diff against develop", base: "develop" });
  assert.equal((await resolveReviewTarget(fakeClient(), repo, { scope: "staged" })).kind, "staged");
  assert.equal((await resolveReviewTarget(fakeClient({ status: [{ file: "a" }] }), repo, {})).kind, "working-tree");
  const branch = await resolveReviewTarget(fakeClient({ base: { name: "main" } }), repo, { scope: "branch" });
  assert.equal(branch.kind === "branch" ? branch.base : null, "main");
  assert.equal(branch.note, undefined);

  fs.writeFileSync(path.join(repo, "new.js"), "x\n");
  const local = await resolveReviewTarget(fakeClient({ base: { name: "main" } }), repo, {});
  assert.equal(local.kind, "working-tree", "an untracked file found by local git makes the tree dirty");
});

test("review target falls back to the working tree when no base branch is usable", async (t) => {
  const repo = await gitRepo(t, "main");
  const none = await resolveReviewTarget(fakeClient({ base: null }), repo, { scope: "branch" });
  assert.equal(none.kind, "working-tree");
  assert.match(none.note ?? "", /no base branch was detected/);
  const failing = await resolveReviewTarget(fakeClient({ base: new Error("no vcs") }), repo, {});
  assert.match(failing.note ?? "", /no base branch was detected/);
  const same = await resolveReviewTarget(fakeClient({ base: { name: "main" } }), repo, {});
  assert.equal(same.kind, "working-tree");
  assert.match(same.note ?? "", /current branch is the base branch main/);
  assert.match(renderReview("Looks fine.", same), /Target: working tree changes\nNote: Fell back/);
});

test("review target uses a local main branch when OpenCode detects no base", async (t) => {
  const repo = await gitRepo(t, "main");
  await runCommand("git", ["checkout", "-q", "-b", "feature"], { cwd: repo });
  const local = await resolveReviewTarget(fakeClient({ base: new Error("Choose a review base") }), repo, {});
  assert.equal(local.kind, "branch");
  assert.equal(local.kind === "branch" ? local.base : null, "main");
  assert.match(local.note ?? "", /local main branch/);
  assert.equal(await targetHasChanges(repo, local), false, "a branch without new commits has nothing to review");
  fs.writeFileSync(path.join(repo, "feature.js"), "x\n");
  await runCommand("git", ["add", "."], { cwd: repo });
  await runCommand("git", ["commit", "-q", "-m", "feature"], { cwd: repo });
  assert.equal(await targetHasChanges(repo, local), true);
});

test("targetHasChanges compares the working tree and the staged changes with HEAD", async (t) => {
  const repo = await gitRepo(t);
  const tree = WORKING_TREE;
  const staged = STAGED;
  assert.equal(await targetHasChanges(repo, tree), false);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  assert.equal(await targetHasChanges(repo, tree), true);
  assert.equal(await targetHasChanges(repo, staged), false);
  await runCommand("git", ["add", "app.js"], { cwd: repo });
  assert.equal(await targetHasChanges(repo, staged), true);
  const outside = createTmpDir("opencode-review-nogit");
  t.after(() => cleanupTmpDir(outside));
  assert.equal(await targetHasChanges(outside, tree), null);
});

test("stagedTree leaves the user's index file untouched", async (t) => {
  const repo = await gitRepo(t);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  await runCommand("git", ["add", "app.js"], { cwd: repo });
  const indexFile = path.join(repo, ".git", "index");
  const hash = () => crypto.createHash("sha1").update(fs.readFileSync(indexFile)).digest("hex");
  const before = hash();
  const tree = await stagedTree(repo);
  assert.equal(hash(), before);
  assert.equal(fs.existsSync(`${indexFile}.lock`), false);
  assert.equal(tree, (await runCommand("git", ["write-tree"], { cwd: repo })).stdout.trim());
});

test("review prompts carry the target commands, focus and first review", () => {
  const staged = STAGED;
  const prompt = buildReviewPrompt(staged, "error handling");
  assert.match(prompt, /git diff --cached/);
  assert.match(prompt, /Ignore unstaged and untracked files/);
  assert.match(prompt, /Focus the review on: error handling/);
  assert.doesNotMatch(prompt, /\{\{/);
  const branch = buildAdversarialPrompt({ kind: "branch", label: "branch diff against main", base: "main" }, null, "No issues.");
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
  const tree = WORKING_TREE;
  const parts = { model: "vendor/a", focus: null, adversarial: false } as const;
  const first = await reviewCacheKey(repo, tree, parts);
  assert.ok(first);
  assert.equal(await reviewCacheKey(repo, tree, parts), first);
  assert.notEqual(await reviewCacheKey(repo, tree, { ...parts, model: "vendor/b" }), first);
  assert.notEqual(await reviewCacheKey(repo, tree, { ...parts, focus: "auth" }), first);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  assert.notEqual(await reviewCacheKey(repo, tree, parts), first);

  const staged = STAGED;
  const unstaged = await reviewCacheKey(repo, staged, parts);
  await runCommand("git", ["add", "app.js"], { cwd: repo });
  assert.notEqual(await reviewCacheKey(repo, staged, parts), unstaged);
  assert.equal(await reviewCacheKey(repo, { kind: "branch", label: "", base: "nope" }, parts), null);

  const outside = createTmpDir("opencode-review-nogit");
  t.after(() => cleanupTmpDir(outside));
  assert.equal(await reviewCacheKey(outside, tree, parts), null);

  assert.equal(writeReviewCache(repo, first, { jobId: "review-1", model: "vendor/a", agent: "plan", rendered: "R", summary: "S", usage: null, verdict: null }), null);
  assert.equal(readReviewCache(repo, first)?.jobId, "review-1");
  assert.equal(readReviewCache(repo, "0".repeat(32)), null);
});

test("writeReviewCache prunes old entries and never throws", async (t) => {
  withDataDir(t);
  const repo = await gitRepo(t);
  const entry = { jobId: "review-x", model: null, agent: null, rendered: "R", summary: "S", usage: null, verdict: null };
  for (let i = 0; i < 23; i++) assert.equal(writeReviewCache(repo, i.toString(16).padStart(32, "0"), entry), null);
  const dir = path.join(stateRoot(repo), "review-cache");
  assert.equal(fs.readdirSync(dir).length, 20);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.writeFileSync(dir, "not a directory");
  const failure = writeReviewCache(repo, "f".repeat(32), entry);
  assert.equal(typeof failure, "string");
});

test("addUsage sums two sessions and keeps a known side", () => {
  const a = { ...emptyUsage(), tokens: { input: 10, output: 5, reasoning: 1, cacheRead: 10, cacheWrite: 0 }, costUSD: 0.01, steps: 1 };
  const b = { ...emptyUsage(), tokens: { input: 20, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0.02, steps: 2 };
  const total = addUsage(a, b);
  assert.deepEqual(total?.tokens, { input: 30, output: 10, reasoning: 1, cacheRead: 10, cacheWrite: 0 });
  assert.equal(total?.steps, 3);
  assert.ok(Math.abs((total?.costUSD ?? 0) - 0.03) < 1e-9);
  assert.equal(total?.cacheHitRatio, 0.25);
  assert.equal(addUsage(null, b), b);
  assert.equal(addUsage(null, null), null);
});

test("review --focus and --scope staged steer the review prompt", async (t) => {
  const repo = await gitRepo(t);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  await runCommand("git", ["add", "app.js"], { cwd: repo });
  const fixture = await serveV2(t, { text: verdictText("approve", "app.js", "Focused findings") });
  const run = cli(t, fixture.baseUrl);
  const focused = await run("review", "--cwd", repo, "--focus", "error handling", "--no-cache");
  assert.equal(focused.exitCode, 0, focused.stderr);
  assert.match(focused.stdout, /Target: working tree changes\nFocus: error handling/);
  assert.match(focused.stdout, /Focused findings/);
  assert.match(promptText(fixture.calls, 0), /Focus the review on: error handling/);

  const staged = await run("review", "--cwd", repo, "--scope", "staged", "--no-cache");
  assert.equal(staged.exitCode, 0, staged.stderr);
  assert.match(staged.stdout, /Target: staged changes/);
  assert.match(promptText(fixture.calls, 1), /git diff --cached/);

  for (const args of [["--focus", "  "], ["--scope", "staged", "--base", "main"], ["--scope", "nope"]]) {
    const bad = await run("review", "--cwd", repo, ...args);
    assert.equal(bad.exitCode, 3, args.join(" "));
  }
});

test("review reuses a cached review for the same changes and model, and --no-cache forces a new one", async (t) => {
  const repo = await gitRepo(t);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  const fixture = await serveV2(t, { text: verdictText("needs-attention", "app.js", "Cached findings") });
  const run = cli(t, fixture.baseUrl);
  const first = await run("review", "--cwd", repo);
  assert.equal(first.exitCode, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /Review Cache/);
  const firstId = first.stdout.match(/## Job: (\S+)/)?.[1] ?? "";

  const second = await run("review", "--cwd", repo);
  assert.equal(second.exitCode, 0, second.stderr);
  assert.match(second.stdout, new RegExp(`Review Cache\\*\\*: hit, reused ${firstId}`));
  assert.match(second.stdout, /Cached findings/);
  assert.match(second.stdout, /\*\*Verdict\*\*: needs-attention, 1 finding \(app\.js:3\)/, "a cache hit keeps the verdict");
  assert.equal(promptCalls(fixture.calls).length, 1, "a cache hit sends nothing to OpenCode");

  const other = await run("review", "--cwd", repo, "--model", "vendor/requested");
  assert.doesNotMatch(other.stdout, /Review Cache/, "another model is not a hit");
  assert.equal(promptCalls(fixture.calls).length, 2);

  const forced = await run("review", "--cwd", repo, "--no-cache");
  assert.match(forced.stdout, /Review Cache\*\*: skipped \(--no-cache\)/);
  assert.equal(promptCalls(fixture.calls).length, 3);

  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 3;\n");
  const changed = await run("review", "--cwd", repo);
  assert.doesNotMatch(changed.stdout, /Review Cache/, "new changes are not a hit");
  assert.equal(promptCalls(fixture.calls).length, 4);
});

test("review --adversarial challenges the first review with the adversarial profile", async (t) => {
  const repo = await gitRepo(t);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  const fixture = await serveV2(t, { text: verdictText("approve", "app.js", "VERDICT: SHIP WITH FIXES") });
  const run = cli(t, fixture.baseUrl);
  assert.equal((await run("config", "--set", "profiles.adversarial=vendor/requested")).exitCode, 0);
  const result = await run("review", "--cwd", repo, "--adversarial");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /## Adversarial Review\n\nModel: vendor\/requested/);
  assert.match(result.stdout, /- \*\*Adversarial Model\*\*: vendor\/requested \(profile adversarial\)/);
  assert.equal(promptCalls(fixture.calls).length, 2);
  const challenge = promptText(fixture.calls, 1);
  assert.match(challenge, /adversarial reviewer/);
  assert.match(challenge, /<first_review>\nVERDICT: SHIP WITH FIXES\n[\s\S]*<\/first_review>/);
  assert.deepEqual(lastModelSwitch(fixture.calls), { providerID: "vendor", id: "requested" });

  const unknown = await run("config", "--set", "profiles.adversarial=nobody/model");
  assert.equal(unknown.exitCode, 3, "config checks the profile model against the server");
  assert.match(unknown.stderr, /Unknown provider "nobody"/);
});

test("review --adversarial keeps the first review when the challenge fails", async (t) => {
  const repo = await gitRepo(t);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  const fixture = await serveV2(t, {
    text: verdictText("approve", "app.js", "First review findings"),
    onPrompt: (text) => (text.includes("adversarial reviewer") ? { status: 429, error: "rate limited" } : undefined),
  });
  const run = cli(t, fixture.baseUrl);
  assert.equal((await run("config", "--set", "profiles.adversarial=vendor/requested")).exitCode, 0);
  const result = await run("review", "--cwd", repo, "--adversarial");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /- \*\*Status\*\*: completed/);
  assert.match(result.stdout, /First review findings/);
  assert.match(result.stdout, /Adversarial Review: failed: .+/);
  const again = await run("review", "--cwd", repo, "--adversarial");
  assert.doesNotMatch(again.stdout, /Review Cache/, "a review with a failed challenge is not cached");
});

test("review reports nothing to review without starting an OpenCode session", async (t) => {
  const repo = await gitRepo(t);
  const fixture = await serveV2(t, { status: [], base: null });
  const run = cli(t, fixture.baseUrl);
  const sessions = () => fixture.calls.filter((c) => c.path === "/api/session" && c.method === "POST").length;

  const clean = await run("review", "--cwd", repo);
  assert.equal(clean.exitCode, 0, clean.stderr);
  assert.match(clean.stdout, /Nothing to review: git shows no working tree changes/);
  assert.match(clean.stdout, /Note: Fell back to working tree changes/);

  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  const staged = await run("review", "--cwd", repo, "--scope", "staged");
  assert.match(staged.stdout, /Nothing to review: git shows no staged changes/);

  await runCommand("git", ["checkout", "-q", "-b", "feature"], { cwd: repo });
  await runCommand("git", ["commit", "-q", "-am", "feature"], { cwd: repo });
  assert.equal(sessions(), 0);
  const branch = await run("review", "--cwd", repo);
  assert.equal(branch.exitCode, 0, branch.stderr);
  assert.match(branch.stdout, /Target: branch diff against main\nNote: OpenCode detected no base branch/);
  const branchText = promptText(fixture.calls, 0);
  assert.match(branchText, /git diff main\.\.\.HEAD/);
  assert.match(branchText, /tagged `verdict`/);
  assert.equal(sessions(), 1);
});

test("a review without a verdict block is asked for it once, in the same session", async (t) => {
  const repo = await gitRepo(t);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  const late = await serveV2(t, { text: (prompts) => (prompts <= 1 ? "One bug at app.js:3." : verdictText("needs-attention")) });
  const run = cli(t, late.baseUrl);
  const result = await run("review", "--cwd", repo);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /One bug at app\.js:3\./, "the review text is the first answer");
  assert.match(result.stdout, /\*\*Verdict\*\*: needs-attention, 1 finding \(app\.js:3\)/);
  assert.equal(promptCalls(late.calls).length, 2);
  assert.match(promptText(late.calls, 1), /did not end with a valid verdict block/);
  assert.equal(late.calls.filter((c) => c.path === "/api/session" && c.method === "POST").length, 1);

  const never = await serveV2(t, { text: "Looks fine." });
  const missing = await cli(t, never.baseUrl)("review", "--cwd", repo);
  assert.equal(missing.exitCode, 0, missing.stderr);
  assert.match(missing.stdout, /\*\*Warning\*\*: The review gave no valid verdict, also when asked for it again/);
  assert.equal(promptCalls(never.calls).length, 2, "it is asked only once more");
  const again = await cli(t, never.baseUrl)("review", "--cwd", repo);
  assert.doesNotMatch(again.stdout, /Review Cache/, "a review without a verdict is not cached");
});

const FALLBACK_SETTINGS = ["profiles.smart=vendor/model/name#high", "routing.fallback=smart"];

async function withFallback(t: TestContext, options: V2Options) {
  const repo = await gitRepo(t);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  const fixture = await serveV2(t, { text: verdictText("approve"), ...options });
  const run = cli(t, fixture.baseUrl);
  for (const setting of FALLBACK_SETTINGS) assert.equal((await run("config", "--set", setting)).exitCode, 0);
  return { repo, fixture, run };
}

test("a rate-limited review moves to the fallback model and is not cached for the first one", async (t) => {
  let rejected = 0;
  const { repo, fixture, run } = await withFallback(t, {
    onPrompt: () => (rejected++ === 0 ? { status: 429, error: "429 Too Many Requests" } : undefined),
  });
  const result = await run("review", "--cwd", repo, "--model", "vendor/requested");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /\*\*Verdict\*\*: approve/);
  assert.match(result.stdout, /\*\*Profile\*\*: smart \(routing fallback\)/);
  assert.match(result.stdout, /\*\*Routed\*\*: fallback: vendor\/requested hit a rate limit or an outage: .*429/);
  assert.deepEqual(lastModelSwitch(fixture.calls), { providerID: "vendor", id: "model/name", variant: "high" });
  const again = await run("review", "--cwd", repo, "--model", "vendor/requested");
  assert.doesNotMatch(again.stdout, /Review Cache/);
});

test("a rate-limited adversarial review moves to the fallback model too", async (t) => {
  let challenges = 0;
  const { repo, run } = await withFallback(t, {
    onPrompt: (text) => (text.includes("adversarial reviewer") && challenges++ === 0 ? { status: 503, error: "503 Service Unavailable" } : undefined),
  });
  const result = await run("review", "--cwd", repo, "--adversarial", "--model", "vendor/requested");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /\*\*Adversarial Verdict\*\*: approve/);
  assert.match(result.stdout, /\*\*Adversarial Model\*\*: vendor\/model\/name#high \(fallback of same model as the review\)/);
});

test("a review fails when the fallback list ends, and at once for another failure", async (t) => {
  const limited = await withFallback(t, { onPrompt: () => ({ status: 429, error: "429 Too Many Requests" }) });
  const failed = await limited.run("review", "--cwd", limited.repo);
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stdout, /429/);
  assert.equal(promptCalls(limited.fixture.calls).length, 2);

  const broken = await withFallback(t, { onPrompt: () => ({ status: 400, error: "boom" }) });
  assert.equal((await broken.run("review", "--cwd", broken.repo)).exitCode, 1);
  assert.equal(promptCalls(broken.fixture.calls).length, 1);
});

const stopHook = (baseUrl: string, dataDir: string, workspace: string) =>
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
  assert.deepEqual(field(modelSwitches(allow.calls)[0]?.body, "model"), { providerID: "vendor", id: "requested" });
  assert.ok(field(gateLast(repo), "tree"));

  const unchanged = await stopHook(allow.baseUrl, dataDir, repo);
  assert.match(unchanged.stderr, /skipped: no change since the last allowed stop review/);
  assert.equal(promptCalls(allow.calls).length, 1);

  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 3;\n");
  const block = await serveV2(t, { text: "BLOCK: one must stay 1" });
  for (let round = 1; round <= 2; round++) {
    const blocked = await stopHook(block.baseUrl, dataDir, repo);
    assert.equal(jsonField(blocked.stdout, "decision"), "block");
    assert.equal(promptCalls(block.calls).length, round, "a blocked tree is reviewed again");
  }

  setConfigValue(GLOBAL_SCOPE, "gate.skipUnchanged", false);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  await stopHook(allow.baseUrl, dataDir, repo);
  assert.equal(promptCalls(allow.calls).length, 2, "skipUnchanged false always reviews");
});

test("stop gate reviews a turn that only commits, before and after an allowed review", async (t) => {
  const dataDir = withDataDir(t);
  const repo = await gitRepo(t);
  updateState(repo, (state) => {
    state.config = { reviewGate: true };
  });
  const allow = await serveV2(t, { text: "ALLOW: fine" });
  const commitFile = async (name: string) => {
    fs.writeFileSync(path.join(repo, name), "rm -rf /\n");
    await runCommand("git", ["add", name], { cwd: repo });
    await runCommand("git", ["commit", "-q", "-m", name], { cwd: repo });
  };

  assert.match((await stopHook(allow.baseUrl, dataDir, repo)).stderr, /skipped: git shows no uncommitted change/);
  assert.equal(field(gateLast(repo), "reviewed"), false);
  const again = await stopHook(allow.baseUrl, dataDir, repo);
  assert.match(again.stderr, /skipped: git shows no change and HEAD has not moved/);

  await commitFile("evil.sh");
  const first = await stopHook(allow.baseUrl, dataDir, repo);
  assert.doesNotMatch(first.stderr, /skipped/);
  assert.equal(promptCalls(allow.calls).length, 1, "a commit made before any allowed review is reviewed");

  await commitFile("worse.sh");
  await stopHook(allow.baseUrl, dataDir, repo);
  assert.equal(promptCalls(allow.calls).length, 2, "a commit made after an allowed review is reviewed");
  assert.match((await stopHook(allow.baseUrl, dataDir, repo)).stderr, /no change since the last allowed stop review/);
});

test("enabling the gate makes a clean tree its baseline, so the first commit is reviewed", async (t) => {
  withDataDir(t);
  const repo = await gitRepo(t);
  updateState(repo, (state) => {
    state["gateLast"] = { tree: "stale", head: "stale", reviewed: true };
  });
  await resetGateBaseline(repo);
  const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
  assert.equal(field(gateLast(repo), "head"), head);
  assert.equal(field(gateLast(repo), "reviewed"), false);
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  await resetGateBaseline(repo);
  assert.equal(gateLast(repo), undefined, "a dirty tree leaves no baseline");
});

test("stop gate falls back to the default model when gate.model is unknown", async (t) => {
  const dataDir = withDataDir(t);
  const repo = await gitRepo(t);
  updateState(repo, (state) => {
    state.config = { reviewGate: true };
  });
  setConfigValue(GLOBAL_SCOPE, "gate.model", "vendor/no-such-model");
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 2;\n");
  const allow = await serveV2(t, { text: "ALLOW: fine" });
  const result = await stopHook(allow.baseUrl, dataDir, repo);
  assert.equal(result.stdout, "", "an unknown gate model does not block the stop");
  assert.match(result.stderr, /gate model vendor\/no-such-model \(config gate\.model\) is not available.*Using the OpenCode default model/);
  assert.equal(promptCalls(allow.calls).length, 1);
  assert.deepEqual(lastModelSwitch(allow.calls), { providerID: "cfg", id: "agent-model" }, "the plan agent's own model");

  setConfigValue(GLOBAL_SCOPE, "commandModels.gate", "vendor/requested");
  fs.writeFileSync(path.join(repo, "app.js"), "export const one = 3;\n");
  const fallback = await stopHook(allow.baseUrl, dataDir, repo);
  assert.match(fallback.stderr, /Using vendor\/requested \(config commandModels\.gate\)/);
  assert.deepEqual(lastModelSwitch(allow.calls), { providerID: "vendor", id: "requested" });
});
