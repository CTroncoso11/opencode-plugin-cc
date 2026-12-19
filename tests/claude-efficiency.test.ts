import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { describe, it, test } from "node:test";
import { cli, serveV2 } from "./v2-fixture.mjs";
import { field, jsonField } from "./support.ts";
import type { ReportJob } from "../plugins/opencode/src/core/domain/report.ts";
import { excerpt, renderSummary, reportMode } from "../plugins/opencode/src/lib/report-summary.ts";
import { isProcessAlive } from "../plugins/opencode/src/lib/process.ts";
import { spawnOrphan } from "./promise-api/process.ts";
import { registerReportSection, unregisterReportSection } from "../plugins/opencode/src/lib/render.ts";

const LONG_OUTPUT = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
const fullReportPath = (stdout: string): string | undefined => /- \*\*Full Report\*\*: (.+)/.exec(stdout)?.[1];
const lastLine = (stdout: string): string => stdout.trim().split("\n").pop() ?? "";
/** The first capture of `pattern` in `text`; fails the test when it does not match. */
const captured = (text: string, pattern: RegExp): string => {
  const value = pattern.exec(text)?.[1];
  assert.ok(value, text);
  return value;
};

test("run starts a tracked task, blocks until it ends and prints the report", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  const done = await run("run", "Reply with the final output");
  assert.equal(done.exitCode, 0, done.stderr);
  const id = captured(done.stderr, /OpenCode task started: (task-\S+)/);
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
  const line = lastLine(started.stdout);
  assert.equal(jsonField(line, "status"), "running");
  const taskId = jsonField(line, "task_id");
  assert.ok(typeof taskId === "string" && /^task-/.test(taskId), line);

  const waited = await run("wait-and-result", taskId, "--max-wait", "30");
  assert.equal(waited.exitCode, 0, waited.stderr);
  assert.match(waited.stdout, /- \*\*Status\*\*: completed/);
});

test("task rejects --max-wait without --wait, and --background with --wait", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  assert.equal((await run("task", "--max-wait", "5", "x")).exitCode, 3);
  const background = await run("run", "--background", "x");
  assert.equal(background.exitCode, 3);
  assert.match(background.stderr, /run always waits; use task --background/);
  const tooLong = await run("run", "--max-wait", "591", "x");
  assert.equal(tooLong.exitCode, 3);
  assert.match(tooLong.stderr, /between 1 and 590/);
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

  const id = captured(summary.stdout, /^## Job: (\S+)/);
  const again = await run("result", id);
  assert.ok(fullReportPath(again.stdout), "result keeps the mode the task was started with");
  const result = await run("result", id, "--full");
  assert.match(result.stdout, /line 40/);
  assert.equal(fullReportPath(result.stdout), undefined);
});

test("a task started with --summary keeps it in later wait-and-result calls", async (t) => {
  const { baseUrl } = await serveV2(t, { text: LONG_OUTPUT, onPrompt: () => delay(1500) });
  const run = cli(t, baseUrl);
  const started = await run("task", "--background", "--summary", "Print forty lines");
  assert.equal(started.exitCode, 0, started.stderr);
  const id = captured(started.stdout, /(task-\S+)/);
  const waited = await run("wait-and-result", id, "--max-wait", "30");
  assert.equal(waited.exitCode, 0, waited.stderr);
  assert.ok(fullReportPath(waited.stdout), waited.stdout);
  assert.doesNotMatch(waited.stdout, /line 40/);
});

test("the run worker is not in the caller's process tree and survives a tree kill", async (t) => {
  const { baseUrl } = await serveV2(t, { onPrompt: () => delay(2500) });
  const run = cli(t, baseUrl);
  const script = path.resolve("plugins/opencode/src/opencode-companion.ts");
  const env = { ...process.env, OPENCODE_SERVER_URL: baseUrl, OPENCODE_SERVER_PASSWORD: "fixture", OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_COMPANION_DATA: run.dataDir, OPENCODE_COMPLETION_POLL_MS: "10", OPENCODE_PROMPT_TIMEOUT_MS: "5000" };
  const caller = spawn(process.execPath, [script, "run", "Slow task"], { cwd: run.dataDir, env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  t.after(() => caller.kill());
  let stderr = "";
  const id = await new Promise<string>((resolve, reject) => {
    caller.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      const found = /OpenCode task started: (task-\S+)/.exec(stderr);
      if (found?.[1]) resolve(found[1]);
    });
    caller.once("exit", () => reject(new Error(`run exited early: ${stderr}`)));
  });

  const workerPid = (): number | null => {
    const stateDir = path.join(run.dataDir, "state");
    for (const dir of fs.readdirSync(stateDir)) {
      const jobs: unknown = jsonField(fs.readFileSync(path.join(stateDir, dir, "state.json"), "utf8"), "jobs");
      const pid = Array.isArray(jobs) ? field(jobs.find((job: unknown) => field(job, "id") === id), "pid") : undefined;
      if (typeof pid === "number") return pid;
    }
    return null;
  };
  let pid = workerPid();
  for (let i = 0; !pid && i < 100; i++) {
    await delay(50);
    pid = workerPid();
  }
  assert.ok(pid, "the worker pid is recorded");
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/T", "/F", "/PID", String(caller.pid)], { windowsHide: true });
  } else {
    const parent = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    assert.notEqual(Number(parent), caller.pid);
    caller.kill("SIGKILL");
  }
  await new Promise<void>((resolve) => {
    if (caller.exitCode !== null) resolve();
    else caller.once("exit", () => resolve());
  });
  assert.ok(isProcessAlive(pid), "the worker keeps running");

  const waited = await run("wait-and-result", id, "--max-wait", "30");
  assert.equal(waited.exitCode, 0, waited.stderr);
  assert.match(waited.stdout, /- \*\*Status\*\*: completed/);
});

test("spawnOrphan returns the pid of a running process, and rejects a missing command", async () => {
  const pid = await spawnOrphan(process.execPath, ["-e", "setTimeout(() => {}, 3000)"]);
  assert.ok(isProcessAlive(pid));
  process.kill(pid);
  await assert.rejects(spawnOrphan(path.resolve("no-such-command-here.exe"), []), /ENOENT|not found/i);
});

test("the reportMode setting selects summary reports, and --full overrides it", async (t) => {
  const { baseUrl } = await serveV2(t, { text: LONG_OUTPUT });
  const run = cli(t, baseUrl);
  assert.equal((await run("config", "--set", "reportMode=summary")).exitCode, 0);
  const done = await run("task", "Print forty lines");
  assert.equal(done.exitCode, 0, done.stderr);
  assert.ok(fullReportPath(done.stdout), done.stdout);
  const id = captured(done.stdout, /^## Job: (\S+)/);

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

  it("prefers the call's flags, then the task's saved flags, then the setting", () => {
    const job = { request: { flags: { summary: true } } };
    assert.equal(reportMode(process.cwd(), {}, job), "summary");
    assert.equal(reportMode(process.cwd(), { full: true }, job), "full");
    assert.equal(reportMode(process.cwd(), { summary: true }, { request: { flags: { full: true } } }), "summary");
  });

  it("shows only the header, the section summaries and the output excerpt", (t) => {
    registerReportSection({ id: "test-extra", order: 250, render: () => "long", summary: (job) => `- **Usage**: ${job.usage?.costUSD}` });
    t.after(() => unregisterReportSection("test-extra"));
    const job: ReportJob = {
      id: "task-1", type: "task", status: "failed", errorMessage: "budget exceeded", stopReason: "budget",
      usage: { tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0.5, steps: 2, cacheHitRatio: null },
    };
    const text = renderSummary(job, undefined, "C:\\data\\task-1.report.md");
    assert.match(text, /^## Job: task-1/);
    assert.equal(text.match(/\*\*Usage\*\*/g)?.length, 1, "a section's summary is the only usage line");
    assert.doesNotMatch(text, /Stop Reason/);
    assert.match(text, /- \*\*Full Report\*\*: C:\/data\/task-1\.report\.md/);
    assert.doesNotMatch(text, /\blong\b/);
    assert.match(text, /### Error\n\nbudget exceeded$/);
  });
});
