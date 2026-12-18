import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { makeRepo, write } from "./repo-fixture.ts";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import {
  captureIsolation, hasPendingWorktree, isolationFiles, isolationPatchPath, isolationState, isolationTree, jobWorktree, recordJobEnd,
  recordStoppedJob, requireFinishedJob, runStartMs, sessionChangedFiles, sweepSnapshots, taskIsolation,
} from "../../../plugins/opencode/src/lib/isolation.ts";
import type { MessageClient } from "../../../plugins/opencode/src/lib/session-diff.ts";
import type { JobData } from "../../../plugins/opencode/src/lib/state.ts";
import { loadState, saveState, upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobWorktree, pinnedRefs, pinSnapshots, snapshotRefRoot } from "../../../plugins/opencode/src/lib/worktree.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";

const WT = { path: "/x/wt", branch: "opencode/j", base: "abc" };

describe("isolation record readers", () => {
  it("defaults to pending and reads files, tree and worktree", () => {
    assert.equal(isolationState({ id: "a" }), "pending");
    assert.equal(isolationState({ id: "a", isolation: null }), "pending");
    assert.equal(isolationState({ id: "a", isolation: { state: null } }), "pending");
    assert.equal(isolationState({ id: "a", isolation: { state: "applied" } }), "applied");
    assert.equal(isolationState({ id: "a", isolation: { state: 7 } }), "7");
    assert.equal(isolationState({ id: "a", isolation: "oops" }), "pending");
    assert.deepEqual(isolationFiles({ id: "a" }), null);
    assert.deepEqual(isolationFiles({ id: "a", isolation: { files: ["a", 1, "b"] } }), null);
    assert.deepEqual(isolationFiles({ id: "a", isolation: { files: ["a", "b"] } }), ["a", "b"]);
    assert.equal(isolationTree({ id: "a", isolation: { tree: "t1" } }), "t1");
    assert.equal(isolationTree({ id: "a" }), null);
    assert.equal(jobWorktree({ id: "a" }), null);
    assert.deepEqual(jobWorktree({ id: "a", worktree: WT }), WT);
    assert.equal(jobWorktree({ id: "a", worktree: { path: 1 } }), null);
  });

  it("has a pending worktree only when one exists and nothing was done with it", () => {
    assert.equal(hasPendingWorktree({ id: "a", worktree: WT }), true);
    assert.equal(hasPendingWorktree({ id: "a", worktree: WT, isolation: { state: "pending" } }), true);
    for (const state of ["applied", "discarded", "undone", "future"]) {
      assert.equal(hasPendingWorktree({ id: "a", worktree: WT, isolation: { state } }), false, state);
    }
    assert.equal(hasPendingWorktree({ id: "a" }), false);
  });
});

describe("taskIsolation", () => {
  it("does nothing without --isolate and without a resumed isolated session", async (t) => {
    const { repo } = await makeRepo(t);
    assert.deepEqual(await taskIsolation(repo, {}), {});
    assert.deepEqual(await taskIsolation(repo, { mode: "none", resumeSessionId: null }), {});
    assert.deepEqual(await taskIsolation(repo, { resumeSessionId: "ses_unknown" }), {});
  });

  it("creates a worktree for --isolate", async (t) => {
    const { repo } = await makeRepo(t);
    const result = await taskIsolation(repo, { mode: "worktree" });
    assert.match(result.id ?? "", /^task-/);
    assert.equal(result.worktree?.branch, `opencode/${result.id}`);
    assert.ok(result.worktree && fs.existsSync(result.worktree.path));
  });

  it("rejects --isolate outside a git repository", async (t) => {
    const { repo } = await makeRepo(t);
    const outside = path.join(path.parse(repo).root, "hard-safety-not-a-repo");
    fs.mkdirSync(outside, { recursive: true });
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    await assert.rejects(taskIsolation(outside, { mode: "worktree" }), (error: unknown) =>
      error instanceof CompanionError && error.exitCode === EXIT.USAGE && /needs a git repository/.test(error.message));
  });

  it("wraps a worktree failure as a runtime error", async (t) => {
    const { repo } = await makeRepo(t);
    const bare = fs.mkdtempSync(path.join(path.dirname(repo), "hard-safety-empty-"));
    t.after(() => fs.rmSync(bare, { recursive: true, force: true }));
    await import("../../../plugins/opencode/src/lib/process.ts").then(({ runCommand }) => runCommand("git", ["init", "-q"], { cwd: bare }));
    await assert.rejects(taskIsolation(bare, { mode: "worktree" }), (error: unknown) =>
      error instanceof CompanionError && error.exitCode !== EXIT.USAGE && /Worktree isolation could not create a worktree/.test(error.message));
  });

  it("reuses the worktree of an isolated job when resuming its session", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "task-owner");
    upsertJob(repo, { id: "task-owner", status: "completed", opencodeSessionId: "ses_1", worktree: wt });
    assert.deepEqual(await taskIsolation(repo, { resumeSessionId: "ses_1" }), { worktree: wt });
    assert.deepEqual(await taskIsolation(repo, { mode: "worktree", resumeSessionId: "ses_1" }), { worktree: wt });
  });

  it("refuses to resume when the worktree is gone or already handled", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = { path: path.join(repo, "gone"), branch: "opencode/x", base: "b" };
    upsertJob(repo, { id: "task-a", status: "completed", opencodeSessionId: "ses_a", worktree: wt });
    await assert.rejects(taskIsolation(repo, { resumeSessionId: "ses_a" }), /was removed; start a fresh task/);
    upsertJob(repo, { id: "task-a", isolation: { state: "applied" } });
    await assert.rejects(taskIsolation(repo, { resumeSessionId: "ses_a" }), /was applied; start a fresh task/);
  });

  it("refuses --isolate on a session that did not run isolated, but allows plain resume", async (t) => {
    const { repo } = await makeRepo(t);
    upsertJob(repo, { id: "plain", status: "completed", opencodeSessionId: "ses_p" });
    await assert.rejects(taskIsolation(repo, { mode: "worktree", resumeSessionId: "ses_p" }), /did not run isolated/);
    assert.deepEqual(await taskIsolation(repo, { resumeSessionId: "ses_p" }), {});
  });

  it("uses the newest job when several share a session", async (t) => {
    const { repo } = await makeRepo(t);
    const wtOld = { path: path.join(repo, "old"), branch: "opencode/old", base: "b" };
    const wtNew = await createJobWorktree(repo, "task-new");
    upsertJob(repo, { id: "task-old", opencodeSessionId: "ses_s", worktree: wtOld });
    upsertJob(repo, { id: "task-new", opencodeSessionId: "ses_s", worktree: wtNew });
    assert.deepEqual(await taskIsolation(repo, { resumeSessionId: "ses_s" }), { worktree: wtNew });
  });
});

describe("captureIsolation", () => {
  it("saves the patch file, pins the snapshots and reports the changes", async (t) => {
    const { repo, git } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "cap1");
    write(wt.path, "a.txt", "one\nTWO\nthree\n");
    const info = await captureIsolation(repo, "cap1", wt);
    assert.equal(info.state, "pending");
    assert.deepEqual(info.files, ["a.txt"]);
    assert.ok(info.stat?.includes("a.txt"));
    assert.equal(info.patchFile, isolationPatchPath(repo, "cap1"));
    assert.match(fs.readFileSync(info.patchFile ?? "", "utf8"), /\+TWO/);
    assert.ok(!Number.isNaN(Date.parse(info.at)));
    const pinned = await pinnedRefs(repo, snapshotRefRoot(repo));
    assert.equal(pinned.get("cap1")?.length, 2);
    assert.match(await git("cat-file", "-t", info.tree ?? ""), /tree/);
  });

  it("reports no stat for an unchanged worktree", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "cap2");
    const info = await captureIsolation(repo, "cap2", wt);
    assert.deepEqual(info.files, []);
    assert.equal(info.stat, null);
  });
});

describe("sweepSnapshots", () => {
  it("removes pins and patch files of forgotten jobs, keeps known jobs and unrelated files", async (t) => {
    const { repo, git } = await makeRepo(t);
    const head = (await git("rev-parse", "HEAD")).trim();
    upsertJob(repo, { id: "keep", status: "completed" });
    await pinSnapshots(repo, "keep", { base: head });
    await pinSnapshots(repo, "forgotten", { base: head });
    const patchFile = isolationPatchPath(repo, "forgotten");
    fs.mkdirSync(path.dirname(patchFile), { recursive: true });
    fs.writeFileSync(patchFile, "x");
    fs.writeFileSync(isolationPatchPath(repo, "keep"), "x");
    fs.writeFileSync(path.join(path.dirname(patchFile), "keep.json"), "{}");
    fs.writeFileSync(path.join(path.dirname(patchFile), "orphan.json"), "{}");
    await sweepSnapshots(repo);
    assert.deepEqual([...(await pinnedRefs(repo, snapshotRefRoot(repo))).keys()], ["keep"]);
    assert.equal(fs.existsSync(patchFile), false);
    assert.equal(fs.existsSync(isolationPatchPath(repo, "keep")), true);
    assert.equal(fs.existsSync(path.join(path.dirname(patchFile), "orphan.json")), true);
  });

  it("does nothing when the jobs folder does not exist", async (t) => {
    const { repo } = await makeRepo(t);
    await assert.doesNotReject(sweepSnapshots(repo));
  });
});

describe("runStartMs", () => {
  it("is zero for a fresh session and the creation time for a resumed one", () => {
    assert.equal(runStartMs({ id: "a" }), 0);
    assert.equal(runStartMs({ id: "a", createdAt: "2026-01-01T00:00:00.000Z" }), 0);
    assert.equal(runStartMs({ id: "a", resumeSessionId: "s", createdAt: "2026-01-01T00:00:00.000Z" }), Date.parse("2026-01-01T00:00:00.000Z"));
    assert.equal(runStartMs({ id: "a", request: { resumeSessionId: "s" }, createdAt: "2026-01-01T00:00:00.000Z" }), Date.parse("2026-01-01T00:00:00.000Z"));
    assert.equal(runStartMs({ id: "a", resumeSessionId: "s" }), 0);
    assert.equal(runStartMs({ id: "a", resumeSessionId: "s", createdAt: "garbage" }), 0);
    assert.equal(runStartMs({ id: "a", request: "nope" }), 0);
  });
});

interface Page {
  readonly data: ReadonlyArray<Record<string, unknown>>;
  readonly cursor?: { readonly next?: string };
}

const pagedClient = (pages: ReadonlyArray<Page>, calls: Array<string | undefined> = []): MessageClient => ({
  getMessagePage: async (_id, options) => {
    calls.push(options.cursor);
    return pages[calls.length - 1] ?? { data: [] };
  },
});

const assistant = (files: unknown, created = 1): Record<string, unknown> => ({ type: "assistant", snapshot: { files }, time: { created } });

describe("sessionChangedFiles", () => {
  it("collects, normalizes, dedupes and sorts the files of every step", async () => {
    const client = pagedClient([{ data: [assistant([".\\b.ts".replace(".\\", "./"), "a\\x.ts", "a/x.ts"]), assistant(["c.ts"]), { type: "user" }] }]);
    assert.deepEqual(await sessionChangedFiles(client, "s", 0), ["a/x.ts", "b.ts", "c.ts"]);
  });

  it("returns null when no step has a snapshot, and tolerates odd snapshot shapes", async () => {
    assert.equal(await sessionChangedFiles(pagedClient([{ data: [{ type: "assistant" }, { type: "user", snapshot: { files: ["a"] } }] }]), "s", 0), null);
    assert.deepEqual(await sessionChangedFiles(pagedClient([{ data: [{ type: "assistant", snapshot: "str" }, assistant("notalist"), assistant(["z"])] }]), "s", 0), ["z"]);
    assert.equal(await sessionChangedFiles(pagedClient([]), "s", 0), null);
  });

  it("reads only the messages since the run started, and follows pages", async () => {
    const calls: Array<string | undefined> = [];
    const client = pagedClient([
      { data: [assistant(["new1"], 200), assistant(["new2"], 150)], cursor: { next: "c2" } },
      { data: [assistant(["new3"], 120), assistant(["old"], 10)], cursor: { next: "c3" } },
    ], calls);
    assert.deepEqual(await sessionChangedFiles(client, "s", 100), ["new1", "new2", "new3"]);
    assert.deepEqual(calls, [undefined, "c2"]);
  });

  it("propagates a server error", async () => {
    const client: MessageClient = { getMessagePage: () => Promise.reject(new Error("boom")) };
    await assert.rejects(sessionChangedFiles(client, "s", 0), /boom/);
  });
});

describe("recordJobEnd", () => {
  it("captures an isolated job's worktree, and skips a worktree that is gone", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "rec1");
    write(wt.path, "n.txt", "n\n");
    const fields = await recordJobEnd(repo, { id: "rec1", worktree: wt });
    assert.deepEqual(fields.isolation?.files, ["n.txt"]);
    const gone = await recordJobEnd(repo, { id: "rec2", worktree: { ...wt, path: path.join(repo, "nowhere") } });
    assert.deepEqual(gone, {});
  });

  it("pins the before and after snapshots of an in-place job, using a recorded after-state when present", async (t) => {
    const { repo, git } = await makeRepo(t);
    const before = (await git("rev-parse", "HEAD^{tree}")).trim();
    write(repo, "a.txt", "changed\n");
    const fields = await recordJobEnd(repo, { id: "rec3", worktreeBefore: before });
    assert.ok(fields.worktreeAfter && fields.worktreeAfter !== before);
    assert.deepEqual([...(await pinnedRefs(repo, snapshotRefRoot(repo))).get("rec3") ?? []].length, 2);
    const kept = await recordJobEnd(repo, { id: "rec4", worktreeBefore: before, worktreeAfter: before });
    assert.equal(kept.worktreeAfter, before);
    assert.deepEqual(await recordJobEnd(repo, { id: "rec5" }), {});
  });

  it("records the files OpenCode changed, or null when the server fails", async (t) => {
    const { repo } = await makeRepo(t);
    const client = pagedClient([{ data: [assistant(["f.ts"])] }]);
    const job: JobData = { id: "rec6", opencodeSessionId: "ses" };
    assert.deepEqual((await recordJobEnd(repo, job, { client })).editedFiles, ["f.ts"]);
    const failing: MessageClient = { getMessagePage: () => Promise.reject(new Error("down")) };
    assert.equal((await recordJobEnd(repo, job, { client: failing })).editedFiles, null);
    assert.deepEqual(await recordJobEnd(repo, { id: "rec7" }, { client }), {});
    assert.deepEqual(await recordJobEnd(repo, job, { client: null }), {});
  });
});

describe("recordStoppedJob", () => {
  it("records the diff of a cancelled isolated job", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "stop1");
    write(wt.path, "n.txt", "n\n");
    upsertJob(repo, { id: "stop1", status: "cancelled", worktree: wt });
    await recordStoppedJob(repo, "stop1");
    assert.deepEqual(findJob(repo, "stop1")?.["isolation"] && (findJob(repo, "stop1")?.["isolation"] as { files: string[] }).files, ["n.txt"]);
  });

  it("records the after-snapshot of a cancelled in-place job", async (t) => {
    const { repo, git } = await makeRepo(t);
    const before = (await git("rev-parse", "HEAD^{tree}")).trim();
    write(repo, "z.txt", "z\n");
    upsertJob(repo, { id: "stop2", status: "cancelled", worktreeBefore: before });
    await recordStoppedJob(repo, "stop2");
    assert.ok(findJob(repo, "stop2")?.["worktreeAfter"]);
  });

  it("leaves jobs alone that are unknown, have nothing to record, or were already recorded", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = await createJobWorktree(repo, "stop3");
    upsertJob(repo, { id: "plain", status: "cancelled" });
    upsertJob(repo, { id: "stop3", status: "cancelled", worktree: wt, isolation: { state: "pending", files: [] } });
    upsertJob(repo, { id: "stop4", status: "cancelled", worktreeBefore: "t", worktreeAfter: "t2" });
    const before = JSON.stringify(loadState(repo).jobs);
    for (const id of ["nope", "plain", "stop3", "stop4"]) await recordStoppedJob(repo, id);
    assert.equal(JSON.stringify(loadState(repo).jobs), before);
  });

  it("swallows a failure to read the worktree", async (t) => {
    const { repo } = await makeRepo(t);
    upsertJob(repo, { id: "stop5", status: "cancelled", worktreeBefore: "0".repeat(40) });
    await assert.doesNotReject(recordStoppedJob(repo, "stop5"));
  });
});

describe("recordStoppedJob when the end state cannot be read", () => {
  it("records nothing for an isolated job whose worktree is not a git worktree, and keeps the job record", async (t) => {
    const { repo } = await makeRepo(t);
    const folder = path.join(repo, "..", `hard-safety-notwt-${process.pid}`);
    fs.mkdirSync(folder, { recursive: true });
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const wt = { path: folder, branch: "opencode/broken", base: "0".repeat(40) };
    upsertJob(repo, { id: "stop6", status: "cancelled", worktree: wt });
    await assert.doesNotReject(recordStoppedJob(repo, "stop6"));
    const stored = findJob(repo, "stop6");
    assert.equal(stored?.["isolation"], undefined);
    assert.equal(stored?.["worktreeAfter"], undefined);
    assert.deepEqual(stored?.worktree, wt);
  });
});

describe("requireFinishedJob", () => {
  it("needs a reference and a known job", async (t) => {
    const { repo } = await makeRepo(t);
    await assert.rejects(requireFinishedJob(undefined, repo), (e: unknown) => e instanceof CompanionError && e.exitCode === EXIT.USAGE);
    await assert.rejects(requireFinishedJob("nothing", repo), (e: unknown) => e instanceof CompanionError && e.exitCode === EXIT.NOT_FOUND);
  });

  it("returns a finished job", async (t) => {
    const { repo } = await makeRepo(t);
    upsertJob(repo, { id: "done-1", status: "completed" });
    const found = await requireFinishedJob("done-1", repo);
    assert.equal(found.job.id, "done-1");
    assert.equal(found.workspace, repo);
  });

  it("refuses a job that still runs, with the running exit code", async (t) => {
    const { repo } = await makeRepo(t);
    upsertJob(repo, { id: "run-1", status: "running", pid: process.pid });
    await assert.rejects(requireFinishedJob("run-1", repo), (e: unknown) => e instanceof CompanionError && e.exitCode === EXIT.RUNNING && /still running/.test(e.message));
  });

  it("refuses a job whose worktree another live job still uses", async (t) => {
    const { repo } = await makeRepo(t);
    const wt = { path: path.join(repo, "shared"), branch: "opencode/s", base: "b" };
    upsertJob(repo, { id: "first", status: "completed", worktree: wt });
    upsertJob(repo, { id: "second", status: "running", pid: process.pid, worktree: wt });
    await assert.rejects(requireFinishedJob("first", repo), (e: unknown) => e instanceof CompanionError && e.exitCode === EXIT.RUNNING && /Job second is still running in job first's worktree/.test(e.message));
    upsertJob(repo, { id: "second", status: "completed" });
    assert.equal((await requireFinishedJob("first", repo)).job.id, "first");
  });

  it("accepts a job without a worktree even while others run elsewhere", async (t) => {
    const { repo } = await makeRepo(t);
    upsertJob(repo, { id: "a-done", status: "completed" });
    upsertJob(repo, { id: "b-run", status: "running", pid: process.pid });
    assert.equal((await requireFinishedJob("a-done", repo)).job.id, "a-done");
  });

  it("does not lose jobs when the state holds a corrupt record", async (t) => {
    const { repo } = await makeRepo(t);
    saveState(repo, { jobs: [{ id: "ok-1", status: "completed", worktree: "garbage" }] });
    assert.equal((await requireFinishedJob("ok-1", repo)).job.id, "ok-1");
  });
});
