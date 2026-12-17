import assert from "node:assert/strict";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { describe, it, test } from "node:test";
import { cli, serveV2 } from "./v2-fixture.mjs";
import { excerpt, formatUsage, renderSummary } from "../plugins/opencode/scripts/lib/report-summary.mjs";
import { registerReportSection, unregisterReportSection } from "../plugins/opencode/scripts/lib/render.mjs";

const LONG_OUTPUT = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
const fullReportPath = (stdout) => stdout.match(/- \*\*Full Report\*\*: (.+)/)?.[1];

test("run starts a tracked task, blocks until it ends and prints the report", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  const done = await run("run", "Reply with the final output");
  assert.equal(done.exitCode, 0, done.stderr);
  const id = done.stderr.match(/OpenCode task started: (task-\S+)/)?.[1];
  assert.ok(id, done.stderr);
  assert.match(done.stdout, new RegExp(`^## Job: ${id}`));
  assert.match(done.stdout, /- \*\*Status\*\*: completed/);
  assert.match(done.stdout, /Final V2 output/);

  const viaTask = await run("task", "--wait", "--max-wait", "30", "Reply again");
  assert.equal(viaTask.exitCode, 0, viaTask.stderr);
  assert.match(viaTask.stdout, /^## Job: task-/);
});

test("run returns exit 2 with the task ID when --max-wait passes, and the job keeps running", async (t) => {
  const { baseUrl } = await serveV2(t, { onPrompt: () => delay(2500) });
  const run = cli(t, baseUrl);
  const started = await run("run", "--max-wait", "1", "Slow task");
  assert.equal(started.exitCode, 2, started.stderr);
  const running = JSON.parse(started.stdout.trim().split("\n").pop());
  assert.equal(running.status, "running");
  assert.match(running.task_id, /^task-/);

  const waited = await run("wait-and-result", running.task_id, "--max-wait", "30");
  assert.equal(waited.exitCode, 0, waited.stderr);
  assert.match(waited.stdout, /- \*\*Status\*\*: completed/);
});

test("task rejects --max-wait without --wait, and --background with --wait", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  assert.equal((await run("task", "--max-wait", "5", "x")).exitCode, 3);
  assert.equal((await run("run", "--background", "x")).exitCode, 3);
  assert.equal((await run("run", "--max-wait", "601", "x")).exitCode, 3);
  assert.equal((await run("run", "--summary", "--full", "x")).exitCode, 3);
});

test("--summary writes the full report to a file and prints a short summary with its path", async (t) => {
  const { baseUrl } = await serveV2(t, { text: LONG_OUTPUT });
  const run = cli(t, baseUrl);
  const summary = await run("run", "--summary", "Print forty lines");
  assert.equal(summary.exitCode, 0, summary.stderr);
  assert.match(summary.stdout, /^## Job: task-/);
  assert.match(summary.stdout, /- \*\*Status\*\*: completed/);
  assert.match(summary.stdout, /### Output \(excerpt\)/);
  assert.match(summary.stdout, /line 15\n/);
  assert.doesNotMatch(summary.stdout, /line 16\b/);
  assert.match(summary.stdout, /\(25 more lines in the full report\)/);

  const file = fullReportPath(summary.stdout);
  assert.ok(file && fs.existsSync(file), summary.stdout);
  const full = fs.readFileSync(file, "utf8");
  assert.match(full, /^## Job: task-/);
  assert.match(full, /line 40/);

  const id = summary.stdout.match(/^## Job: (\S+)/)[1];
  const result = await run("result", id);
  assert.match(result.stdout, /line 40/, "without --summary the report is full");
  assert.equal(fullReportPath(result.stdout), undefined);
});

test("the reportMode setting selects summary reports, and --full overrides it", async (t) => {
  const { baseUrl } = await serveV2(t, { text: LONG_OUTPUT });
  const run = cli(t, baseUrl);
  assert.equal((await run("config", "--set", "reportMode=summary")).exitCode, 0);
  const done = await run("task", "Print forty lines");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.ok(fullReportPath(done.stdout), done.stdout);
  const id = done.stdout.match(/^## Job: (\S+)/)[1];

  const full = await run("result", id, "--full");
  assert.match(full.stdout, /line 40/);
  const waited = await run("wait-and-result", id, "--max-wait", "5");
  assert.ok(fullReportPath(waited.stdout));
});

test("review accepts --summary", async (t) => {
  const { baseUrl } = await serveV2(t, { text: LONG_OUTPUT });
  const run = cli(t, baseUrl);
  const review = await run("review", "--scope", "working-tree", "--summary");
  assert.equal(review.exitCode, 0, review.stderr);
  assert.match(review.stdout, /^## Job: review-/);
  assert.ok(fullReportPath(review.stdout), review.stdout);
});

describe("summary rendering", () => {
  it("cuts the excerpt by lines and by characters", () => {
    assert.deepEqual(excerpt("a\nb\nc", 2), { text: "a\nb", omittedLines: 1 });
    assert.deepEqual(excerpt("short"), { text: "short", omittedLines: 0 });
    const cut = excerpt(`${"x".repeat(30)}\n${"y".repeat(30)}`, 15, 40);
    assert.deepEqual(cut, { text: "x".repeat(30), omittedLines: 1 });
    assert.deepEqual(excerpt("z".repeat(50), 15, 10), { text: "z".repeat(10), omittedLines: 1 });
  });

  it("formats usage and leaves it out when unknown", () => {
    assert.equal(formatUsage(null), null);
    const usage = { tokens: { input: 12345, output: 678, reasoning: 0, cacheRead: 100, cacheWrite: 0 }, costUSD: 0.01234, steps: 1 };
    assert.equal(formatUsage(usage), "12,345 in / 678 out tokens, 100 cache read, $0.0123, 1 step");
  });

  it("adds job fields and the summaries of registered sections", (t) => {
    registerReportSection({ id: "test-extra", order: 250, render: () => "long", summary: (job) => `extra for ${job.id}` });
    t.after(() => unregisterReportSection("test-extra"));
    const job = {
      id: "task-1", type: "task", status: "failed", errorMessage: "budget exceeded", stopReason: "budget",
      usage: { tokens: { input: 1, output: 2 }, costUSD: 0.5, steps: 2 },
    };
    const text = renderSummary(job, undefined, "C:\\data\\task-1.report.md");
    assert.match(text, /^## Job: task-1/);
    assert.match(text, /- \*\*Usage\*\*: 1 in \/ 2 out tokens, \$0\.5000, 2 steps/);
    assert.match(text, /- \*\*Stop Reason\*\*: budget/);
    assert.match(text, /- \*\*Full Report\*\*: C:\/data\/task-1\.report\.md/);
    assert.match(text, /extra for task-1/);
    assert.doesNotMatch(text, /\blong\b/);
    assert.match(text, /### Error\n\nbudget exceeded$/);
  });
});
