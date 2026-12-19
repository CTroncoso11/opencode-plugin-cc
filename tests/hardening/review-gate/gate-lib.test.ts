import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { GLOBAL_SCOPE, setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { gateLastOf, parseStopReviewOutput, recordGateStop } from "../../../plugins/opencode/src/lib/review-gate.ts";
import { gateSkipDecision, resetGateBaseline, resolveGateModel } from "../../promise-api/reviews.ts";
import { worktreeFingerprint } from "../../promise-api/git.ts";
import { loadState, updateState } from "../../../plugins/opencode/src/lib/state.ts";
import { commitFile, gitRepo, model, modelLister, plainDir, withDataDir } from "./support.ts";

const KNOWN = modelLister([model("vendor", "requested"), model("vendor", "other")]);

describe("resolveGateModel", () => {
  it("uses no model and no note when nothing is configured", async (t) => {
    withDataDir(t);
    assert.deepEqual(await resolveGateModel(KNOWN, plainDir(t)), { model: undefined, note: null });
  });

  it("uses gate.model when the server knows it", async (t) => {
    withDataDir(t);
    setConfigValue(GLOBAL_SCOPE, "gate.model", "vendor/requested");
    assert.deepEqual(await resolveGateModel(KNOWN, plainDir(t)), { model: "vendor/requested", note: null });
  });

  it("resolves a profile name to its model", async (t) => {
    withDataDir(t);
    setConfigValue(GLOBAL_SCOPE, "profiles.cheap", "vendor/other");
    setConfigValue(GLOBAL_SCOPE, "gate.model", "cheap");
    assert.equal((await resolveGateModel(KNOWN, plainDir(t))).model, "vendor/other");
  });

  it("falls through to commandModels.gate and says why", async (t) => {
    withDataDir(t);
    setConfigValue(GLOBAL_SCOPE, "gate.model", "nobody/model");
    setConfigValue(GLOBAL_SCOPE, "commandModels.gate", "vendor/requested");
    const { model: chosen, note } = await resolveGateModel(KNOWN, plainDir(t));
    assert.equal(chosen, "vendor/requested");
    assert.match(note ?? "", /The gate model nobody\/model \(config gate\.model\) is not available: .*Unknown provider "nobody".* Using vendor\/requested \(config commandModels\.gate\)\.$/);
  });

  it("uses the OpenCode default model when every candidate is unknown", async (t) => {
    withDataDir(t);
    setConfigValue(GLOBAL_SCOPE, "gate.model", "nobody/model");
    setConfigValue(GLOBAL_SCOPE, "commandModels.gate", "vendor/missing");
    const { model: chosen, note } = await resolveGateModel(KNOWN, plainDir(t));
    assert.equal(chosen, undefined);
    assert.match(note ?? "", /nobody\/model.*vendor\/missing.*Using the OpenCode default model\.$/);
  });

  it("checks a model named twice only once", async (t) => {
    withDataDir(t);
    setConfigValue(GLOBAL_SCOPE, "gate.model", "nobody/model");
    setConfigValue(GLOBAL_SCOPE, "commandModels.gate", "nobody/model");
    const { note } = await resolveGateModel(KNOWN, plainDir(t));
    assert.equal(note?.match(/nobody\/model \(/g)?.length, 1);
  });

  it("accepts the model when the server's list cannot be read", async (t) => {
    withDataDir(t);
    setConfigValue(GLOBAL_SCOPE, "gate.model", "vendor/requested");
    const broken = modelLister([], new Error("offline"));
    assert.deepEqual(await resolveGateModel(broken, plainDir(t)), { model: "vendor/requested", note: null });
  });

  it("treats a variant the model does not have as unavailable", async (t) => {
    withDataDir(t);
    setConfigValue(GLOBAL_SCOPE, "gate.model", "vendor/requested#fast");
    const withVariants = modelLister([{ providerID: "vendor", id: "requested", variants: [{ id: "slow" }] }]);
    const { model: chosen, note } = await resolveGateModel(withVariants, plainDir(t));
    assert.equal(chosen, undefined);
    assert.match(note ?? "", /no variant "fast"/);
  });
});

describe("gateLastOf", () => {
  it("reads the shape the gate writes", () => {
    assert.deepEqual(gateLastOf({ gateLast: { tree: "t", head: "h", reviewed: true, extra: 1 } }), { tree: "t", head: "h", reviewed: true });
    assert.deepEqual(gateLastOf({ gateLast: { tree: "t", head: null, reviewed: false } }), { tree: "t", head: null, reviewed: false });
    assert.deepEqual(gateLastOf({ gateLast: { tree: "t" } }), { tree: "t" });
  });

  it("drops fields of the wrong type and rejects a record without a tree", () => {
    assert.deepEqual(gateLastOf({ gateLast: { tree: "t", head: 5, reviewed: "yes" } }), { tree: "t" });
    for (const gateLast of [undefined, null, "t", 1, [], { tree: 1 }, { head: "h" }]) {
      assert.equal(gateLastOf({ gateLast }), null, JSON.stringify(gateLast));
    }
  });
});

describe("gateSkipDecision", () => {
  it("never skips with gate.skipUnchanged off, and does not even read git", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    setConfigValue(GLOBAL_SCOPE, "gate.skipUnchanged", false);
    assert.deepEqual(await gateSkipDecision(repo, {}), { skip: false, fingerprint: null });
  });

  it("never skips outside git", async (t) => {
    withDataDir(t);
    assert.deepEqual(await gateSkipDecision(plainDir(t), {}), { skip: false, fingerprint: null });
  });

  it("skips a clean tree first and marks it as the baseline", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const decision = await gateSkipDecision(repo, {});
    assert.equal(decision.skip, true);
    assert.equal(decision.baseline, true);
    assert.match(decision.reason ?? "", /no uncommitted change/);
    assert.ok(decision.fingerprint);
  });

  it("reviews a dirty tree that has no record", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    fs.writeFileSync(path.join(repo, "app.js"), "changed\n");
    const decision = await gateSkipDecision(repo, {});
    assert.equal(decision.skip, false);
    assert.ok(decision.fingerprint);
  });

  it("skips the tree and HEAD of the record, with a reason for each kind of record", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    fs.writeFileSync(path.join(repo, "app.js"), "changed\n");
    const fingerprint = await worktreeFingerprint(repo);
    assert.ok(fingerprint);
    const base = { tree: fingerprint.tree, head: fingerprint.head };
    const reviewed = await gateSkipDecision(repo, { gateLast: { ...base, reviewed: true } });
    assert.deepEqual([reviewed.skip, reviewed.reason], [true, "no change since the last allowed stop review"]);
    assert.equal(reviewed.baseline, undefined);
    const legacy = await gateSkipDecision(repo, { gateLast: base });
    assert.equal(legacy.reason, "no change since the last allowed stop review");
    const seen = await gateSkipDecision(repo, { gateLast: { ...base, reviewed: false } });
    assert.equal(seen.reason, "git shows no change and HEAD has not moved since the gate first saw this tree");
  });

  it("reviews when the tree or HEAD moved since the record, or the record is malformed", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const fingerprint = await worktreeFingerprint(repo);
    assert.ok(fingerprint);
    const same = { tree: fingerprint.tree, head: fingerprint.head, reviewed: true };
    assert.equal((await gateSkipDecision(repo, { gateLast: { ...same, tree: "other" } })).skip, false);
    assert.equal((await gateSkipDecision(repo, { gateLast: { ...same, head: "other" } })).skip, false);
    assert.equal((await gateSkipDecision(repo, { gateLast: { tree: fingerprint.tree } })).skip, false, "a record without head never matches a repository with commits");
    assert.equal((await gateSkipDecision(repo, { gateLast: "garbage" })).skip, false);
    assert.equal((await gateSkipDecision(repo, { gateLast: { head: "h" } })).skip, false);
    await commitFile(repo, "b.js", "b\n");
    assert.equal((await gateSkipDecision(repo, { gateLast: same })).skip, false, "a commit that keeps the tree clean still moves HEAD");
  });

  it("a repository without commits has no head tree, so its first stop is reviewed", async (t) => {
    withDataDir(t);
    const dir = plainDir(t);
    const { runCommand } = await import("../../promise-api/process.ts");
    await runCommand("git", ["init", "-q"], { cwd: dir });
    const decision = await gateSkipDecision(dir, {});
    assert.equal(decision.skip, false);
    assert.equal(decision.fingerprint?.head, null);
    assert.equal(decision.fingerprint?.headTree, null);
  });
});

describe("recordGateStop and resetGateBaseline", () => {
  it("records a stop with the model and a timestamp", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const fingerprint = await worktreeFingerprint(repo);
    recordGateStop(repo, fingerprint, { model: "a/b", reviewed: true }, "2026-01-01T00:00:00.000Z");
    assert.deepEqual(loadState(repo)["gateLast"], {
      tree: fingerprint?.tree, head: fingerprint?.head, reviewed: true, model: "a/b", at: "2026-01-01T00:00:00.000Z",
    });
    recordGateStop(repo, fingerprint, { reviewed: false });
    const last = loadState(repo)["gateLast"];
    assert.ok(typeof last === "object" && last !== null && "model" in last && last.model === null);
  });

  it("does nothing without a fingerprint", (t) => {
    withDataDir(t);
    const dir = plainDir(t);
    recordGateStop(dir, null, { reviewed: true });
    assert.equal(loadState(dir)["gateLast"], undefined);
  });

  it("resetGateBaseline keeps no record for a dirty tree or without git, and records a clean one", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    updateState(repo, (state) => {
      state["gateLast"] = { tree: "stale" };
    });
    await resetGateBaseline(repo);
    assert.equal((gateLastOf(loadState(repo)))?.reviewed, false);
    fs.writeFileSync(path.join(repo, "app.js"), "changed\n");
    await resetGateBaseline(repo);
    assert.equal(loadState(repo)["gateLast"], undefined);
    const dir = plainDir(t);
    updateState(dir, (state) => {
      state["gateLast"] = { tree: "stale" };
    });
    await resetGateBaseline(dir);
    assert.equal(loadState(dir)["gateLast"], undefined);
  });
});

describe("parseStopReviewOutput", () => {
  const unexpected = /returned an unexpected answer/;

  it("allows on a first line that starts with ALLOW:", () => {
    assert.deepEqual(parseStopReviewOutput("ALLOW: fine"), { ok: true, reason: null });
    assert.deepEqual(parseStopReviewOutput("  \nALLOW:\nmore text"), { ok: true, reason: null });
    assert.deepEqual(parseStopReviewOutput("ALLOW: fine\r\nBLOCK: later lines are ignored"), { ok: true, reason: null });
  });

  it("blocks with the first line's reason, or the whole text when the reason is empty", () => {
    assert.equal(parseStopReviewOutput("BLOCK: lost export\nmore").reason, "OpenCode stop-time review found issues that still need fixes before ending the session: lost export");
    assert.match(parseStopReviewOutput("BLOCK:\nthe details are below").reason ?? "", /session: BLOCK:\nthe details are below$/);
    assert.equal(parseStopReviewOutput("BLOCK: x").ok, false);
  });

  it("blocks with a clear reason on empty output", () => {
    for (const raw of [null, undefined, "", "  \r\n\t "]) {
      const verdict = parseStopReviewOutput(raw);
      assert.equal(verdict.ok, false);
      assert.match(verdict.reason ?? "", /returned no final output/);
    }
  });

  it("blocks on anything else, including a verdict that is not on the first line", () => {
    for (const raw of ["Looks good", "allow: fine", "ALLOW fine", "Review:\nALLOW: fine", "OK", "BLOCK"]) {
      const verdict = parseStopReviewOutput(raw);
      assert.equal(verdict.ok, false, raw);
      assert.match(verdict.reason ?? "", unexpected, raw);
    }
  });
});
