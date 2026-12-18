import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { listReportSections } from "../../../plugins/opencode/src/lib/render.ts";
import "../../../plugins/opencode/src/lib/report-sections/flows-parallel.ts";
import type { ReportJob } from "../../../plugins/opencode/src/core/domain/report.ts";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { attemptIds, childAttempt, lastAttempt, stillRuns } from "../../../plugins/opencode/src/lib/attempts.ts";
import { setCommandName } from "../../../plugins/opencode/src/lib/command-name.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import {
  createChildJob, deriveTitle, describeApply, entryFromJob, entryNumbers, forwardedFlags, isApplicable, liveEntries, markOverlaps, parentEntries,
  parentMaxWait, readEntry, readParallel, requireParent, statTotals, taskRequest, withTaskOptions,
} from "../../../plugins/opencode/src/lib/parallel.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { blockingWait } from "../../../plugins/opencode/src/lib/task-launch.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { field, usageError } from "../../support.ts";
import { entry, useWorkspace } from "./helpers.ts";

describe("readEntry and readParallel", () => {
  it("drops values without a number or job id and defaults wrong types", () => {
    for (const bad of [null, "x", 3, { n: "1", jobId: "a" }, { n: 1 }, { jobId: "a" }]) assert.equal(readEntry(bad), null);
    const read = readEntry({
      n: 2, jobId: "task-a", label: 4, files: ["a", 5], insertions: "x", costUSD: 0.5, verify: { passed: "yes" }, applied: "no", discarded: 1,
      worktree: { path: "/p" }, picked: true, emptyRemoved: "x", unknown: "kept",
    });
    assert.ok(read);
    assert.deepEqual([read.label, read.title, read.status, read.model], ["task-a", "task-a", "pending", null]);
    assert.deepEqual([read.files, read.insertions, read.costUSD, read.verify, read.applied, read.discarded, read.worktree], [[], 0, 0.5, null, null, false, null]);
    assert.equal(read.picked, true);
    assert.equal("emptyRemoved" in read, false);
    assert.equal(field(read, "unknown"), "kept");
    assert.deepEqual(readEntry({ n: 1, jobId: "a", verify: { passed: false, output: "o" }, worktree: { path: "/p", branch: "b", more: 1 }, emptyRemoved: true })?.verify, { passed: false, output: "o" });
    assert.equal(readEntry({ n: 1, jobId: "a", emptyRemoved: true })?.emptyRemoved, true);
  });

  it("reads a parent's parallel info only for a known kind", () => {
    assert.equal(readParallel(null), null);
    assert.equal(readParallel({ kind: "mystery", children: [] }), null);
    assert.deepEqual(readParallel({ kind: "queue" }), { kind: "queue", base: null, children: [] });
    const parallel = readParallel({ kind: "fanout", base: "abc", children: [{ n: 1, jobId: "a" }, { bad: true }] });
    assert.equal(parallel?.base, "abc");
    assert.equal(parallel?.children.length, 1);
    assert.deepEqual(parentEntries(null), []);
    assert.deepEqual(parentEntries(undefined), []);
  });
});

describe("pure helpers", () => {
  it("adds up the insertions and deletions of a stat summary", () => {
    assert.deepEqual(statTotals(null), { insertions: 0, deletions: 0 });
    assert.deepEqual(statTotals(undefined), { insertions: 0, deletions: 0 });
    assert.deepEqual(statTotals(" a | 2 +-\n 1 file changed, 3 insertions(+), 4 deletions(-)\n"), { insertions: 3, deletions: 4 });
    assert.deepEqual(statTotals(" 1 file changed, 1 insertion(+)"), { insertions: 1, deletions: 0 });
  });

  it("derives a title from the first non-empty line, cut at 60 characters", () => {
    assert.equal(deriveTitle("\n\n  Fix the bug  \nmore", "x"), "Fix the bug");
    assert.equal(deriveTitle("  \n ", "Fallback"), "Fallback");
    assert.equal(deriveTitle("", "Fallback"), "Fallback");
    const long = deriveTitle("a".repeat(100), "x");
    assert.equal(long.length, 60);
    assert.ok(long.endsWith("..."));
    assert.equal(deriveTitle("b".repeat(60), "x"), "b".repeat(60));
  });

  it("marks the files that more than one completed, kept child changed", () => {
    const marked = markOverlaps([
      entry({ n: 1, status: "completed", files: ["a", "b"] }),
      entry({ n: 2, status: "completed", files: ["b", "c"] }),
      entry({ n: 3, status: "failed", files: ["a"] }),
      entry({ n: 4, status: "completed", discarded: true, files: ["c"] }),
    ]);
    assert.deepEqual(marked.map((e) => e.overlaps), [["b"], ["b"], [], []]);
  });

  it("knows when an entry has changes to apply", () => {
    const ready = entry({ status: "completed", files: ["a"], worktree: { path: "/w", branch: "b" } });
    assert.equal(isApplicable(ready), true);
    assert.equal(isApplicable({ ...ready, status: "failed" }), false);
    assert.equal(isApplicable({ ...ready, applied: true }), false);
    assert.equal(isApplicable({ ...ready, discarded: true }), false);
    assert.equal(isApplicable({ ...ready, worktree: null }), false);
    assert.equal(isApplicable({ ...ready, files: [] }), false);
  });

  it("describes an apply outcome in lines, with the notes of an applied child", () => {
    const outcome = {
      applied: [entry({ n: 1, jobId: "a", files: ["x", "y"], error: "kept the folder" }), entry({ n: 2, jobId: "b" })],
      conflicted: [entry({ n: 3, jobId: "c", conflicts: ["f.txt", "g.txt"] })],
      skipped: [entry({ n: 4, jobId: "d" })],
    };
    const lines = describeApply(outcome, "task");
    assert.deepEqual(lines, [
      "Applied task 1 (a): 2 file(s). kept the folder",
      "Applied task 2 (b): 0 file(s).",
      "Conflict in task 3 (c): f.txt, g.txt. Nothing of it was written; its worktree is kept.",
      "Skipped task 4 (d): its verify command failed. Apply it by number to force it.",
    ]);
    assert.deepEqual(describeApply({ applied: [], conflicted: [], skipped: [] }, "task"), []);
  });

  it("forwards the task flags and not the routing flags", () => {
    const forwarded = forwardedFlags({ cwd: "/x", background: true, model: "a/b", verify: "t", "max-wait": "5", isolate: true, effort: "high" });
    assert.deepEqual(forwarded, { model: "a/b", verify: "t", effort: "high" });
  });

  it("parses --max-wait of a parent, with the foreground default", () => {
    assert.equal(parentMaxWait({}), 570);
    assert.equal(parentMaxWait({ "max-wait": "30" }), 30);
    for (const bad of ["0", "-3", "1.5", "abc", "100000"]) assert.throws(() => parentMaxWait({ "max-wait": bad }), usageError(/--max-wait/), bad);
  });

  it("resolves entry numbers from words, comma lists and rejects unknown ones", () => {
    const entries = [entry({ n: 1 }), entry({ n: 2 }), entry({ n: 3 })];
    assert.equal(entryNumbers([], entries), undefined);
    assert.deepEqual(entryNumbers(["1,3", "2"], entries), [1, 3, 2]);
    assert.deepEqual(entryNumbers([",2,"], entries), [2]);
    assert.throws(() => entryNumbers(["4"], entries), usageError(/No entry 4; use a number from 1 to 3/));
    assert.throws(() => entryNumbers(["x"], entries), usageError(/No entry x/));
  });
});

describe("withTaskOptions", () => {
  const schema = withTaskOptions({ valueOptions: ["model"], booleanOptions: ["background"] }, { valueOptions: ["models", "model"], booleanOptions: ["apply"], validators: [] });

  it("merges the task options with the parent's own and drops the ones a parent never takes", () => {
    for (const name of ["resume-last", "resume-job", "fresh", "approve"]) assert.ok(!schema.booleanOptions.includes(name) && !schema.valueOptions.includes(name), name);
    assert.ok(schema.valueOptions.includes("models") && schema.valueOptions.includes("model") && schema.booleanOptions.includes("apply"));
    assert.equal(schema.valueOptions.filter((name) => name === "model").length, 1);
  });

  it("refuses --isolate with a message that names the command", () => {
    const reject = (command: string) => {
      setCommandName(command);
      for (const validator of schema.validators) validator({ isolate: true }, [], "");
    };
    assert.throws(() => reject("queue"), usageError(/Queued tasks run in the workspace.*--isolate is not supported/));
    assert.throws(() => reject("fanout"), usageError(/fanout already runs each task in its own git worktree/));
    assert.throws(() => reject("best-of"), usageError(/best-of already runs/));
    setCommandName("fanout");
    for (const validator of schema.validators) validator({}, [], "");
  });
});

describe("child jobs", () => {
  it("builds a task request with the model, agent and forwarded flags", (t) => {
    const workspace = useWorkspace(t);
    const request = taskRequest(workspace, { agent: "plan", cwd: "/x", verify: "t" }, "do it", {});
    assert.deepEqual([request.agentName, request.isWrite, request.model, request.resumeSessionId], ["plan", false, null, null]);
    assert.deepEqual(request.flags, { agent: "plan", verify: "t" });
    const build = taskRequest(workspace, {}, "do it", { agent: "build", model: "vendor/requested" });
    assert.deepEqual([build.agentName, build.isWrite, build.model], ["build", true, "vendor/requested"]);
    assert.equal(taskRequest(workspace, { model: "a/b" }, "x").model, "a/b");
  });

  it("creates a pending child job and its entry, linked to the parent", (t) => {
    const workspace = useWorkspace(t);
    const parent = createJobRecord(workspace, "fanout", {});
    const made = createChildJob(workspace, parent.id, { label: "L", title: "T", request: { agentName: "build", model: "a/b", taskText: "x" } }, 3);
    assert.deepEqual([made.n, made.label, made.title, made.model, made.status], [3, "L", "T", "a/b", "pending"]);
    const job = findJob(workspace, made.jobId);
    assert.equal(job?.parentJobId, parent.id);
    assert.equal(job?.model, "a/b");
    assert.equal(createChildJob(workspace, parent.id, { label: "L", title: "T", request: {} }, 1).model, null);
  });
});

describe("entryFromJob and liveEntries", () => {
  it("marks a pending entry whose job is gone as missing, and keeps a settled status", () => {
    assert.equal(entryFromJob(entry({ status: "pending" }), null).status, "missing");
    assert.equal(entryFromJob(entry({ status: "completed" }), null).status, "completed");
  });

  it("reads status, cost, tokens, duration, verify and the worktree from the job", (t) => {
    const workspace = useWorkspace(t);
    const folder = fs.mkdtempSync(path.join(path.dirname(workspace), "wt-"));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const job = createJobRecord(workspace, "task", { status: "completed", model: "a/b", errorMessage: null });
    upsertJob(workspace, {
      id: job.id, createdAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:05.000Z",
      usage: { costUSD: 0.25, tokens: { input: 10, output: 5, reasoning: 1 } }, verify: { passed: true },
      worktree: { path: folder, branch: "opencode/x", base: "abc" },
    });
    const read = entryFromJob(entry({ jobId: job.id, status: "running", model: "old" }), findJob(workspace, job.id));
    assert.deepEqual([read.status, read.model, read.costUSD, read.tokens, read.durationMs, read.verify], ["completed", "a/b", 0.25, 16, 5000, { passed: true }]);
    assert.deepEqual(read.worktree, { path: folder, branch: "opencode/x" });

    upsertJob(workspace, { id: job.id, routing: { chain: { usage: { costUSD: 1.5 } } }, worktree: { path: path.join(folder, "gone"), branch: "b", base: "c" }, usage: null, verify: { passed: false } });
    const chain = entryFromJob(entry({ jobId: job.id }), findJob(workspace, job.id));
    assert.deepEqual([chain.costUSD, chain.tokens, chain.worktree, chain.verify], [1.5, null, null, { passed: false }]);
  });

  it("shows an unknown duration when the times are missing", (t) => {
    const workspace = useWorkspace(t);
    const job = createJobRecord(workspace, "task", { status: "running" });
    assert.equal(entryFromJob(entry({}), findJob(workspace, job.id)).durationMs, null);
  });

  it("refreshes the live entries from the child jobs, leaving applied and discarded ones as stored", (t) => {
    const workspace = useWorkspace(t);
    const live = createJobRecord(workspace, "task", { status: "running" });
    const parent = createJobRecord(workspace, "fanout", {
      parallel: { kind: "fanout", base: "abc", children: [entry({ n: 1, jobId: live.id }), entry({ n: 2, jobId: "task-old", applied: true, status: "completed" })] },
    });
    const entries = liveEntries({ ...(findJob(workspace, parent.id) ?? { id: parent.id }), workspace });
    assert.deepEqual(entries.map((e) => e.status), ["running", "completed"]);
    const bare = createJobRecord(workspace, "fanout", { parallel: { kind: "fanout", base: null, children: [] } });
    assert.deepEqual(liveEntries({ ...(findJob(workspace, bare.id) ?? { id: bare.id }), workspace }), []);
    const noWorkspace = { ...(findJob(workspace, parent.id) ?? { id: parent.id }), workspace: undefined };
    assert.equal(liveEntries(noWorkspace).length, 2);
  });
});

describe("requireParent", () => {
  it("names the job, its type, and active parents and children", (t) => {
    const workspace = useWorkspace(t);
    assert.throws(() => requireParent(undefined, workspace, "fanout"), usageError(/Name the fanout job/));
    assert.throws(() => requireParent("task-missing", workspace, "fanout"), CompanionError);
    const task = createJobRecord(workspace, "task", { status: "completed" });
    assert.throws(() => requireParent(task.id, workspace, "fanout"), usageError(/is a task job, not a fanout job/));
    const running = createJobRecord(workspace, "fanout", { status: "running" });
    assert.throws(() => requireParent(running.id, workspace, "fanout"), (error: unknown) => error instanceof CompanionError && error.exitCode === EXIT.RUNNING && /still running/.test(error.message));
    const stopped = createJobRecord(workspace, "fanout", { status: "cancelled" });
    const child = createJobRecord(workspace, "task", { status: "running", parentJobId: stopped.id });
    assert.throws(() => requireParent(stopped.id, workspace, "fanout"), (error: unknown) => error instanceof CompanionError && error.exitCode === EXIT.RUNNING && error.message.includes(child.id));
    upsertJob(workspace, { id: child.id, status: "cancelled" });
    assert.equal(requireParent(stopped.id, workspace, "fanout").job.id, stopped.id);
  });
});

describe("--escalate chains", () => {
  it("follows retries to the last attempt and lists the chain", (t) => {
    const workspace = useWorkspace(t);
    const a = createJobRecord(workspace, "task", { status: "failed" });
    const b = createJobRecord(workspace, "task", { status: "failed" });
    const c = createJobRecord(workspace, "task", { status: "completed" });
    upsertJob(workspace, { id: a.id, routing: { escalation: { to: b.id } } });
    upsertJob(workspace, { id: b.id, routing: { escalation: { to: c.id } } });
    const first = findJob(workspace, a.id);
    assert.ok(first);
    assert.equal(lastAttempt(workspace, first).id, c.id);
    assert.equal(childAttempt(workspace, a.id)?.id, c.id);
    assert.equal(childAttempt(workspace, "task-missing"), null);
    assert.deepEqual(attemptIds(workspace, first), [a.id, b.id, c.id]);
    const alone = findJob(workspace, c.id);
    assert.ok(alone);
    assert.equal(lastAttempt(workspace, alone).id, c.id);
  });

  it("stops at a loop in the chain", (t) => {
    const workspace = useWorkspace(t);
    const a = createJobRecord(workspace, "task", { status: "failed" });
    const b = createJobRecord(workspace, "task", { status: "failed" });
    upsertJob(workspace, { id: a.id, routing: { escalation: { to: b.id } } });
    upsertJob(workspace, { id: b.id, routing: { escalation: { to: a.id } } });
    const first = findJob(workspace, a.id);
    assert.ok(first);
    assert.deepEqual(attemptIds(workspace, first), [a.id, b.id]);
  });

  it("says a job still runs while active, or while a failed --escalate job is about to retry", (t) => {
    const workspace = useWorkspace(t);
    assert.equal(stillRuns(null), false);
    assert.equal(stillRuns(undefined), false);
    const running = createJobRecord(workspace, "task", { status: "running" });
    assert.equal(stillRuns(findJob(workspace, running.id)), true);
    const failed = createJobRecord(workspace, "task", { status: "failed", pid: process.pid, request: { flags: { escalate: "a/b" } } });
    assert.equal(stillRuns(findJob(workspace, failed.id)), true, "the worker is alive and will retry");
    const dead = createJobRecord(workspace, "task", { status: "failed", pid: 2_147_483_000, request: { flags: { escalate: "a/b" } } });
    assert.equal(stillRuns(findJob(workspace, dead.id)), false);
    const plain = createJobRecord(workspace, "task", { status: "failed", pid: process.pid });
    assert.equal(stillRuns(findJob(workspace, plain.id)), false);
  });
});

describe("blockingWait", () => {
  it("returns no window without --wait", () => {
    assert.equal(blockingWait({}, 100), null);
  });

  it("opens a window of --max-wait seconds, 570 by default and refuses a limit above the Bash limit", () => {
    assert.deepEqual(blockingWait({ wait: true }, 1_000), { startedAt: 1_000, deadline: 1_000 + 570_000 });
    assert.deepEqual(blockingWait({ wait: true, "max-wait": "20" }, 1_000), { startedAt: 1_000, deadline: 21_000 });
    assert.throws(() => blockingWait({ wait: true, "max-wait": "591" }, 0), usageError(/--max-wait/));
    assert.deepEqual(blockingWait({ wait: true, "max-wait": "590" }, 0), { startedAt: 0, deadline: 590_000 });
  });

  it("refuses --max-wait without --wait and --background with --wait, with the message of the command", () => {
    setCommandName("task");
    assert.throws(() => blockingWait({ "max-wait": "5" }, 0), usageError(/--max-wait needs --wait/));
    assert.throws(() => blockingWait({ background: true, wait: true }, 0), usageError(/Use only one of --background and --wait/));
    setCommandName("run");
    assert.throws(() => blockingWait({ background: true, wait: true }, 0), usageError(/run always waits/));
    setCommandName("task");
  });
});

describe("parent report sections", () => {
  const parent = (kind: string, children: unknown[], fields: Partial<ReportJob> = {}): ReportJob =>
    ({ id: "fanout-1", type: kind, status: "completed", parallel: { kind, base: "0123456789abcdef", children }, ...fields }) as ReportJob;
  const render = (job: ReportJob): string | null | undefined | false => {
    const section = listReportSections().find((s) => s.id === "flows-parallel");
    assert.ok(section);
    return section.render(job);
  };

  it("renders nothing for a job without children or without parallel info", () => {
    assert.equal(render({ id: "x", type: "task" } as ReportJob), null);
    assert.equal(render(parent("fanout", [])), null);
  });

  it("shows the table of a fanout with its totals, overlaps, errors and next steps", () => {
    const text = String(render(parent("fanout", [
      entry({ n: 1, jobId: "t1", title: "one | two", status: "completed", files: ["a"], insertions: 2, deletions: 1, costUSD: 0.5, verify: { passed: true }, worktree: { path: "/w", branch: "b" } }),
      entry({ n: 2, jobId: "t2", status: "failed", error: "it broke\nbadly", verify: { passed: false } }),
    ])));
    assert.match(text, /### Tasks \(2\)/);
    assert.match(text, /\| 1 \| one \\\| two \| t1 \| completed \| 1 file\(s\), \+2 -1 \| passed \| \$0\.5000 \| in worktree \|/);
    assert.match(text, /\| 2 \| x \| t2 \| failed \| - \| failed \| - \| - \|/);
    assert.match(text, /Total cost: \$0\.5000 \| Base: 0123456789ab/);
    assert.match(text, /- 2\. t2: it broke/);
    assert.match(text, /`fanout diff fanout-1 \[n\]`/);
  });

  it("names every outcome of an entry", () => {
    const rows = (fields: Partial<Parameters<typeof entry>[0]>) => String(render(parent("fanout", [entry({ status: "completed", ...fields })])));
    assert.match(rows({ picked: true }), /\| picked \|/);
    assert.match(rows({ applied: true }), /\| applied \|/);
    assert.match(rows({ conflicts: ["a.txt"] }), /conflict: a\.txt/);
    assert.match(rows({ discarded: true }), /\| discarded \|/);
    assert.match(rows({ emptyRemoved: true }), /\| no changes \|/);
    assert.match(rows({ worktree: { path: "/w", branch: "b" } }), /\| no changes \|/);
    assert.match(rows({ worktree: { path: "/w", branch: "b" }, files: ["x"] }), /\| in worktree \|/);
    assert.match(rows({ worktree: { path: "/w", branch: "b" }, status: "failed" }), /\| in worktree \|/);
    assert.match(rows({}), /\| completed \| none \| - \| - \| - \|/);
  });

  it("lists files changed by more than one task and shows errors of finished entries only", () => {
    const text = String(render(parent("fanout", [
      entry({ n: 1, jobId: "t1", status: "completed", files: ["same"], overlaps: ["same"], error: "hidden" }),
      entry({ n: 2, jobId: "t2", status: "completed", files: ["same"], overlaps: ["same"], applied: true, error: "shown after apply" }),
    ])));
    assert.match(text, /Files changed by more than one task: same/);
    assert.doesNotMatch(text, /hidden/);
    assert.match(text, /- 2\. t2: shown after apply/);
  });

  it("renders best-of candidates and queued tasks with their own columns", () => {
    const best = String(render(parent("best-of", [entry({ n: 1, jobId: "c1", model: "a/b", label: "ref", tokens: 42, durationMs: 65_000, worktree: { path: "/w", branch: "b" }, files: ["f"] })], { id: "best-1" })));
    assert.match(best, /### Candidates \(1\)/);
    assert.match(best, /\| 1 \| a\/b \| c1 \| pending \| 1 file\(s\), \+0 -0 \| - \| - \| 42 \| 1m 5s \| in worktree \|/);
    assert.match(best, /`best-of pick best-1 <n>`/);
    const labelled = String(render(parent("best-of", [entry({ n: 1, label: "ref" })])));
    assert.match(labelled, /\| 1 \| ref \|/);
    const queue = String(render(parent("queue", [entry({ n: 1, jobId: "q1", durationMs: 1000 })], { id: "queue-1" })));
    assert.match(queue, /### Queued tasks \(1\)/);
    assert.doesNotMatch(queue, /Next:/);
    assert.match(String(render(parent("fanout", [entry({ n: 1 })]))), /Total cost: \$0\.0000 \| Base: 0123456789ab$/m);
  });

  it("omits the base when there is none", () => {
    const job = parent("fanout", [entry({ n: 1 })]);
    const text = String(render({ ...job, parallel: { kind: "fanout", base: null, children: [entry({ n: 1 })] } } as ReportJob));
    assert.doesNotMatch(text, /Base:/);
  });
});
