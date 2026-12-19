import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  applyEntries, coordinateParent, createChildren, discardEntry, followUpParent, inspectEntry, isCancelled, refreshEntries, resolveBase, runChildren,
  saveEntries, settleChild, type FollowUpAction,
} from "../../../plugins/opencode/src/core/parallel.ts";
import { ProcessLive } from "../../../plugins/opencode/src/core/services/Process.ts";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord, type JobLog } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { field } from "../../support.ts";
import { child, entry, parentWith, useRepo, useWorkspace } from "./helpers.ts";
import { exec, failureOf, flowsWorld } from "./run.ts";

const world = flowsWorld;

const silentLog = (): JobLog & { readonly lines: string[] } => {
  const lines: string[] = [];
  return { lines, log: (message) => void lines.push(message), report: (phase, message) => void lines.push(`${phase}: ${message}`) };
};

describe("applyEntries", () => {
  it("skips entries with nothing to apply or without a worktree record, and filters by --only", async (t) => {
    const workspace = useWorkspace(t);
    const { calls, layer } = world();
    const a = child(t, workspace, 1);
    const b = child(t, workspace, 2);
    const noFiles = child(t, workspace, 3, { files: [] });
    const failed = child(t, workspace, 4, { status: "failed" });
    const recordless = entry({ n: 5, jobId: "task-nowhere", status: "completed", files: ["x"], worktree: { path: "/w", branch: "b" } });
    const { exit } = await exec(applyEntries(workspace, [a, b, noFiles, failed, recordless], [2]), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.deepEqual(exit.value.outcome.applied.map((e) => e.n), [2]);
    assert.deepEqual(calls.applied, [b.worktree?.path]);

    const all = await exec(applyEntries(workspace, [noFiles, failed, recordless]), layer);
    assert.ok(Exit.isSuccess(all.exit));
    assert.deepEqual([all.exit.value.outcome.applied, all.exit.value.outcome.conflicted, all.exit.value.outcome.skipped], [[], [], []]);
  });

  it("applies a child whose verify failed when it is named, but not otherwise", async (t) => {
    const workspace = useWorkspace(t);
    const { calls, layer } = world();
    const bad = child(t, workspace, 1, { verify: { passed: false } });
    const without = await exec(applyEntries(workspace, [bad]), layer);
    assert.ok(Exit.isSuccess(without.exit));
    assert.deepEqual(without.exit.value.outcome.skipped.map((e) => e.n), [1]);
    assert.deepEqual(calls.applied, []);
    const forced = await exec(applyEntries(workspace, [bad], [1]), layer);
    assert.ok(Exit.isSuccess(forced.exit));
    assert.deepEqual(forced.exit.value.outcome.applied.map((e) => e.n), [1]);
  });

  it("keeps the conflicting child's worktree and applies the ones after it", async (t) => {
    const workspace = useWorkspace(t);
    const first = child(t, workspace, 1);
    const second = child(t, workspace, 2);
    const third = child(t, workspace, 3);
    const { calls, layer } = world({ conflicts: { [second.worktree?.path ?? ""]: ["same.txt", "other.txt"] } });
    const { exit } = await exec(applyEntries(workspace, [first, second, third]), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.deepEqual(exit.value.outcome.conflicted.map((e) => [e.n, e.conflicts]), [[2, ["same.txt", "other.txt"]]]);
    assert.deepEqual(calls.applied, [first.worktree?.path, third.worktree?.path]);
    assert.deepEqual(calls.discarded, [first.worktree?.path, third.worktree?.path]);
    assert.ok(findJob(workspace, second.jobId)?.worktree, "the conflicting child keeps its worktree record");
  });

  it("fails the whole apply when git itself fails, leaving later children untouched", async (t) => {
    const workspace = useWorkspace(t);
    const first = child(t, workspace, 1);
    const second = child(t, workspace, 2);
    const { calls, layer } = world({ applyFails: [first.worktree?.path ?? ""] });
    const { exit } = await exec(applyEntries(workspace, [first, second]), layer);
    assert.equal(failureOf(exit)?._tag, "GitError");
    assert.deepEqual(calls.applied, []);
  });

  it("reports an applied child whose worktree could not be removed, and one whose folder stayed", async (t) => {
    const workspace = useWorkspace(t);
    const failing = child(t, workspace, 1);
    const stuck = child(t, workspace, 2);
    const { layer } = world({ discardFails: [failing.worktree?.path ?? ""], leftover: [stuck.worktree?.path ?? ""] });
    const { exit } = await exec(applyEntries(workspace, [failing, stuck]), layer);
    assert.ok(Exit.isSuccess(exit));
    const [one, two] = exit.value.entries;
    assert.equal(one?.applied, true);
    assert.match(one?.error ?? "", /Applied, but its worktree was not removed: cannot discard/);
    assert.match(two?.error ?? "", /still in use and was kept: .*Remove it later with: discard task-/);
    assert.ok(findJob(workspace, stuck.jobId)?.worktree, "a leftover folder stays on the job");
    assert.equal(field(findJob(workspace, stuck.jobId), "isolation", "state"), "applied");
    assert.equal(findJob(workspace, failing.jobId)?.worktree?.path, failing.worktree?.path);
  });
});

describe("discardEntry", () => {
  it("marks the entry discarded and clears the job's worktree, or keeps the record while a folder is in use", async (t) => {
    const workspace = useWorkspace(t);
    const plain = child(t, workspace, 1);
    const stuck = child(t, workspace, 2);
    const { calls, layer } = world({ leftover: [stuck.worktree?.path ?? ""] });
    const removed = await exec(discardEntry(workspace, plain), layer);
    assert.ok(Exit.isSuccess(removed.exit));
    assert.deepEqual([removed.exit.value.discarded, removed.exit.value.worktree, removed.exit.value.error], [true, null, null]);
    assert.equal(findJob(workspace, plain.jobId)?.worktree, null);
    assert.equal(field(findJob(workspace, plain.jobId), "isolation", "state"), "discarded");
    const left = await exec(discardEntry(workspace, stuck), layer);
    assert.ok(Exit.isSuccess(left.exit));
    assert.match(left.exit.value.error ?? "", /Remove it later with: discard/);
    assert.ok(findJob(workspace, stuck.jobId)?.worktree);
    assert.equal(calls.discarded.length, 2);
  });

  it("does nothing for a job without a worktree and forgets the worktree on every job that used it", async (t) => {
    const workspace = useWorkspace(t);
    const { calls, layer } = world();
    const bare = entry({ n: 1, jobId: "task-none" });
    const { exit } = await exec(discardEntry(workspace, bare), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.equal(exit.value.discarded, true);
    assert.deepEqual(calls.discarded, []);

    const first = child(t, workspace, 2);
    const retry = createJobRecord(workspace, "task", { status: "completed" });
    const shared = findJob(workspace, first.jobId)?.worktree;
    upsertJob(workspace, { id: retry.id, worktree: shared });
    await exec(discardEntry(workspace, first), layer);
    assert.equal(findJob(workspace, retry.id)?.worktree, null);
  });
});

describe("inspectEntry and refreshEntries", () => {
  it("refreshes an entry from its job and the diff of its worktree", async (t) => {
    const workspace = useWorkspace(t);
    const { layer } = world({ diff: { files: ["x", "y"], stat: " 2 files changed, 5 insertions(+), 2 deletions(-)" } });
    const one = child(t, workspace, 1, { files: [] });
    const { exit } = await exec(inspectEntry(workspace, one), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.deepEqual([exit.value.files, exit.value.insertions, exit.value.deletions], [["x", "y"], 5, 2]);
  });

  it("keeps the entry and notes the error when the diff fails, without overwriting an earlier error", async (t) => {
    const workspace = useWorkspace(t);
    const one = child(t, workspace, 1);
    const { layer } = world({ diffFails: [one.worktree?.path ?? ""] });
    const { exit } = await exec(inspectEntry(workspace, one), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.match(exit.value.error ?? "", /cannot diff/);
    upsertJob(workspace, { id: one.jobId, errorMessage: "job failed earlier" });
    const again = await exec(inspectEntry(workspace, one), layer);
    assert.ok(Exit.isSuccess(again.exit));
    assert.equal(again.exit.value.error, "job failed earlier");
  });

  it("reads the files of a job without a worktree from its record, and handles a missing job", async (t) => {
    const workspace = useWorkspace(t);
    const { layer } = world();
    const job = createJobRecord(workspace, "task", { status: "completed" });
    upsertJob(workspace, { id: job.id, filesChanged: { files: ["f.txt"], stat: " 1 file changed, 3 insertions(+)" } });
    const read = await exec(inspectEntry(workspace, entry({ n: 1, jobId: job.id })), layer);
    assert.ok(Exit.isSuccess(read.exit));
    assert.deepEqual([read.exit.value.files, read.exit.value.insertions], [["f.txt"], 3]);

    upsertJob(workspace, { id: job.id, filesChanged: { files: ["g.txt"], stat: null } });
    const noStat = await exec(inspectEntry(workspace, entry({ n: 1, jobId: job.id })), layer);
    assert.ok(Exit.isSuccess(noStat.exit));
    assert.deepEqual([noStat.exit.value.files, noStat.exit.value.insertions], [["g.txt"], 0]);

    upsertJob(workspace, { id: job.id, filesChanged: { files: "nope" } });
    const bad = await exec(inspectEntry(workspace, entry({ n: 1, jobId: job.id })), layer);
    assert.ok(Exit.isSuccess(bad.exit));
    assert.deepEqual(bad.exit.value.files, []);

    const missing = await exec(inspectEntry(workspace, entry({ n: 2, jobId: "task-none", status: "pending" })), layer);
    assert.ok(Exit.isSuccess(missing.exit));
    assert.equal(missing.exit.value.status, "missing");
  });

  it("does not inspect applied or discarded entries when refreshing, and marks overlaps", async (t) => {
    const workspace = useWorkspace(t);
    const a = child(t, workspace, 1, { files: [] });
    const b = child(t, workspace, 2, { files: [] });
    const applied = entry({ n: 3, jobId: "task-old", applied: true, status: "completed", files: ["kept"] });
    const parent = parentWith(workspace, "fanout", [a, b, applied]);
    const { calls, layer } = world();
    const { exit } = await exec(refreshEntries(workspace, findJob(workspace, parent.id)), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.deepEqual(exit.value.map((e) => e.overlaps), [["a.txt"], ["a.txt"], []]);
    assert.equal(calls.diffed.length, 2);
    assert.deepEqual(exit.value[2]?.files, ["kept"]);
    const none = await exec(refreshEntries(workspace, null), layer);
    assert.ok(Exit.isSuccess(none.exit));
    assert.deepEqual(none.exit.value, []);
  });
});

describe("saveEntries and settleChild", () => {
  it("records the applied files of a fanout and every child's files for a queue, with the models", async (t) => {
    const workspace = useWorkspace(t);
    const { layer } = world();
    const entries = [
      entry({ n: 1, jobId: "a", files: ["z.txt", "a.txt"], applied: true, model: "m/one" }),
      entry({ n: 2, jobId: "b", files: ["b.txt"], applied: false, model: "m/two" }),
      entry({ n: 3, jobId: "c", files: ["z.txt"], applied: true, model: "m/one" }),
    ];
    const fan = parentWith(workspace, "fanout", []);
    await exec(saveEntries(workspace, fan.id, entries), layer);
    const stored = findJob(workspace, fan.id);
    assert.deepEqual(field(stored, "filesChanged", "files"), ["a.txt", "z.txt"]);
    assert.equal(stored?.model, "m/one, m/two");
    assert.equal(field(stored, "parallel", "kind"), "fanout");
    const queue = parentWith(workspace, "queue", []);
    await exec(saveEntries(workspace, queue.id, entries, { title: "Queue run of 3 task(s)" }), layer);
    assert.deepEqual(field(findJob(workspace, queue.id), "filesChanged", "files"), ["a.txt", "b.txt", "z.txt"]);
    assert.equal(findJob(workspace, queue.id)?.title, "Queue run of 3 task(s)");
    const bare = parentWith(workspace, "best-of", []);
    await exec(saveEntries(workspace, bare.id, [entry({ n: 1, jobId: "x" })]), layer);
    assert.equal(findJob(workspace, bare.id)?.model, null);
  });

  it("settles one child into the parent, and ignores an index that is not an entry", async (t) => {
    const workspace = useWorkspace(t);
    const { layer } = world();
    const one = child(t, workspace, 1, { files: [] });
    const parent = parentWith(workspace, "fanout", [one]);
    const entries = [one];
    const { exit } = await exec(settleChild(workspace, parent.id, entries, 0), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.equal(exit.value?.id, one.jobId);
    assert.deepEqual(entries[0]?.files, ["a.txt"]);
    const none = await exec(settleChild(workspace, parent.id, entries, -1), layer);
    assert.ok(Exit.isSuccess(none.exit));
    assert.equal(none.exit.value, null);
  });

  it("knows a cancelled job", async (t) => {
    const workspace = useWorkspace(t);
    const job = createJobRecord(workspace, "fanout", { status: "cancelled" });
    const live = createJobRecord(workspace, "fanout", { status: "running" });
    assert.equal(await Effect.runPromise(isCancelled(workspace, job.id)), true);
    assert.equal(await Effect.runPromise(isCancelled(workspace, live.id)), false);
    assert.equal(await Effect.runPromise(isCancelled(workspace, "missing")), false);
  });
});

describe("createChildren without worktrees", () => {
  it("creates plain children for a queue-like parent", async (t) => {
    const workspace = useWorkspace(t);
    const { layer } = world();
    const parent = createJobRecord(workspace, "queue", { parallel: { kind: "queue", base: null, children: [] } });
    const request = { taskText: "x", agentName: "build", isWrite: true, resumeSessionId: null, model: null, profile: null, routing: { profile: null, source: "config" }, flags: {} } as const;
    const { exit } = await exec(createChildren(workspace, parent.id, [{ label: "a", title: "a", request }], null), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.equal(exit.value[0]?.worktree, null);
    assert.equal(findJob(workspace, exit.value[0]?.jobId ?? "")?.parentJobId, parent.id);
  });
});

describe("runChildren", () => {
  it("only refreshes children that are already settled, removes the empty worktrees and keeps the others", async (t) => {
    const workspace = useWorkspace(t);
    const empty = child(t, workspace, 1, { files: [] });
    const full = child(t, workspace, 2);
    const parent = parentWith(workspace, "fanout", [empty, full], { status: "running" });
    const { calls, layer } = world({ diff: { files: [] } });
    const log = silentLog();
    const { exit } = await exec(runChildren(workspace, parent.id, { concurrency: undefined, setup: null, log }), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.ok(log.lines.some((line) => line.includes("Running 2 task(s), 2 already finished")));
    assert.equal(calls.diffed.length >= 2, true);
    assert.equal(exit.value.every((e) => e.worktree === null), true, "both had no changes in this fake, so both worktrees were removed");
    assert.equal(exit.value.every((e) => e.emptyRemoved === true), true);
    assert.deepEqual(calls.discarded.length, 2);
  });

  it("keeps a worktree that has changes, and notes an empty worktree that could not be removed", async (t) => {
    const workspace = useWorkspace(t);
    const keep = child(t, workspace, 1);
    const stuck = child(t, workspace, 2, { files: [] });
    const parent = parentWith(workspace, "fanout", [keep, stuck], { status: "running" });
    const { layer } = world({ discardFails: [stuck.worktree?.path ?? ""], diff: { files: [] } });
    const first = await exec(runChildren(workspace, parent.id, { concurrency: 2, setup: null, log: silentLog() }), layer);
    assert.ok(Exit.isSuccess(first.exit));
    const kept = first.exit.value.find((e) => e.jobId === keep.jobId);
    assert.equal(kept?.emptyRemoved, true);
    const noted = first.exit.value.find((e) => e.jobId === stuck.jobId);
    assert.match(noted?.error ?? "", /Its empty worktree was not removed: cannot discard/);
  });

  it("keeps the empty worktrees when the parent was cancelled", async (t) => {
    const workspace = useWorkspace(t);
    const first = child(t, workspace, 1, { files: [] });
    const second = child(t, workspace, 2, { files: [] });
    const parent = parentWith(workspace, "fanout", [first, second], { status: "cancelled" });
    const { calls, layer } = world({ diff: { files: [] } });
    const { exit } = await exec(runChildren(workspace, parent.id, { concurrency: undefined, setup: null, log: silentLog() }), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.deepEqual(exit.value.map((e) => e.worktree), [first.worktree, second.worktree]);
    assert.deepEqual(calls.discarded, []);
  });

  it("keeps a worktree whose diff fails: a failed diff is not an empty one", async (t) => {
    const workspace = useWorkspace(t);
    const unreadable = child(t, workspace, 1, { files: [] });
    const parent = parentWith(workspace, "fanout", [unreadable], { status: "running" });
    const { calls, layer } = world({ diffFails: [unreadable.worktree?.path ?? ""] });
    const { exit } = await exec(runChildren(workspace, parent.id, { concurrency: 1, setup: null, log: silentLog() }), layer);
    assert.ok(Exit.isSuccess(exit));
    const kept = exit.value[0];
    assert.deepEqual(kept?.worktree, unreadable.worktree);
    assert.notEqual(kept?.emptyRemoved, true);
    assert.match(kept?.error ?? "", /cannot diff/);
    assert.deepEqual(calls.discarded, []);
    assert.ok(findJob(workspace, unreadable.jobId)?.worktree, "the child keeps its worktree record");
  });
});

describe("coordinateParent", () => {
  const finishWith = (text: string, error?: string) => () => Effect.succeed({ text, error });

  it("completes a parent whose children finished, with the text of finish as its report", async (t) => {
    const workspace = useWorkspace(t);
    const one = child(t, workspace, 1);
    const parent = parentWith(workspace, "fanout", [one], { status: "pending", request: { concurrency: 1, setup: null } });
    const { layer } = world();
    const { exit } = await exec(coordinateParent(workspace, parent.id, "fanout", finishWith("1 of 1 tasks completed.")), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.equal(exit.value, EXIT.OK);
    const stored = findJob(workspace, parent.id);
    assert.equal(stored?.status, "completed");
    assert.equal(stored?.result, "1 of 1 tasks completed.");
  });

  it("fails the parent with the error of finish, and returns the failed exit code", async (t) => {
    const workspace = useWorkspace(t);
    const one = child(t, workspace, 1);
    const parent = parentWith(workspace, "fanout", [one], { status: "pending" });
    const { layer } = world();
    const { exit } = await exec(coordinateParent(workspace, parent.id, "fanout", finishWith("done", "1 task(s) could not be applied")), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.equal(exit.value, EXIT.FAILED);
    assert.equal(findJob(workspace, parent.id)?.status, "failed");
    assert.match(findJob(workspace, parent.id)?.errorMessage ?? "", /could not be applied/);
  });

  it("refuses a missing job or one of another type, and a parent cancelled before it started", async (t) => {
    const workspace = useWorkspace(t);
    const { layer } = world();
    const missing = await exec(coordinateParent(workspace, "fanout-none", "fanout", finishWith("x")), layer);
    assert.match(failureOf(missing.exit)?.message ?? "", /No fanout job fanout-none/);
    const other = createJobRecord(workspace, "best-of", { status: "pending" });
    const wrong = await exec(coordinateParent(workspace, other.id, "fanout", finishWith("x")), layer);
    assert.equal(failureOf(wrong.exit)?._tag, "UsageError");
    const cancelled = parentWith(workspace, "fanout", [], { status: "cancelled" });
    const result = await exec(coordinateParent(workspace, cancelled.id, "fanout", finishWith("x")), layer);
    assert.ok(Exit.isSuccess(result.exit));
    assert.equal(result.exit.value, EXIT.FAILED);
    assert.equal(findJob(workspace, cancelled.id)?.status, "cancelled");
  });

  it("fails a pending child whose setup command fails, and never starts it", async (t) => {
    const workspace = useWorkspace(t);
    const one = child(t, workspace, 1, {}, "pending");
    const parent = parentWith(workspace, "fanout", [one], { status: "pending", request: { concurrency: 1, setup: "echo broken-setup; exit 3" } });
    const { layer } = world();
    const seen: string[] = [];
    const { exit } = await exec(coordinateParent(workspace, parent.id, "fanout", (entries) => {
      seen.push(...entries.map((e) => e.status));
      return Effect.succeed({ text: "done" });
    }), layer);
    assert.ok(Exit.isSuccess(exit));
    assert.deepEqual(seen, ["failed"]);
    const stored = findJob(workspace, one.jobId);
    assert.equal(stored?.status, "failed");
    assert.match(stored?.errorMessage ?? "", /The setup command failed \(exit 3\): .*broken-setup/);
    assert.equal(stored?.pid, undefined);
  });

  it("ends as cancelled when the parent is cancelled while a child is being set up, and never calls finish", async (t) => {
    const workspace = useWorkspace(t);
    const one = child(t, workspace, 1, {}, "pending");
    const parent = parentWith(workspace, "fanout", [one], {
      status: "pending", request: { concurrency: 1, setup: `"${process.execPath.replaceAll("\\\\", "/")}" -e "setTimeout(()=>{},600)"` },
    });
    const { layer } = world();
    let finished = false;
    setTimeout(() => {
      upsertJob(workspace, { id: parent.id, status: "cancelled" });
      upsertJob(workspace, { id: one.jobId, status: "cancelled" });
    }, 200);
    const { exit } = await Effect.runPromise(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.exit(coordinateParent(workspace, parent.id, "fanout", () => {
        finished = true;
        return Effect.succeed({ text: "x" });
      })));
      for (let index = 0; index < 40; index += 1) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
        yield* TestClock.adjust("250 millis");
        if (fiber.pollUnsafe()) break;
      }
      return { exit: yield* Fiber.join(fiber) };
    }).pipe(Effect.provide(Layer.mergeAll(layer, TestClock.layer()))));
    assert.ok(Exit.isSuccess(exit));
    assert.equal(exit.value, EXIT.FAILED);
    assert.equal(finished, false);
    assert.equal(findJob(workspace, parent.id)?.status, "cancelled");
    assert.equal(findJob(workspace, one.jobId)?.status, "cancelled");
  });
});

describe("followUpParent", () => {
  const follow = (workspace: string, words: ReadonlyArray<string>, actions?: Record<string, FollowUpAction<never>>) =>
    followUpParent(words, workspace, { type: "fanout", noun: "task", ...(actions ? { actions } : {}) });

  it("prints the diff of each entry that still has a worktree, or says there is none", async (t) => {
    const workspace = useWorkspace(t);
    const one = child(t, workspace, 1);
    const parent = parentWith(workspace, "fanout", [one]);
    const { layer } = world({ diff: { stat: " a.txt | 1 +", patch: "diff --git\n+x\n\n" } });
    const shown = await exec(follow(workspace, ["diff", parent.id]), layer);
    assert.ok(Exit.isSuccess(shown.exit));
    assert.equal(shown.exit.value, EXIT.OK);
    assert.ok(shown.stdout.some((line) => line.startsWith("# 1. t1 (")));
    assert.ok(shown.stdout.includes("diff --git\n+x"));
    assert.ok(shown.stdout.some((line) => line.startsWith("Worktree: ")));

    const noStat = world({ diff: { stat: "", patch: "" } });
    const empty = await exec(follow(workspace, ["diff", parent.id]), noStat.layer);
    assert.ok(empty.stdout.includes("No changes."));

    const gone = parentWith(workspace, "fanout", [entry({ n: 1, jobId: "task-x" })]);
    const none = await exec(follow(workspace, ["diff", gone.id]), layer);
    assert.deepEqual(none.stdout, ["No entry has a worktree any more."]);
  });

  it("treats an entry whose folder is gone as having no worktree", async (t) => {
    const workspace = useWorkspace(t);
    const one = child(t, workspace, 1);
    fs.rmSync(one.worktree?.path ?? "", { recursive: true, force: true });
    const parent = parentWith(workspace, "fanout", [one]);
    const { layer } = world();
    const result = await exec(follow(workspace, ["diff", parent.id]), layer);
    assert.deepEqual(result.stdout, ["No entry has a worktree any more."]);
  });

  it("discards the named entries only, and says when there is nothing to discard", async (t) => {
    const workspace = useWorkspace(t);
    const one = child(t, workspace, 1);
    const two = child(t, workspace, 2);
    const parent = parentWith(workspace, "fanout", [one, two]);
    const { calls, layer } = world();
    const first = await exec(follow(workspace, ["discard", parent.id, "2"]), layer);
    assert.deepEqual(first.stdout, ["Discarded task 2."]);
    assert.deepEqual(calls.discarded, [two.worktree?.path]);
    const all = await exec(follow(workspace, ["discard", parent.id]), layer);
    assert.deepEqual(all.stdout, ["Discarded task 1."]);
    const nothing = await exec(follow(workspace, ["discard", parent.id]), layer);
    assert.deepEqual(nothing.stdout, ["Nothing to discard."]);
  });

  it("applies in order and exits 1 when a child conflicts, and says when there is nothing to apply", async (t) => {
    const workspace = useWorkspace(t);
    const one = child(t, workspace, 1);
    const two = child(t, workspace, 2);
    const parent = parentWith(workspace, "fanout", [one, two]);
    const { layer } = world({ conflicts: { [two.worktree?.path ?? ""]: ["same.txt"] } });
    const result = await exec(follow(workspace, ["apply", parent.id]), layer);
    assert.ok(Exit.isSuccess(result.exit));
    assert.equal(result.exit.value, EXIT.FAILED);
    assert.match(result.stdout.join("\n"), /Applied task 1[\s\S]*Conflict in task 2 .*same\.txt/);
    assert.equal(field(findJob(workspace, parent.id), "parallel", "children", "0", "applied"), undefined);
    const again = await exec(follow(workspace, ["apply", parent.id, "1"]), layer);
    assert.ok(Exit.isSuccess(again.exit));
    assert.deepEqual(again.stdout, ["Nothing to apply."]);
    assert.equal(again.exit.value, EXIT.OK);
  });

  it("runs the command's own action before the built-in ones, and refuses bad references", async (t) => {
    const workspace = useWorkspace(t);
    const one = child(t, workspace, 1);
    const parent = parentWith(workspace, "fanout", [one]);
    const { layer } = world();
    const seen: Array<readonly number[] | undefined> = [];
    const own = await exec(follow(workspace, ["pick", parent.id, "1"], { pick: (context) => Effect.sync(() => {
      seen.push(context.only);
      return EXIT.OK;
    }) }), layer);
    assert.equal(own.exit._tag, "Success");
    assert.deepEqual(seen, [[1]]);
    const noRef = await exec(follow(workspace, ["apply"]), layer);
    assert.match(failureOf(noRef.exit)?.message ?? "", /Name the fanout job/);
    const badEntry = await exec(follow(workspace, ["apply", parent.id, "9"]), layer);
    assert.match(failureOf(badEntry.exit)?.message ?? "", /No entry 9; use a number from 1 to 1/);
    const wrongType = parentWith(workspace, "best-of", []);
    const wrong = await exec(follow(workspace, ["apply", wrongType.id]), layer);
    assert.match(failureOf(wrong.exit)?.message ?? "", /is a best-of job, not a fanout job/);
    upsertJob(workspace, { id: parent.id, status: "running" });
    const running = await exec(follow(workspace, ["apply", parent.id]), layer);
    assert.equal(failureOf(running.exit)?._tag, "JobRunningError");
  });
});

describe("resolveBase success", () => {
  it("resolves HEAD of a repository and tells when the workspace has uncommitted changes", async (t) => {
    const repo = await useRepo(t);
    const { layer } = world();
    const clean = await exec(resolveBase(repo, "HEAD", "fanout"), Layer.mergeAll(layer, ProcessLive));
    assert.ok(Exit.isSuccess(clean.exit));
    assert.deepEqual(field(clean.exit.value, "dirty"), false);
    assert.match(String(field(clean.exit.value, "base")), /^[0-9a-f]{40}$/);
    fs.writeFileSync(path.join(repo, "dirty.txt"), "x");
    const dirty = await exec(resolveBase(repo, "HEAD", "best-of"), Layer.mergeAll(layer, ProcessLive));
    assert.ok(Exit.isSuccess(dirty.exit));
    assert.equal(field(dirty.exit.value, "dirty"), true);
  });
});
