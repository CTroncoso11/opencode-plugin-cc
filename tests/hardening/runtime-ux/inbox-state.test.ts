import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { Effect, Exit } from "effect";
import { Inbox, InboxWithDeps } from "../../../plugins/opencode/src/core/services/Inbox.ts";
import { JobPruner, JobPrunerLive } from "../../../plugins/opencode/src/core/services/JobPruner.ts";
import { applyInboxChange, inboxChange, inboxLogLine, jobDirectory, saveInbox, type InboxRecord } from "../../../plugins/opencode/src/lib/inbox-state.ts";
import { refreshInbox } from "../../promise-api/opencode.ts";
import { permissionItem, WAITING_STATUS, type InboxItem } from "../../../plugins/opencode/src/lib/inbox.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { jobLogPath, loadState, saveState, stateRoot, upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { exitCodeOf } from "../../../plugins/opencode/src/core/errors.ts";
import { serveV2 } from "../../v2-fixture.mjs";
import { tmp, withEnv } from "./helpers.ts";

const perm = (id: string): InboxItem => permissionItem({ id, action: "bash", resources: ["ls"] });
const running: InboxRecord = { id: "j", status: "running" };

describe("inboxChange", () => {
  it("is null for a job that is not stored or not active", () => {
    assert.equal(inboxChange(null, [perm("a")], []), null);
    assert.equal(inboxChange(undefined, [perm("a")], []), null);
    for (const status of ["completed", "failed", "cancelled", undefined, 7]) {
      assert.equal(inboxChange({ id: "j", status }, [perm("a")], []), null);
    }
  });

  it("switches a running job to waiting-input and logs what waits", () => {
    const change = inboxChange(running, [perm("a"), perm("b")], []);
    assert.deepEqual(change, {
      fields: { inbox: [perm("a"), perm("b")], status: WAITING_STATUS, phase: WAITING_STATUS },
      message: `[${WAITING_STATUS}] OpenCode waits for input: permission a, permission b`,
    });
  });

  it("switches a waiting job back to running when nothing waits any more", () => {
    const change = inboxChange({ id: "j", status: WAITING_STATUS, inbox: [perm("a")] }, [], []);
    assert.deepEqual(change, { fields: { inbox: [], status: "running", phase: "investigating" }, message: "[investigating] Input answered; OpenCode continues" });
  });

  it("is null when nothing changes, also for an empty inbox of a running job", () => {
    assert.equal(inboxChange({ id: "j", status: WAITING_STATUS, inbox: [perm("a")] }, [perm("a")], []), null);
    assert.equal(inboxChange(running, [], []), null);
    assert.equal(inboxChange({ ...running, inbox: [] }, [], []), null);
  });

  it("drops items answered earlier or just now, so a stale poll cannot bring them back", () => {
    const stored = { id: "j", status: WAITING_STATUS, inbox: [perm("a")], answeredInput: ["old"] };
    assert.deepEqual(inboxChange(stored, [perm("a"), perm("old")], ["a"]), {
      fields: { answeredInput: ["old", "a"], inbox: [], status: "running", phase: "investigating" },
      message: "[investigating] Input answered; OpenCode continues",
    });
    assert.equal(inboxChange(running, [perm("old")], [])?.fields.status, WAITING_STATUS, "answered IDs of an earlier poll are not known to a fresh record");
  });

  it("records answered IDs even when the waiting items do not change", () => {
    const stored = { id: "j", status: WAITING_STATUS, inbox: [perm("b")] };
    assert.deepEqual(inboxChange(stored, [perm("b")], ["a"]), { fields: { answeredInput: ["a"] }, message: null });
  });

  it("remembers only the last 20 answered IDs, and ignores a stored value that is not a list", () => {
    const many = Array.from({ length: 25 }, (_, i) => `i${i}`);
    const change = inboxChange({ ...running, answeredInput: many }, [], ["new"]);
    assert.equal(change?.fields.answeredInput?.length, 20);
    assert.equal(change?.fields.answeredInput?.at(-1), "new");
    assert.deepEqual(inboxChange({ ...running, answeredInput: "x" }, [], ["n"])?.fields.answeredInput, ["n"]);
  });
});

describe("applyInboxChange and inboxLogLine", () => {
  it("updates the stored job in place with the change and the time", () => {
    const state = { jobs: [{ id: "j", status: "running" }, { id: "k", status: "running" }] };
    const change = applyInboxChange(state, "j", [perm("a")], [], "T");
    assert.equal(change?.fields.status, WAITING_STATUS);
    assert.deepEqual(state.jobs[0], { id: "j", status: WAITING_STATUS, inbox: [perm("a")], phase: WAITING_STATUS, updatedAt: "T" });
    assert.deepEqual(state.jobs[1], { id: "k", status: "running" });
  });

  it("leaves the state alone for an unknown job, a finished job or no change", () => {
    const state = { jobs: [{ id: "j", status: "completed" }] };
    assert.equal(applyInboxChange(state, "zzz", [perm("a")], [], "T"), null);
    assert.equal(applyInboxChange(state, "j", [perm("a")], [], "T"), null);
    assert.equal(applyInboxChange({}, "j", [], [], "T"), null);
    assert.deepEqual(state.jobs[0], { id: "j", status: "completed" });
  });

  it("formats a log line with the time", () => {
    assert.equal(inboxLogLine("2026-01-01T00:00:00.000Z", "msg"), "[2026-01-01T00:00:00.000Z] msg");
  });

  it("jobDirectory is the worktree of an isolated job, else the workspace", () => {
    assert.equal(jobDirectory("/ws", { id: "j", worktree: { path: "/wt" } }), "/wt");
    assert.equal(jobDirectory("/ws", { id: "j", worktree: null }), "/ws");
    assert.equal(jobDirectory("/ws", { id: "j" }), "/ws");
  });
});

function workspace(t: Parameters<typeof tmp>[0]): string {
  withEnv(t, { OPENCODE_COMPANION_DATA: tmp(t, "inbox-data"), OPENCODE_SERVER_PASSWORD: "fixture", OPENCODE_SERVER_USERNAME: "opencode" });
  return tmp(t, "inbox-ws");
}

const logOf = (ws: string, id: string): string[] => {
  try {
    return fs.readFileSync(jobLogPath(ws, id), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

describe("saveInbox", () => {
  it("saves the waiting items, switches the status and appends to the job log", (t) => {
    const ws = workspace(t);
    upsertJob(ws, { id: "j", status: "running" });
    assert.equal(saveInbox(ws, "j", [perm("a")]), true);
    const stored = findJob(ws, "j");
    assert.equal(stored?.status, WAITING_STATUS);
    assert.deepEqual(stored?.["inbox"], [perm("a")]);
    assert.equal(logOf(ws, "j").length, 1);
    assert.match(logOf(ws, "j")[0] ?? "", /^\[.+\] \[waiting-input\] OpenCode waits for input: permission a$/);
  });

  it("is false and writes nothing when nothing changes, or the job is finished or unknown", (t) => {
    const ws = workspace(t);
    upsertJob(ws, { id: "j", status: "running" });
    upsertJob(ws, { id: "done", status: "completed" });
    assert.equal(saveInbox(ws, "j", []), false);
    assert.equal(saveInbox(ws, "done", [perm("a")]), false);
    assert.equal(saveInbox(ws, "nope", [perm("a")]), false);
    assert.deepEqual(logOf(ws, "j"), []);
  });

  it("answering records the IDs without a log line, then a stale poll cannot re-add the item", (t) => {
    const ws = workspace(t);
    upsertJob(ws, { id: "j", status: WAITING_STATUS, inbox: [perm("a")] });
    assert.equal(saveInbox(ws, "j", [], { answered: ["a"] }), true);
    const stored = findJob(ws, "j");
    assert.equal(stored?.status, "running");
    assert.deepEqual(stored?.["answeredInput"], ["a"]);
    assert.equal(saveInbox(ws, "j", [perm("a")]), false);
    assert.equal(findJob(ws, "j")?.status, "running");
  });

  it("answering one of two items keeps the job waiting for the other", (t) => {
    const ws = workspace(t);
    upsertJob(ws, { id: "j", status: WAITING_STATUS, inbox: [perm("a"), perm("b")] });
    assert.equal(saveInbox(ws, "j", [perm("b")], { answered: ["a"] }), true);
    assert.equal(findJob(ws, "j")?.status, WAITING_STATUS);
    assert.deepEqual(findJob(ws, "j")?.["inbox"], [perm("b")]);
  });

  it("answered IDs alone, for a job that did not change, are saved but not logged", (t) => {
    const ws = workspace(t);
    upsertJob(ws, { id: "j", status: "running" });
    assert.equal(saveInbox(ws, "j", [], { answered: ["x"] }), false);
    assert.deepEqual(findJob(ws, "j")?.["answeredInput"], ["x"]);
    assert.deepEqual(logOf(ws, "j"), []);
  });
});

describe("refreshInbox", () => {
  const waiting = { forms: [{ id: "frm_1", title: "Pick", fields: [{ key: "a", type: "text" }] }], permissions: [{ id: "per_1", action: "edit", resources: ["x"] }] };

  it("does nothing without a job or a session", async (t) => {
    const ws = workspace(t);
    await refreshInbox(ws, null);
    await refreshInbox(ws, undefined);
    await refreshInbox(ws, { id: "j" });
    await refreshInbox(ws, { id: "j", opencodeSessionId: null });
  });

  it("saves what the session waits on, permissions first", async (t) => {
    const ws = workspace(t);
    const server = await serveV2(t, { waiting });
    withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl });
    upsertJob(ws, { id: "j", status: "running", opencodeSessionId: server.sessionID });
    await refreshInbox(ws, { id: "j", opencodeSessionId: server.sessionID });
    const stored = findJob(ws, "j");
    assert.equal(stored?.status, WAITING_STATUS);
    assert.deepEqual((stored?.["inbox"] as InboxItem[]).map((item) => item.id), ["per_1", "frm_1"]);
  });

  it("puts a waiting job back to running when the session waits on nothing", async (t) => {
    const ws = workspace(t);
    const server = await serveV2(t);
    withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl });
    upsertJob(ws, { id: "j", status: WAITING_STATUS, inbox: [perm("a")], opencodeSessionId: server.sessionID });
    await refreshInbox(ws, { id: "j", opencodeSessionId: server.sessionID });
    assert.equal(findJob(ws, "j")?.status, "running");
  });

  it("keeps the saved inbox when the server cannot be reached, and asks the job's worktree", async (t) => {
    const ws = workspace(t);
    withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:9" });
    upsertJob(ws, { id: "j", status: WAITING_STATUS, inbox: [perm("a")], opencodeSessionId: "s" });
    await refreshInbox(ws, { id: "j", opencodeSessionId: "s", worktree: { path: path.join(ws, "wt") } });
    assert.equal(findJob(ws, "j")?.status, WAITING_STATUS);
    const server = await serveV2(t, { waiting });
    withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl });
    await refreshInbox(ws, { id: "j", opencodeSessionId: server.sessionID, worktree: { path: path.join(ws, "wt") } });
    assert.ok(server.calls.some((call) => call.path.endsWith("/permission")));
  });
});

describe("Inbox service", () => {
  const useInbox = <A, E>(f: (inbox: Inbox["Service"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.flatMap(Inbox, f).pipe(Effect.provide(InboxWithDeps)));
  const waiting = { forms: [{ id: "frm_1", title: "Pick", fields: [{ key: "a", type: "text" }] }], permissions: [{ id: "per_1", action: "edit", resources: ["x"] }] };

  it("reads what a session waits on and replies to an item through the server", async (t) => {
    const ws = workspace(t);
    const server = await serveV2(t, { waiting: structuredClone(waiting) });
    withEnv(t, { OPENCODE_SERVER_URL: server.baseUrl });
    const result = await useInbox((inbox) => Effect.gen(function* () {
      const pending = yield* inbox.pending(ws, server.sessionID);
      yield* pending.send("per_1", { decision: "once", message: undefined, summary: "once" });
      yield* pending.send("frm_1", { answer: { a: "hi" }, summary: "a = hi" });
      return pending.items.map((item) => item.id);
    }));
    assert.deepEqual(result, ["per_1", "frm_1"]);
    assert.deepEqual(server.waiting, { forms: [], permissions: [] });
  });

  it("fails with a typed OpenCode error when the server is down", async (t) => {
    const ws = workspace(t);
    withEnv(t, { OPENCODE_SERVER_URL: "http://127.0.0.1:9" });
    const exit = await Effect.runPromiseExit(Effect.flatMap(Inbox, (inbox) => inbox.pending(ws, "s")).pipe(Effect.provide(InboxWithDeps)));
    assert.ok(Exit.isFailure(exit));
    const error = Exit.findErrorOption(exit);
    assert.equal(error._tag === "Some" ? exitCodeOf(error.value) : -1, 1);
  });

  it("save changes the job under the lock, logs it, and is false when nothing changes", async (t) => {
    const ws = workspace(t);
    upsertJob(ws, { id: "j", status: "running" });
    const items = [perm("a")];
    assert.equal(await useInbox((inbox) => inbox.save(ws, "j", items)), true);
    assert.equal(findJob(ws, "j")?.status, WAITING_STATUS);
    assert.equal(logOf(ws, "j").length, 1);
    assert.equal(await useInbox((inbox) => inbox.save(ws, "j", items)), false);
    assert.equal(logOf(ws, "j").length, 1);
    assert.equal(await useInbox((inbox) => inbox.save(ws, "j", [], ["a"])), true);
    assert.equal(findJob(ws, "j")?.status, "running");
    assert.equal(await useInbox((inbox) => inbox.save(ws, "missing", items)), false);
  });

  it("concurrent saves leave one consistent record", async (t) => {
    const ws = workspace(t);
    upsertJob(ws, { id: "j", status: "running" });
    const results = await useInbox((inbox) => Effect.all(
      Array.from({ length: 8 }, () => inbox.save(ws, "j", [perm("a")])), { concurrency: "unbounded" }));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(logOf(ws, "j").length, 1);
    assert.equal(findJob(ws, "j")?.status, WAITING_STATUS);
  });
});

describe("JobPruner service", () => {
  const usePruner = <A, E>(f: (pruner: JobPruner["Service"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.flatMap(JobPruner, f).pipe(Effect.provide(JobPrunerLive)));
  const DAY = 86_400_000;
  const old = (id: string) => ({ id, status: "completed", completedAt: new Date(Date.now() - 60 * DAY).toISOString() });

  it("drops the old jobs and their files, and keeps the rest", async (t) => {
    const ws = workspace(t);
    saveState(ws, { jobs: [old("old"), { id: "new", status: "completed", completedAt: new Date().toISOString() }] });
    const dir = path.join(stateRoot(ws), "jobs");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "old.log"), "xxxx");
    fs.writeFileSync(path.join(dir, "new.log"), "y");
    const report = await usePruner((pruner) => pruner.prune(ws, { days: 30, dryRun: false }));
    assert.deepEqual({ ...report, workspace: "" }, { workspace: "", removedJobs: ["old"], removedFiles: 1, freedBytes: 4, keptJobs: 1, dryRun: false });
    assert.deepEqual(loadState(ws).jobs?.map((job) => job.id), ["new"]);
    assert.equal(fs.existsSync(path.join(dir, "old.log")), false);
  });

  it("a dry run reports and changes nothing", async (t) => {
    const ws = workspace(t);
    saveState(ws, { jobs: [old("old")] });
    const report = await usePruner((pruner) => pruner.prune(ws, { days: 30, dryRun: true }));
    assert.deepEqual(report.removedJobs, ["old"]);
    assert.equal(loadState(ws).jobs?.length, 1);
  });

  it("a workspace without state gives an empty report", async (t) => {
    const ws = workspace(t);
    const report = await usePruner((pruner) => pruner.prune(ws, { days: 1, dryRun: false }));
    assert.deepEqual({ ...report, workspace: "" }, { workspace: "", removedJobs: [], removedFiles: 0, freedBytes: 0, keptJobs: 0, dryRun: false });
  });

  it("sweepSnapshots never fails, also in a folder that is not a repository", async (t) => {
    const ws = workspace(t);
    await usePruner((pruner) => pruner.sweepSnapshots(ws));
  });
});
