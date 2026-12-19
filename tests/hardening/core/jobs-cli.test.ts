import "./fast-env.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { connectChecked, type ConnectNames } from "../../../plugins/opencode/src/core/connect.ts";
import { toPromise } from "../../../plugins/opencode/src/core/promise.ts";
import { commandContext, printJobReport, requireJob } from "../../../plugins/opencode/src/lib/cli.ts";
import { setCommandName } from "../../../plugins/opencode/src/lib/command-name.ts";
import {
  activeChildJobs, enrichJob, findJob, isFlowChild, latestTaskSession, locateJob, readJob, resolveCancelableJob, toStoredJob, workspaceJobs,
  type StoredJob,
} from "../../../plugins/opencode/src/lib/job-control.ts";
import { blockingWait } from "../../../plugins/opencode/src/lib/task-launch.ts";
import { launchTask, spawnJobProcess, recordJobOutcome, runTrackedJob } from "../../promise-api/jobs.ts";
import { cancelledBeforeFinish, completeJobIn, createJobRecord, failTrackedJob, jobLog, jobUsageSince, onJobFinished, startTrackedJob, summaryOf } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { jobDataPath, jobLogPath, saveState, upsertJob, type StateData } from "../../../plugins/opencode/src/lib/state.ts";
import { isProcessAlive } from "../../../plugins/opencode/src/lib/process.ts";
import { writeJson } from "../../../plugins/opencode/src/lib/fs.ts";
import { serveV2 } from "../../v2-fixture.mjs";
import { captureConsole, isolatedData, tempDir, withEnv } from "./harness.ts";

const isCompanionError = (code: number, pattern: RegExp) => (error: unknown): boolean =>
  error instanceof CompanionError && error.exitCode === code && pattern.test(error.message);

test("a stored job keeps its record but loses fields of the wrong type", () => {
  const clean = { id: "a", status: "running", pid: 5, worktree: { path: "/p", branch: "b", base: "c" } };
  assert.equal(readJob(clean), clean);
  const broken = readJob({ id: "b", status: 5, pid: "x", worktree: { path: 1 }, custom: "kept", title: "ok" });
  assert.deepEqual(broken, { id: "b", custom: "kept", title: "ok" });
  assert.deepEqual(readJob({ id: "c", status: null, worktree: null, pid: null }), { id: "c", status: null, worktree: null, pid: null });
  assert.equal(toStoredJob({ id: "d", status: "x" })?.id, "d");
  assert.equal(toStoredJob({ status: "x" }), null);
  assert.equal(toStoredJob({ id: 5 }), null);
  assert.equal(toStoredJob(null), null);
});

test("jobs are read, found and enriched from the workspace state", (t) => {
  isolatedData(t);
  const state: StateData = { jobs: [{ id: "task-1", type: "task", status: "running", createdAt: "2026-01-01T00:00:00Z", parentJobId: "fanout-1" }, { id: "task-2", status: 7 }] };
  saveState("/w", state);
  assert.deepEqual(workspaceJobs("/w").map((job) => job.id), ["task-1", "task-2"]);
  assert.equal(findJob("/w", "task-1")?.type, "task");
  assert.equal(findJob("/w", "nope"), null);
  assert.deepEqual(activeChildJobs("/w", "fanout-1").map((job) => job.id), ["task-1"]);
  assert.deepEqual(activeChildJobs("/w", "other"), []);
  fs.mkdirSync(path.dirname(jobLogPath("/w", "task-1")), { recursive: true });
  fs.writeFileSync(jobLogPath("/w", "task-1"), "[t] writing file\n");
  const running = enrichJob(workspaceJobs("/w")[0] as StoredJob, "/w");
  assert.equal(Reflect.get(running, "phase"), "editing");
  assert.equal(typeof running.elapsed, "string");
  assert.equal(enrichJob({ id: "x", status: "completed" }, "/w").progressPreview, undefined);
});

test("a job is located in its workspace first, then in any other", (t) => {
  isolatedData(t);
  saveState("/one", { jobs: [{ id: "task-aaa1", status: "completed" }, { id: "task-shared1", status: "completed" }] });
  saveState("/two", { jobs: [{ id: "task-bbb1", status: "completed" }, { id: "task-shared2", status: "completed" }] });
  assert.equal(locateJob("task-aaa", "/one").workspace, "/one");
  const elsewhere = locateJob("task-bbb", "/one");
  assert.deepEqual([elsewhere.job?.id, elsewhere.workspace, elsewhere.ambiguous], ["task-bbb1", "/two", false]);
  assert.equal(locateJob("task-shared", "/one").job?.id, "task-shared1");
  assert.deepEqual(locateJob("nothing", "/one"), { job: null, ambiguous: false, workspace: "/one" });
  assert.equal(locateJob("task-shared", "/three").ambiguous, true);
});

test("requireJob fails with the not-found exit code, naming ambiguous references", (t) => {
  isolatedData(t);
  saveState("/w", { jobs: [{ id: "task-aa1", status: "completed" }, { id: "task-aa2", status: "completed" }] });
  assert.equal(requireJob("task-aa1", "/w").job.id, "task-aa1");
  assert.throws(() => requireJob("task-aa", "/w"), isCompanionError(EXIT.NOT_FOUND, /more than one job/));
  assert.throws(() => requireJob("zzz", "/w"), isCompanionError(EXIT.NOT_FOUND, /No job found for "zzz"/));
});

test("cancelable jobs are the active ones: the only one, a reference, or ambiguous", () => {
  const jobs = [{ id: "task-1", status: "running" }, { id: "task-2", status: "completed" }, { id: "task-3", status: "queued" }];
  assert.deepEqual(resolveCancelableJob(jobs), { job: jobs[0], ambiguous: true });
  assert.deepEqual(resolveCancelableJob(jobs.slice(0, 2)), { job: jobs[0], ambiguous: false });
  assert.deepEqual(resolveCancelableJob([]), { job: null, ambiguous: false });
  assert.deepEqual(resolveCancelableJob(jobs, "task-3"), { job: jobs[2], ambiguous: false });
  assert.deepEqual(resolveCancelableJob(jobs, "task-2"), { job: null, ambiguous: false });
});

test("flow children and resumable sessions skip jobs a parent job started", () => {
  const jobs: StoredJob[] = [
    { id: "task-old", type: "task", opencodeSessionId: "s1", sessionId: "c1", updatedAt: "2026-01-01T00:00:00Z" },
    { id: "task-new", type: "task", opencodeSessionId: "s2", sessionId: "c1", updatedAt: "2026-02-01T00:00:00Z" },
    { id: "task-flow", type: "task", opencodeSessionId: "s3", sessionId: "c1", parentJobId: "fanout-9", updatedAt: "2026-03-01T00:00:00Z" },
    { id: "task-retry", type: "task", opencodeSessionId: "s4", sessionId: "c1", parentJobId: "task-flow", updatedAt: "2026-04-01T00:00:00Z" },
    { id: "task-loop-a", type: "task", opencodeSessionId: "s5", sessionId: "c1", parentJobId: "task-loop-b", updatedAt: "2025-01-01T00:00:00Z" },
    { id: "task-loop-b", type: "task", opencodeSessionId: "s6", sessionId: "c1", parentJobId: "task-loop-a", updatedAt: "2025-01-02T00:00:00Z" },
    { id: "task-other", type: "task", opencodeSessionId: "s7", sessionId: "c2", updatedAt: "2026-05-01T00:00:00Z" },
    { id: "review-1", type: "review", opencodeSessionId: "s8", sessionId: "c1", updatedAt: "2026-06-01T00:00:00Z" },
    { id: "task-nosession", type: "task", sessionId: "c1", updatedAt: "2026-07-01T00:00:00Z" },
  ];
  const byId = new Map(jobs.map((job) => [job.id, job]));
  assert.equal(isFlowChild(byId.get("task-flow") as StoredJob, byId), true);
  assert.equal(isFlowChild(byId.get("task-retry") as StoredJob, byId), true);
  assert.equal(isFlowChild(byId.get("task-new") as StoredJob, byId), false);
  assert.equal(isFlowChild(byId.get("task-loop-a") as StoredJob, byId), false);
  assert.equal(latestTaskSession(jobs, "c1")?.id, "task-new");
  assert.equal(latestTaskSession(jobs, undefined)?.id, "task-other");
  assert.equal(latestTaskSession(jobs, "c1", (job) => job.id === "task-old")?.id, "task-old");
  assert.equal(latestTaskSession(jobs, "none"), null);
  assert.equal(latestTaskSession(null, "c1"), null);
  assert.equal(latestTaskSession(undefined, undefined), null);
});

test("printJobReport returns the exit code of the job's outcome", async (t) => {
  isolatedData(t);
  setCommandName("result");
  const make = (status: string, extra: object = {}) => createJobRecord("/w", "task", { status, ...extra }).id;
  const completed = make("completed", { result: "all done" });
  const waiting = make("waiting-input", { inbox: [{ id: "i", kind: "question", title: "Q" }] });
  const failed = make("failed", { errorMessage: "line one\nline two" });
  const cancelled = make("cancelled");
  writeJson(jobDataPath("/w", completed), { rendered: "rendered body" });
  const ok = await captureConsole(() => printJobReport("/w", completed));
  assert.equal(ok.value, EXIT.OK);
  assert.match(ok.out.join("\n"), /rendered body/);
  const wait = await captureConsole(() => printJobReport("/w", waiting));
  assert.equal(wait.value, EXIT.WAITING);
  assert.match(wait.err[0] ?? "", new RegExp(`job ${waiting} is waiting for input; reply with answer ${waiting} <answer>`));
  const bad = await captureConsole(() => printJobReport("/w", failed));
  assert.equal(bad.value, EXIT.FAILED);
  assert.match(bad.err[0] ?? "", /failed: line one line two$/);
  const stopped = await captureConsole(() => printJobReport("/w", cancelled));
  assert.equal(stopped.value, EXIT.FAILED);
  assert.match(stopped.err[0] ?? "", /cancelled: no details$/);
  const budget = make("failed", { errorMessage: "budget: job cost $0.90 passed the limit of $0.50", stopReason: "budget: job cost $0.90 passed the limit of $0.50" });
  assert.equal((await captureConsole(() => printJobReport("/w", budget))).value, EXIT.BUDGET);
  const timedOut = make("failed", { errorMessage: "timeout: 5m", stopReason: "timeout: 5m" });
  assert.equal((await captureConsole(() => printJobReport("/w", timedOut))).value, EXIT.FAILED);
  assert.throws(() => printJobReport("/w", "task-missing"), isCompanionError(EXIT.NOT_FOUND, /no longer in \/w/));
  fs.writeFileSync(jobDataPath("/w", completed), "{broken");
  assert.equal((await captureConsole(() => printJobReport("/w", completed))).value, EXIT.OK);
});

test("a command context parses options, resolves the workspace and runs the validators", async (t) => {
  isolatedData(t);
  const dir = tempDir(t);
  setCommandName("hardening");
  const schema = { valueOptions: ["name"], booleanOptions: ["loud"] };
  const context = await commandContext(["--cwd", dir, "--name", "x", "--loud", "positional"], schema);
  assert.equal(context.workspace, path.resolve(dir));
  assert.deepEqual(context.options["name"], "x");
  assert.deepEqual(context.positional, ["positional"]);
  await assert.rejects(commandContext(["--cwd", path.join(dir, "missing")], schema), isCompanionError(EXIT.USAGE, /does not exist/));
  await assert.rejects(commandContext(["--bogus"], schema), isCompanionError(EXIT.USAGE, /Unknown option/));
});

test("connectChecked validates the model and agent before returning a client", async (t) => {
  const connect = (names?: ConnectNames) => toPromise(connectChecked("/workspace", names));
  const { baseUrl } = await serveV2(t);
  withEnv(t, { OPENCODE_SERVER_URL: baseUrl, OPENCODE_SERVER_PASSWORD: "fixture" });
  const client = await connect();
  assert.equal(client.serverInfo.url, baseUrl);
  await assert.rejects(connect({ models: ["not-a-model"] }), isCompanionError(EXIT.USAGE, /Invalid model/));
  await assert.rejects(connect({ models: ["nobody/x"] }), isCompanionError(EXIT.USAGE, /Unknown (provider|model)/));
  await assert.rejects(connect({ agent: "no-such-agent" }), isCompanionError(EXIT.USAGE, /Unknown agent/));
  await connect({ agent: "build" });
});

test("a tracked job moves through pending, running and completed, and tells its listeners", async (t) => {
  isolatedData(t);
  const job = createJobRecord("/w", "task", { title: "T" });
  assert.equal(job["status"], "pending");
  assert.match(job.id, /^task-/);
  const seen: string[] = [];
  t.after(onJobFinished((done, workspace) => void seen.push(`${workspace}:${done.id}:${done.status}`)));
  t.after(onJobFinished(() => {
    throw new Error("listener failure never changes the outcome");
  }));
  const result = await runTrackedJob("/w", job, (log) => {
    log.report("editing", "working");
    return Promise.resolve({ summary: "ok", more: 1 });
  });
  assert.equal(summaryOf(result), "ok");
  const stored = findJob("/w", job.id);
  assert.equal(stored?.status, "completed");
  assert.equal(stored?.result, "ok");
  assert.deepEqual(seen, [`/w:${job.id}:completed`]);
  assert.match(fs.readFileSync(jobLogPath("/w", job.id), "utf8"), /\[editing\] working[\s\S]*\[completed\]/);
});

test("a failing tracked job is marked failed with its message and rethrows", async (t) => {
  isolatedData(t);
  const job = createJobRecord("/w", "task");
  await assert.rejects(runTrackedJob("/w", job, () => Promise.reject(new Error("runner broke"))), /runner broke/);
  assert.equal(findJob("/w", job.id)?.errorMessage, "runner broke");
  assert.equal(findJob("/w", job.id)?.status, "failed");
});

test("a cancel wins over a run that finishes or fails afterwards", async (t) => {
  isolatedData(t);
  const finishing = createJobRecord("/w", "task");
  await assert.rejects(runTrackedJob("/w", finishing, () => {
    upsertJob("/w", { id: finishing.id, status: "cancelled" });
    return Promise.resolve({ summary: "late" });
  }), cancelledBeforeFinish(finishing.id));
  assert.equal(findJob("/w", finishing.id)?.status, "cancelled");
  const failing = createJobRecord("/w", "task");
  await assert.rejects(runTrackedJob("/w", failing, () => {
    upsertJob("/w", { id: failing.id, status: "cancelled" });
    return Promise.reject(new Error("died while stopping"));
  }), /died while stopping/);
  assert.equal(findJob("/w", failing.id)?.status, "cancelled");
  assert.equal(findJob("/w", failing.id)?.["auditedAt"], undefined, "the cancel writes the audit line");
  assert.match(fs.readFileSync(jobLogPath("/w", failing.id), "utf8"), /\[failed\] .* died while stopping/);
  const cancelled = createJobRecord("/w", "task", { status: "cancelled" });
  assert.throws(() => startTrackedJob("/w", cancelled.id), /cancelled before it started/);
});

test("completeJobIn leaves a cancelled job alone and tolerates a missing record", () => {
  const state: StateData = { jobs: [{ id: "a", status: "running" }, { id: "b", status: "cancelled" }] };
  assert.equal(completeJobIn(state, "a", "sum", "t"), true);
  assert.deepEqual(state.jobs?.[0], { id: "a", status: "completed", phase: "completed", completedAt: "t", result: "sum", updatedAt: "t" });
  assert.equal(completeJobIn(state, "b", "sum", "t"), false);
  assert.equal(state.jobs?.[1]?.["status"], "cancelled");
  assert.equal(completeJobIn(state, "missing", null, "t"), true);
  assert.equal(completeJobIn({}, "x", null, "t"), true);
  assert.equal(summaryOf(null), null);
  assert.equal(summaryOf({ summary: 5 as never }), null);
});

test("the job log writes timestamped lines and keeps the phase on the record", (t) => {
  isolatedData(t);
  const job = createJobRecord("/w", "task");
  const log = jobLog("/w", job.id);
  log.log("plain");
  log.report("verifying", "checking");
  assert.match(fs.readFileSync(jobLogPath("/w", job.id), "utf8"), /^\[\d{4}-\d\d-\d\dT[\d:.]+Z\] plain\n\[.*\] \[verifying\] checking\n$/);
  assert.equal(findJob("/w", job.id)?.phase, "verifying");
  failTrackedJob("/w", job.id, "text error", log);
  assert.equal(findJob("/w", job.id)?.errorMessage, "text error");
});

test("a resumed job counts usage from its creation, others from the start", () => {
  assert.equal(jobUsageSince({}), 0);
  assert.equal(jobUsageSince({ resumeSessionId: "s", createdAt: "2026-01-01T00:00:00Z" }), Date.parse("2026-01-01T00:00:00Z"));
  assert.equal(jobUsageSince({ resumeSessionId: "s", createdAt: "garbage" }), 0);
  assert.equal(jobUsageSince({ resumeSessionId: "s" }), 0);
  assert.equal(jobUsageSince({ createdAt: "2026-01-01T00:00:00Z" }), 0);
});

test("recordJobOutcome stores what a run used and never throws", async (t) => {
  isolatedData(t);
  const { client, sessionID } = await serveV2(t);
  const job = createJobRecord("/w", "task", { opencodeSessionId: sessionID, model: "vendor/m", agent: "build" });
  await recordJobOutcome("/w", findJob("/w", job.id), client);
  const stored = findJob("/w", job.id);
  assert.equal(stored?.model, "vendor/m");
  assert.ok(stored?.["usage"] !== undefined);
  await recordJobOutcome("/w", null, client);
  await recordJobOutcome("/w", { id: "x" }, client);
  const dead = (await serveV2(t)).client;
  const usageBefore = findJob("/w", job.id)?.["usage"];
  await recordJobOutcome("/w", { id: job.id, opencodeSessionId: "ses_unknown" }, { ...dead, readSessionResult: () => Promise.reject(new Error("down")) });
  assert.deepEqual(findJob("/w", job.id)?.["usage"], usageBefore, "a failed usage lookup keeps what the job already recorded");
  assert.equal(findJob("/w", job.id)?.model, "vendor/m");
});

test("--wait and --background cannot be mixed, and --max-wait needs --wait", () => {
  setCommandName("task");
  assert.deepEqual(blockingWait({}, 100), null);
  assert.deepEqual(blockingWait({ wait: true }, 1_000), { startedAt: 1_000, deadline: 1_000 + 570_000 });
  assert.deepEqual(blockingWait({ wait: true, "max-wait": "20" }, 1_000), { startedAt: 1_000, deadline: 21_000 });
  assert.throws(() => blockingWait({ background: true, wait: true }, 0), isCompanionError(EXIT.USAGE, /only one of --background and --wait/));
  assert.throws(() => blockingWait({ "max-wait": "5" }, 0), isCompanionError(EXIT.USAGE, /--max-wait needs --wait/));
  assert.throws(() => blockingWait({ wait: true, "max-wait": "9999" }, 0), isCompanionError(EXIT.USAGE, /--max-wait/));
});

test("a worker that cannot start fails the job with a clear message", async (t) => {
  isolatedData(t);
  const missing = path.join(tempDir(t), "gone");
  const job = createJobRecord(missing, "task");
  await assert.rejects(spawnJobProcess(missing, job.id, "task-worker"), isCompanionError(EXIT.FAILED, /^Worker did not start: /));
  const stored = findJob(missing, job.id);
  assert.equal(stored?.status, "failed");
  assert.match(stored?.errorMessage ?? "", /^Worker did not start: /);
});

test("a background launch queues the job and starts a detached worker that logs to the job log", async (t) => {
  isolatedData(t);
  const workspace = tempDir(t, "hard-core-launch-ws");
  const job = createJobRecord(workspace, "task");
  const out = await captureConsole(() => launchTask(workspace, job, { background: true }));
  assert.equal(out.value, EXIT.OK);
  assert.deepEqual(out.out, [`OpenCode task started in background: ${job.id}`, `Workspace: ${workspace}`]);
  const stored = findJob(workspace, job.id);
  assert.ok((stored?.pid ?? 0) > 0);
  assert.equal(stored?.logFile, jobLogPath(workspace, job.id));
  const deadline = Date.now() + 30_000;
  while (!/No queued task/.test(fs.existsSync(jobLogPath(workspace, job.id)) ? fs.readFileSync(jobLogPath(workspace, job.id), "utf8") : "") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.match(fs.readFileSync(jobLogPath(workspace, job.id), "utf8"), /No queued task/);
  const worker = stored?.pid ?? 0;
  while (isProcessAlive(worker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
});

test("a waited launch reports a worker that died before it ran the job", async (t) => {
  isolatedData(t);
  const workspace = tempDir(t, "hard-core-launch-ws");
  const job = createJobRecord(workspace, "task");
  const now = Date.now();
  const out = await captureConsole(() => launchTask(workspace, job, { wait: { startedAt: now, deadline: now + 60_000 } }));
  assert.equal(out.value, EXIT.FAILED);
  assert.deepEqual(out.err.slice(0, 1), [`OpenCode task started: ${job.id}`]);
  assert.equal(findJob(workspace, job.id)?.status, "failed");
});
