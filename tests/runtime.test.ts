import { callHookPromise } from "../plugins/opencode/src/core/job-hooks.ts";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { serveV2, cli } from "./v2-fixture.mjs";
import { field, jsonField, records } from "./support.ts";
import { resolveOpencodeBinary } from "../plugins/opencode/src/lib/process.ts";
import { watchSession, eventSessionId } from "../plugins/opencode/src/lib/session-events.ts";
import { formatDiffStat, sessionDiffChanges, toolChangedFiles, turnRange, type TurnRange } from "../plugins/opencode/src/lib/session-diff.ts";
import {
  collectProgress, describeProgress, describeBackgroundJobs, describeActivity, mergeBackgroundJobs, messageReader, type BackgroundJob,
} from "../plugins/opencode/src/lib/progress.ts";
import { bundledClientVersion, parseVersion, versionWarning } from "../plugins/opencode/src/lib/version-check.ts";
import { renderStatus, renderResult } from "../plugins/opencode/src/lib/render.ts";
import { autoPrune, pruneWorkspace } from "../plugins/opencode/src/lib/prune.ts";
import { jobLimit, jobLogPath, loadState, saveState, updateState, upsertJob, type JobData } from "../plugins/opencode/src/lib/state.ts";
import { createJobContext, listJobHooks } from "../plugins/opencode/src/lib/job-hooks.ts";
import { findJob } from "../plugins/opencode/src/lib/job-control.ts";
import { createClient, type EventSource, type SubscribeInput } from "../plugins/opencode/src/lib/opencode-server.ts";
import type { ProgressSnapshot } from "../plugins/opencode/src/core/domain/hooks.ts";
import "../plugins/opencode/src/lib/report-sections/runtime.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

interface TestEvent {
  readonly type: string;
  readonly data: object;
}

function eventQueue() {
  const queue: TestEvent[] = [];
  let wake: (() => void) | null = null;
  const subscribed: SubscribeInput[] = [];
  const client: EventSource = {
    async *subscribeEvents(options: SubscribeInput) {
      const signal = options?.signal;
      if (options) subscribed.push(options);
      while (!signal?.aborted) {
        const event = queue.shift();
        if (event) {
          yield event;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
  };
  return {
    push(event: TestEvent) {
      queue.push(event);
      wake?.();
    },
    client,
    subscribedTypes: (): ReadonlyArray<string> => subscribed[0]?.types ?? [],
  };
}

const elapsedSince = (started: number) => Date.now() - started;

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
      const waited = elapsedSince(started);
      assert.ok(waited >= 60 && waited < 900, `woke after ${waited} ms`);
      assert.ok(events.subscribedTypes().includes("session.idle"));
      assert.ok(!events.subscribedTypes().includes("session.text.delta"), "only wake events are subscribed");

      const settle = Date.now();
      await watch.next(10);
      assert.ok(elapsedSince(settle) < 1_000, "re-checks quickly after a terminal event");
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
      const waited = elapsedSince(started);
      assert.ok(waited >= 900 && waited < 3_000, `woke after ${waited} ms`);
    } finally {
      watch.close();
    }
  });

  it("polls at the normal interval without a stream, and stops on abort", async () => {
    const watch = watchSession({}, "ses_a");
    const started = Date.now();
    await watch.next(30);
    assert.ok(elapsedSince(started) >= 25);
    assert.equal(watch.live, false);
    const controller = new AbortController();
    const pending = watch.next(10_000, controller.signal);
    controller.abort(new Error("stop"));
    await assert.rejects(pending, /stop/);
    watch.close();
  });

  it("subscribes through the client, so a method that uses `this` works", async () => {
    const events = eventQueue();
    class StreamClient {
      readonly #source = events.client;
      subscribeEvents(options: SubscribeInput) {
        const subscribe = this.#source.subscribeEvents;
        assert.ok(subscribe);
        return subscribe(options);
      }
    }
    const watch = watchSession(new StreamClient(), "ses_a");
    try {
      events.push({ type: "server.connected", data: {} });
      await watch.next(10);
      assert.equal(watch.live, true);
    } finally {
      watch.close();
    }
  });

  it("finds the session of job events", () => {
    assert.equal(eventSessionId({ type: "experimental.job.updated", data: { info: { sessionID: "s1" } } }), "s1");
    assert.equal(eventSessionId({ type: "session.idle", data: { sessionID: "s2" } }), "s2");
  });

  it("a task finishes from the event stream without waiting for the fallback poll", async (t) => {
    const server = await serveV2(t, { events: true });
    const run = cli(t, server.baseUrl, { OPENCODE_EVENT_FALLBACK_POLL_MS: "600000", OPENCODE_PROMPT_TIMEOUT_MS: "50000" });
    const started = Date.now();
    const result = await run("task", "Do it");
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(elapsedSince(started) < 45_000, "completion came from an event, not the 10 min poll or the 50 s timeout");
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
    const tool = (name: string, input: object, status = "completed") => ({ type: "tool", name, state: { status, input } });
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
    assert.equal(await sessionDiffChanges({ getMessagePage: () => Promise.reject(new Error("down")) }, "s"), null);

    const run = cli(t, server.baseUrl, {}, { git: false });
    const result = await run("task", "--cwd", run.dataDir, "Write notes");
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /- \*\*Files Changed\*\*: 1 file changed, 2 insertions\(\+\)/);
    assert.match(result.stdout, /notes\.txt \| \+2 -0/);
    const diff = server.calls.find((c) => c.path.endsWith("/diff"));
    assert.equal(diff?.query.get("from"), "msg_user");
    assert.equal(diff?.query.get("to"), "msg_user");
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
    let range: TurnRange | undefined;
    const client = {
      getMessagePage: async () => ({ data: messages, cursor: { next: null } }),
      getSessionDiff: async (_id: string, r: TurnRange) => {
        range = r;
        return [{ file: "b.txt", additions: 1 }];
      },
    };
    assert.deepEqual((await sessionDiffChanges(client, "s", { sinceMs: 150 }))?.files, ["b.txt"]);
    assert.deepEqual(range, { from: "u2", to: "u3" });
  });
});

const backgroundJob = (id: string, status: string): BackgroundJob =>
  ({ id, kind: "shell", status, title: null, startedAt: null, completedAt: null, message: null });

describe("live progress and background jobs", () => {
  const serverJob = {
    kind: "shell", id: "sh_1", sessionID: "ses_fixture", status: "running", title: "npm test",
    time: { started: Date.now() - 5_000 }, shellID: "sh_1", command: "npm test",
  };

  it("measures steps, tokens, the current tool, files and background jobs", async (t) => {
    const server = await serveV2(t, { jobs: [serverJob] });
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
    assert.equal(backgroundJobs?.[0]?.title, "npm test");
    assert.equal(backgroundJobs?.[0]?.status, "running");
  });

  it("re-reads only the messages from the oldest unfinished one on", async () => {
    interface Message {
      readonly id: string;
      readonly type: string;
      readonly time: { readonly created: number; readonly completed?: number };
      readonly cost?: number;
    }
    const list: Message[] = [
      { id: "m3", type: "assistant", time: { created: 300 } },
      { id: "m2", type: "user", time: { created: 200 } },
    ];
    const older: Message[] = [{ id: "m1", type: "assistant", time: { created: 100, completed: 150 } }];
    const pages: string[] = [];
    const client = {
      getMessagePage: async (_id: string, options: object) => {
        const cursor = "cursor" in options && typeof options.cursor === "string" ? options.cursor : undefined;
        pages.push(cursor ?? "first");
        return cursor ? { data: older, cursor: { next: null } } : { data: list, cursor: { next: "c2" } };
      },
    };
    const read = messageReader(client, "s");
    assert.deepEqual((await read()).map((m) => field(m, "id")).sort(), ["m1", "m2", "m3"]);
    assert.deepEqual(pages, ["first", "c2"]);
    const [first] = list;
    assert.ok(first);
    list[0] = { ...first, time: { created: 300, completed: 400 }, cost: 1 };
    pages.length = 0;
    const second = await read();
    assert.deepEqual(pages, ["first"], "older finished messages are not read again");
    assert.equal(field(second.find((m) => field(m, "id") === "m3"), "cost"), 1);
    assert.equal(second.length, 3);
  });

  it("marks saved background jobs that OpenCode no longer lists as ended", () => {
    const saved = [backgroundJob("a", "running"), backgroundJob("b", "error"), backgroundJob("c", "running")];
    assert.deepEqual(mergeBackgroundJobs(saved, [backgroundJob("c", "running")]).map((j) => `${j.id}:${j.status}`), ["c:running", "a:ended", "b:error"]);
    assert.deepEqual(mergeBackgroundJobs(null, []), []);
  });

  it("describes progress and activity in one line", () => {
    const line = describeProgress({
      updatedAt: new Date().toISOString(), steps: 4, tool: "shell: npm test", files: ["a", "b", "c", "d", "e", "f"],
      tokens: { input: 1500, output: 200, reasoning: 50, cacheRead: 500, cacheWrite: 0 }, costUSD: 0.01234,
    });
    assert.equal(line, "step 4 · shell: npm test · 6 file(s) touched (a, b, c, d, e, +1 more) · 2.0k in / 250 out tokens · $0.0123");
    assert.equal(describeProgress(null), null);
    assert.deepEqual(describeActivity({ content: [{ type: "text", text: " hi " }] }), { kind: "text", text: "hi", ageSec: null });
  });

  it("shows progress and background jobs in status and the report", () => {
    const now = Date.now();
    const jobs = [{ ...backgroundJob("sh_1", "running"), title: "npm test", startedAt: now - 3_000 }];
    assert.match(describeBackgroundJobs(jobs, now)[0] ?? "", /^shell running: npm test \(3s\)$/);
    const status = renderStatus({
      running: [{
        id: "task-1", type: "task", phase: "running", elapsed: "5s", backgroundJobs: jobs,
        progress: { updatedAt: new Date(now).toISOString(), steps: 2, tool: null, files: [], tokens: null, costUSD: null },
      }],
      latestFinished: null, recent: [],
    });
    assert.match(status, /Progress: step 2 · no files touched/);
    assert.match(status, /Background: shell running: npm test/);
    const report = renderResult({ id: "task-1", status: "completed", backgroundJobs: jobs }, { rendered: "ok" });
    assert.match(report, /### OpenCode Background Jobs\n\n- shell running: npm test/);
  });

  it("status --json and result include the session's background jobs", async (t) => {
    const server = await serveV2(t, { jobs: [serverJob] });
    const run = cli(t, server.baseUrl, {}, { git: false });
    const task = await run("task", "--cwd", run.dataDir, "Do it");
    assert.equal(task.exitCode, 0, task.stderr);
    const jobID = /## Job: (\S+)/.exec(task.stdout)?.[1];
    assert.ok(jobID);
    assert.match(task.stdout, /### OpenCode Background Jobs/);
    const status = (await run("status", jobID, "--json")).stdout;
    assert.equal(jsonField(status, "schemaVersion"), 3);
    assert.equal(field(records(jsonField(status, "job", "backgroundJobs"))[0], "title"), "npm test");
    assert.deepEqual(jsonField(status, "job", "progress", "files"), ["src/fixed.js"], "the final progress matches the report");
    assert.equal(jsonField(status, "job", "progress", "steps"), 1);
    assert.equal(jsonField(status, "job", "progress", "tool"), null);
    const result = await run("result", jobID);
    assert.match(result.stdout, /- shell running: npm test/);
  });
});

describe("setup and doctor", () => {
  it("compares the server version with the bundled client", () => {
    assert.match(bundledClientVersion() ?? "", /^\d+\.\d+\.\d+/);
    assert.deepEqual(parseVersion("v2.6.3"), [2, 6, 3]);
    assert.equal(versionWarning("2.6.9", "2.6.3"), null);
    assert.match(versionWarning("2.5.0", "2.6.3") ?? "", /older than the bundled @opencode\/client 2\.6\.3\. .*update OpenCode: opencode upgrade/);
    assert.match(versionWarning("1.9.0", "2.6.3") ?? "", /older than/);
    assert.match(versionWarning("2.7.0", "2.6.3") ?? "", /newer than the bundled @opencode\/client 2\.6\.3/);
    assert.match(versionWarning("3.0.0", "2.6.3") ?? "", /newer major release .* cannot use it\. .*OpenCode 2\.x server/);
    assert.match(versionWarning("3.0.0", "3.1.0") ?? "", /older than/);
    assert.equal(versionWarning("3.1.0", "3.1.4"), null);
    assert.equal(versionWarning(null, "2.6.3"), null);
  });

  const withBinary = { skip: resolveOpencodeBinary() ? false : "opencode is not installed" };
  const checkNamed = (stdout: string, name: string) => records(jsonField(stdout, "checks")).find((c) => c["name"] === name);

  it("setup retries the provider list once and reports a lasting error", withBinary, async (t) => {
    const failing = await serveV2(t);
    const failed = await cli(t, failing.baseUrl, { OPENCODE_SETUP_RETRY_MS: "10" })("setup", "--json");
    assert.deepEqual(jsonField(failed.stdout, "providers"), []);
    assert.match(String(jsonField(failed.stdout, "providersError")), /404|unknown route|UnexpectedStatus/);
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
    const setup = (await run("setup", "--json")).stdout;
    assert.equal(jsonField(setup, "serverRunning"), false);
    assert.equal(jsonField(setup, "serverVersion"), "3.0.0");
    assert.match(String(jsonField(setup, "versionWarning")), /newer major release/);
    const doctor = (await run("doctor", "--json")).stdout;
    assert.match(String(checkNamed(doctor, "opencode-server")?.["detail"]), /OpenCode 3\.0\.0 answers/);
    assert.equal(checkNamed(doctor, "opencode-client")?.["status"], "WARN");
  });

  it("doctor warns when the server is newer than the client", withBinary, async (t) => {
    const server = await serveV2(t, { version: "2.99.0" });
    const doctor = await cli(t, server.baseUrl)("doctor", "--json");
    assert.equal(checkNamed(doctor.stdout, "opencode-client")?.["status"], "WARN");
  });
});

describe("prune", () => {
  let dataDir: string;
  let workspace: string;
  const saved = process.env["OPENCODE_COMPANION_DATA"];

  before(() => {
    dataDir = createTmpDir("opencode-prune");
    workspace = createTmpDir("prune-workspace");
    process.env["OPENCODE_COMPANION_DATA"] = dataDir;
  });

  after(() => {
    if (saved === undefined) delete process.env["OPENCODE_COMPANION_DATA"];
    else process.env["OPENCODE_COMPANION_DATA"] = saved;
    cleanupTmpDir(dataDir);
    cleanupTmpDir(workspace);
  });

  const jobIds = () => (loadState(workspace).jobs ?? []).map((j) => j.id);

  function seed(now: number) {
    const iso = (ms: number) => new Date(ms).toISOString();
    const keptTree = createTmpDir("prune-tree");
    const jobs: JobData[] = [
      { id: "task-old", status: "completed", completedAt: iso(now - 10 * DAY), updatedAt: iso(now - 10 * DAY) },
      { id: "task-new", status: "completed", completedAt: iso(now - HOUR), updatedAt: iso(now - HOUR) },
      { id: "task-active", status: "running", updatedAt: iso(now - 20 * DAY) },
      { id: "task-tree", status: "completed", completedAt: iso(now - 20 * DAY), updatedAt: iso(now - 20 * DAY), worktree: { path: keptTree } },
    ];
    saveState(workspace, { config: {}, jobs });
    const dir = path.dirname(jobLogPath(workspace, "x"));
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
    const dry = pruneWorkspace(workspace, { days: 7, dryRun: true, now });
    assert.deepEqual(dry.removedJobs, ["task-old"]);
    assert.equal(dry.removedFiles, 2);
    assert.equal(jobIds().length, 4, "a dry run changes nothing");

    const report = pruneWorkspace(workspace, { days: 7, now });
    assert.deepEqual(report.removedJobs, ["task-old"]);
    assert.deepEqual(jobIds(), ["task-new", "task-active", "task-tree"]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["task-active.log", "task-fresh-orphan.log", "task-new.log", "task-tree.log"]);

    const counted = pruneWorkspace(workspace, { maxJobs: 1, now });
    assert.deepEqual(counted.removedJobs, ["task-new"]);
    cleanupTmpDir(keptTree);
  });

  it("the job cap of every job update keeps jobs whose worktree still exists", () => {
    const tree = createTmpDir("cap-tree");
    const old = new Date(Date.now() - DAY).toISOString();
    saveState(workspace, {
      config: {}, settings: { retention: { maxJobs: 1 } },
      jobs: [
        { id: "task-gone", status: "completed", updatedAt: old, worktree: { path: path.join(tree, "missing") }, isolation: { state: "discarded" } },
        { id: "task-tree", status: "completed", updatedAt: old, worktree: { path: tree } },
      ],
    });
    upsertJob(workspace, { id: "task-new", status: "queued" });
    assert.deepEqual(jobIds().sort(), ["task-new", "task-tree"]);
    cleanupTmpDir(tree);
  });

  it("the job cap follows retention.maxJobs; 0 means no limit", () => {
    assert.equal(jobLimit({ settings: { retention: { maxJobs: 3 } } }), 3);
    assert.equal(jobLimit({ settings: { retention: { maxJobs: 0 } } }), Infinity);
    assert.equal(jobLimit({}), 50);
  });

  it("autoPrune runs at most once an hour", () => {
    const now = Date.now();
    seed(now);
    updateState(workspace, (state) => {
      state.settings = { retention: { days: 7 } };
      delete state["prunedAt"];
    });
    assert.deepEqual(autoPrune(workspace, now)?.removedJobs, ["task-old"]);
    assert.equal(autoPrune(workspace, now + 1_000), null);
  });

  it("the prune subcommand validates its flags and prints a report", async (t) => {
    const server = await serveV2(t);
    const run = cli(t, server.baseUrl);
    assert.equal((await run("prune", "--days", "-1")).exitCode, 3);
    const task = await run("task", "Do it");
    assert.equal(task.exitCode, 0, task.stderr);
    const dry = await run("prune", "--max-jobs", "1", "--dry-run", "--json");
    assert.equal(dry.exitCode, 0, dry.stderr);
    assert.equal(jsonField(dry.stdout, "dryRun"), true);
    assert.equal(records(jsonField(dry.stdout, "workspaces"))[0]?.["keptJobs"], 1);
    const text = await run("prune", "--all");
    assert.match(text.stdout, /Removed 0 job\(s\)/);
  });
});

describe("progress hook", () => {
  let dataDir: string;
  const saved = process.env["OPENCODE_COMPANION_DATA"];

  before(() => {
    dataDir = createTmpDir("opencode-progress");
    process.env["OPENCODE_COMPANION_DATA"] = dataDir;
  });

  after(() => {
    if (saved === undefined) delete process.env["OPENCODE_COMPANION_DATA"];
    else process.env["OPENCODE_COMPANION_DATA"] = saved;
    cleanupTmpDir(dataDir);
  });

  it("measures one at a time, off the wait loop, and leaves a final progress", async () => {
    await import("../plugins/opencode/src/lib/job-hooks/runtime.ts");
    const hook = listJobHooks().find((h) => h.id === "runtime");
    assert.ok(hook);

    const workspace = createTmpDir("progress-workspace");
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    const client = Object.assign(createClient("http://127.0.0.1:9"), {
      getMessagePage: async () => {
        reads++;
        await gate;
        return { data: [{ id: "a", type: "assistant", time: { created: 1, completed: 2 }, cost: 0.25 }], cursor: { next: null } };
      },
      listJobs: async () => [],
    });
    upsertJob(workspace, { id: "task-hook", status: "running" });
    const ctx = createJobContext({ job: { id: "task-hook" }, workspace, client, sessionId: "s", options: { taskText: "x" } });
    const snapshot: ProgressSnapshot = {
      terminal: false, running: true, outcome: undefined, completed: 0, message: undefined, text: "", finish: null, error: undefined, lastUpdatedAt: 0,
    };
    await callHookPromise(() => hook.onBeforePrompt?.(ctx));
    const started = Date.now();
    for (let i = 0; i < 3; i++) await callHookPromise(() => hook.onProgress?.(ctx, snapshot));
    assert.ok(elapsedSince(started) < 200, "onProgress does not wait for a measurement");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(reads, 1, "one measurement at a time");
    release();
    await callHookPromise(() => hook.onAfterRun?.(ctx, { ok: true }));
    assert.equal(reads, 2, "one final measurement, no queued one");
    const progress = findJob(workspace, "task-hook")?.["progress"];
    assert.equal(field(progress, "costUSD"), 0.25);
    assert.equal(field(progress, "steps"), 1);
    cleanupTmpDir(workspace);
  });
});
