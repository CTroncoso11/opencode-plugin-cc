import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeActivity, progressFromUsage, type SessionJob } from "../../../plugins/opencode/src/lib/progress.ts";
import type { ProgressClient } from "../../promise-api/opencode.ts";
import { collectProgress, fetchBackgroundJobs, messageReader, refreshBackgroundJobs } from "../../promise-api/opencode.ts";
import {
  describeBackgroundJobs, describeProgress, hasRunningBackgroundJobs, MAX_BACKGROUND_JOBS, mergeBackgroundJobs,
} from "../../../plugins/opencode/src/lib/progress-text.ts";
import type { BackgroundJob, JobProgress } from "../../../plugins/opencode/src/core/domain/progress.ts";
import { loadState, upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { serveV2 } from "../../v2-fixture.mjs";
import { tmp, withEnv } from "./helpers.ts";

const bg = (id: string, status = "running", extra: Partial<BackgroundJob> = {}): BackgroundJob =>
  ({ id, kind: "shell", status, title: null, startedAt: null, completedAt: null, message: null, ...extra });

const progress = (extra: Partial<JobProgress> = {}): JobProgress =>
  ({ updatedAt: "now", steps: null, tool: null, files: null, tokens: null, costUSD: null, ...extra });

describe("describeProgress", () => {
  it("is null for nothing and for a record with no information", () => {
    assert.equal(describeProgress(null), null);
    assert.equal(describeProgress(undefined), null);
    assert.equal(describeProgress(progress()), null);
  });

  it("joins step, tool, files, tokens and cost", () => {
    const text = describeProgress(progress({
      steps: 3, tool: "shell: ls", files: ["a.ts", "b.ts"],
      tokens: { input: 1200, output: 50, reasoning: 5, cacheRead: 800, cacheWrite: 0 }, costUSD: 0.01234,
    }));
    assert.equal(text, "step 3 · shell: ls · 2 file(s) touched (a.ts, b.ts) · 2.0k in / 55 out tokens · $0.0123");
  });

  it("step 0 and a cost of 0 are shown", () => {
    assert.equal(describeProgress(progress({ steps: 0, costUSD: 0 })), "step 0 · $0.0000");
  });

  it("says when no file was touched and lists at most five", () => {
    assert.equal(describeProgress(progress({ files: [] })), "no files touched");
    const text = describeProgress(progress({ files: ["1", "2", "3", "4", "5", "6", "7"] }));
    assert.equal(text, "7 file(s) touched (1, 2, 3, 4, 5, +2 more)");
    assert.equal(describeProgress(progress({ files: ["1", "2", "3", "4", "5"] })), "5 file(s) touched (1, 2, 3, 4, 5)");
  });

  it("writes counts under 1000 as they are and from 1000 with one decimal", () => {
    const tokens = (input: number) => ({ input, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
    assert.match(describeProgress(progress({ tokens: tokens(999) })) ?? "", /^999 in/);
    assert.match(describeProgress(progress({ tokens: tokens(1000) })) ?? "", /^1\.0k in/);
  });
});

describe("describeBackgroundJobs", () => {
  it("is empty for no jobs", () => {
    assert.deepEqual(describeBackgroundJobs(null), []);
    assert.deepEqual(describeBackgroundJobs(undefined), []);
    assert.deepEqual(describeBackgroundJobs([]), []);
  });

  it("shows the title or the ID, the duration of a finished job and the message", () => {
    const lines = describeBackgroundJobs([
      bg("j1", "completed", { title: "npm test", startedAt: 1_000, completedAt: 13_400, message: "ok" }),
      bg("j2", "failed"),
    ]);
    assert.deepEqual(lines, ["shell completed: npm test (12s) — ok", "shell failed: j2"]);
  });

  it("measures a running job up to now, and a clock behind the start gives 0s", () => {
    assert.deepEqual(describeBackgroundJobs([bg("j", "running", { startedAt: 1_000 })], 6_000), ["shell running: j (5s)"]);
    assert.deepEqual(describeBackgroundJobs([bg("j", "running", { startedAt: 9_000 })], 6_000), ["shell running: j (0s)"]);
  });

  it("shows no duration without a start, or for a job that is not running and has no end", () => {
    assert.deepEqual(describeBackgroundJobs([bg("a", "running")], 6_000), ["shell running: a"]);
    assert.deepEqual(describeBackgroundJobs([bg("b", "ended", { startedAt: 1 })], 6_000), ["shell ended: b"]);
  });
});

describe("hasRunningBackgroundJobs", () => {
  it("is true only when a job runs", () => {
    assert.equal(hasRunningBackgroundJobs([bg("a", "completed"), bg("b", "running")]), true);
    assert.equal(hasRunningBackgroundJobs([bg("a", "completed")]), false);
    assert.equal(hasRunningBackgroundJobs([]), false);
    assert.equal(hasRunningBackgroundJobs(null), false);
    assert.equal(hasRunningBackgroundJobs(undefined), false);
  });
});

describe("mergeBackgroundJobs", () => {
  it("keeps the fresh list first, then saved jobs the server dropped; a dropped running job has ended", () => {
    const merged = mergeBackgroundJobs(
      [bg("old-run", "running"), bg("old-done", "completed"), bg("same", "running")],
      [bg("new", "running"), bg("same", "completed")],
    );
    assert.deepEqual(merged.map((job) => [job.id, job.status]), [["new", "running"], ["same", "completed"], ["old-run", "ended"], ["old-done", "completed"]]);
  });

  it("works without a saved list", () => {
    assert.deepEqual(mergeBackgroundJobs(null, [bg("a")]).map((job) => job.id), ["a"]);
    assert.deepEqual(mergeBackgroundJobs(undefined, []), []);
  });

  it("never keeps more than the maximum, dropping the oldest saved ones", () => {
    const current = Array.from({ length: MAX_BACKGROUND_JOBS - 1 }, (_, i) => bg(`c${i}`));
    const merged = mergeBackgroundJobs([bg("s1", "completed"), bg("s2", "completed")], current);
    assert.equal(merged.length, MAX_BACKGROUND_JOBS);
    assert.equal(merged.at(-1)?.id, "s1");
  });
});

describe("describeActivity", () => {
  const NOW = 100_000;
  const message = (content: unknown, time: unknown = { created: 90_000 }) => ({ time, content });

  it("describes the last tool call with its target, and the age in seconds", () => {
    const activity = describeActivity(message([
      { type: "text", text: "earlier" },
      { type: "tool", name: "shell", state: { input: { command: "npm test" } } },
    ]), NOW);
    assert.deepEqual(activity, { kind: "tool", tool: "shell", command: "npm test", ageSec: 10 });
  });

  it("reads file tools' target from filePath, file_path or path, and other tools' input as JSON", () => {
    const target = (input: Record<string, unknown>, name = "edit") =>
      describeActivity(message([{ type: "tool", name, state: { input } }]), NOW);
    assert.deepEqual(target({ filePath: "/a" }), { kind: "tool", tool: "edit", command: "/a", ageSec: 10 });
    assert.deepEqual(target({ file_path: "/b" }, "write"), { kind: "tool", tool: "write", command: "/b", ageSec: 10 });
    assert.deepEqual(target({ path: "/c" }, "read"), { kind: "tool", tool: "read", command: "/c", ageSec: 10 });
    assert.deepEqual(target({ q: 1 }, "grep"), { kind: "tool", tool: "grep", command: '{"q":1}', ageSec: 10 });
    assert.deepEqual(target({ cmd: "ls" }, "shell"), { kind: "tool", tool: "shell", command: "ls", ageSec: 10 });
  });

  it("takes the tool name from tool when name is missing, then defaults to 'tool'; input may sit on the part", () => {
    assert.deepEqual(describeActivity(message([{ type: "tool", tool: "grep", input: { a: 1 } }]), NOW), { kind: "tool", tool: "grep", command: '{"a":1}', ageSec: 10 });
    assert.deepEqual(describeActivity(message([{ type: "tool" }]), NOW), { kind: "tool", tool: "tool", command: "{}", ageSec: 10 });
  });

  it("cuts the target to 80 characters and the text to 80", () => {
    const long = "x".repeat(200);
    const tool = describeActivity(message([{ type: "tool", name: "shell", state: { input: { command: long } } }]), NOW);
    assert.equal(tool.kind === "tool" ? tool.command.length : -1, 80);
    const text = describeActivity(message([{ type: "text", text: `  ${long}  ` }]), NOW);
    assert.deepEqual(text, { kind: "text", text: "x".repeat(80), ageSec: 10 });
  });

  it("skips blank text and unknown parts and ends with none", () => {
    assert.deepEqual(describeActivity(message([{ type: "text", text: "  " }, { type: "reasoning" }, 5, null]), NOW), { kind: "none", ageSec: 10 });
    assert.deepEqual(describeActivity(message("not a list"), NOW), { kind: "none", ageSec: 10 });
    assert.deepEqual(describeActivity(null, NOW), { kind: "none", ageSec: null });
  });

  it("uses the newer of created and completed for the age, never below zero, and null when unknown", () => {
    assert.equal(describeActivity(message([], { created: 90_000, completed: 95_000 }), NOW).ageSec, 5);
    assert.equal(describeActivity(message([], { created: 200_000 }), NOW).ageSec, 0);
    assert.equal(describeActivity(message([], {}), NOW).ageSec, null);
    assert.equal(describeActivity(message([], "x"), NOW).ageSec, null);
  });

  it("measures the age from the clock by default", () => {
    const activity = describeActivity(message([], { created: Date.now() - 3_000 }));
    assert.ok(activity.ageSec !== null && activity.ageSec >= 2 && activity.ageSec <= 5);
  });
});

describe("fetchBackgroundJobs", () => {
  const raw = (id: string, started: number, extra: Record<string, unknown> = {}) => ({ id, kind: "shell", status: "running", time: { started }, ...extra });

  it("lists newest first, at most the maximum, and summarizes each job", async () => {
    const listed = [
      raw("a", 1, { command: "npm test", progress: { message: "50%" } }),
      raw("b", 3, { title: "T", time: { started: 3, completed: 9 } }),
      raw("c", 2, { description: "D" }),
      raw("d", 0, { path: "/p" }),
    ];
    const jobs = await fetchBackgroundJobs({ listJobs: async () => listed }, "s");
    assert.deepEqual(jobs?.map((job) => [job.id, job.title]), [["b", "T"], ["c", "D"], ["a", "npm test"], ["d", "/p"]]);
    assert.equal(jobs?.[0]?.completedAt, 9);
    assert.equal(jobs?.[2]?.message, "50%");
    const many = Array.from({ length: 30 }, (_, i) => raw(`j${i}`, i));
    assert.equal((await fetchBackgroundJobs({ listJobs: async () => many }, "s"))?.length, MAX_BACKGROUND_JOBS);
  });

  it("is an empty list when the server answers with something that is not a list, and null on failure", async () => {
    assert.deepEqual(await fetchBackgroundJobs({ listJobs: async () => ({}) }, "s"), []);
    assert.deepEqual(await fetchBackgroundJobs({ listJobs: async () => null }, "s"), []);
    assert.equal(await fetchBackgroundJobs({ listJobs: async () => { throw new Error("down"); } }, "s"), null);
  });

  it("fills missing fields with null", async () => {
    const [job] = await fetchBackgroundJobs({ listJobs: async () => [{ id: 7 }] }, "s") ?? [];
    assert.deepEqual(job, { id: "7", kind: "undefined", status: "undefined", title: null, startedAt: null, completedAt: null, message: null });
  });
});

describe("progressFromUsage", () => {
  it("copies steps, tokens and cost, and nulls without usage", () => {
    const tokens = { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 };
    const full = progressFromUsage({ steps: 2, tokens, costUSD: 0.5 }, ["f"], "edit: f");
    assert.deepEqual({ ...full, updatedAt: "" }, { updatedAt: "", steps: 2, tool: "edit: f", files: ["f"], tokens, costUSD: 0.5 });
    assert.ok(!Number.isNaN(Date.parse(full.updatedAt)));
    const empty = progressFromUsage(null, null);
    assert.deepEqual({ ...empty, updatedAt: "" }, { updatedAt: "", steps: null, tool: null, files: null, tokens: null, costUSD: null });
    assert.equal(progressFromUsage(undefined, []).files?.length, 0);
  });
});

describe("collectProgress and messageReader", () => {
  const assistantDone = (id: string, created: number, extra: Record<string, unknown> = {}) =>
    ({ id, type: "assistant", time: { created, completed: created + 1 }, cost: 0.1, tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } }, content: [], ...extra });
  const write = (path: string) => ({ type: "tool", name: "write", state: { status: "completed", input: { path, content: "x" } } });

  function client(pages: unknown[], jobs: () => Promise<unknown> = async () => []): ProgressClient & { readonly requested: unknown[] } {
    const requested: unknown[] = [];
    return {
      requested,
      getMessagePage: async (_id, options) => { requested.push(options); return { data: pages as never[], cursor: { next: null } }; },
      listJobs: jobs,
    };
  }

  it("sums usage, names the touched files and the current tool, and lists background jobs", async () => {
    const messages = [assistantDone("m1", 10, { content: [write("/w/a.ts")] }), assistantDone("m2", 20)];
    const current = { time: { created: 30 }, content: [{ type: "tool", name: "shell", state: { input: { command: "ls" } } }] };
    const measured = await collectProgress(client(messages, async () => [{ id: "j", kind: "shell", status: "running", time: { started: 1 } }]), "s", { message: current, directory: "/w" });
    assert.equal(measured.progress.steps, 2);
    assert.equal(measured.progress.costUSD, 0.2);
    assert.deepEqual(measured.progress.files, ["a.ts"]);
    assert.equal(measured.progress.tool, "shell: ls");
    assert.deepEqual(measured.backgroundJobs?.map((job) => job.id), ["j"]);
  });

  it("names a tool without a target without a colon, and no tool for text", async () => {
    const noTarget = { time: {}, content: [{ type: "tool", name: "shell", state: { input: {} } }] };
    assert.equal((await collectProgress(client([]), "s", { message: noTarget })).progress.tool, "shell");
    const text = { time: {}, content: [{ type: "text", text: "hello" }] };
    assert.equal((await collectProgress(client([]), "s", { message: text })).progress.tool, null);
  });

  it("only reads messages from sinceMs on", async () => {
    const c = client([assistantDone("old", 5), assistantDone("new", 50)]);
    const measured = await collectProgress(c, "s", { sinceMs: 40 });
    assert.equal(measured.progress.steps, 1);
  });

  it("reports unknown usage and files when the messages cannot be read, and unknown jobs when listing fails", async () => {
    const broken: ProgressClient = { getMessagePage: async () => { throw new Error("down"); }, listJobs: async () => { throw new Error("down"); } };
    const measured = await collectProgress(broken, "s");
    assert.equal(measured.progress.steps, null);
    assert.equal(measured.progress.files, null);
    assert.equal(measured.progress.costUSD, null);
    assert.equal(measured.backgroundJobs, null);
  });

  it("uses a given reader instead of the client", async () => {
    const c = client([]);
    const measured = await collectProgress(c, "s", { readMessages: async () => [assistantDone("x", 1)] });
    assert.equal(measured.progress.steps, 1);
    assert.deepEqual(c.requested, []);
  });

  it("the reader keeps finished messages and reads again from the oldest open one", async () => {
    const pages: unknown[][] = [
      [{ id: "u", type: "user", time: { created: 10 } }, { id: "open", type: "assistant", time: { created: 20 } }],
      [{ id: "open", type: "assistant", time: { created: 20, completed: 25 }, tokens: { input: 1 } }],
    ];
    const since: number[] = [];
    const reading: ProgressClient = {
      getMessagePage: async () => ({ data: (pages.shift() ?? []) as never[], cursor: { next: null } }),
      listJobs: async () => [],
    };
    const read = messageReader({
      getMessagePage: async (id, options) => {
        const page = await reading.getMessagePage(id, options);
        since.push(Math.min(...(page.data ?? []).map((m) => m.time?.created ?? 0)));
        return page;
      },
    }, "s", 5);
    assert.equal((await read()).length, 2);
    const second = await read();
    assert.equal(second.length, 2);
    assert.deepEqual(since, [10, 20]);
  });

  it("the reader never goes below its starting time", async () => {
    let calls = 0;
    const read = messageReader({
      getMessagePage: async () => ({ data: calls++ === 0 ? [{ id: "a", type: "assistant", time: { created: 3, completed: 4 } }] : [], cursor: { next: null } }),
    }, "s", 100);
    assert.deepEqual(await read(), []);
    assert.deepEqual(await read(), []);
  });

  it("the reader treats shell and compaction messages without completion as open", async () => {
    const pages: unknown[][] = [
      [{ id: "s1", type: "shell", time: { created: 30 } }, { id: "c1", type: "compaction", time: { created: 40 } }, { id: "d", type: "assistant", time: { created: 50, completed: 51 } }],
      [],
    ];
    const seen: Array<unknown> = [];
    const read = messageReader({
      getMessagePage: async (_id, options) => { seen.push(options); return { data: (pages.shift() ?? []) as never[], cursor: { next: null } }; },
    }, "s");
    assert.equal((await read()).length, 3);
    assert.equal((await read()).length, 3);
    assert.equal(seen.length, 2);
  });
});

describe("refreshBackgroundJobs", () => {
  const listed = (status: string) => [{ id: "bg1", kind: "shell", status, time: { started: 1_000 }, title: "build" }];

  function setup(t: Parameters<typeof tmp>[0]) {
    const dataDir = tmp(t, "refresh-data");
    const workspace = tmp(t, "refresh-ws");
    withEnv(t, { OPENCODE_COMPANION_DATA: dataDir, OPENCODE_SERVER_PASSWORD: "fixture", OPENCODE_SERVER_USERNAME: "opencode" });
    return workspace;
  }

  it("does nothing, and does not connect, for jobs without a session", async (t) => {
    const workspace = setup(t);
    withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:9" });
    const jobs: SessionJob[] = [{ id: "a" }, { id: "b", opencodeSessionId: "" }, { id: "c", opencodeSessionId: 3 }];
    await refreshBackgroundJobs(workspace, jobs);
    assert.deepEqual(jobs, [{ id: "a" }, { id: "b", opencodeSessionId: "" }, { id: "c", opencodeSessionId: 3 }]);
  });

  it("leaves the jobs as they are when the server cannot be reached", async (t) => {
    const workspace = setup(t);
    withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:9" });
    const jobs: SessionJob[] = [{ id: "a", opencodeSessionId: "ses", backgroundJobs: [bg("old")] }];
    await refreshBackgroundJobs(workspace, jobs, { persist: true });
    assert.deepEqual(jobs[0]?.backgroundJobs, [bg("old")]);
  });

  it("merges the listed jobs into the saved ones in memory only, unless asked to persist", async (t) => {
    const workspace = setup(t);
    const server = await serveV2(t, { jobs: listed("running") });
    withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl });
    upsertJob(workspace, { id: "task-1", opencodeSessionId: "ses" });
    const jobs: SessionJob[] = [{ id: "task-1", opencodeSessionId: "ses", backgroundJobs: [bg("gone", "running"), "junk", { id: 1 }] }];
    await refreshBackgroundJobs(workspace, jobs);
    assert.deepEqual(jobs[0]?.backgroundJobs, [
      { id: "bg1", kind: "shell", status: "running", title: "build", startedAt: 1_000, completedAt: null, message: null },
      { ...bg("gone"), status: "ended" },
    ]);
    assert.equal(loadState(workspace).jobs?.find((job) => job.id === "task-1")?.["backgroundJobs"], undefined);
  });

  it("saves the merged list on the job record when persist is on", async (t) => {
    const workspace = setup(t);
    const server = await serveV2(t, { jobs: listed("completed") });
    withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl });
    upsertJob(workspace, { id: "task-2", opencodeSessionId: "ses" });
    const jobs: SessionJob[] = [{ id: "task-2", opencodeSessionId: "ses" }];
    await refreshBackgroundJobs(workspace, jobs, { persist: true });
    const saved = loadState(workspace).jobs?.find((job) => job.id === "task-2")?.["backgroundJobs"];
    assert.deepEqual(saved, jobs[0]?.backgroundJobs);
    assert.equal(Array.isArray(saved) && saved.length, 1);
  });

  it("leaves a job alone when the server cannot list its jobs", async (t) => {
    const workspace = setup(t);
    const server = await serveV2(t, { jobs: null });
    withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl });
    const jobs: SessionJob[] = [{ id: "x", opencodeSessionId: "ses", backgroundJobs: [bg("keep")] }];
    await refreshBackgroundJobs(workspace, jobs);
    assert.deepEqual(jobs[0]?.backgroundJobs, [bg("keep")]);
  });
});
