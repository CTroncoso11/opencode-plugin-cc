import { callHookPromise } from "../plugins/opencode/src/core/job-hooks.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it, test, type TestContext } from "node:test";
import { cleanupTmpDir, createGitRepo, createTmpDir } from "./helpers.mjs";
import { field, jsonField, records, useDataDir, waitFor } from "./support.ts";
import { cli, runStopHook, serveV2, type CliRunner } from "./v2-fixture.mjs";
import { readAudit } from "../plugins/opencode/src/lib/audit.ts";
import { autoHealJob } from "../plugins/opencode/src/lib/auto-heal.ts";
import { CompanionError } from "../plugins/opencode/src/lib/errors.ts";
import { EXTENSIONS } from "../plugins/opencode/src/lib/extensions.ts";
import { withFileLock } from "../plugins/opencode/src/lib/file-lock.ts";
import { snapshotWorktree } from "../plugins/opencode/src/lib/git.ts";
import { requireFinishedJob } from "../plugins/opencode/src/lib/isolation.ts";
import { findJob, latestTaskSession, toStoredJob, type StoredJob } from "../plugins/opencode/src/lib/job-control.ts";
import { createJobContext, listJobHooks, registerJobHook, runAfterRunHooks, unregisterJobHook, type RunResult } from "../plugins/opencode/src/lib/job-hooks.ts";
import { createClient, type CompanionClient } from "../plugins/opencode/src/lib/opencode-server.ts";
import { withTaskOptions } from "../plugins/opencode/src/lib/parallel.ts";
import { isScriptProcess, runCommand } from "../plugins/opencode/src/lib/process.ts";
import { selectJobsToKeep } from "../plugins/opencode/src/lib/prune.ts";
import { claimIn, enqueueIn, newItem, readQueue, reconcileQueue } from "../plugins/opencode/src/lib/queue.ts";
import { renderResult } from "../plugins/opencode/src/lib/render.ts";
import { renderSummary } from "../plugins/opencode/src/lib/report-summary.ts";
import { scanSecrets } from "../plugins/opencode/src/lib/secret-scan.ts";
import { updateState, upsertJob, type JobData } from "../plugins/opencode/src/lib/state.ts";
import { blockingWait } from "../plugins/opencode/src/lib/task-launch.ts";
import { TASK_SCHEMA } from "../plugins/opencode/src/lib/task-options.ts";
import { createJobRecord, runTrackedJob } from "../plugins/opencode/src/lib/tracked-jobs.ts";
import { applyPatch, snapshotPatch } from "../plugins/opencode/src/lib/worktree.ts";

/** Run the test with its own companion data folder and return a workspace. */
function useData(t: TestContext): string {
  const data = createTmpDir("opencode-v3-data");
  const workspace = createTmpDir("opencode-v3-ws");
  useDataDir(t, data);
  t.after(() => cleanupTmpDir(workspace));
  return workspace;
}

/** Load the packs of one folder ("report-sections" or "job-hooks"). */
async function importAll(folder: string): Promise<void> {
  for (const [file, load] of Object.entries(EXTENSIONS)) {
    if (file.startsWith(`${folder}/`)) await load();
  }
}

/** A client whose calls fail; `overrides` answers the ones a test reaches. */
const fakeClient = (overrides: Partial<CompanionClient> = {}): CompanionClient => Object.assign(createClient("http://127.0.0.1:9"), overrides);

const minute = (n: number): string => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();

const stored = (job: JobData | null): StoredJob => {
  const value = toStoredJob(job);
  assert.ok(value);
  return value;
};

describe("task lifecycle", () => {
  it("runs every onAfterRun hook after one throws, and keeps the first error", async () => {
    const seen: boolean[] = [];
    registerJobHook({ id: "test-throws", onAfterRun: () => { throw new Error("first"); } });
    registerJobHook({ id: "test-later", onAfterRun: (_ctx, result) => { seen.push(result.ok); } });
    try {
      const ctx = createJobContext({ job: { id: "task-x" }, workspace: "/nowhere", client: fakeClient(), sessionId: "s", options: { taskText: "x" } });
      const result: RunResult = { ok: true, text: "done" };
      await runAfterRunHooks({ ...ctx, update: () => {} }, result);
      assert.deepEqual(seen, [false], "the later hook ran and saw the failure");
      assert.equal(result.ok, false);
      assert.equal(result.error?.message, "first");
    } finally {
      unregisterJobHook("test-throws");
      unregisterJobHook("test-later");
    }
  });

  it("a verify retry that throws fails the run without throwing, and keeps the prompt options", async (t) => {
    const workspace = useData(t);
    await import("../plugins/opencode/src/lib/job-hooks/flows-verify.ts");
    const verify = listJobHooks("onAfterRun").find((hook) => hook.id === "verify");
    assert.ok(verify?.onAfterRun);
    const job = createJobRecord(workspace, "task", {});
    const sent: unknown[] = [];
    const client = fakeClient({
      sendPrompt: async (_sessionId, _text, options) => {
        sent.push(options);
        throw new Error("permission needed");
      },
      getMessagePage: async () => ({ data: [], cursor: {} }),
    });
    const ctx = createJobContext({
      job, workspace, client, sessionId: "ses",
      options: { taskText: "x", agentName: "build", isWrite: true, flags: { verify: "exit 1", "verify-retries": "1" } },
    });
    ctx.promptOptions = { relayInput: true, allowQuestion: true };
    const result: RunResult = { ok: true, text: "built" };
    await callHookPromise(() => verify.onAfterRun?.(ctx, result));
    assert.equal(result.ok, false);
    assert.equal(result.error?.message, "permission needed");
    assert.equal(field(sent[0], "relayInput"), true, "the retry relays input like the first prompt");
    assert.equal(field(sent[0], "allowQuestion"), true);
  });

  it("a cancel that lands while the run ends is not overwritten with completed", async (t) => {
    const workspace = useData(t);
    const job = createJobRecord(workspace, "task", {});
    await assert.rejects(runTrackedJob(workspace, { id: job.id }, async () => {
      upsertJob(workspace, { id: job.id, status: "cancelled", errorMessage: "Cancelled by user" });
      return { rendered: "late", summary: "late" };
    }), /was cancelled before it finished/);
    assert.equal(findJob(workspace, job.id)?.status, "cancelled");
    assert.equal(findJob(workspace, job.id)?.errorMessage, "Cancelled by user");
  });
});

describe("job selection", () => {
  it("--resume-last picks a follow-up, but no fanout, best-of or queue child nor its retry", () => {
    const jobs = [
      { id: "task-a", type: "task", opencodeSessionId: "s1", updatedAt: minute(1) },
      { id: "task-c", type: "task", opencodeSessionId: "s2", updatedAt: minute(2) },
      { id: "task-b", type: "task", opencodeSessionId: "s1", parentJobId: "task-a", updatedAt: minute(3) },
      { id: "task-f", type: "task", opencodeSessionId: "s3", parentJobId: "fanout-x", updatedAt: minute(4) },
      { id: "task-r", type: "task", opencodeSessionId: "s3", parentJobId: "task-f", updatedAt: minute(5) },
      { id: "task-q", type: "task", opencodeSessionId: "s4", parentJobId: "queue-y", updatedAt: minute(6) },
    ];
    assert.equal(latestTaskSession(jobs, undefined)?.id, "task-b");
  });

  it("apply, discard and undo refuse a job while another job runs in its worktree", async (t) => {
    const workspace = useData(t);
    const worktree = { path: path.join(workspace, "wt"), branch: "opencode/task-a", base: "abc" };
    upsertJob(workspace, { id: "task-a", type: "task", status: "failed", worktree, workspace });
    upsertJob(workspace, { id: "task-b", type: "task", status: "running", worktree, pid: process.pid, parentJobId: "task-a", workspace });
    await assert.rejects(requireFinishedJob("task-a", workspace),
      (err) => err instanceof CompanionError && err.exitCode === 2 && /task-b is still running in job task-a's worktree/.test(err.message));
    upsertJob(workspace, { id: "task-b", status: "completed" });
    assert.equal((await requireFinishedJob("task-a", workspace)).job.id, "task-a");
  });

  it("checks that a pid still runs the companion before cancel kills it", async (t) => {
    const dir = createTmpDir("opencode-pid");
    const script = path.join(dir, "pid-probe.mjs");
    fs.writeFileSync(script, "setTimeout(() => {}, 30_000);\n");
    const child = spawn(process.execPath, [script], { stdio: "ignore" });
    t.after(() => {
      child.kill();
      cleanupTmpDir(dir);
    });
    await new Promise((resolve) => child.once("spawn", resolve));
    await waitFor("the probe command line", () => isScriptProcess(child.pid, "pid-probe.mjs"));
    assert.equal(isScriptProcess(child.pid, "opencode-companion."), false);
    assert.equal(isScriptProcess(999_999_999, "opencode-companion."), false);
  });
});

describe("queue", () => {
  it("claims an item and records its job in one step, so a reconcile keeps it running", (t) => {
    const workspace = useData(t);
    const queue = readQueue(workspace);
    enqueueIn(queue, newItem("one", { taskText: "x" }));
    queue.runner = "queue-r";
    const claimed = claimIn(queue, "queue-r", (item) => ({ jobId: createJobRecord(workspace, "task", { title: item.title }).id }));
    const [item] = queue.items;
    assert.equal(item?.status, "running");
    assert.equal(item?.jobId, claimed?.job.jobId);
    reconcileQueue(workspace, queue);
    assert.equal(queue.items[0]?.status, "running", "the job is pending, so the item stays running");
  });
});

describe("file lock", () => {
  it("breaks a lock left by a dead process, also when a breaker died", (t) => {
    const dir = createTmpDir("opencode-lock");
    t.after(() => cleanupTmpDir(dir));
    const lock = path.join(dir, "state.json.lock");
    const old = new Date(Date.now() - 60_000);
    for (const file of [lock, `${lock}.break`]) {
      fs.writeFileSync(file, "999999999");
      fs.utimesSync(file, old, old);
    }
    assert.equal(withFileLock(lock, () => "ran"), "ran");
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(`${lock}.break`), false);
  });
});

describe("summary reports", () => {
  it("show every pack field and the blocks that need an answer", async () => {
    await importAll("report-sections");
    const job = {
      id: "task-1", type: "task", status: "completed", title: "make b", opencodeSessionId: "ses_1",
      usage: { tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 30, cacheWrite: 0 }, costUSD: 0.0018, steps: 2, cacheHitRatio: 0.75 },
      limits: { maxCostUSD: 0.0001 }, limitWarnings: ["budget: job cost $0.0018 passed the limit of $0.0001"],
      verify: { cmd: "test -f b.txt", passed: true, attempts: 1, output: "" },
      worktree: { path: "/data/wt/task-1", branch: "opencode/task-1", base: "abc" },
      isolation: { state: "pending" as const, files: ["b.txt"], stat: null, tree: null, patchFile: "/data/task-1.patch", at: minute(0) },
      routing: { profile: "cheap", source: "config" },
      planApproval: { status: "pending", approvedBy: null },
    };
    const text = renderSummary(job, { rendered: "the plan" }, "/data/task-1.report.md");
    for (const pattern of [
      /\*\*Title\*\*: make b/, /\*\*Open in OpenCode\*\*: opencode:\/\/session\/ses_1/, /\*\*Cost\*\*: \$0\.0018 · 45 tokens · 2 steps · 75% from cache/,
      /\*\*Passed after the run\*\*: budget: job cost/, /\*\*Verify\*\*: `test -f b\.txt` passed/,
      /\*\*Isolated Worktree\*\*: pending, 1 file\(s\) changed, branch opencode\/task-1/, /\*\*Next\*\*: `apply task-1`/,
      /\*\*Profile\*\*: cheap \(config\)/, /### Output\n\nthe plan\n\n### Plan awaiting approval/,
    ]) assert.match(text, pattern);
    assert.doesNotMatch(text, /### Model Routing|### Usage|### Verify/, "a summary shows lines, not the full sections");
    assert.match(text, /^## Job: task-1[\s\S]*- \*\*Full Report\*\*[^\n]*\n- \*\*/, "field lines join the header");

    const waiting = renderSummary({
      id: "task-2", type: "task", status: "waiting-input", opencodeSessionId: "ses_2",
      inbox: [{
        id: "frm_1", kind: "question", title: "Color",
        fields: [{ key: "color", title: "Red or blue?", description: null, required: false, type: "select", options: [{ label: "red", value: "red", description: null }, { label: "blue", value: "blue", description: null }], custom: false }],
      }],
    }, undefined, "/data/task-2.report.md");
    assert.match(waiting, /### Waiting for Input[\s\S]*Red or blue\?/);
  });

  it("put header lines without a heading before the Model Routing section", async () => {
    await importAll("report-sections");
    const text = renderResult({ id: "task-3", type: "task", status: "completed", title: "t", routing: { profile: "cheap", source: "config" } }, { rendered: "ok" });
    assert.ok(text.indexOf("**Title**") < text.indexOf("### Model Routing"), text);
  });
});

describe("secrets", () => {
  it("finds password assignments, not code that names a password", () => {
    for (const text of ["password=hunter2hunter2", 'password = "hunter2hunter2"', "PASSWORD: S3cr3tP4ss!x", 'db_password="Xy9!kq2LmP"']) {
      assert.equal(scanSecrets(text)[0]?.kind, "password assignment", text);
    }
    for (const text of [
      "password: string;", "password: process.env.DB_PASSWORD", "password = getPassword()", "password: newPassword,", "password=${PASSWORD}",
      'password: "********"', "password: $DB_PASS",
    ]) {
      assert.deepEqual(scanSecrets(text), [], text);
    }
  });
});

describe("worktrees and pruning", () => {
  it("undo keeps LF line ends when core.autocrlf=true", async (t) => {
    const repo = await createGitRepo(t, { files: { "a.txt": "hello\n" } });
    await runCommand("git", ["config", "core.autocrlf", "true"], { cwd: repo });
    const file = path.join(repo, "a.txt");
    const undo = async (original: string, edited: string): Promise<string> => {
      fs.writeFileSync(file, original);
      const before = await snapshotWorktree(repo);
      fs.writeFileSync(file, edited);
      const after = await snapshotWorktree(repo);
      assert.ok(before && after);
      const result = await applyPatch(repo, await snapshotPatch(repo, before, after), { reverse: true });
      assert.equal(result.applied, true);
      return fs.readFileSync(file, "latin1");
    };
    assert.equal(await undo("hello\n", "hello\nEXTRA\n"), "hello\n");
    assert.equal(await undo("hello\n", "hello\nEXTRA\r\n"), "hello\n", "a line OpenCode added with CRLF does not decide the rest");
    assert.equal(await undo("a\r\nb\r\n", "a\r\nb\r\nc\n"), "a\r\nb\r\n", "CRLF lines stay CRLF");
  });

  it("prune keeps a parent while a child still has a worktree", (t) => {
    const dir = createTmpDir("opencode-prune-wt");
    t.after(() => cleanupTmpDir(dir));
    const jobs = [
      { id: "fanout-p", type: "fanout", status: "completed", updatedAt: minute(1), completedAt: minute(1) },
      { id: "task-c", type: "task", status: "completed", parentJobId: "fanout-p", worktree: { path: dir }, updatedAt: minute(2), completedAt: minute(2) },
      { id: "task-x", type: "task", status: "completed", updatedAt: minute(3), completedAt: minute(3) },
      { id: "task-y", type: "task", status: "completed", updatedAt: minute(4), completedAt: minute(4) },
    ];
    assert.deepEqual(selectJobsToKeep(jobs, { maxJobs: 3 }).map((job) => job.id), ["fanout-p", "task-c", "task-y"]);
    assert.deepEqual(selectJobsToKeep(jobs, { days: 1, now: Date.UTC(2026, 5, 1) }).map((job) => job.id), ["fanout-p", "task-c"]);
  });
});

describe("blocking approval", () => {
  it("approve --wait gets a deadline under the Bash limit", () => {
    assert.equal(blockingWait({}, 1000), null);
    assert.deepEqual(blockingWait({ wait: true }, 1000), { startedAt: 1000, deadline: 1000 + 570_000 });
    assert.deepEqual(blockingWait({ wait: true, "max-wait": "60" }, 0), { startedAt: 0, deadline: 60_000 });
    assert.throws(() => blockingWait({ wait: true, background: true }, 0), /only one of --background and --wait/);
    assert.throws(() => blockingWait({ "max-wait": "60" }, 0), /--max-wait needs --wait/);
  });
});

describe("parent commands", () => {
  it("accept --escalate for the children", async () => {
    await importAll("job-hooks");
    const merged = withTaskOptions(TASK_SCHEMA, {});
    assert.ok(merged.optionalValueOptions.includes("escalate"));
    assert.ok(!merged.booleanOptions.includes("approve"));
  });
});

/** The jobs of `status --json`, most recent first. */
const recentJobs = async (run: CliRunner, cwd: string) => records(jsonField((await run.exec({ cwd }, "status", "--json")).stdout, "recent"));

test("fanout checks every task for secrets before any job starts, and refuses --isolate", async (t) => {
  const { baseUrl, calls } = await serveV2(t);
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);
  const secret = await run.exec({ cwd: repo }, "fanout", "--task", "use ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8", "--task", "Reply OK");
  assert.equal(secret.exitCode, 3, secret.stderr);
  assert.match(secret.stderr, /Task 1 looks like it contains secrets/);
  assert.doesNotMatch(secret.stderr, /a1B2c3/);
  assert.equal((await recentJobs(run, repo)).length, 0);
  assert.equal(calls.some((c) => c.path.endsWith("/prompt")), false);
  assert.equal((await runCommand("git", ["worktree", "list"], { cwd: repo })).stdout.trim().split("\n").length, 1);

  const isolate = await run.exec({ cwd: repo }, "fanout", "--isolate", "--task", "a");
  assert.equal(isolate.exitCode, 3);
  assert.match(isolate.stderr, /already runs each task in its own git worktree/);
  const queued = await run.exec({ cwd: repo }, "queue", "add", "--isolate", "hello");
  assert.equal(queued.exitCode, 3);
  assert.match(queued.stderr, /--isolate is not supported/);
});

test("review rejects a --base git cannot resolve before any job or session", async (t) => {
  const { baseUrl, calls } = await serveV2(t);
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);
  const review = await run.exec({ cwd: repo }, "review", "--base", "nope");
  assert.equal(review.exitCode, 3, review.stderr);
  assert.match(review.stderr, /--base nope is not a branch, tag or commit/);
  assert.equal(calls.some((c) => c.path.endsWith("/session") && c.method === "POST"), false);
  assert.equal((await recentJobs(run, repo)).length, 0);
});

test("statusline counts today's jobs from the audit log, also after prune", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  for (let i = 0; i < 3; i++) assert.equal((await run("task", "x")).exitCode, 0);
  assert.equal((await run("prune", "--max-jobs", "1")).exitCode, 0);
  const summary = (await run.exec({ input: "" }, "statusline", "--json")).stdout;
  assert.equal(jsonField(summary, "today", "jobs"), 3);
});

test("auto-heal fails a --verify job whose worker died before the check passed", async (t) => {
  const workspace = useData(t);
  const fixture = await serveV2(t);
  const job = {
    id: "task-verify", type: "task", status: "running", opencodeSessionId: fixture.sessionID, startedAt: new Date(fixture.now).toISOString(),
    request: { flags: { verify: "npm test" } }, verify: null,
  };
  upsertJob(workspace, job);
  const healed = await autoHealJob(workspace, stored(job), fixture);
  assert.equal(healed.job.status, "failed");
  assert.match(healed.job.errorMessage ?? "", /before the --verify command passed/);
  const passed = { ...job, id: "task-verified", verify: { cmd: "npm test", passed: true, attempts: 1 } };
  upsertJob(workspace, passed);
  assert.equal((await autoHealJob(workspace, stored(passed), fixture)).job.status, "completed");
});

test("the stop gate ends its review before the hook timeout and still audits it", async (t) => {
  const workspace = useData(t);
  const data = process.env["OPENCODE_COMPANION_DATA"] ?? "";
  updateState(workspace, (state) => {
    state.config = { reviewGate: true };
  });
  const gate = await serveV2(t, { active: true });
  const out = await runStopHook(gate.baseUrl, { dataDir: data, workspace, input: { last_assistant_message: "Done." }, env: { OPENCODE_GATE_TIMEOUT_MS: "300" } });
  assert.equal(out.exitCode, 0, out.stderr);
  assert.match(String(jsonField(out.stdout, "reason")), /stop-time OpenCode review failed/);
  assert.ok(gate.calls.some((c) => c.path.endsWith("/interrupt")), "the review session is interrupted");
  const [entry] = readAudit({ workspace });
  assert.equal(entry?.type, "gate");
  assert.equal(entry?.outcome, "failed");
});

async function escalating(t: TestContext): Promise<CliRunner> {
  const server = await serveV2(t, { outcome: (n) => (n === 1 ? "failed" : "succeeded") });
  const run = cli(t, server.baseUrl);
  for (const setting of ["profiles.cheap=vendor/requested", "profiles.smart=vendor/model/name#high", "escalate=cheap,smart"]) {
    assert.equal((await run("config", "--set", setting)).exitCode, 0);
  }
  return run;
}

test("queued and fanout tasks take --escalate, and the parent follows the last attempt", async (t) => {
  const run = await escalating(t);
  const repo = await createGitRepo(t);
  const added = await run.exec({ cwd: repo }, "queue", "add", "--model", "cheap", "--escalate", "Fix the bug");
  assert.equal(added.exitCode, 0, added.stderr);
  const queued = await run.exec({ cwd: repo }, "queue", "run", "--wait", "--max-wait", "60");
  assert.equal(queued.exitCode, 0, queued.stdout + queued.stderr);
  assert.match(queued.stdout, /Ran 1 queued task\(s\): 1 completed/);
  const [item] = records(jsonField((await run.exec({ cwd: repo }, "queue", "list", "--json")).stdout, "items"));
  assert.equal(item?.["status"], "completed");
  const retry = jsonField((await run.exec({ cwd: repo }, "status", String(item?.["jobId"]), "--json")).stdout, "job", "parentJobId");
  assert.ok(typeof retry === "string" && retry.startsWith("task-"), "the item names the retry that completed");

  const fanout = await run.exec({ cwd: repo }, "fanout", "--model", "cheap", "--escalate", "--task", "Fix the bug", "--max-wait", "60");
  assert.equal(fanout.exitCode, 0, fanout.stdout + fanout.stderr);
  assert.match(fanout.stdout, /\| 1 \| Fix the bug \| task-\S+ \| completed \|/);
  assert.match(fanout.stdout, /no changes/);
  assert.equal((await runCommand("git", ["worktree", "list"], { cwd: repo })).stdout.trim().split("\n").length, 1, "a child without changes leaves no worktree");
  const states = fs.readdirSync(run.dataDir, { recursive: true }).map(String).filter((file) => path.basename(file) === "state.json");
  const jobs = states.flatMap((file) => records(field(JSON.parse(fs.readFileSync(path.join(run.dataDir, file), "utf8")), "jobs")));
  const fanoutJobs = jobs.filter((job) => job["parentJobId"]);
  assert.ok(fanoutJobs.length >= 2);
  for (const job of fanoutJobs) assert.equal(job["worktree"] ?? null, null, `${String(job["id"])} no longer points at the removed worktree`);
});
