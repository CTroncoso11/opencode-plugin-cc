import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { ReviewTarget } from "../../../plugins/opencode/src/core/domain/review.ts";
import { emptyUsage, type Usage } from "../../../plugins/opencode/src/core/domain/usage.ts";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { setConfigValue, GLOBAL_SCOPE } from "../../../plugins/opencode/src/lib/config.ts";
import { stateRoot } from "../../../plugins/opencode/src/lib/state.ts";
import {
  addUsage, adversarialModel, assertReviewBase, buildAdversarialPrompt, buildReviewPrompt, nothingToReview, readReviewCache,
  renderReview, resolveReviewTarget, reviewCacheKey, targetHasChanges, usesNativeReview, writeReviewCache,
} from "../../../plugins/opencode/src/lib/review.ts";
import { commitFile, git, gitRepo, plainDir, reviewClient, withDataDir } from "./support.ts";

const WORKING_TREE: ReviewTarget = { kind: "working-tree", label: "working tree changes", commandText: "" };
const STAGED: ReviewTarget = { kind: "staged", label: "staged changes", commandText: "" };
const branchTarget = (base: string): ReviewTarget => ({ kind: "branch", label: `branch diff against ${base}`, commandText: base, base });
const PARTS = { model: null, focus: null, adversarial: false } as const;

const touch = (repo: string, content = "export const one = 2;\n"): void => fs.writeFileSync(path.join(repo, "app.js"), content);

describe("resolveReviewTarget", () => {
  it("an explicit base wins over every scope and never asks the server", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const client = reviewClient();
    assert.deepEqual(await resolveReviewTarget(client, repo, { base: "develop", scope: "staged" }), branchTarget("develop"));
    assert.deepEqual(client.calls, { status: 0, base: 0 });
  });

  it("scope staged and scope working-tree skip the change check", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const client = reviewClient();
    assert.deepEqual(await resolveReviewTarget(client, repo, { scope: "staged" }), STAGED);
    assert.deepEqual(await resolveReviewTarget(client, repo, { scope: "working-tree" }), WORKING_TREE);
    assert.equal(client.calls.status, 0);
  });

  it("auto reviews the working tree when the server reports a change but git shows none", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const client = reviewClient({ status: [{ file: "x" }] });
    assert.deepEqual(await resolveReviewTarget(client, repo), WORKING_TREE);
    assert.equal(client.calls.status, 1);
  });

  it("auto prefers local git changes without asking the server", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    touch(repo);
    const client = reviewClient();
    assert.deepEqual(await resolveReviewTarget(client, repo), WORKING_TREE);
    assert.equal(client.calls.status, 0);
  });

  it("scope branch uses the detected base without a note", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t, "feature");
    const target = await resolveReviewTarget(reviewClient({ base: { name: "develop" } }), repo, { scope: "branch" });
    assert.deepEqual(target, branchTarget("develop"));
  });

  it("falls back to a local master branch when there is no main and the server detects nothing", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t, "master");
    await git(repo, "checkout", "-q", "-b", "topic");
    const target = await resolveReviewTarget(reviewClient({ base: {} }), repo, { scope: "branch" });
    assert.equal(target.kind, "branch");
    assert.equal(target.kind === "branch" ? target.base : "", "master");
    assert.match(target.note ?? "", /local master branch/);
  });

  it("prefers main over master when both exist", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t, "main");
    await git(repo, "branch", "master");
    await git(repo, "checkout", "-q", "-b", "topic");
    const target = await resolveReviewTarget(reviewClient(), repo, { scope: "branch" });
    assert.equal(target.kind === "branch" ? target.base : "", "main");
  });

  it("uses the working tree with a note when the current branch is master and nothing is detected", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t, "master");
    const target = await resolveReviewTarget(reviewClient(), repo, { scope: "branch" });
    assert.equal(target.kind, "working-tree");
    assert.match(target.note ?? "", /no base branch was detected/);
  });

  it("uses the working tree with a note when no local main or master exists", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t, "trunk");
    const target = await resolveReviewTarget(reviewClient(), repo, { scope: "branch" });
    assert.equal(target.kind, "working-tree");
    assert.match(target.note ?? "", /no base branch was detected/);
  });

  it("a detached HEAD can still diff against the detected base", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t, "main");
    await git(repo, "checkout", "-q", "--detach");
    const target = await resolveReviewTarget(reviewClient({ base: { name: "main" } }), repo, { scope: "branch" });
    assert.deepEqual(target, branchTarget("main"));
  });

  it("outside git the working tree is used and the server decides whether it has changes", async (t) => {
    withDataDir(t);
    const dir = plainDir(t);
    const dirty = reviewClient({ status: [{ file: "a" }] });
    assert.deepEqual(await resolveReviewTarget(dirty, dir), WORKING_TREE);
    const clean = await resolveReviewTarget(reviewClient(), dir);
    assert.equal(clean.kind, "working-tree");
    assert.match(clean.note ?? "", /no base branch was detected/);
  });
});

describe("assertReviewBase", () => {
  it("accepts no base, a known ref and any base without commits", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    await assertReviewBase(repo, undefined);
    await assertReviewBase(repo, "main");
    await assertReviewBase(repo, "HEAD");
    const empty = plainDir(t);
    await assertReviewBase(empty, "whatever");
  });

  it("rejects an unknown base with the usage exit code", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    await assert.rejects(assertReviewBase(repo, "no-such-ref"), (error: unknown) =>
      error instanceof CompanionError && error.exitCode === EXIT.USAGE && /--base no-such-ref is not a branch, tag or commit/.test(error.message));
  });

  it("does not treat a flag-like base as an option", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    await assert.rejects(assertReviewBase(repo, "--all"), CompanionError);
  });
});

describe("targetHasChanges", () => {
  it("is null without a commit, and for an unknown base", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    assert.equal(await targetHasChanges(repo, branchTarget("no-such")), null);
    const unborn = plainDir(t);
    await git(unborn, "init", "-q");
    assert.equal(await targetHasChanges(unborn, WORKING_TREE), null);
    assert.equal(await targetHasChanges(unborn, STAGED), null);
  });

  it("compares a branch with HEAD through the merge base", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    assert.equal(await targetHasChanges(repo, branchTarget("main")), false);
    await git(repo, "checkout", "-q", "-b", "topic");
    assert.equal(await targetHasChanges(repo, branchTarget("main")), false);
    await commitFile(repo, "b.js", "b\n");
    assert.equal(await targetHasChanges(repo, branchTarget("main")), true);
  });

  it("sees an untracked file in the working tree but not in the staged changes", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    fs.writeFileSync(path.join(repo, "new.js"), "x\n");
    assert.equal(await targetHasChanges(repo, WORKING_TREE), true);
    assert.equal(await targetHasChanges(repo, STAGED), false);
  });
});

describe("prompts and rendering", () => {
  it("nothingToReview names each target and gives its hint", () => {
    assert.match(nothingToReview(STAGED), /no staged changes\. No OpenCode session was started\. Stage changes with git add/);
    assert.match(nothingToReview(branchTarget("dev")), /HEAD has no commits that dev does not have/);
    assert.match(nothingToReview(WORKING_TREE), /Make changes, or pass --base/);
  });

  it("only a focus or staged target needs the companion prompt", () => {
    assert.equal(usesNativeReview(WORKING_TREE, null), true);
    assert.equal(usesNativeReview(branchTarget("dev"), null), true);
    assert.equal(usesNativeReview(STAGED, null), false);
    assert.equal(usesNativeReview(WORKING_TREE, "security"), false);
    assert.equal(usesNativeReview(WORKING_TREE, ""), true);
  });

  it("the review prompt carries the git commands of each target", () => {
    assert.match(buildReviewPrompt(branchTarget("dev"), null), /git diff --stat dev\.\.\.HEAD/);
    assert.match(buildReviewPrompt(STAGED, null), /Review only the staged changes/);
    const tree = buildReviewPrompt(WORKING_TREE, "auth");
    assert.match(tree, /git status --short/);
    assert.match(tree, /Focus the review on: auth/);
    assert.doesNotMatch(buildReviewPrompt(WORKING_TREE, null), /Focus the review|\{\{/);
  });

  it("the adversarial prompt falls back when the first review is empty", () => {
    assert.match(buildAdversarialPrompt(WORKING_TREE, null, "  "), /\(The first review returned no output\.\)/);
    assert.match(buildAdversarialPrompt(WORKING_TREE, null, undefined), /\(The first review returned no output\.\)/);
    assert.match(buildAdversarialPrompt(WORKING_TREE, "x", "  Real findings  "), /<first_review>\nReal findings\n<\/first_review>/);
  });

  it("renderReview shows focus, note and every adversarial outcome", () => {
    const target: ReviewTarget = { ...WORKING_TREE, note: "Fell back." };
    const plain = renderReview("Findings", target, { focus: "perf" });
    assert.match(plain, /Target: working tree changes\nFocus: perf\nNote: Fell back\./);
    assert.doesNotMatch(plain, /Adversarial/);
    assert.match(renderReview("F", target, { adversarial: { model: "a/b", error: "boom" } }), /Adversarial Review: failed: boom\n$/);
    assert.match(renderReview("F", target, { adversarial: { model: "a/b", text: " Challenge " } }), /## Adversarial Review\n\nModel: a\/b\n\nChallenge\n$/);
    assert.match(renderReview("F", target, { adversarial: { model: null, text: "" } }), /Model: agent default\n\nThe adversarial review returned no output\./);
    assert.match(renderReview(null, WORKING_TREE), /Target: working tree changes/);
  });
});

describe("adversarialModel", () => {
  it("picks the adversarial profile, a different escalate profile, then the review model", (t) => {
    withDataDir(t);
    const workspace = plainDir(t);
    assert.deepEqual(adversarialModel(workspace, "x/main"), { model: "x/main", source: "same model as the review" });
    setConfigValue(GLOBAL_SCOPE, "profiles.a", "x/main");
    setConfigValue(GLOBAL_SCOPE, "profiles.b", "x/other");
    setConfigValue(GLOBAL_SCOPE, "escalate", ["a", "b"]);
    assert.deepEqual(adversarialModel(workspace, "x/main"), { model: "x/other", source: "escalate profile b" });
    assert.deepEqual(adversarialModel(workspace, undefined), { model: "x/main", source: "escalate profile a" });
    setConfigValue(GLOBAL_SCOPE, "profiles.adversarial", "x/adv");
    assert.deepEqual(adversarialModel(workspace, "x/main"), { model: "x/adv", source: "profile adversarial" });
  });
});

describe("addUsage", () => {
  const usage = (input: number, cacheRead: number, costUSD: number): Usage => ({
    ...emptyUsage(), tokens: { input, output: 1, reasoning: 2, cacheRead, cacheWrite: 0 }, costUSD, steps: 1,
  });

  it("returns the known side, or null when both are unknown", () => {
    const a = usage(1, 0, 1);
    assert.equal(addUsage(null, null), null);
    assert.equal(addUsage(a, null), a);
    assert.equal(addUsage(null, a), a);
  });

  it("sums tokens, cost and steps and recomputes the cache hit ratio", () => {
    const sum = addUsage(usage(60, 20, 0.5), usage(20, 0, 0.25));
    assert.deepEqual(sum?.tokens, { input: 80, output: 2, reasoning: 4, cacheRead: 20, cacheWrite: 0 });
    assert.equal(sum?.costUSD, 0.75);
    assert.equal(sum?.steps, 2);
    assert.equal(sum?.cacheHitRatio, 0.2);
  });

  it("has no cache hit ratio when no prompt tokens were used", () => {
    const sum = addUsage(usage(0, 0, 0), usage(0, 0, 0));
    assert.equal(sum?.cacheHitRatio, null);
  });
});

describe("review cache key", () => {
  it("is null outside git, without a commit and for an unknown base", async (t) => {
    withDataDir(t);
    assert.equal(await reviewCacheKey(plainDir(t), WORKING_TREE, PARTS), null);
    const unborn = plainDir(t);
    await git(unborn, "init", "-q");
    assert.equal(await reviewCacheKey(unborn, WORKING_TREE, PARTS), null);
    const repo = await gitRepo(t);
    assert.equal(await reviewCacheKey(repo, branchTarget("no-such"), PARTS), null);
  });

  it("is a stable 32-character hex key that follows kind, content and parts", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const tree = await reviewCacheKey(repo, WORKING_TREE, PARTS);
    assert.match(tree ?? "", /^[0-9a-f]{32}$/);
    assert.equal(await reviewCacheKey(repo, WORKING_TREE, PARTS), tree);
    assert.notEqual(await reviewCacheKey(repo, STAGED, PARTS), tree, "the target kind is part of the key");
    assert.notEqual(await reviewCacheKey(repo, WORKING_TREE, { ...PARTS, focus: "x" }), tree);
    assert.notEqual(await reviewCacheKey(repo, WORKING_TREE, { ...PARTS, model: "a/b" }), tree);
    assert.notEqual(await reviewCacheKey(repo, WORKING_TREE, { ...PARTS, adversarial: "agent default" }), tree);
    assert.notEqual(await reviewCacheKey(repo, branchTarget("main"), PARTS), tree);
    touch(repo);
    assert.notEqual(await reviewCacheKey(repo, WORKING_TREE, PARTS), tree);
    const stagedBefore = await reviewCacheKey(repo, STAGED, PARTS);
    await git(repo, "add", "app.js");
    assert.notEqual(await reviewCacheKey(repo, STAGED, PARTS), stagedBefore);
  });

  it("a commit changes the key even when the content stays the same", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const before = await reviewCacheKey(repo, WORKING_TREE, PARTS);
    await git(repo, "commit", "-q", "--allow-empty", "-m", "empty");
    assert.notEqual(await reviewCacheKey(repo, WORKING_TREE, PARTS), before);
  });
});

describe("review cache files", () => {
  const entry = { jobId: "review-1", model: "a/b", agent: "plan", rendered: "R", summary: "S", usage: null } as const;
  const cacheFile = (workspace: string, key: string): string => path.join(stateRoot(workspace), "review-cache", `${key}.json`);

  it("round trips an entry and keeps its usage", (t) => {
    withDataDir(t);
    const workspace = plainDir(t);
    assert.equal(readReviewCache(workspace, "abc123"), null, "a missing file is a miss");
    const usage = { ...emptyUsage(), costUSD: 0.5 };
    assert.equal(writeReviewCache(workspace, "abc123", { ...entry, usage }, "2026-01-01T00:00:00.000Z"), null);
    const read = readReviewCache(workspace, "abc123");
    assert.equal(read?.createdAt, "2026-01-01T00:00:00.000Z");
    assert.equal(read?.rendered, "R");
    assert.equal(read?.usage?.costUSD, 0.5);
    assert.equal(read?.model, "a/b");
  });

  it("treats a corrupt, outdated or incomplete file as a miss and fills missing fields", (t) => {
    withDataDir(t);
    const workspace = plainDir(t);
    const write = (key: string, text: string): void => {
      fs.mkdirSync(path.dirname(cacheFile(workspace, key)), { recursive: true });
      fs.writeFileSync(cacheFile(workspace, key), text);
    };
    write("aa", "{not json");
    write("bb", JSON.stringify({ version: 99, rendered: "x" }));
    write("cc", JSON.stringify({ version: 1 }));
    write("dd", "[1]");
    write("ee", JSON.stringify({ version: 1, rendered: "only rendered" }));
    for (const key of ["aa", "bb", "cc", "dd"]) assert.equal(readReviewCache(workspace, key), null, key);
    assert.deepEqual(readReviewCache(workspace, "ee"), {
      jobId: "", createdAt: "", model: null, agent: null, rendered: "only rendered", summary: "", usage: null,
    });
  });

  it("rejects a key that is not hexadecimal, so no path can escape the cache folder", (t) => {
    withDataDir(t);
    const workspace = plainDir(t);
    for (const key of ["../x", "ABC", "", "a/b", "a.json"]) {
      assert.throws(() => readReviewCache(workspace, key), TypeError, key);
      assert.match(writeReviewCache(workspace, key, entry) ?? "", /Invalid review cache key/);
    }
  });

  it("keeps the 20 newest entries", (t) => {
    withDataDir(t);
    const workspace = plainDir(t);
    for (let i = 0; i < 23; i++) {
      const key = `a${String(i).padStart(2, "0")}`;
      assert.equal(writeReviewCache(workspace, key, entry), null);
      const when = new Date(Date.UTC(2026, 0, 1, 0, 0, i));
      fs.utimesSync(cacheFile(workspace, key), when, when);
    }
    assert.equal(writeReviewCache(workspace, "fff", entry), null);
    const left = fs.readdirSync(path.dirname(cacheFile(workspace, "x"))).sort();
    assert.equal(left.length, 20);
    assert.ok(left.includes("fff.json"));
    assert.ok(!left.includes("a00.json") && !left.includes("a03.json"), "the oldest entries are gone");
  });

  it("reports why it could not cache instead of throwing", (t) => {
    withDataDir(t);
    const workspace = plainDir(t);
    const dir = path.dirname(cacheFile(workspace, "x"));
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, "a file where the cache folder should be");
    assert.equal(typeof writeReviewCache(workspace, "abc", entry), "string");
  });

  it("ignores a file that disappears while the cache is pruned", (t) => {
    withDataDir(t);
    const workspace = plainDir(t);
    writeReviewCache(workspace, "abc", entry);
    const stray = path.join(path.dirname(cacheFile(workspace, "x")), "dangling.json");
    try {
      fs.symlinkSync(path.join(path.dirname(stray), "gone"), stray);
    } catch {
      return;
    }
    assert.equal(writeReviewCache(workspace, "def", entry), null);
  });
});

describe("renderReview without adversarial text", () => {
  it("shows the empty-output line when the challenge has neither text nor error", () => {
    assert.match(renderReview("F", WORKING_TREE, { adversarial: { model: "a/b" } }), /The adversarial review returned no output\./);
  });
});
