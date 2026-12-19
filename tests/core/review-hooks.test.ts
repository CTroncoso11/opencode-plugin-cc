import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { Effect } from "effect";
import { claimCrossReviews } from "../../plugins/opencode/src/core/cross-review.ts";
import { resetGateBaseline, recordGateStop, layer as gateLayer } from "../../plugins/opencode/src/core/gate-state.ts";
import { runHook } from "../../plugins/opencode/src/core/hook-main.ts";
import { CommandFailedError, OpenCodeError } from "../../plugins/opencode/src/core/errors.ts";
import { readCache, writeCache } from "../../plugins/opencode/src/core/review-cache.ts";
import { assertReviewBase, resolveReviewTarget } from "../../plugins/opencode/src/core/review-target.ts";
import { ProcessLive } from "../../plugins/opencode/src/core/services/Process.ts";
import { StateStoreWithLock } from "../../plugins/opencode/src/core/services/StateStore.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../plugins/opencode/src/lib/config.ts";
import { cacheDir } from "../../plugins/opencode/src/lib/review.ts";
import { loadState, stateFilePath, upsertJob } from "../../plugins/opencode/src/lib/state.ts";
import { gitRepo, plainDir, withDataDir } from "../hardening/review-gate/support.ts";

const ENTRY = { jobId: "review-1", model: null, agent: null, rendered: "R", summary: "S", usage: null, verdict: null };

describe("claimCrossReviews program", () => {
  const setup = (t: Parameters<typeof withDataDir>[0]): string => {
    withDataDir(t);
    const workspace = plainDir(t);
    setConfigValue(GLOBAL_SCOPE, "crossReview", true);
    upsertJob(workspace, {
      id: "task-1", type: "task", status: "completed", agent: "build", request: { isWrite: true },
      filesChanged: { files: ["a.js"], stat: null }, completedAt: new Date().toISOString(),
    });
    return workspace;
  };

  it("announces a job once when claims run at the same time", async (t) => {
    const workspace = setup(t);
    const claim = claimCrossReviews(workspace).pipe(Effect.provide(StateStoreWithLock));
    const results = await Effect.runPromise(Effect.all([claim, claim, claim, claim], { concurrency: "unbounded" }));
    assert.equal(results.flat().length, 1);
    assert.deepEqual(loadState(workspace).jobs?.map((job) => Object.keys(job["crossReview"] ?? {})), [["notifiedAt"]]);
  });

  it("does not rewrite state.json when there is nothing to claim", async (t) => {
    const workspace = setup(t);
    const claim = claimCrossReviews(workspace).pipe(Effect.provide(StateStoreWithLock));
    await Effect.runPromise(claim);
    const file = stateFilePath(workspace);
    const before = fs.statSync(file).mtimeMs;
    fs.utimesSync(file, new Date(before - 60_000), new Date(before - 60_000));
    const stamped = fs.statSync(file).mtimeMs;
    assert.deepEqual(await Effect.runPromise(claim), []);
    assert.equal(fs.statSync(file).mtimeMs, stamped);
  });
});

describe("the review cache programs", () => {
  it("write atomically, leave no temporary file and prune the oldest entries", async (t) => {
    withDataDir(t);
    const workspace = plainDir(t);
    for (let i = 0; i < 23; i++) assert.equal(await Effect.runPromise(writeCache(workspace, i.toString(16).padStart(32, "0"), ENTRY)), null);
    const names = fs.readdirSync(cacheDir(workspace));
    assert.equal(names.length, 20);
    assert.deepEqual(names.filter((name) => !name.endsWith(".json")), []);
    const hit = await Effect.runPromise(readCache(workspace, "16".padStart(32, "0")));
    assert.equal(hit?.jobId, "review-1");
  });

  it("report a bad key as the reason and never fail", async (t) => {
    withDataDir(t);
    const workspace = plainDir(t);
    assert.match((await Effect.runPromise(writeCache(workspace, "../x", ENTRY))) ?? "", /Invalid review cache key/);
    assert.equal(fs.existsSync(path.join(cacheDir(workspace), "..", "x.json")), false);
  });
});

describe("the review target programs", () => {
  it("fall back to the working tree when the server has no base and the repository has none", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t, "main");
    const source = { vcsStatus: Effect.succeed([]), vcsBase: Effect.fail(new OpenCodeError({ message: "no vcs" })) };
    const target = await Effect.runPromise(resolveReviewTarget(source, repo).pipe(Effect.provide(ProcessLive)));
    assert.equal(target.kind, "working-tree");
    assert.match(target.note ?? "", /Fell back to working tree/);
  });

  it("reject an unknown base with a usage failure", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const failure = await Effect.runPromise(Effect.flip(assertReviewBase(repo, "no-such-ref").pipe(Effect.provide(ProcessLive))));
    assert.equal(failure._tag, "UsageError");
  });
});

describe("the stop gate state programs", () => {
  it("record a stop and reset the baseline in one locked update", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const fingerprint = { tree: "t", head: "h", headTree: "t" };
    await Effect.runPromise(recordGateStop(repo, fingerprint, { model: "a/b", reviewed: true }).pipe(Effect.provide(gateLayer)));
    assert.equal(loadState(repo)["gateLast"] !== undefined, true);
    await Effect.runPromise(resetGateBaseline(repo).pipe(Effect.provide(gateLayer)));
    const last = loadState(repo)["gateLast"];
    assert.equal(typeof last === "object" && last !== null && "reviewed" in last ? last.reviewed : null, false);
  });
});

describe("runHook", () => {
  it("reports a typed failure and a defect as one line and always resolves", async () => {
    const lines: string[] = [];
    await runHook(Effect.fail(new CommandFailedError({ message: "boom" })), (message) => lines.push(message));
    await runHook(Effect.sync(() => {
      throw new Error("defect");
    }), (message) => lines.push(message));
    await runHook(Effect.void, (message) => lines.push(message));
    assert.deepEqual(lines, ["boom", "defect"]);
  });
});
