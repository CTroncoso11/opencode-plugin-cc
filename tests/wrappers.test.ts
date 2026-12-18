import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, it } from "node:test";
import { Effect, Fiber, Layer } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { createGitRepo } from "./helpers.mjs";
import { makeRepo } from "./hardening/safety/repo-fixture.ts";
import { jsonField, usageError } from "./support.ts";
import { cli, serveV2 } from "./v2-fixture.mjs";
import { awaitJobReport, layer as waitLayer, progressLine, type JobWaitServices } from "../plugins/opencode/src/core/job-wait.ts";
import { EXIT } from "../plugins/opencode/src/lib/errors.ts";
import { runCommand } from "../plugins/opencode/src/lib/process.ts";
import { isolateLateWriter, isolationMode, taskIsolation } from "../plugins/opencode/src/lib/isolation.ts";
import { formatProgressLine, progressDue, progressEnabled, PROGRESS_INTERVAL_MS } from "../plugins/opencode/src/lib/progress-text.ts";
import { upsertJob } from "../plugins/opencode/src/lib/state.ts";
import { findJob } from "../plugins/opencode/src/lib/job-control.ts";
import { createJobRecord } from "../plugins/opencode/src/lib/tracked-jobs.ts";
import { resolveJobWorkspace } from "../plugins/opencode/src/lib/workspace.ts";

const T0 = Date.parse("2026-03-01T10:00:00.000Z");

describe("progress line", () => {
  it("shows elapsed time, step, tool, files touched and cost", () => {
    const line = formatProgressLine({
      elapsedMs: 70_400,
      progress: { updatedAt: "now", steps: 3, tool: "edit", files: ["a.ts", "b.ts"], tokens: null, costUSD: 0.01234 },
    });
    assert.equal(line, "opencode: 1m 10s · step 3 · edit · 2 file(s) touched · $0.0123");
  });

  it("falls back to the phase while the job has no progress yet", () => {
    assert.equal(formatProgressLine({ elapsedMs: 10_000, phase: "starting" }), "opencode: 10s · starting");
    assert.equal(formatProgressLine({ elapsedMs: 10_000 }), "opencode: 10s · running");
  });

  it("is printed only with --progress or on a terminal, and never with --quiet", () => {
    assert.equal(progressEnabled({}, false), false);
    assert.equal(progressEnabled({}, true), true);
    assert.equal(progressEnabled({ progress: true }, false), true);
    assert.equal(progressEnabled({ progress: true, quiet: true }, true), false);
    assert.equal(progressEnabled({ quiet: true }, true), false);
  });

  it("is due once the interval passed", () => {
    assert.equal(progressDue(T0 + PROGRESS_INTERVAL_MS - 1, T0 + PROGRESS_INTERVAL_MS), false);
    assert.equal(progressDue(T0 + PROGRESS_INTERVAL_MS, T0 + PROGRESS_INTERVAL_MS), true);
  });
});

function runWait(program: Effect.Effect<number, unknown, JobWaitServices>, drive: Effect.Effect<void>) {
  const settle = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
  return Effect.runPromise(Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const fiber = yield* Effect.forkChild(program);
    yield* Effect.repeat(settle, { times: 5 });
    yield* drive;
    const value = yield* Fiber.join(fiber);
    return { value, stderr: (yield* TestConsole.errorLines).map(String) };
  }).pipe(Effect.provide(Layer.mergeAll(waitLayer, TestConsole.layer, TestClock.layer()))));
}

describe("progress while waiting", () => {
  it("prints one line every 10 seconds on the TestClock, with the live progress of the job", async (t) => {
    const { repo: workspace } = await makeRepo(t);
    const job = createJobRecord(workspace, "task", { status: "running" });
    t.after(() => upsertJob(workspace, { id: job.id, status: "cancelled" }));
    const drive = Effect.gen(function* () {
      yield* TestClock.adjust("9 seconds");
      yield* Effect.sync(() => upsertJob(workspace, {
        id: job.id,
        progress: { updatedAt: "now", steps: 2, tool: "read", files: ["x.ts"], tokens: null, costUSD: 0.5 },
      }));
      yield* TestClock.adjust("16 seconds");
    });
    const out = await runWait(awaitJobReport(workspace, job.id, { startedAt: T0, deadline: T0 + 25_000, progress: true }), drive);
    assert.equal(out.value, EXIT.RUNNING);
    assert.deepEqual(out.stderr, [
      "opencode: 10s · step 2 · read · 1 file(s) touched · $0.5000",
      "opencode: 20s · step 2 · read · 1 file(s) touched · $0.5000",
    ]);
  });

  it("prints nothing without progress", async (t) => {
    const { repo: workspace } = await makeRepo(t);
    const job = createJobRecord(workspace, "task", { status: "running" });
    t.after(() => upsertJob(workspace, { id: job.id, status: "cancelled" }));
    const out = await runWait(awaitJobReport(workspace, job.id, { startedAt: T0, deadline: T0 + 25_000 }), TestClock.adjust("25 seconds"));
    assert.equal(out.value, EXIT.RUNNING);
    assert.deepEqual(out.stderr, []);
  });

  it("describes a job whose progress record is malformed by its phase", () => {
    assert.equal(progressLine({ id: "j", phase: "editing", progress: { steps: "many" } }, 12_000), "opencode: 12s · editing");
  });
});

describe("workspace of a command that starts a job", () => {
  const inFolder = async (dir: string, run: () => Promise<string>): Promise<string> => {
    const before = process.cwd();
    process.chdir(dir);
    try {
      return await run();
    } finally {
      process.chdir(before);
    }
  };

  it("is the git root of the current folder without --cwd", async (t) => {
    const { repo } = await makeRepo(t);
    const nested = path.join(repo, "src", "deep");
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(fs.realpathSync(await inFolder(nested, () => resolveJobWorkspace())), repo);
  });

  it("is an error outside git without --cwd", async (t) => {
    const { repo } = await makeRepo(t);
    const outside = fs.mkdtempSync(path.join(path.parse(repo).root, "wrappers-no-repo-"));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    await assert.rejects(inFolder(outside, () => resolveJobWorkspace()), usageError(/No --cwd was given and .* is not inside a git repository/));
  });

  it("uses --cwd as given, also outside git", async (t) => {
    const { repo } = await makeRepo(t);
    const outside = fs.mkdtempSync(path.join(path.parse(repo).root, "wrappers-folder-"));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    assert.equal(await resolveJobWorkspace(outside), path.resolve(outside));
    assert.equal(fs.realpathSync(await resolveJobWorkspace(path.join(repo, "."))), repo);
  });
});

describe("--isolation", () => {
  it("is auto by default; --isolate means worktree", () => {
    assert.equal(isolationMode({}), "auto");
    assert.equal(isolationMode({ isolate: true }), "worktree");
    assert.equal(isolationMode({ isolation: "none" }), "none");
    assert.equal(isolationMode({ isolate: true, isolation: "worktree" }), "worktree");
  });

  it("rejects an unknown mode and a contradiction", () => {
    assert.throws(() => isolationMode({ isolation: "sometimes" }), usageError(/must be auto, worktree or none/));
    assert.throws(() => isolationMode({ isolate: true, isolation: "none" }), usageError(/contradict/));
  });

  it("auto runs in place when no other job is active", async (t) => {
    const { repo } = await makeRepo(t);
    assert.deepEqual(await taskIsolation(repo, { mode: "auto", isWrite: true }), {});
    upsertJob(repo, { id: "task-done", type: "task", status: "completed", agent: "build" });
    assert.deepEqual(await taskIsolation(repo, { mode: "auto", isWrite: true }), {});
  });

  it("auto gives a job its own worktree when another writing job is active in place", async (t) => {
    const { repo } = await makeRepo(t);
    upsertJob(repo, { id: "task-first", type: "task", status: "running", agent: "build" });
    const result = await taskIsolation(repo, { mode: "auto", isWrite: true });
    assert.match(result.id ?? "", /^task-/);
    assert.ok(result.worktree && fs.existsSync(result.worktree.path));
  });

  it("auto ignores active read-only and already isolated jobs, and read-only requests", async (t) => {
    const { repo } = await makeRepo(t);
    upsertJob(repo, { id: "task-plan", type: "task", status: "running", agent: "plan" });
    upsertJob(repo, { id: "task-wt", type: "task", status: "running", agent: "build", worktree: { path: "/x/wt", branch: "opencode/task-wt", base: "abc" } });
    assert.deepEqual(await taskIsolation(repo, { mode: "auto", isWrite: true }), {});
    upsertJob(repo, { id: "task-first", type: "task", status: "running", agent: "build" });
    assert.deepEqual(await taskIsolation(repo, { mode: "auto", isWrite: false }), {});
    assert.deepEqual(await taskIsolation(repo, { mode: "none", isWrite: true }), {});
  });

  it("auto moves every writer but the first to a worktree when they started together", async (t) => {
    const { repo } = await makeRepo(t);
    const auto = { mode: "auto", isWrite: true } as const;
    assert.deepEqual(await taskIsolation(repo, auto), {});
    assert.deepEqual(await taskIsolation(repo, auto), {}, "both saw no writer before their records existed");
    const second = createJobRecord(repo, "task", { agent: "build" });
    const first = createJobRecord(repo, "task", { agent: "build" });
    upsertJob(repo, { id: first.id, createdAt: "2026-01-01T00:00:00.000Z" });
    upsertJob(repo, { id: second.id, createdAt: "2026-01-01T00:00:00.001Z" });
    assert.equal(await isolateLateWriter(repo, first, auto), first, "the first one created stays in place");
    const moved = await isolateLateWriter(repo, second, auto);
    const stored = findJob(repo, second.id)?.worktree;
    assert.ok(stored && fs.existsSync(stored.path), "the record names a worktree that exists");
    assert.deepEqual(moved["worktree"], stored);
    assert.equal(findJob(repo, first.id)?.worktree ?? null, null);
    assert.equal(await isolateLateWriter(repo, second, { ...auto, mode: "none" }), second);
  });

  it("auto keeps a resumed session that ran in place where it ran", async (t) => {
    const { repo } = await makeRepo(t);
    upsertJob(repo, { id: "task-first", type: "task", status: "running", agent: "build", opencodeSessionId: "ses_1" });
    assert.deepEqual(await taskIsolation(repo, { mode: "auto", isWrite: true, resumeSessionId: "ses_1" }), {});
  });

  it("worktree mode still creates one when nothing else is active", async (t) => {
    const { repo } = await makeRepo(t);
    const result = await taskIsolation(repo, { mode: "worktree" });
    assert.ok(result.worktree && fs.existsSync(result.worktree.path));
  });
});

describe("wrapper flags through the CLI", () => {
  const PROGRESS_LINE = /^opencode: \d+s · /m;

  it("run --progress prints a progress line while it blocks, and --quiet turns it off", async (t) => {
    const slow = { onPrompt: () => delay(11_000) };
    const [loud, quiet] = await Promise.all([serveV2(t, slow), serveV2(t, slow)]);
    const [shown, hidden] = await Promise.all([
      cli(t, loud.baseUrl)("run", "--progress", "Slow task"),
      cli(t, quiet.baseUrl)("run", "--progress", "--quiet", "Slow task"),
    ]);
    assert.equal(shown.exitCode, 0, shown.stderr);
    assert.match(shown.stderr, PROGRESS_LINE);
    assert.equal(hidden.exitCode, 0, hidden.stderr);
    assert.doesNotMatch(hidden.stderr, PROGRESS_LINE);
  });

  it("wait-and-result accepts --progress and --quiet", async (t) => {
    const { baseUrl } = await serveV2(t, { onPrompt: () => delay(2500) });
    const run = cli(t, baseUrl);
    const started = await run("run", "--max-wait", "1", "Slow task");
    assert.equal(started.exitCode, 2, started.stderr);
    const taskId = jsonField(started.stdout.trim().split("\n").pop() ?? "", "task_id");
    assert.ok(typeof taskId === "string");
    const waited = await run("wait-and-result", taskId, "--max-wait", "30", "--progress", "--quiet");
    assert.equal(waited.exitCode, 0, waited.stderr);
    assert.match(waited.stdout, /- \*\*Status\*\*: completed/);
  });

  it("fanout and queue reject --isolation", async (t) => {
    const { baseUrl } = await serveV2(t);
    const run = cli(t, baseUrl);
    const repo = await createGitRepo(t);
    const fanout = await run.exec({ cwd: repo }, "fanout", "--isolation", "none", "--task", "a");
    assert.equal(fanout.exitCode, EXIT.USAGE);
    assert.match(fanout.stderr, /already runs each task in its own git worktree/);
    const queued = await run.exec({ cwd: repo }, "queue", "add", "--isolation", "auto", "hello");
    assert.equal(queued.exitCode, EXIT.USAGE);
    assert.match(queued.stderr, /--isolate is not supported/);
  });

  it("task --approve does not need a git repository or --cwd", async (t) => {
    const { baseUrl } = await serveV2(t);
    const run = cli(t, baseUrl);
    const outside = fs.mkdtempSync(path.join(path.parse(await createGitRepo(t)).root, "wrappers-approve-"));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const result = await run.exec({ cwd: outside }, "task", "--approve", "--resume-job", "task-missing");
    assert.doesNotMatch(result.stderr, /No --cwd was given/);
    assert.match(result.stderr, /task-missing/);
  });

  it("auto runs in place and says so when the worktree cannot be created", async (t) => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wrappers-empty-repo-")));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    await runCommand("git", ["init", "-q"], { cwd: repo });
    upsertJob(repo, { id: "task-first", type: "task", status: "running", agent: "build" });
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      assert.deepEqual(await taskIsolation(repo, { mode: "auto", isWrite: true }), {});
    } finally {
      console.error = original;
    }
    assert.match(lines.join("\n"), /--isolation auto: could not create a worktree/);
  });
});
