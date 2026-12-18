import "./hardening/flows/server-env.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import * as oc from "../plugins/opencode/src/api.ts";
import { OpenCodeApiError, type ErrorKind } from "../plugins/opencode/src/api.ts";
import { writeTextAtomic } from "../plugins/opencode/src/lib/fs.ts";
import { isRecord } from "../plugins/opencode/src/lib/json.ts";
import { runCommand } from "../plugins/opencode/src/lib/process.ts";
import { jobReportPath } from "../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../plugins/opencode/src/lib/tracked-jobs.ts";
import { cleanupTmpDir, createTmpDir } from "./helpers.mjs";
import { verdictText } from "./support.ts";
import { serveFake, useRepo, writingAgent } from "./hardening/flows/helpers.ts";
import type { V2Options } from "./v2-fixture.mjs";

/** A git repository with a commit and a data folder, served by a fake OpenCode whose agent follows "write <file>=<text>". */
async function setup(t: TestContext, options: V2Options = {}): Promise<string> {
  const repo = await useRepo(t);
  await serveFake(t, { onPrompt: writingAgent, ...options });
  return repo;
}

/** A check for assert.rejects: an OpenCodeApiError of `kind` with the CLI exit code. */
const apiError = (kind: ErrorKind, exitCode: number, message?: RegExp) => (error: unknown): boolean => {
  assert.ok(error instanceof OpenCodeApiError, `not an OpenCodeApiError: ${String(error)}`);
  assert.equal(error.kind, kind, error.message);
  assert.equal(error.exitCode, exitCode);
  if (message) assert.match(error.message, message);
  return true;
};

const worktrees = async (repo: string): Promise<number> => (await runCommand("git", ["worktree", "list"], { cwd: repo })).stdout.trim().split("\n").length;

describe("code mode API: job labels and references", () => {
  it("stores name and tags, resolves @<name> and last, and lists by tag and name", async (t) => {
    const repo = await setup(t);
    const started = await oc.task("write n.txt=one", { cwd: repo, name: "labelled", tags: ["api", "x"] });
    const done = await oc.wait("@labelled", { cwd: repo, maxWait: 60 });
    assert.equal(done.id, started.id);
    const summary = await oc.status("last", { cwd: repo });
    assert.equal(summary.name, "labelled");
    assert.deepEqual(summary.tags, ["api", "x"]);
    assert.deepEqual((await oc.list({ cwd: repo, tags: ["api"] })).map((job) => job.id), [started.id]);
    assert.deepEqual(await oc.list({ cwd: repo, name: "other" }), []);
    await assert.rejects(oc.status("@failed", { cwd: repo }), apiError("not_found", 4));
  });
});

describe("code mode API: tasks", () => {
  it("starts a task, waits for it and reads its status, result and list entry as data", async (t) => {
    const repo = await setup(t);
    const started = await oc.task("write a.txt=one", { cwd: repo, title: "First" });
    assert.match(started.id, /^task-/);
    assert.equal(started.workspace, repo);
    assert.deepEqual(started.next, [`wait("${started.id}")`, `status("${started.id}")`, `cancel("${started.id}")`]);

    const done = await oc.wait(started.id, { cwd: repo, maxWait: 60 });
    assert.equal(done.status, "completed");
    assert.equal(done.done, true);
    assert.equal(done.waiting, false);
    assert.equal(done.exitCode, 0);
    assert.equal(done.title, "First");
    assert.equal(done.summary, "Final V2 output");
    assert.equal(done.truncated, false);
    assert.equal(done.report, undefined);
    assert.ok(done.reportFile && fs.readFileSync(done.reportFile, "utf8").includes(`## Job: ${started.id}`));
    assert.deepEqual(done.files, ["a.txt"]);
    assert.equal(done.children, null);
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\n");

    const summary = await oc.status(started.id.slice(0, 14), { cwd: repo });
    assert.equal(summary.id, started.id);
    assert.equal(summary.status, "completed");
    assert.equal(summary.logFile, done.logFile);

    const full = await oc.result(started.id, { cwd: repo, full: true });
    assert.match(full.report ?? "", /### Output\n\nFinal V2 output/);
    assert.equal((await oc.result(undefined, { cwd: repo })).id, started.id, "without an id: the newest finished job");
    assert.ok((await oc.list({ cwd: repo })).some((job) => job.id === started.id));
    assert.deepEqual(await oc.list({ cwd: repo, status: "running" }), []);
  });

  it("runs a task to its end and reports a failed job as data with its exit code", async (t) => {
    const repo = await setup(t, { outcome: "failed" });
    const failed = await oc.run("write b.txt=two", { cwd: repo, maxWait: 60 });
    assert.equal(failed.status, "failed");
    assert.equal(failed.exitCode, 1);
    assert.ok(failed.error);
    assert.equal(failed.summary, failed.error);
    assert.deepEqual(failed.next, [`result("${failed.id}", { full: true })`]);
  });

  it("returns a job that still runs at maxWait instead of waiting on, and cancels it", async (t) => {
    let busy = true;
    const repo = await setup(t, { active: () => busy });
    const started = await oc.task("Keep going", { cwd: repo });
    const running = await oc.wait(started.id, { cwd: repo, maxWait: 0 });
    assert.equal(running.done, false);
    assert.equal(running.exitCode, 2);
    assert.equal(running.reportFile, null);
    assert.match(running.summary, /is still (pending|queued|running)/);
    assert.deepEqual(running.next, [`wait("${started.id}")`, `cancel("${started.id}")`]);
    await assert.rejects(oc.result(started.id, { cwd: repo }), apiError("running", 2, /wait-and-result/));

    const controller = new AbortController();
    const waiting = oc.wait(started.id, { cwd: repo, maxWait: 60, signal: controller.signal });
    controller.abort();
    await assert.rejects(waiting, apiError("interrupted", 1));

    const cancelled = await oc.cancel(started.id, { cwd: repo });
    assert.equal(cancelled.id, started.id);
    assert.deepEqual(cancelled.cancelled, [started.id]);
    assert.equal(cancelled.alreadyStopped, null);
    busy = false;
    assert.equal((await oc.status(started.id, { cwd: repo })).status, "cancelled");
    const again = await oc.cancel(started.id, { cwd: repo });
    assert.deepEqual([again.cancelled, again.alreadyStopped], [[], "cancelled"]);
    assert.deepEqual(await oc.cancel(undefined, { cwd: repo }), { id: null, cancelled: [], children: [], alreadyStopped: null, keptWorktrees: 0 });
  });

  it("returns a job that waits for input at once, with waiting: true and no report file", async (t) => {
    const repo = await setup(t);
    const job = createJobRecord(repo, "task", { status: "waiting-input", pid: process.pid, title: "Asks" });
    const waiting = await oc.wait(job.id, { cwd: repo, maxWait: 60 });
    assert.deepEqual([waiting.done, waiting.waiting, waiting.exitCode, waiting.reportFile], [false, true, 5, null]);
    assert.equal(waiting.next[0], `sh "$CLAUDE_PLUGIN_ROOT/scripts/run.sh" answer ${job.id} <answer>`);
    assert.equal(fs.existsSync(jobReportPath(repo, job.id)), false);
  });

  it("gives the started job when the signal aborts during the start, and never leaves a job without its worker", async (t) => {
    const repo = await setup(t);
    for (const delay of [0, 5, 20, 60, 150]) {
      const controller = new AbortController();
      const starting = oc.task(`write d${delay}.txt=1`, { cwd: repo, signal: controller.signal });
      setTimeout(() => controller.abort(), delay);
      const outcome = await starting.then((job) => job.id, (error: unknown) => (error instanceof OpenCodeApiError ? error.kind : String(error)));
      if (outcome !== "interrupted") assert.match(outcome, /^task-/);
    }
    const jobs = await oc.list({ cwd: repo, limit: 50 });
    for (const job of jobs) {
      const done = await oc.wait(job.id, { cwd: repo, maxWait: 60 });
      assert.equal(done.status, "completed", `${job.id}: ${done.summary}`);
    }
  });

  it("fails with the kind and exit code of the CLI", async (t) => {
    const repo = await setup(t);
    await assert.rejects(oc.status("task-nothing", { cwd: repo }), apiError("not_found", 4, /task-nothing/));
    await assert.rejects(oc.wait("task-nothing", { cwd: repo }), apiError("not_found", 4));
    await assert.rejects(oc.task("   ", { cwd: repo }), apiError("usage", 3, /No task text/));
    await assert.rejects(oc.task("Do it", { cwd: repo, maxCost: -1 }), apiError("usage", 3, /--max-cost/));
    await assert.rejects(oc.task("Do it", { cwd: repo, model: "nobody/none" }), (error: unknown) => error instanceof OpenCodeApiError && error.exitCode !== 0);
    await assert.rejects(oc.task("Do it", { cwd: path.join(repo, "missing") }), apiError("usage", 3, /does not exist/));
    await assert.rejects(oc.list({ cwd: repo, limit: 0 }), apiError("usage", 3, /--limit/));
    await assert.rejects(oc.result(undefined, { cwd: repo }), apiError("not_found", 4));
    await assert.rejects(oc.bestOf("x", { cwd: repo, models: ["vendor/requested"] }), apiError("usage", 3, /2 to 5/));
  });
});

describe("code mode API: pack options and other commands", () => {
  it("passes the pack task options to the CLI flags", async (t) => {
    const repo = await setup(t);
    await assert.rejects(oc.task("Do it", { cwd: repo, stallSteps: 0 }), apiError("usage", 3, /--stall-steps/));
    await assert.rejects(oc.task("Do it", { cwd: repo, cheapFirst: true }), apiError("usage", 3, /cheap/));
    const done = await oc.run("write t.txt=1", {
      cwd: repo, maxWait: 60, topic: "api", redactSecrets: true, noReuse: true, checkpointEvery: 50, noCheapFirst: true,
    });
    assert.equal(done.status, "completed");
  });

  it("runs another subcommand with --json and maps a failure without JSON to its kind", async (t) => {
    const repo = await setup(t);
    const estimated = await oc.command("costs", ["estimate", "--", "write e.txt=1"], { cwd: repo });
    assert.equal(estimated.exitCode, 0);
    assert.ok(isRecord(estimated.data));
    assert.equal(estimated.data["kind"], "task");
    await assert.rejects(oc.command("task-worker", [], { cwd: repo }), apiError("usage", 3, /Unknown command/));
    await assert.rejects(oc.command("nothing", [], { cwd: repo }), apiError("usage", 3, /Unknown command/));
    await assert.rejects(oc.command("history", ["task-nothing"], { cwd: repo }), apiError("not_found", 4));
  });
});

describe("code mode API: isolated jobs", () => {
  it("applies one isolated job and discards another", async (t) => {
    const repo = await setup(t);
    const kept = await oc.run("write kept.txt=yes", { cwd: repo, isolate: true, maxWait: 60 });
    assert.equal(kept.worktree?.state, "pending");
    assert.deepEqual(kept.next, [`apply("${kept.id}")`, `discard("${kept.id}")`]);
    assert.equal(fs.existsSync(path.join(repo, "kept.txt")), false, "the change waits in the worktree");
    const applied = await oc.apply(kept.id, { cwd: repo });
    assert.deepEqual({ ...applied, workspace: "" }, {
      id: kept.id, workspace: "", applied: true, files: ["kept.txt"], conflicts: [], kept: false, leftover: null, entries: null,
    });
    assert.equal(fs.readFileSync(path.join(repo, "kept.txt"), "utf8"), "yes\n");
    assert.equal((await oc.status(kept.id, { cwd: repo })).worktree?.state, "applied");

    const dropped = await oc.run("write dropped.txt=no", { cwd: repo, isolate: true, maxWait: 60 });
    const discarded = await oc.discard(dropped.id, { cwd: repo });
    assert.deepEqual([discarded.files, discarded.state, discarded.entries], [["dropped.txt"], "pending", null]);
    assert.equal(fs.existsSync(path.join(repo, "dropped.txt")), false);
    assert.equal(await worktrees(repo), 1);
    await assert.rejects(oc.apply(dropped.id, { cwd: repo }), apiError("usage", 3, /already discarded/));
  });

  it("runs a fanout and applies the completed tasks", async (t) => {
    const repo = await setup(t);
    const started = await oc.fanout(["write f1.txt=one", { prompt: "write f2.txt=two", title: "Second" }], { cwd: repo, concurrency: 2 });
    assert.equal(started.type, "fanout");
    assert.equal(started.dirty, false);
    assert.deepEqual(started.children.map((child) => [child.n, child.label]), [[1, "write f1.txt=one"], [2, "Second"]]);
    const done = await oc.wait(started.id, { cwd: repo, maxWait: 120 });
    assert.equal(done.status, "completed", done.summary);
    assert.deepEqual(done.children?.map((child) => [child.status, child.files]), [["completed", ["f1.txt"]], ["completed", ["f2.txt"]]]);
    assert.deepEqual(done.next, [`apply("${started.id}")`, `discard("${started.id}")`]);

    const applied = await oc.apply(started.id, { cwd: repo });
    assert.deepEqual(applied.entries, { applied: [1, 2], conflicted: [], skipped: [] });
    assert.deepEqual(applied.files, ["f1.txt", "f2.txt"]);
    assert.equal(await worktrees(repo), 1);
    const nothing = await oc.discard(started.id, { cwd: repo });
    assert.deepEqual(nothing.entries, []);
  });

  it("runs a best-of, picks one candidate and removes the others", async (t) => {
    const repo = await setup(t);
    const started = await oc.bestOf("write best.txt=x", { cwd: repo, models: ["vendor/requested", "env/model"], verify: "git --version" });
    assert.equal(started.type, "best-of");
    const done = await oc.wait(started.id, { cwd: repo, maxWait: 120 });
    assert.deepEqual(done.children?.map((child) => [child.label, child.status, child.verifyPassed]), [
      ["vendor/requested", "completed", true], ["env/model", "completed", true],
    ]);
    assert.deepEqual(done.next, [`pick("${started.id}", 1)`, `pick("${started.id}", 2)`, `discard("${started.id}")`]);
    await assert.rejects(oc.pick(started.id, 7, { cwd: repo }), apiError("usage", 3, /No entry 7/));

    const picked = await oc.pick(started.id, 2, { cwd: repo });
    assert.deepEqual([picked.applied, picked.files, picked.entries?.applied], [true, ["best.txt"], [2]]);
    assert.equal(await worktrees(repo), 1, "the other candidate's worktree is gone");
    const after = await oc.status(started.id, { cwd: repo });
    assert.deepEqual(after.children?.map((child) => [child.picked, child.discarded]), [[false, true], [true, false]]);
  });

  it("discards every candidate of a best-of", async (t) => {
    const repo = await setup(t);
    const started = await oc.bestOf("write gone.txt=x", { cwd: repo, models: ["vendor/requested", "env/model"] });
    await oc.wait(started.id, { cwd: repo, maxWait: 120 });
    const discarded = await oc.discard(started.id, { cwd: repo });
    assert.deepEqual([discarded.entries, discarded.files], [[1, 2], ["gone.txt"]]);
    assert.equal(await worktrees(repo), 1);
  });
});

describe("atomic report files", () => {
  it("replaces a file whole and leaves no temporary file", (t) => {
    const folder = createTmpDir("opencode-atomic");
    t.after(() => cleanupTmpDir(folder));
    const file = path.join(folder, "nested", "job.report.md");
    writeTextAtomic(file, "first\n");
    writeTextAtomic(file, "second\n");
    assert.equal(fs.readFileSync(file, "utf8"), "second\n");
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["job.report.md"]);
  });
});

describe("code mode API: review and cost", () => {
  it("runs a review to its end and returns its result", async (t) => {
    const repo = await setup(t);
    fs.writeFileSync(path.join(repo, "README.md"), "# changed\n");
    const announced: string[] = [];
    const review = await oc.review({ cwd: repo, full: true, onJob: (id) => announced.push(id) });
    assert.deepEqual(announced, [review.id], "onJob gets the job id once");
    assert.equal(review.type, "review");
    assert.equal(review.status, "completed");
    assert.equal(review.exitCode, 0);
    assert.match(review.report ?? "", /Target: working tree changes/);
    await assert.rejects(oc.review({ cwd: repo, scope: "branch", base: "main", focus: "" }), apiError("usage", 3));
  });

  it("gives a review's verdict as data, also from the review cache", async (t) => {
    const repo = await setup(t, { text: verdictText("needs-attention", "README.md") });
    fs.writeFileSync(path.join(repo, "README.md"), "# changed\n");
    const review = await oc.review({ cwd: repo });
    const expected = {
      review: { verdict: "needs-attention", findings: [{ file: "README.md", line: 3, severity: "high", summary: "bug" }] }, adversarial: null, warning: null,
    };
    assert.deepEqual(review.verdict, expected);
    assert.equal(review.routing?.source, "agent default");
    assert.equal(review.routing?.tier, null);
    const cached = await oc.review({ cwd: repo, full: true });
    assert.match(cached.report ?? "", /Review Cache\*\*: hit/);
    assert.deepEqual(cached.verdict, expected);
  });

  it("gives the routing tier, stall, pause, checkpoints and time of a job, and null without them", async (t) => {
    const repo = await setup(t);
    const time = { totalMs: 10, waitingMs: 1, modelMs: 5, toolsMs: 4, verifyMs: 0 };
    const job = createJobRecord(repo, "task", {
      status: "completed",
      routing: { profile: "cheap", source: "routing cheap", tier: "cheap", reason: "cheap-first" },
      control: {
        stall: { reason: "repeat", step: 2, at: 1, message: "Stalled: same call", handoff: "Hand it over" },
        pause: { reason: "checkpoint", step: 4, at: 2, state: "continued" }, checkpoints: 1, time,
      },
    });
    const status = await oc.status(job.id, { cwd: repo });
    assert.deepEqual(status.routing, { tier: "cheap", reason: "cheap-first", source: "routing cheap", profile: "cheap" });
    assert.deepEqual(status.stall, { reason: "repeat", step: 2, message: "Stalled: same call", handoff: "Hand it over" });
    assert.deepEqual(status.pause, { reason: "checkpoint", step: 4, state: "continued" });
    assert.deepEqual([status.checkpoints, status.time], [1, time]);
    const plain = await oc.status(createJobRecord(repo, "task", { status: "completed" }).id, { cwd: repo });
    assert.deepEqual([plain.routing, plain.verdict, plain.stall, plain.pause, plain.checkpoints, plain.time], [null, null, null, null, null, null]);
  });

  it("reports the spend of the workspace", async (t) => {
    const repo = await setup(t);
    await oc.run("write c.txt=1", { cwd: repo, maxWait: 60 });
    const report = await oc.cost({ cwd: repo, days: 2 });
    assert.equal(report.scope, "workspace");
    assert.equal(report.workspace, repo);
    assert.equal(report.range.days, 2);
    assert.equal(report.plugin.jobs, 1);
    assert.equal(report.budget.dailyUSD, null);
    await assert.rejects(oc.cost({ cwd: repo, days: 2, since: "2026-01-01" }), apiError("usage", 3, /either --days or --since/));
  });
});
