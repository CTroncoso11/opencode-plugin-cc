import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { Effect, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { prune } from "../../../plugins/opencode/src/core/commands/prune.ts";
import { initialStepState, trackStep, type StepTrackerState } from "../../../plugins/opencode/src/core/domain/step-events.ts";
import {
  AUDIT_KEEP_DAYS, auditCutoff, keptAuditLines, orphanWorktrees, ORPHAN_WORKTREE_GRACE_MS, pruneAudit, pruneResources, sweepStaleLocks,
} from "../../../plugins/opencode/src/core/resources.ts";
import { JobPrunerLive } from "../../../plugins/opencode/src/core/services/JobPruner.ts";
import { SettingsLive } from "../../../plugins/opencode/src/core/services/Settings.ts";
import { WorktreeLive } from "../../../plugins/opencode/src/core/services/Worktree.ts";
import { StateStoreWithLock } from "../../../plugins/opencode/src/core/services/StateStore.ts";
import { WorkspaceOnGit } from "../../../plugins/opencode/src/core/services/Workspace.ts";
import { stepEventStream } from "../../../plugins/opencode/src/core/step-events.ts";
import { appendAudit, auditLogPath } from "../../../plugins/opencode/src/lib/audit.ts";
import { appendLogLine, logMaxBytes, rotatedLogPath, rotateLog } from "../../../plugins/opencode/src/lib/log-rotation.ts";
import { runCommand } from "../../../plugins/opencode/src/lib/process.ts";
import { jobLogPath, stateRoot, upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobWorktree } from "../../../plugins/opencode/src/lib/worktree.ts";
import { createGitRepo, createTmpDir, entryPoint } from "../../helpers.mjs";
import { field, jsonField, records, useDataDir } from "../../support.ts";
import { capture } from "./platform-support.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 1);
const line = (ts: string, jobId: string) => JSON.stringify({ ts, jobId, costUSD: 1 });

test("a job log rotates at its cap into one .1 file and keeps appending", (t) => {
  const dir = createTmpDir("opencode-log");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "task-1.log");
  for (let i = 0; i < 10; i += 1) appendLogLine(file, `line ${i} ${"x".repeat(20)}`, 100);
  assert.ok(fs.statSync(file).size < 130);
  assert.ok(fs.existsSync(rotatedLogPath(file)));
  assert.match(fs.readFileSync(file, "utf8"), /line 9/);
  assert.equal(rotateLog(path.join(dir, "missing.log"), 1), false);
  assert.equal(logMaxBytes({ OPENCODE_COMPANION_LOG_MAX_BYTES: "2048" }), 2048);
  assert.equal(logMaxBytes({ OPENCODE_COMPANION_LOG_MAX_BYTES: "-1" }), 8 * 1024 * 1024);
});

test("rotation loses no line a writer holding the log open appends before or after it", (t) => {
  const dir = createTmpDir("opencode-log-held");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "task-1.log");
  fs.writeFileSync(file, "before\n".repeat(30));
  const held = fs.openSync(file, "a");
  t.after(() => fs.closeSync(held));
  assert.equal(rotateLog(file, 100), true);
  fs.writeSync(held, "from the open descriptor\n");
  appendLogLine(file, "after rotation", 100);
  const everything = `${fs.readFileSync(rotatedLogPath(file), "utf8")}${fs.readFileSync(file, "utf8")}`;
  assert.equal(everything.split("\n").filter((entry) => entry === "before").length, 30);
  assert.match(everything, /from the open descriptor/);
  assert.match(fs.readFileSync(file, "utf8"), /^after rotation\n$/);

  fs.writeFileSync(file, "again\n".repeat(30));
  assert.equal(rotateLog(file, 100), true, "a second rotation replaces .1 even while a descriptor holds it");
  assert.match(fs.readFileSync(rotatedLogPath(file), "utf8"), /again/);
});

test("rotation keeps the old .1 when the live file cannot be renamed after .1 was moved aside", (t) => {
  const dir = createTmpDir("opencode-log-restore");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "task-1.log");
  const rotated = rotatedLogPath(file);
  fs.writeFileSync(rotated, "old rotated\n");
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (from === file) throw new Error("held");
    fs.writeFileSync(to, fs.readFileSync(from));
    fs.rmSync(from);
  });
  fs.writeFileSync(file, "live\n".repeat(30));
  assert.equal(rotateLog(file, 100), false);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(rotated, "utf8"), "old rotated\n");
  assert.match(fs.readFileSync(file, "utf8"), /^live/);
});

test("rotation skips while another process rotates, and the audit append runs under the audit lock", async (t) => {
  const dir = createTmpDir("opencode-log-lock");
  useDataDir(t, createTmpDir("opencode-audit-lock"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "task-1.log");
  fs.writeFileSync(file, "x".repeat(200));
  fs.writeFileSync(`${file}.rotate.lock`, String(process.pid));
  assert.equal(rotateLog(file, 100), false);
  assert.equal(fs.existsSync(rotatedLogPath(file)), false);
  fs.rmSync(`${file}.rotate.lock`);
  assert.equal(rotateLog(file, 100), true);
  assert.equal(fs.existsSync(`${file}.rotate.lock`), false);

  const workspace = createTmpDir("opencode-audit-lock-ws");
  const lock = `${auditLogPath(workspace)}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, String(process.pid));
  const stale = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, stale, stale);
  assert.equal(appendAudit(workspace, { id: "late", status: "completed" }), true);
  assert.equal(fs.existsSync(lock), false);
  assert.match(fs.readFileSync(auditLogPath(workspace), "utf8"), /late/);
});

test("the audit log keeps the retention days, at least 92, and lines without a time", () => {
  assert.equal(auditCutoff(NOW, 7), NOW - AUDIT_KEEP_DAYS * DAY);
  assert.equal(auditCutoff(NOW, 400), NOW - 400 * DAY);
  const text = [line("2026-01-01T00:00:00Z", "old"), "not json", line("2026-05-30T00:00:00Z", "new"), ""].join("\n");
  assert.deepEqual(keptAuditLines(text, Date.UTC(2026, 4, 1)), ["not json", line("2026-05-30T00:00:00Z", "new")]);
});

test("pruneAudit rewrites the audit log without old lines; a dry run only counts", async (t) => {
  useDataDir(t, createTmpDir("opencode-audit"));
  const workspace = createTmpDir("opencode-audit-ws");
  const file = auditLogPath(workspace);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${line("2025-01-01T00:00:00Z", "old")}\n${line("2026-05-30T00:00:00Z", "new")}\n`);
  const cutoff = auditCutoff(NOW, 0);
  assert.equal(await Effect.runPromise(pruneAudit(workspace, cutoff, true)), 1);
  assert.equal(fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length, 2);
  assert.equal(await Effect.runPromise(pruneAudit(workspace, cutoff, false)), 1);
  assert.equal(fs.readFileSync(file, "utf8"), `${line("2026-05-30T00:00:00Z", "new")}\n`);
  assert.equal(fs.existsSync(`${file}.lock`), false);
  assert.equal(await Effect.runPromise(pruneAudit(createTmpDir("opencode-none"), cutoff, false)), 0);
});

test("orphan cleanup after a kill: a lock of a dead holder and a worktree no job owns are removed", async (t) => {
  useDataDir(t, createTmpDir("opencode-orphans"));
  const repo = await createGitRepo(t);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const lock = path.join(stateRoot(repo), "queue.json.lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, String(child.pid));
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);

  const orphan = await createJobWorktree(repo, "task-orphan");
  const kept = await createJobWorktree(repo, "task-kept");
  upsertJob(repo, { id: "task-kept", status: "running", worktree: kept });
  const now = Date.now() + ORPHAN_WORKTREE_GRACE_MS + 1_000;
  assert.deepEqual(await Effect.runPromise(orphanWorktrees(repo, Date.now())), []);
  assert.deepEqual(await Effect.runPromise(orphanWorktrees(repo, now)), [orphan.path]);
  assert.equal(await Effect.runPromise(sweepStaleLocks(repo, true)), 1);

  const report = await Effect.runPromise(pruneResources(repo, { days: 0, dryRun: false, now }).pipe(Effect.provide(WorktreeLive)));
  assert.deepEqual(report, { auditRemoved: 0, orphanWorktrees: [orphan.path], staleLocks: 1 });
  assert.equal(fs.existsSync(orphan.path), false);
  assert.equal(fs.existsSync(kept.path), true);
  assert.equal(fs.existsSync(lock), false);
  const branches = (await runCommand("git", ["branch", "--list", "opencode/*"], { cwd: repo })).stdout;
  assert.doesNotMatch(branches, /task-orphan/);
  assert.match(branches, /task-kept/);
});

test("prune reports the audit lines, orphan worktrees and stale locks it removed", async (t) => {
  useDataDir(t, createTmpDir("opencode-prune-res"));
  const workspace = createTmpDir("opencode-prune-ws");
  upsertJob(workspace, { id: "task-1", status: "completed" });
  const file = auditLogPath(workspace);
  fs.writeFileSync(file, `${line("2020-01-01T00:00:00Z", "old")}\n`);
  const layer = Layer.mergeAll(JobPrunerLive, SettingsLive, StateStoreWithLock, WorkspaceOnGit);
  const out = await capture(prune(["--cwd", workspace, "--json"]), layer);
  const report = records(jsonField(out.stdout.join("\n"), "workspaces"))[0];
  assert.equal(field(report, "auditRemoved"), 1);
  assert.equal(field(report, "orphanWorktrees"), undefined);
  const text = await capture(prune(["--cwd", workspace, "--dry-run"]), layer);
  assert.doesNotMatch(text.stdout.join("\n"), /Also/);
  fs.appendFileSync(file, `${line("2020-01-02T00:00:00Z", "older")}\n`);
  const dry = await capture(prune(["--cwd", workspace, "--dry-run"]), layer);
  assert.match(dry.stdout.join("\n"), /Also would remove 1 audit line\(s\)\./);
});

test("heap stress: 10k step events pass through the tracker with bounded state and heap", async () => {
  const run = { jobId: "task-1", sessionId: "s1" };
  const ids = { sessionID: "s1", assistantMessageID: "m1" };
  const raw = function* () {
    for (let i = 0; i < 2_500; i += 1) {
      yield { type: "session.tool.input.started", created: i, data: { ...ids, id: `c${i}`, name: "bash" } };
      yield { type: "session.tool.called", created: i, data: { ...ids, id: `c${i}`, input: { command: "x".repeat(200) } } };
      yield { type: "session.tool.success", created: i + 1, data: { ...ids, id: `c${i}`, content: [] } };
      yield { type: "session.step.ended", created: i + 2, data: { ...ids, finish: "tool-calls", cost: 0.001 } };
    }
  };
  let state: StepTrackerState = initialStepState;
  for (const event of raw()) [state] = trackStep(state, event, run, 0);
  assert.equal(state.toolNames.size + state.toolStarts.size, 0);

  const before = process.memoryUsage().heapUsed;
  let count = 0;
  await Effect.runPromise(stepEventStream(Stream.fromIterable(raw()), run).pipe(
    Stream.runForEach(() => Effect.sync(() => {
      count += 1;
    })),
    Effect.provide(TestClock.layer()),
  ));
  assert.equal(count, 7_500);
  assert.ok(process.memoryUsage().heapUsed - before < 64 * 1024 * 1024, "the heap stays within 64 MiB of its start");
});

test("statusline is fast, never writes to the data folder, and its process exits with no open handles", async (t) => {
  const data = createTmpDir("opencode-statusline-data");
  useDataDir(t, data);
  const workspace = createTmpDir("opencode-statusline-ws");
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  upsertJob(workspace, { id: "task-1", status: "running", pid: 999_999 });
  appendLogLine(jobLogPath(workspace, "task-1"), "started");
  const snapshot = (): string => {
    const files = fs.readdirSync(data, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    return files.map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const stat = fs.statSync(file);
      return `${file} ${stat.size} ${stat.mtimeMs}`;
    }).sort().join("\n");
  };
  const before = snapshot();
  const preload = path.join(workspace, "clean-exit.mjs");
  fs.writeFileSync(preload, "process.once('beforeExit', () => process.stderr.write('CLEAN EXIT\\n'));\n");
  const preloadFlag = process.versions.bun === undefined ? ["--import", pathToFileURL(preload).href] : ["--preload", preload];
  const started = performance.now();
  const result = spawnSync(process.execPath, [...preloadFlag, entryPoint("opencode-companion.mjs"), "statusline", "--cwd", workspace], {
    encoding: "utf8", env: { ...process.env, OPENCODE_COMPANION_DATA: data }, input: "", timeout: 60_000,
  });
  const ms = performance.now() - started;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /OpenCode: idle, 1 stale/);
  assert.match(result.stderr, /CLEAN EXIT/, "the event loop empties: no handle keeps the process open");
  assert.ok(ms < 10_000, `statusline took ${ms} ms`);
  assert.equal(snapshot(), before);
});
