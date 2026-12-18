import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, describe, it, type TestContext } from "node:test";
import { Effect } from "effect";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { field, jsonField, records, useDataDir } from "./support.ts";
import { cli, serveV2, type CliRunner } from "./v2-fixture.mjs";
import { runCommand } from "../plugins/opencode/src/lib/process.ts";
import { parseTasksFile, readTasks } from "../plugins/opencode/src/core/commands/fanout.ts";
import { candidateRefs, distinctCandidates, isFollowUp } from "../plugins/opencode/src/core/commands/best-of.ts";
import {
  statTotals, markOverlaps, forwardedFlags, withTaskOptions, deriveTitle, isApplicable, readEntry, type ParallelEntry,
} from "../plugins/opencode/src/lib/parallel.ts";
import { decodeQueue } from "../plugins/opencode/src/lib/queue.ts";
import { CompanionError } from "../plugins/opencode/src/lib/errors.ts";
import type { StoredJob } from "../plugins/opencode/src/lib/job-control.ts";
import { runVerifyCommand } from "../plugins/opencode/src/lib/verify.ts";
import { extendOptions } from "../plugins/opencode/src/lib/args.ts";

async function gitRepo(t: TestContext): Promise<string> {
  const dir = createTmpDir("opencode-flows");
  t.after(() => cleanupTmpDir(dir));
  for (const args of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "T"], ["config", "core.autocrlf", "false"]]) {
    await runCommand("git", args, { cwd: dir });
  }
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
  await runCommand("git", ["add", "."], { cwd: dir });
  await runCommand("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return fs.realpathSync(dir);
}

// The fixture "agent" follows prompts like "write a.txt=hello" in the
// directory the client works in (the task's worktree).
function writingAgent(text: string, { directory }: { readonly directory: string | undefined }): void {
  const match = /^write (\S+?)=(.*)$/.exec(text);
  if (match?.[1] && directory) fs.writeFileSync(path.join(directory, match[1]), `${match[2] ?? ""}\n`);
}

const jobId = (stdout: string, kind: string): string => new RegExp(`${kind} started(?: in background)?: (\\S+)`).exec(stdout)?.[1] ?? "";
const statusOf = async (run: CliRunner, id: string): Promise<unknown> => jsonField((await run("status", id, "--json")).stdout, "job");
const worktreeCount = async (repo: string): Promise<number> =>
  (await runCommand("git", ["worktree", "list"], { cwd: repo })).stdout.trim().split("\n").length;

const BLANK: ParallelEntry = {
  n: 0, jobId: "task-x", label: "x", title: "x", model: null, status: "pending", files: [], insertions: 0, deletions: 0,
  costUSD: null, tokens: null, durationMs: null, verify: null, overlaps: [], applied: null, conflicts: [], discarded: false,
  error: null, worktree: null,
};
const entry = (fields: Partial<ParallelEntry>): ParallelEntry => ({ ...BLANK, ...fields });
const WORKTREE = { path: "/wt", branch: "opencode/x" };

/** A job record that must exist. */
function stored(job: StoredJob | null): StoredJob {
  assert.ok(job, "the job exists");
  return job;
}

describe("parallel helpers", () => {
  it("reads tasks from JSON lists, objects and --- blocks", () => {
    assert.deepEqual(parseTasksFile('["a", {"prompt": " b ", "title": "B", "model": "x/y"}]'), [
      { prompt: "a" }, { prompt: "b", title: "B", model: "x/y", agent: undefined },
    ]);
    assert.deepEqual(parseTasksFile("first\nline two\n---\nsecond\n----\n\n"), [{ prompt: "first\nline two" }, { prompt: "second" }]);
    assert.throws(() => parseTasksFile('[{"title": "no prompt"}]'), /needs a "prompt"/);
    assert.throws(() => parseTasksFile("[{oops"), /not valid JSON/);
    assert.throws(() => parseTasksFile("[oops", { json: true }), /not valid JSON/);
    assert.throws(() => parseTasksFile('{"prompt": "a"}'), /must be a list/);
    assert.deepEqual(parseTasksFile("[ui] fix the button\n---\n[api] add a route"), [
      { prompt: "[ui] fix the button" }, { prompt: "[api] add a route" },
    ]);
    assert.throws(() => readTasks({}), /No tasks/);
    assert.throws(() => readTasks({ task: Array<string>(17).fill("x") }), /At most 16/);
  });

  it("checks best-of candidates", () => {
    assert.deepEqual(candidateRefs(["a/b,c/d", "fast", "a/b"]), ["a/b", "c/d", "fast"]);
    assert.throws(() => candidateRefs(["a/b"]), /2 to 5/);
    assert.throws(() => candidateRefs(["a,b,c,d,e,f"]), /2 to 5/);
    const spec = (label: string, model: string) => ({ label, request: { model } });
    assert.throws(() => distinctCandidates([spec("cheap", "x/y"), spec("x/y", "x/y")]), /"cheap" and "x\/y" are the same model/);
    assert.equal(distinctCandidates([spec("a", "x/y"), spec("b", "x/z")]).length, 2);
    assert.equal(isFollowUp(["pick", "best-of-1", "2"], {}), true);
    assert.equal(isFollowUp(["pick", "best-of", "1"], { models: ["a,b"] }), true, "a mistyped id is not a prompt");
    assert.equal(isFollowUp(["pick", "the", "best", "name"], { models: ["a,b"] }), false);
    assert.equal(isFollowUp(["diff", "best-of-1"], { models: ["a,b"], "prompt-file": "p.md" }), false);
  });

  it("reads one task from --prompt-file", (t) => {
    const dir = createTmpDir("fanout-prompt");
    t.after(() => cleanupTmpDir(dir));
    const file = path.join(dir, "p.md");
    fs.writeFileSync(file, "From the file\n");
    assert.deepEqual(readTasks({ task: ["a"], "prompt-file": file }), [{ prompt: "a" }, { prompt: "From the file" }]);
  });

  it("stops a timed-out shell command and the processes it started", async () => {
    const started = Date.now();
    const node = process.execPath.replace(/\\/g, "/");
    const result = await runVerifyCommand(`"${node}" -e "setTimeout(() => {}, 30000)"`, { cwd: process.cwd(), timeoutMs: 500 });
    assert.equal(result.timedOut, true);
    assert.equal(result.passed, false);
    assert.match(result.output, /Timed out after/);
    assert.ok(Date.now() - started < 15_000, "the command was killed, not waited for");
  });

  it("sums diff stats, finds overlapping files and derives titles", () => {
    assert.deepEqual(statTotals(" a | 2 +-\n 2 files changed, 5 insertions(+), 1 deletion(-)"), { insertions: 5, deletions: 1 });
    assert.deepEqual(statTotals(" 1 file changed, 1 deletion(-)"), { insertions: 0, deletions: 1 });
    assert.deepEqual(statTotals(null), { insertions: 0, deletions: 0 });
    const entries = markOverlaps([
      entry({ n: 1, status: "completed", files: ["a", "b"] }),
      entry({ n: 2, status: "completed", files: ["b"] }),
      entry({ n: 3, status: "failed", files: ["a"] }),
    ]);
    assert.deepEqual(entries.map((e) => e.overlaps), [["b"], ["b"], []]);
    assert.equal(deriveTitle("\n  Fix the parser\nmore", "x"), "Fix the parser");
    assert.equal(deriveTitle("", "fallback"), "fallback");
    assert.equal(deriveTitle("y".repeat(80), "x").length, 60);
    assert.equal(isApplicable(entry({ status: "completed", worktree: WORKTREE, files: ["a"] })), true);
    assert.equal(isApplicable(entry({ status: "completed", worktree: WORKTREE, files: ["a"], applied: true })), false);
  });

  it("keeps the fields it does not know when it reads entries and queue items", () => {
    const stored = { n: 1, jobId: "task-1", status: "completed", extra: { by: "pack" }, verify: { passed: true, command: "npm test" } };
    assert.deepEqual(field(readEntry(stored), "extra"), { by: "pack" });
    assert.equal(field(readEntry(stored), "verify", "command"), "npm test");
    assert.equal(readEntry({ ...stored, picked: "yes" })?.picked, undefined);
    const queue = decodeQueue({ version: 2, runner: null, items: [{ id: "item-1", title: "One", request: {}, status: "queued", note: "kept" }] });
    assert.equal(field(queue, "version"), 2);
    assert.equal(field(queue.items[0], "note"), "kept");
  });

  it("accepts the task's own and added options, and forwards only task flags", () => {
    extendOptions("task", { valueOptions: ["max-cost"] });
    const schema = withTaskOptions({ valueOptions: ["model", "resume-job"], booleanOptions: ["wait", "background"] }, {
      valueOptions: ["base"], booleanOptions: ["background"],
    });
    assert.deepEqual(schema.valueOptions, ["model", "max-cost", "base"]);
    assert.deepEqual(schema.booleanOptions, ["background"]);
    assert.deepEqual(forwardedFlags({ model: "a/b", "max-cost": "1", verify: "npm test", background: true, base: "HEAD", task: ["x"], cwd: "/r" }), {
      model: "a/b", "max-cost": "1", verify: "npm test",
    });
  });
});

test("fanout runs isolated tasks in parallel, reports them and applies them on request", async (t) => {
  const { baseUrl } = await serveV2(t, { onPrompt: writingAgent });
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);

  const started = await run("fanout", "--cwd", repo, "--task", "write one.txt=1", "--task", "write two.txt=2", "--title", "Two files");
  assert.equal(started.exitCode, 0, started.stderr);
  const id = jobId(started.stdout, "fanout");
  assert.match(id, /^fanout-/);
  assert.match(started.stdout, /### Tasks \(2\)/);
  assert.match(started.stdout, /\| 1 \| write one\.txt=1 \| task-\S+ \| completed \| 1 file\(s\), \+1 -0 \| - \| \$0\.0000 \| in worktree \|/);
  assert.match(started.stdout, /fanout apply fanout-/);
  assert.equal(fs.existsSync(path.join(repo, "one.txt")), false, "nothing is applied without --apply");
  assert.match(started.stdout, /- \*\*Files Changed\*\*: none/);

  const parent = await statusOf(run, id);
  assert.equal(field(parent, "type"), "fanout");
  assert.equal(field(parent, "status"), "completed");

  const diff = await run("fanout", "diff", id, "2", "--cwd", repo);
  assert.equal(diff.exitCode, 0, diff.stderr);
  assert.match(diff.stdout, /two\.txt/);
  assert.match(diff.stdout, /\+2/);

  const applied = await run("fanout", "apply", id, "--cwd", repo);
  assert.equal(applied.exitCode, 0, applied.stderr);
  assert.match(applied.stdout, /Applied task 1 .*1 file\(s\)/);
  assert.equal(fs.readFileSync(path.join(repo, "one.txt"), "utf8"), "1\n");
  assert.equal(fs.readFileSync(path.join(repo, "two.txt"), "utf8"), "2\n");
  const branches = await runCommand("git", ["branch", "--list", "opencode/*"], { cwd: repo });
  assert.equal(branches.stdout.trim(), "", "applied worktrees and branches are removed");

  const report = await run("result", id);
  assert.match(report.stdout, /- \*\*Files Changed\*\*: 2 file\(s\)/);
  assert.match(report.stdout, /\| applied \|/);
  assert.equal((await run("fanout", "apply", id, "--cwd", repo)).stdout.trim(), "Nothing to apply.");
});

test("fanout --apply applies in order, keeps a conflicting task and does not apply a failed verify", async (t) => {
  const { baseUrl } = await serveV2(t, { onPrompt: writingAgent });
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);
  const tasksFile = path.join(run.dataDir, "tasks.json");
  fs.writeFileSync(tasksFile, JSON.stringify([
    { prompt: "write same.txt=first", title: "First" },
    { prompt: "write same.txt=second", title: "Second" },
  ]));

  const result = await run("fanout", "--cwd", repo, "--tasks-file", tasksFile, "--apply", "--verify", "exit 0");
  assert.equal(result.exitCode, 1, "a conflict fails the fanout");
  assert.match(result.stdout, /Files changed by more than one task: same\.txt/);
  assert.match(result.stdout, /\| 1 \| First \| .* \| passed \| .* \| applied \|/);
  assert.match(result.stdout, /\| 2 \| Second \| .* \| conflict: same\.txt \|/);
  assert.match(result.stderr, /could not be applied because of conflicts/);
  assert.equal(fs.readFileSync(path.join(repo, "same.txt"), "utf8"), "first\n");

  const discarded = await run("fanout", "discard", fanoutId(result.stdout), "--cwd", repo);
  assert.equal(discarded.exitCode, 0, discarded.stderr);
  assert.match(discarded.stdout, /Discarded task 2/);

  const failing = await run("fanout", "--cwd", repo, "--task", "write v.txt=1", "--apply", "--verify", "exit 3");
  assert.equal(failing.exitCode, 1, "a failed verify fails the task, as in task --verify");
  assert.match(failing.stdout, /Verify failed after 1 attempt/);
  assert.match(failing.stdout, /\| failed \|/);
  assert.equal(fs.existsSync(path.join(repo, "v.txt")), false);
});

function fanoutId(stdout: string): string {
  return /## Job: (fanout-\S+)/.exec(stdout)?.[1] ?? "";
}

test("fanout --background runs in a detached coordinator", async (t) => {
  const { baseUrl } = await serveV2(t, { onPrompt: writingAgent });
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);
  const started = await run("fanout", "--background", "--cwd", repo, "--task", "write a.txt=a", "--task", "write b.txt=b");
  assert.equal(started.exitCode, 0, started.stderr);
  const id = jobId(started.stdout, "fanout");
  assert.match(started.stdout, /wait-and-result fanout-/);
  const waited = await run("wait-and-result", id, "--max-wait", "60");
  assert.equal(waited.exitCode, 0, waited.stderr);
  assert.match(waited.stdout, /2 of 2 tasks completed/);
  assert.match(waited.stdout, /### Tasks \(2\)/);
});

test("fanout and best-of reject bad input before any job starts", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);
  assert.equal((await run("fanout", "--cwd", repo)).exitCode, 3);
  assert.equal((await run("fanout", "--cwd", repo, "go")).exitCode, 3);
  assert.equal((await run("fanout", "--cwd", repo, "--task", "x", "--resume-last")).exitCode, 3);
  const outside = createTmpDir("no-git");
  t.after(() => cleanupTmpDir(outside));
  const noGit = await run("fanout", "--cwd", outside, "--task", "x");
  assert.equal(noGit.exitCode, 3);
  assert.match(noGit.stderr, /git worktree/);
  assert.equal((await run("best-of", "--cwd", repo, "--models", "vendor/requested", "task")).exitCode, 3);
  const badModel = await run("best-of", "--cwd", repo, "--models", "vendor/requested,vendor/missing", "task");
  assert.equal(badModel.exitCode, 3);
  assert.equal(records(jsonField((await run("status", "--json", "--all", "--cwd", repo)).stdout, "recent")).length, 0);
});

test("best-of runs one task on several models and applies the picked candidate", async (t) => {
  const { baseUrl, calls } = await serveV2(t, { onPrompt: writingAgent });
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);
  const prompt = path.join(run.dataDir, "prompt.md");
  fs.writeFileSync(prompt, "write answer.txt=42");

  const result = await run("best-of", "--cwd", repo, "--models", "vendor/requested,cfg/agent-model", "--prompt-file", prompt, "--verify", "exit 0");
  assert.equal(result.exitCode, 0, result.stderr);
  const id = jobId(result.stdout, "best-of");
  assert.match(result.stdout, /### Candidates \(2\)/);
  assert.doesNotMatch(result.stdout, /- \*\*Model\*\*: agent default/);
  assert.match(result.stdout, /\| # \| Model \| Job \| Status \| Changes \| Verify \| Cost \| Tokens \| Duration \| Result \|/);
  assert.match(result.stdout, /\| 1 \| \S+ \| task-\S+ \| completed \| 1 file\(s\), \+1 -0 \| passed \|/);
  assert.match(result.stdout, /best-of pick best-of-/);
  const switched = calls.filter((c) => c.path.endsWith("/model") && c.method === "POST").map((c) => String(field(c.body, "model", "providerID"))).sort();
  assert.deepEqual(switched, ["cfg", "vendor"]);

  const picked = await run("best-of", "pick", id, "2", "--cwd", repo);
  assert.equal(picked.exitCode, 0, picked.stderr);
  assert.match(picked.stdout, /Applied candidate 2/);
  assert.equal(fs.readFileSync(path.join(repo, "answer.txt"), "utf8"), "42\n");
  assert.equal(await worktreeCount(repo), 1);
  const report = await run("result", id);
  assert.match(report.stdout, /\| picked \|/);
  assert.match(report.stdout, /\| discarded \|/);
  assert.equal((await run("best-of", "pick", id, "7", "--cwd", repo)).exitCode, 3);
});

test("queue runs queued tasks one after another", async (t) => {
  const order: string[] = [];
  const { baseUrl } = await serveV2(t, { onPrompt: (text) => order.push(text) });
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);

  assert.equal((await run("queue", "remove", "item-none", "--cwd", repo)).exitCode, 4);
  assert.ok(!fs.readdirSync(run.dataDir, { recursive: true }).some((name) => String(name).endsWith("queue.json")), "a failed remove writes no queue file");
  assert.match((await run("queue", "list", "--cwd", repo)).stdout, /empty/);
  const first = await run("queue", "add", "--cwd", repo, "--title", "First", "Reply one");
  assert.equal(first.exitCode, 0, first.stderr);
  assert.match(first.stdout, /Queued item-\S+ \(position 1\): First/);
  await run("queue", "add", "--cwd", repo, "Reply two");
  const extra = await run("queue", "add", "--cwd", repo, "Reply three");
  const extraId = /Queued (item-\S+)/.exec(extra.stdout)?.[1] ?? "";
  assert.equal((await run("queue", "remove", extraId, "--cwd", repo)).exitCode, 0);
  assert.equal((await run("queue", "remove", "item-none", "--cwd", repo)).exitCode, 4);

  const listed: unknown = JSON.parse((await run("queue", "list", "--json", "--cwd", repo)).stdout);
  const listedItems = records(field(listed, "items"));
  assert.deepEqual(listedItems.map((i) => [i["title"], i["status"]]), [["First", "queued"], ["Reply two", "queued"]]);
  assert.equal(field(listed, "runner"), null);
  assert.equal("request" in (listedItems[0] ?? {}), false, "the prompt is not listed");

  const ran = await run("queue", "run", "--wait", "--cwd", repo);
  assert.equal(ran.exitCode, 0, ran.stderr);
  assert.match(ran.stdout, /Ran 2 queued task\(s\): 2 completed, 0 did not/);
  assert.match(ran.stdout, /### Queued tasks \(2\)/);
  assert.deepEqual(order, ["Reply one", "Reply two"]);

  const after = records(jsonField((await run("queue", "list", "--json", "--cwd", repo)).stdout, "items"));
  assert.deepEqual(after.map((i) => i["status"]), ["completed", "completed"]);
  const child = await statusOf(run, String(after[0]?.["jobId"]));
  assert.equal(field(child, "status"), "completed");
  assert.match((await run("queue", "run", "--cwd", repo)).stdout, /Nothing is queued/);
  assert.match((await run("queue", "clear", "--cwd", repo)).stdout, /Removed 2 item/);
  assert.equal((await run("queue", "frobnicate", "--cwd", repo)).exitCode, 3);
});

test("queue run starts a detached runner", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);
  await run("queue", "add", "--cwd", repo, "Reply one");
  const started = await run("queue", "run", "--cwd", repo);
  assert.equal(started.exitCode, 0, started.stderr);
  const id = /queue runner started in background: (\S+)/.exec(started.stdout)?.[1] ?? "";
  const waited = await run("wait-and-result", id, "--max-wait", "60");
  assert.equal(waited.exitCode, 0, waited.stderr);
  assert.match(waited.stdout, /Ran 1 queued task/);
});

test("cancel also cancels the active jobs a parent started; the poller fails a job whose worker died", async (t) => {
  useDataDir(t, createTmpDir("opencode-cancel"));
  const workspace = createTmpDir("cancel-ws");
  t.after(() => cleanupTmpDir(workspace));
  const { createJobRecord } = await import("../plugins/opencode/src/lib/tracked-jobs.ts");
  const { findJob } = await import("../plugins/opencode/src/lib/job-control.ts");
  const { upsertJob } = await import("../plugins/opencode/src/lib/state.ts");
  const { cancel, layer } = await import("../plugins/opencode/src/core/job-cancel.ts");
  const { jobPoller, layer: waitLayer } = await import("../plugins/opencode/src/core/job-wait.ts");

  const parent = createJobRecord(workspace, "fanout", { status: "running" });
  const child = createJobRecord(workspace, "task", { status: "pending", parentJobId: parent.id });
  const grandchild = createJobRecord(workspace, "task", { status: "queued", parentJobId: child.id });
  const done = createJobRecord(workspace, "task", { status: "completed", parentJobId: parent.id });
  const other = createJobRecord(workspace, "task", { status: "running" });
  const cancelled = await Effect.runPromise(cancel(workspace, stored(findJob(workspace, parent.id))).pipe(Effect.provide(layer)));
  assert.deepEqual(cancelled, [parent.id, child.id, grandchild.id]);
  assert.equal(findJob(workspace, child.id)?.status, "cancelled");
  assert.match(findJob(workspace, child.id)?.errorMessage ?? "", /Parent job fanout-/);
  assert.equal(findJob(workspace, done.id)?.status, "completed");
  assert.equal(findJob(workspace, other.id)?.status, "running");

  const exited = await runCommand(process.execPath, ["-e", "console.log(process.pid)"]);
  upsertJob(workspace, { id: other.id, pid: Number(exited.stdout.trim()) });
  const polled = await Effect.runPromise(Effect.flatMap(jobPoller(workspace), (poll) => poll(other.id)).pipe(Effect.provide(waitLayer)));
  assert.equal(polled?.status, "failed");
  assert.match(polled?.errorMessage ?? "", /worker exited/);
});

test("a foreground fanout stops waiting at --max-wait; cancel keeps the report and the worktrees true", async (t) => {
  const { baseUrl } = await serveV2(t, { active: true });
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);

  const started = await run("fanout", "--cwd", repo, "--task", "first", "--task", "second", "--max-wait", "2");
  assert.equal(started.exitCode, 2, started.stderr);
  const id = jobId(started.stdout, "fanout");
  const waiting: unknown = JSON.parse(started.stdout.trim().split("\n").pop() ?? "");
  assert.equal(field(waiting, "status"), "running");
  assert.match(String(field(waiting, "next")), new RegExp(`wait-and-result ${id} --cwd`));
  assert.equal(field(await statusOf(run, id), "status"), "running", "the coordinator runs on after the foreground wait");

  assert.deepEqual(field(await statusOf(run, id), "filesChanged"), { files: [], stat: null }, "nothing is applied yet");

  const cancelled = await run("cancel", id);
  assert.equal(cancelled.exitCode, 0, cancelled.stderr);
  assert.match(cancelled.stdout, /Also cancelled: task-/);
  assert.match(cancelled.stdout, new RegExp(`fanout discard ${id}`));

  const report = await run("result", id);
  assert.match(report.stdout, /\| 1 \| first \| task-\S+ \| cancelled \|/);
  assert.match(report.stdout, /\| 2 \| second \| task-\S+ \| cancelled \|/);
  assert.match(report.stdout, /Next: `fanout diff/);

  const discarded = await run("fanout", "discard", id, "--cwd", repo);
  assert.equal(discarded.exitCode, 0, discarded.stderr);
  assert.match(discarded.stdout, /Discarded task 1, task 2/);
  assert.equal(await worktreeCount(repo), 1);
  assert.equal((await runCommand("git", ["branch", "--list", "opencode/*"], { cwd: repo })).stdout.trim(), "");
});

test("--setup prepares each worktree before its task; a failed setup fails the task", async (t) => {
  const { baseUrl } = await serveV2(t, { onPrompt: writingAgent });
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);
  fs.writeFileSync(path.join(repo, ".gitignore"), "deps/\n");
  await runCommand("git", ["add", "."], { cwd: repo });
  await runCommand("git", ["commit", "-q", "-m", "ignore deps"], { cwd: repo });
  const node = `"${process.execPath}"`;

  const prepared = await run("fanout", "--cwd", repo, "--task", "write a.txt=1",
    "--setup", `${node} -e "require('fs').mkdirSync('deps')"`,
    "--verify", `${node} -e "require('fs').accessSync('deps')"`, "--apply");
  assert.equal(prepared.exitCode, 0, prepared.stdout + prepared.stderr);
  assert.match(prepared.stdout, /\| 1 \| write a\.txt=1 \| .* \| passed \| .* \| applied \|/);
  assert.equal(fs.existsSync(path.join(repo, "deps")), false, "ignored setup output is not applied");

  const broken = await run("fanout", "--cwd", repo, "--task", "write b.txt=1", "--setup", "exit 4");
  assert.equal(broken.exitCode, 1);
  assert.match(broken.stdout, /The setup command failed \(exit 4\)/);
});

test("follow-ups wait for running children; cancel stops them; child tasks are not resume candidates", async (t) => {
  useDataDir(t, createTmpDir("opencode-children"));
  const workspace = createTmpDir("children-ws");
  t.after(() => cleanupTmpDir(workspace));
  const { createJobRecord } = await import("../plugins/opencode/src/lib/tracked-jobs.ts");
  const { findJob, latestTaskSession, workspaceJobs } = await import("../plugins/opencode/src/lib/job-control.ts");
  const { cancelChildren, layer } = await import("../plugins/opencode/src/core/job-cancel.ts");
  const { requireParent } = await import("../plugins/opencode/src/lib/parallel.ts");

  const own = createJobRecord(workspace, "task", { status: "completed", opencodeSessionId: "ses_own" });
  const parent = createJobRecord(workspace, "fanout", { status: "failed" });
  const child = createJobRecord(workspace, "task", { status: "running", parentJobId: parent.id, opencodeSessionId: "ses_child" });
  assert.throws(() => requireParent(parent.id, workspace, "fanout"), (err) => err instanceof CompanionError && err.exitCode === 2 && err.message.includes(child.id));
  assert.equal(latestTaskSession(workspaceJobs(workspace), undefined)?.id, own.id);

  assert.deepEqual(await Effect.runPromise(cancelChildren(workspace, parent.id).pipe(Effect.provide(layer))), [child.id]);
  assert.equal(findJob(workspace, child.id)?.status, "cancelled");
  assert.equal(requireParent(parent.id, workspace, "fanout").job.id, parent.id);
});

test("best-of reads a mistyped follow-up as an error, not as a new prompt", async (t) => {
  const { baseUrl, calls } = await serveV2(t);
  const run = cli(t, baseUrl);
  const repo = await gitRepo(t);
  const result = await run("best-of", "pick", "best-of", "1", "--models", "vendor/requested,cfg/agent-model", "--cwd", repo);
  assert.equal(result.exitCode, 4);
  assert.match(result.stderr, /No job found/);
  assert.equal(calls.filter((c) => c.path.endsWith("/prompt")).length, 0);
});

test("fanout explains a folder that is not a repository or has no commits", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  const outside = createTmpDir("no-git");
  t.after(() => cleanupTmpDir(outside));
  assert.match((await run("fanout", "--cwd", outside, "--task", "x")).stderr, /is not a git repository/);
  const empty = createTmpDir("empty-git");
  t.after(() => cleanupTmpDir(empty));
  await runCommand("git", ["init", "-q"], { cwd: empty });
  const noCommits = await run("fanout", "--cwd", empty, "--task", "x");
  assert.equal(noCommits.exitCode, 3);
  assert.match(noCommits.stderr, /has no commits yet/);
});
