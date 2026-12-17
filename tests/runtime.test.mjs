import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { serveV2, cli } from "./v2-fixture.mjs";
import { resolveOpencodeBinary } from "../plugins/opencode/scripts/lib/process.mjs";
import { watchSession, eventSessionId } from "../plugins/opencode/scripts/lib/session-events.mjs";
import { formatDiffStat, sessionDiffChanges, toolChangedFiles, turnRange } from "../plugins/opencode/scripts/lib/session-diff.mjs";
import {
  collectProgress, describeProgress, describeBackgroundJobs, describeActivity, mergeBackgroundJobs, messageReader,
} from "../plugins/opencode/scripts/lib/progress.mjs";
import { bundledClientVersion, parseVersion, versionWarning } from "../plugins/opencode/scripts/lib/version-check.mjs";
import { renderStatus, renderResult } from "../plugins/opencode/scripts/lib/render.mjs";
import "../plugins/opencode/scripts/lib/report-sections/runtime.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function eventQueue() {
  const queue = [];
  let wake = null;
  return {
    push(event) {
      queue.push(event);
      wake?.();
    },
    client: {
      options: null,
      async *subscribeEvents(options) {
        const { signal } = options;
        this.options = options;
        while (!signal.aborted) {
          if (queue.length === 0) {
            await new Promise((resolve) => {
              wake = resolve;
              signal.addEventListener("abort", resolve, { once: true });
            });
            continue;
          }
          yield queue.shift();
        }
      },
    },
  };
}

describe("session events", () => {
  it("wakes on the session's events and ignores other sessions", async () => {
    const events = eventQueue();
    const watch = watchSession(events.client, "ses_a");
    try {
      events.push({ type: "server.connected", data: {} });
      await watch.next(10);
      assert.equal(watch.live, true);

      const started = Date.now();
      setTimeout(() => events.push({ type: "session.step.ended", data: { sessionID: "ses_b" } }), 20);
      setTimeout(() => events.push({ type: "session.execution.succeeded", data: { sessionID: "ses_a" } }), 60);
      await watch.next(10);
      const waited = Date.now() - started;
      assert.ok(waited >= 60 && waited < 900, `woke after ${waited} ms`);
      assert.ok(events.client.options.types.includes("session.idle"));
      assert.ok(!events.client.options.types.includes("session.text.delta"), "only wake events are subscribed");

      const settle = Date.now();
      await watch.next(10);
      assert.ok(Date.now() - settle < 1_000, "re-checks quickly after a terminal event");
    } finally {
      watch.close();
    }
  });

  it("activity events wake the loop at most once a second", async () => {
    const events = eventQueue();
    const watch = watchSession(events.client, "ses_a");
    try {
      events.push({ type: "server.connected", data: {} });
      await watch.next(10);
      const started = Date.now();
      for (let i = 0; i < 5; i++) events.push({ type: "session.tool.called", data: { sessionID: "ses_a" } });
      await watch.next(10);
      const waited = Date.now() - started;
      assert.ok(waited >= 900 && waited < 3_000, `woke after ${waited} ms`);
    } finally {
      watch.close();
    }
  });

  it("polls at the normal interval without a stream, and stops on abort", async () => {
    const watch = watchSession({}, "ses_a");
    const started = Date.now();
    await watch.next(30);
    assert.ok(Date.now() - started >= 25);
    assert.equal(watch.live, false);
    const controller = new AbortController();
    const pending = watch.next(10_000, controller.signal);
    controller.abort(new Error("stop"));
    await assert.rejects(pending, /stop/);
    watch.close();
  });

  it("finds the session of job events", () => {
    assert.equal(eventSessionId({ type: "experimental.job.updated", data: { info: { sessionID: "s1" } } }), "s1");
    assert.equal(eventSessionId({ type: "session.idle", data: { sessionID: "s2" } }), "s2");
  });

  it("a task finishes from the event stream without waiting for the fallback poll", async (t) => {
    const server = await serveV2(t, { events: true });
    const run = cli(t, server.baseUrl, { OPENCODE_EVENT_FALLBACK_POLL_MS: "60000", OPENCODE_PROMPT_TIMEOUT_MS: "20000" });
    const started = Date.now();
    const result = await run("task", "Do it");
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(Date.now() - started < 15_000, "completion came from an event, not the 60 s poll");
    assert.ok(server.calls.some((c) => c.path === "/api/event"));
  });
});

describe("files changed outside git", () => {
  it("formats the session diff like git --stat", () => {
    assert.equal(formatDiffStat([{ file: "a.js", additions: 2, deletions: 1 }, { file: "bb.js", additions: 1, deletions: 0 }]),
      " a.js  | +2 -1\n bb.js | +1 -0\n 2 files changed, 3 insertions(+), 1 deletion(-)");
  });

  it("falls back to the files that write, edit and patch tools changed", async (t) => {
    const dir = path.resolve("/work/repo");
    const tool = (name, input, status = "completed") => ({ type: "tool", name, state: { status, input } });
    const messages = [
      { type: "assistant", time: { created: 2 }, content: [tool("edit", { filePath: path.join(dir, "src", "b.js") }), tool("shell", { command: "ls" })] },
      { type: "assistant", time: { created: 1 }, content: [tool("write", { path: path.join(dir, "a.txt") }), tool("write", { path: "x.txt" }, "error")] },
      { type: "assistant", time: { created: 3 }, content: [tool("apply_patch", { patchText: "*** Begin Patch\n*** Update File: c.md\n*** Add File: d.md\n*** End Patch" })] },
    ];
    assert.deepEqual(toolChangedFiles(messages, dir), ["a.txt", "src/b.js", "c.md", "d.md"]);

    const server = await serveV2(t, { diff: [] });
    assert.deepEqual(await sessionDiffChanges(server.client, server.sessionID), { files: [], stat: null, lines: 0, source: "tools" });
  });

  it("reads changed files from session.diff over the job's turns and reports them", async (t) => {
    const server = await serveV2(t, { diff: [{ file: "notes.txt", additions: 2, deletions: 0, status: "added" }] });
    assert.deepEqual(await sessionDiffChanges(server.client, server.sessionID), { files: [], stat: null, lines: 0, source: "tools" }, "no turn yet, no diff");
    assert.equal(await sessionDiffChanges({ getMessagePage: async () => { throw new Error("down"); } }, "s"), null);

    const run = cli(t, server.baseUrl);
    const result = await run("task", "Write notes");
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /- \*\*Files Changed\*\*: 1 file changed, 2 insertions\(\+\)/);
    assert.match(result.stdout, /notes\.txt \| \+2 -0/);
    const diff = server.calls.find((c) => c.path.endsWith("/diff"));
    assert.equal(diff.query.get("from"), "msg_user");
    assert.equal(diff.query.get("to"), "msg_user");
  });

  it("limits session.diff to the turns since the job started", async () => {
    const messages = [
      { id: "u1", type: "user", time: { created: 100 } },
      { id: "a1", type: "assistant", time: { created: 101 } },
      { id: "u3", type: "user", time: { created: 300 } },
      { id: "u2", type: "user", time: { created: 200 } },
    ];
    assert.deepEqual(turnRange(messages), { from: "u1", to: "u3" });
    assert.equal(turnRange([{ id: "a", type: "assistant" }]), null);
    let range;
    const client = {
      getMessagePage: async () => ({ data: messages, cursor: { next: null } }),
      getSessionDiff: async (_id, r) => { range = r; return [{ file: "b.txt", additions: 1 }]; },
    };
    assert.deepEqual((await sessionDiffChanges(client, "s", { sinceMs: 150 })).files, ["b.txt"]);
    assert.deepEqual(range, { from: "u2", to: "u3" });
  });
});

describe("live progress and background jobs", () => {
  const backgroundJob = {
    kind: "shell", id: "sh_1", sessionID: "ses_fixture", status: "running", title: "npm test",
    time: { started: Date.now() - 5_000 }, shellID: "sh_1", command: "npm test",
  };

  it("measures steps, tokens, the current tool, files and background jobs", async (t) => {
    const server = await serveV2(t, { jobs: [backgroundJob] });
    const message = {
      type: "assistant", time: { created: Date.now() },
      content: [{ type: "tool", tool: "edit", state: { status: "completed", input: { filePath: "src/a.js" } } }],
    };
    const readMessages = async () => [{ ...message, cost: 0.5 }];
    const { progress, backgroundJobs } = await collectProgress(server.client, server.sessionID, { message, readMessages });
    assert.equal(progress.steps, 1);
    assert.equal(progress.tool, "edit: src/a.js");
    assert.deepEqual(progress.files, ["src/a.js"]);
    assert.equal(progress.costUSD, 0.5);
    assert.ok(!server.calls.some((c) => c.path.endsWith("/diff")), "progress does not read the session diff");
    assert.equal(backgroundJobs[0].title, "npm test");
    assert.equal(backgroundJobs[0].status, "running");
  });

  it("re-reads only the messages from the oldest unfinished one on", async () => {
    const list = [
      { id: "m3", type: "assistant", time: { created: 300 } },
      { id: "m2", type: "user", time: { created: 200 } },
    ];
    const older = [{ id: "m1", type: "assistant", time: { created: 100, completed: 150 } }];
    const pages = [];
    const client = {
      getMessagePage: async (_id, { cursor }) => {
        pages.push(cursor ?? "first");
        return cursor ? { data: older, cursor: { next: null } } : { data: list, cursor: { next: "c2" } };
      },
    };
    const read = messageReader(client, "s");
    assert.deepEqual((await read()).map((m) => m.id).sort(), ["m1", "m2", "m3"]);
    assert.deepEqual(pages, ["first", "c2"]);
    list[0] = { ...list[0], time: { created: 300, completed: 400 }, cost: 1 };
    pages.length = 0;
    const second = await read();
    assert.deepEqual(pages, ["first"], "older finished messages are not read again");
    assert.equal(second.find((m) => m.id === "m3").cost, 1);
    assert.equal(second.length, 3);
  });

  it("marks saved background jobs that OpenCode no longer lists as ended", () => {
    const saved = [{ id: "a", status: "running" }, { id: "b", status: "error" }, { id: "c", status: "running" }];
    assert.deepEqual(mergeBackgroundJobs(saved, [{ id: "c", status: "running" }]).map((j) => `${j.id}:${j.status}`), ["c:running", "a:ended", "b:error"]);
    assert.deepEqual(mergeBackgroundJobs(null, []), []);
  });

  it("describes progress and activity in one line", () => {
    const line = describeProgress({
      steps: 4, tool: "shell: npm test", files: ["a", "b", "c", "d", "e", "f"],
      tokens: { input: 1500, output: 200, reasoning: 50, cacheRead: 500, cacheWrite: 0 }, costUSD: 0.01234,
    });
    assert.equal(line, "step 4 · shell: npm test · 6 file(s) touched (a, b, c, d, e, +1 more) · 2.0k in / 250 out tokens · $0.0123");
    assert.equal(describeProgress(null), null);
    assert.deepEqual(describeActivity({ content: [{ type: "text", text: " hi " }] }), { kind: "text", text: "hi", ageSec: null });
  });

  it("shows progress and background jobs in status and the report", () => {
    const now = Date.now();
    const jobs = [{ id: "sh_1", kind: "shell", status: "running", title: "npm test", startedAt: now - 3_000, completedAt: null, message: null }];
    assert.match(describeBackgroundJobs(jobs, now)[0], /^shell running: npm test \(3s\)$/);
    const status = renderStatus({
      running: [{ id: "task-1", type: "task", phase: "running", elapsed: "5s", progress: { steps: 2, tool: null, files: [], tokens: null, costUSD: null }, backgroundJobs: jobs }],
      latestFinished: null, recent: [],
    });
    assert.match(status, /Progress: step 2 · no files touched/);
    assert.match(status, /Background: shell running: npm test/);
    const report = renderResult({ id: "task-1", status: "completed", backgroundJobs: jobs }, { rendered: "ok" });
    assert.match(report, /### OpenCode Background Jobs\n\n- shell running: npm test/);
  });

  it("status --json and result include the session's background jobs", async (t) => {
    const server = await serveV2(t, { jobs: [backgroundJob] });
    const run = cli(t, server.baseUrl);
    const task = await run("task", "Do it");
    assert.equal(task.exitCode, 0, task.stderr);
    const jobID = task.stdout.match(/## Job: (\S+)/)[1];
    assert.match(task.stdout, /### OpenCode Background Jobs/);
    const status = JSON.parse((await run("status", jobID, "--json")).stdout);
    assert.equal(status.schemaVersion, 2);
    assert.equal(status.job.backgroundJobs[0].title, "npm test");
    assert.deepEqual(status.job.progress.files, ["src/fixed.js"], "the final progress matches the report");
    assert.equal(status.job.progress.steps, 1);
    assert.equal(status.job.progress.tool, null);
    const result = await run("result", jobID);
    assert.match(result.stdout, /- shell running: npm test/);
  });
});

describe("setup and doctor", () => {
  it("compares the server version with the bundled client", () => {
    assert.match(bundledClientVersion(), /^\d+\.\d+\.\d+/);
    assert.deepEqual(parseVersion("v2.6.3"), [2, 6, 3]);
    assert.equal(versionWarning("2.6.9", "2.6.3"), null);
    assert.equal(versionWarning("2.5.0", "2.6.3"), null);
    assert.match(versionWarning("2.7.0", "2.6.3"), /newer than the bundled @opencode\/client 2\.6\.3/);
    assert.match(versionWarning("3.0.0", "2.6.3"), /newer major release .* cannot use it\. .*OpenCode 2\.x server/);
    assert.equal(versionWarning("3.0.0", "3.1.0"), null);
    assert.equal(versionWarning(null, "2.6.3"), null);
  });

  const withBinary = { skip: resolveOpencodeBinary() ? false : "opencode is not installed" };

  it("setup retries the provider list once and reports a lasting error", withBinary, async (t) => {
    const failing = await serveV2(t);
    const failed = await cli(t, failing.baseUrl, { OPENCODE_SETUP_RETRY_MS: "10" })("setup", "--json");
    const status = JSON.parse(failed.stdout);
    assert.deepEqual(status.providers, []);
    assert.match(status.providersError, /404|unknown route|UnexpectedStatus/);
    assert.equal(failing.calls.filter((c) => c.path === "/api/provider").length, 2);

    const flaky = await serveV2(t, { providers: ["deepseek"], providerFailures: 1, version: "2.99.0" });
    const ok = await cli(t, flaky.baseUrl, { OPENCODE_SETUP_RETRY_MS: "10" })("setup");
    assert.match(ok.stdout, /Configured Providers\*\*: deepseek/);
    assert.match(ok.stdout, /Warning\*\*: OpenCode server 2\.99\.0 is newer/);
  });

  it("setup reports an unreachable server instead of sending the user to /connect", withBinary, async (t) => {
    const result = await cli(t, "http://127.0.0.1:1", { OPENCODE_SETUP_RETRY_MS: "10" })("setup");
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /Server Running\*\*: No/);
    assert.match(result.stdout, /Could not list providers/);
    assert.doesNotMatch(result.stdout, /\/connect/);
  });

  it("setup and doctor warn about a newer major server the plugin cannot use", withBinary, async (t) => {
    const server = await serveV2(t, { version: "3.0.0" });
    const run = cli(t, server.baseUrl, { OPENCODE_SETUP_RETRY_MS: "10" });
    const setup = JSON.parse((await run("setup", "--json")).stdout);
    assert.equal(setup.serverRunning, false);
    assert.equal(setup.serverVersion, "3.0.0");
    assert.match(setup.versionWarning, /newer major release/);
    const checks = JSON.parse((await run("doctor", "--json")).stdout).checks;
    assert.match(checks.find((c) => c.name === "opencode-server").detail, /OpenCode 3\.0\.0 answers/);
    assert.equal(checks.find((c) => c.name === "opencode-client").status, "WARN");
  });

  it("doctor warns when the server is newer than the client", withBinary, async (t) => {
    const server = await serveV2(t, { version: "2.99.0" });
    const doctor = await cli(t, server.baseUrl)("doctor", "--json");
    const check = JSON.parse(doctor.stdout).checks.find((c) => c.name === "opencode-client");
    assert.equal(check.status, "WARN");
  });
});

describe("prune", () => {
  let dataDir;
  let workspace;
  let lib;
  const saved = process.env.OPENCODE_COMPANION_DATA;

  before(async () => {
    dataDir = createTmpDir("opencode-prune");
    workspace = createTmpDir("prune-workspace");
    process.env.OPENCODE_COMPANION_DATA = dataDir;
    lib = {
      ...await import("../plugins/opencode/scripts/lib/prune.mjs"),
      ...await import("../plugins/opencode/scripts/lib/state.mjs"),
    };
  });

  after(() => {
    if (saved === undefined) delete process.env.OPENCODE_COMPANION_DATA;
    else process.env.OPENCODE_COMPANION_DATA = saved;
    cleanupTmpDir(dataDir);
    cleanupTmpDir(workspace);
  });

  function seed(now) {
    const iso = (ms) => new Date(ms).toISOString();
    const keptTree = createTmpDir("prune-tree");
    const jobs = [
      { id: "task-old", status: "completed", completedAt: iso(now - 10 * DAY), updatedAt: iso(now - 10 * DAY) },
      { id: "task-new", status: "completed", completedAt: iso(now - HOUR), updatedAt: iso(now - HOUR) },
      { id: "task-active", status: "running", updatedAt: iso(now - 20 * DAY) },
      { id: "task-tree", status: "completed", completedAt: iso(now - 20 * DAY), updatedAt: iso(now - 20 * DAY), worktree: { path: keptTree } },
    ];
    lib.saveState(workspace, { config: {}, jobs });
    const dir = path.dirname(lib.jobLogPath(workspace, "x"));
    fs.mkdirSync(dir, { recursive: true });
    for (const id of [...jobs.map((j) => j.id), "task-orphan", "task-fresh-orphan"]) {
      fs.writeFileSync(path.join(dir, `${id}.log`), "log\n");
    }
    const old = new Date(now - 2 * HOUR);
    fs.utimesSync(path.join(dir, "task-orphan.log"), old, old);
    return { dir, keptTree };
  }

  it("removes old finished jobs, their files and old orphans; keeps active and worktree jobs", () => {
    const now = Date.now();
    const { dir, keptTree } = seed(now);
    const dry = lib.pruneWorkspace(workspace, { days: 7, dryRun: true, now });
    assert.deepEqual(dry.removedJobs, ["task-old"]);
    assert.equal(dry.removedFiles, 2);
    assert.equal(lib.loadState(workspace).jobs.length, 4, "a dry run changes nothing");

    const report = lib.pruneWorkspace(workspace, { days: 7, now });
    assert.deepEqual(report.removedJobs, ["task-old"]);
    assert.deepEqual(lib.loadState(workspace).jobs.map((j) => j.id), ["task-new", "task-active", "task-tree"]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["task-active.log", "task-fresh-orphan.log", "task-new.log", "task-tree.log"]);

    const counted = lib.pruneWorkspace(workspace, { maxJobs: 1, now });
    assert.deepEqual(counted.removedJobs, ["task-new"]);
    cleanupTmpDir(keptTree);
  });

  it("the job cap of every job update keeps jobs whose worktree still exists", () => {
    const tree = createTmpDir("cap-tree");
    const old = new Date(Date.now() - DAY).toISOString();
    lib.saveState(workspace, {
      config: {}, settings: { retention: { maxJobs: 1 } },
      jobs: [
        { id: "task-gone", status: "completed", updatedAt: old, worktree: { path: path.join(tree, "missing") } },
        { id: "task-tree", status: "completed", updatedAt: old, worktree: { path: tree } },
      ],
    });
    lib.upsertJob(workspace, { id: "task-new", status: "queued" });
    assert.deepEqual(lib.loadState(workspace).jobs.map((j) => j.id).sort(), ["task-new", "task-tree"]);
    cleanupTmpDir(tree);
  });

  it("the job cap follows retention.maxJobs; 0 means no limit", () => {
    assert.equal(lib.jobLimit({ settings: { retention: { maxJobs: 3 } } }), 3);
    assert.equal(lib.jobLimit({ settings: { retention: { maxJobs: 0 } } }), Infinity);
    assert.equal(lib.jobLimit({}), 50);
  });

  it("autoPrune runs at most once an hour", () => {
    const now = Date.now();
    seed(now);
    lib.updateState(workspace, (state) => { state.settings = { retention: { days: 7 } }; delete state.prunedAt; });
    assert.deepEqual(lib.autoPrune(workspace, now).removedJobs, ["task-old"]);
    assert.equal(lib.autoPrune(workspace, now + 1_000), null);
  });

  it("the prune subcommand validates its flags and prints a report", async (t) => {
    const server = await serveV2(t);
    const run = cli(t, server.baseUrl);
    assert.equal((await run("prune", "--days", "-1")).exitCode, 3);
    const task = await run("task", "Do it");
    assert.equal(task.exitCode, 0, task.stderr);
    const dry = await run("prune", "--max-jobs", "1", "--dry-run", "--json");
    assert.equal(dry.exitCode, 0, dry.stderr);
    const parsed = JSON.parse(dry.stdout);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.workspaces[0].keptJobs, 1);
    const text = await run("prune", "--all");
    assert.match(text.stdout, /Removed 0 job\(s\)/);
  });
});

describe("progress hook", () => {
  let dataDir;
  const saved = process.env.OPENCODE_COMPANION_DATA;

  before(() => {
    dataDir = createTmpDir("opencode-progress");
    process.env.OPENCODE_COMPANION_DATA = dataDir;
  });

  after(() => {
    if (saved === undefined) delete process.env.OPENCODE_COMPANION_DATA;
    else process.env.OPENCODE_COMPANION_DATA = saved;
    cleanupTmpDir(dataDir);
  });

  it("measures one at a time, off the wait loop, and leaves a final progress", async () => {
    const { listJobHooks, createJobContext } = await import("../plugins/opencode/scripts/lib/job-hooks.mjs");
    const { upsertJob } = await import("../plugins/opencode/scripts/lib/state.mjs");
    const { findJob } = await import("../plugins/opencode/scripts/lib/job-control.mjs");
    await import("../plugins/opencode/scripts/lib/job-hooks/runtime.mjs");
    const hook = listJobHooks().find((h) => h.id === "runtime");

    const workspace = createTmpDir("progress-workspace");
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let reads = 0;
    const client = {
      getMessagePage: async () => {
        reads++;
        await gate;
        return { data: [{ id: "a", type: "assistant", time: { created: 1, completed: 2 }, cost: 0.25 }], cursor: { next: null } };
      },
      listJobs: async () => [],
    };
    upsertJob(workspace, { id: "task-hook", status: "running" });
    const ctx = createJobContext({ job: { id: "task-hook" }, workspace, client, sessionId: "s", options: { taskText: "x" } });
    hook.onBeforePrompt(ctx);
    const started = Date.now();
    for (let i = 0; i < 3; i++) await hook.onProgress(ctx, {});
    assert.ok(Date.now() - started < 200, "onProgress does not wait for a measurement");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(reads, 1, "one measurement at a time");
    release();
    await hook.onAfterRun(ctx, { ok: true });
    assert.equal(reads, 2, "one final measurement, no queued one");
    const progress = findJob(workspace, "task-hook").progress;
    assert.equal(progress.costUSD, 0.25);
    assert.equal(progress.steps, 1);
    cleanupTmpDir(workspace);
  });
});
