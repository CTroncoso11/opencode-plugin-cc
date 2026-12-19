import "./server-env.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it, type TestContext } from "node:test";
import { Effect, Exit, Layer } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { layer as queueLayer, queue } from "../../../plugins/opencode/src/core/commands/queue.ts";
import { setCommandName } from "../../../plugins/opencode/src/lib/command-name.ts";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { findJob, workspaceJobs } from "../../../plugins/opencode/src/lib/job-control.ts";
import { queueFile, readQueue } from "../../../plugins/opencode/src/lib/queue.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { jsonField, parseStdout, records, useDataDir } from "../../support.ts";
import { cli, serveV2 } from "../../v2-fixture.mjs";
import { failureOf, type Executed } from "./run.ts";
import { serveFake, useRepo, useWorkspace, waitFor } from "./helpers.ts";

/** Run a queue subcommand in this process, against the live queue services. */
const runQueue = (...argv: string[]): Promise<Executed<number>> => {
  setCommandName("queue");
  return Effect.runPromise(Effect.gen(function* () {
    const exit = yield* Effect.exit(queue(argv));
    return { exit, stdout: (yield* TestConsole.logLines).map(String) };
  }).pipe(Effect.provide(Layer.mergeAll(queueLayer, TestConsole.layer, TestClock.layer()))));
};

const codeOf = (executed: Executed<number>): number => {
  assert.ok(Exit.isSuccess(executed.exit), String(failureOf(executed.exit)?.message));
  return executed.exit.value;
};

const added = (executed: Executed<number>): string => /Queued (\S+) /.exec(executed.stdout[0] ?? "")?.[1] ?? "";

describe("queue add, list, remove and clear", () => {
  it("lists an empty queue as text and as JSON", async (t) => {
    const workspace = useWorkspace(t);
    const text = await runQueue("list", "--cwd", workspace);
    assert.equal(codeOf(text), EXIT.OK);
    assert.deepEqual(text.stdout, ["The OpenCode queue is empty."]);
    const bare = await runQueue("--cwd", workspace);
    assert.deepEqual(bare.stdout, ["The OpenCode queue is empty."], "list is the default action");
    const json = await runQueue("list", "--json", "--cwd", workspace);
    assert.deepEqual(parseStdout(json.stdout), { workspaceRoot: workspace, runner: null, items: [] });
  });

  it("refuses an unknown action, a missing text and a missing item name", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    assert.match(failureOf((await runQueue("frobnicate", "--cwd", workspace)).exit)?.message ?? "", /Unknown queue action "frobnicate"\. Use add, list, remove, clear, run\./);
    assert.match(failureOf((await runQueue("add", "--cwd", workspace)).exit)?.message ?? "", /No task text/);
    assert.match(failureOf((await runQueue("remove", "--cwd", workspace)).exit)?.message ?? "", /Name the queue item to remove/);
    assert.match(failureOf((await runQueue("add", "--isolate", "x", "--cwd", workspace)).exit)?.message ?? "", /--isolate is not supported/);
    assert.equal(readQueue(workspace).items.length, 0);
  });

  it("adds items in order with their position, a title and the prompt from a file", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    const first = await runQueue("add", "--cwd", workspace, "--title", "First | one", "Reply one");
    assert.match(first.stdout[0] ?? "", /^Queued item-\S+ \(position 1\): First \| one$/);
    assert.match(first.stdout[1] ?? "", /^Run the queue with: queue run --cwd /);
    const file = `${workspace}/prompt.txt`;
    fs.writeFileSync(file, "Prompt from a file\nsecond line");
    const second = await runQueue("add", "--cwd", workspace, "--prompt-file", file);
    assert.match(second.stdout[0] ?? "", /\(position 2\): Prompt from a file$/);
    const items = readQueue(workspace).items;
    assert.deepEqual(items.map((item) => item.status), ["queued", "queued"]);
    assert.equal(items[1]?.request["taskText"], "Prompt from a file\nsecond line");

    const listed = await runQueue("list", "--cwd", workspace);
    const table = listed.stdout[0] ?? "";
    assert.match(table, /Runner: not running/);
    assert.match(table, /\| 1 \| item-\S+ \| queued \| First \\\| one \| - \|/);
    const json = parseStdout((await runQueue("list", "--json", "--cwd", workspace)).stdout);
    assert.deepEqual(records(jsonField(JSON.stringify(json), "items")).map((item) => item["title"]), ["First | one", "Prompt from a file"]);
  });

  it("rejects an item whose model the server does not know, and writes nothing", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    const result = await runQueue("add", "--cwd", workspace, "--model", "vendor/not-a-model", "Reply");
    assert.ok(Exit.isFailure(result.exit));
    assert.equal(readQueue(workspace).items.length, 0);
  });

  it("keeps every item when many adds run at once under the queue lock", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) => runQueue("add", "--cwd", workspace, `Task ${index}`)));
    const ids = results.map(added);
    assert.equal(new Set(ids).size, 6);
    const stored = readQueue(workspace).items;
    assert.equal(stored.length, 6);
    assert.deepEqual(stored.map((item) => item.id).sort(), [...ids].sort());
    const positions = results.map((r) => Number(/position (\d+)/.exec(r.stdout[0] ?? "")?.[1])).sort((a, b) => a - b);
    assert.deepEqual(positions, [1, 2, 3, 4, 5, 6], "each add sees the queue the earlier one left");
  });

  it("removes a queued item by id or prefix, and refuses unknown, ambiguous and running items", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    const a = added(await runQueue("add", "--cwd", workspace, "A"));
    const b = added(await runQueue("add", "--cwd", workspace, "B"));
    const gone = await runQueue("remove", a, "--cwd", workspace);
    assert.match(gone.stdout[0] ?? "", /^Removed item-\S+: A$/);
    assert.deepEqual(readQueue(workspace).items.map((item) => item.id), [b]);

    const missing = await runQueue("remove", "item-zzz", "--cwd", workspace);
    assert.equal(failureOf(missing.exit)?._tag, "NotFoundError");
    assert.match(failureOf(missing.exit)?.message ?? "", /No queue item matches "item-zzz"/);
    const ambiguous = await runQueue("remove", "item-", "--cwd", workspace);
    assert.equal(Exit.isSuccess(ambiguous.exit), true, "a single queued item matches its prefix");
    await runQueue("add", "--cwd", workspace, "C");
    await runQueue("add", "--cwd", workspace, "D");
    assert.equal(failureOf((await runQueue("remove", "item-", "--cwd", workspace)).exit)?._tag, "NotFoundError", "an ambiguous prefix matches nothing");
    const [first, second] = readQueue(workspace).items;
    assert.ok(first && second);
    await runQueue("remove", first.id, "--cwd", workspace);
    await runQueue("remove", second.id, "--cwd", workspace);
    await runQueue("add", "--cwd", workspace, "B again");

    const running = readQueue(workspace).items[0];
    assert.ok(running);
    const job = createJobRecord(workspace, "task", { status: "running" });
    const file = queueFile(workspace);
    fs.writeFileSync(file, JSON.stringify({ runner: null, items: [{ ...running, status: "running", jobId: job.id }] }));
    const refused = await runQueue("remove", String(running.id), "--cwd", workspace);
    assert.equal(failureOf(refused.exit)?._tag, "UsageError");
    assert.match(failureOf(refused.exit)?.message ?? "", /is running; only queued items can be removed/);
    assert.equal(readQueue(workspace).items.length, 1, "a refused remove writes nothing");
  });

  it("clears finished items, keeps running ones, and clears queued ones only with --all", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    for (const text of ["one", "two", "three", "four"]) await runQueue("add", "--cwd", workspace, text);
    const running = createJobRecord(workspace, "task", { status: "running" });
    const done = createJobRecord(workspace, "task", { status: "completed" });
    const items = readQueue(workspace).items;
    const file = queueFile(workspace);
    fs.writeFileSync(file, JSON.stringify({ runner: null, items: [
      { ...items[0], status: "running", jobId: running.id },
      { ...items[1], status: "running", jobId: done.id },
      { ...items[2], status: "failed" },
      items[3],
    ] }));
    const finished = await runQueue("clear", "--cwd", workspace);
    assert.match(finished.stdout[0] ?? "", /^Removed 2 item\(s\) from the queue \(finished items only; --all also removes queued items\)\.$/);
    assert.deepEqual(readQueue(workspace).items.map((item) => item.status), ["running", "queued"]);
    const all = await runQueue("clear", "--all", "--cwd", workspace);
    assert.equal(all.stdout[0], "Removed 1 item(s) from the queue.");
    assert.deepEqual(readQueue(workspace).items.map((item) => item.status), ["running"]);
    assert.equal(findJob(workspace, running.id)?.status, "running");
  });

  it("shows the runner of a live queue run, and not a dead one", async (t) => {
    const workspace = useWorkspace(t);
    await serveFake(t);
    await runQueue("add", "--cwd", workspace, "A");
    const runner = createJobRecord(workspace, "queue", { status: "running", pid: process.pid });
    const file = queueFile(workspace);
    fs.writeFileSync(file, JSON.stringify({ ...readQueue(workspace), runner: runner.id }));
    assert.match((await runQueue("list", "--cwd", workspace)).stdout[0] ?? "", new RegExp(`Runner: ${runner.id}`));
    assert.equal(jsonField((await runQueue("list", "--json", "--cwd", workspace)).stdout.join(""), "runner"), runner.id);
    const busy = await runQueue("run", "--cwd", workspace);
    assert.match(busy.stdout[0] ?? "", new RegExp(`The queue runner ${runner.id} is already running; it also takes tasks added later\\.`));
    upsertJob(workspace, { id: runner.id, pid: 2_147_483_000 });
    assert.match((await runQueue("list", "--cwd", workspace)).stdout[0] ?? "", /Runner: not running/);
  });

  it("says nothing is queued, and fails a runner job that does not exist", async (t) => {
    const workspace = useWorkspace(t);
    assert.deepEqual((await runQueue("run", "--cwd", workspace)).stdout, ["Nothing is queued."]);
    assert.match(failureOf((await runQueue("--job-id", "queue-nope", "--cwd", workspace)).exit)?.message ?? "", /No queue runner queue-nope/);
    const task = createJobRecord(workspace, "task", { status: "pending" });
    assert.equal(failureOf((await runQueue("--job-id", task.id, "--cwd", workspace)).exit)?._tag, "UsageError");
    assert.match(failureOf((await runQueue("run", "--max-wait", "0", "--cwd", workspace)).exit)?.message ?? "", /--max-wait/);
  });
});

describe("queue runs", () => {
  const items = (workspace: string): string[] => readQueue(workspace).items.map((item) => item.status);

  /** Start the CLI against a fixture whose n-th prompt fails when `failing` says so. */
  async function setup(t: TestContext, failing: (n: number) => boolean) {
    const repo = await useRepo(t);
    const server = await serveV2(t, { outcome: (n) => (failing(n) ? "failed" : "succeeded") });
    const run = cli(t, server.baseUrl);
    useDataDir(t, run.dataDir);
    for (const text of ["Reply one", "Reply two", "Reply three"]) {
      const out = await run("queue", "add", "--cwd", repo, text);
      assert.equal(out.exitCode, 0, out.stderr);
    }
    return { repo, run, server };
  }

  it("runs the items one after another and never has two running", async (t) => {
    const { repo, run } = await setup(t, () => false);
    let peak = 0;
    const sampler = setInterval(() => {
      peak = Math.max(peak, readQueue(repo).items.filter((item) => item.status === "running").length);
    }, 40);
    t.after(() => clearInterval(sampler));
    const ran = await run("queue", "run", "--wait", "--max-wait", "120", "--cwd", repo);
    clearInterval(sampler);
    assert.equal(ran.exitCode, 0, ran.stderr);
    assert.match(ran.stdout, /Ran 3 queued task\(s\): 3 completed, 0 did not/);
    assert.ok(peak <= 1, `peak ${peak}`);
    assert.deepEqual(items(repo), ["completed", "completed", "completed"]);
    const jobs = readQueue(repo).items.map((item) => item.jobId);
    assert.equal(new Set(jobs).size, 3, "each item has its own job");
    assert.equal(readQueue(repo).runner, null, "the runner releases the queue");
  });

  it("goes on after a failed item and reports the partial failure with exit 1", async (t) => {
    const { repo, run } = await setup(t, (n) => n === 2);
    const ran = await run("queue", "run", "--wait", "--max-wait", "120", "--cwd", repo);
    assert.equal(ran.exitCode, 1, ran.stdout);
    assert.deepEqual(items(repo), ["completed", "failed", "completed"]);
    assert.equal(readQueue(repo).runner, null);
    const runner = workspaceJobs(repo).find((job) => job.type === "queue");
    assert.equal(runner?.status, "failed");
    assert.match(runner?.errorMessage ?? "", /Ran 3 queued task\(s\): 2 completed, 1 did not\./);
  });

  it("stops at the first failure with --stop-on-failure and leaves the rest queued", async (t) => {
    const { repo, run } = await setup(t, (n) => n === 1);
    const ran = await run("queue", "run", "--wait", "--stop-on-failure", "--max-wait", "120", "--cwd", repo);
    assert.equal(ran.exitCode, 1, ran.stdout);
    assert.deepEqual(items(repo), ["failed", "queued", "queued"]);
    assert.equal(readQueue(repo).runner, null);
  });

  it("cancelling the runner stops the item that runs and leaves the others queued", async (t) => {
    const repo = await useRepo(t);
    const gate = Promise.withResolvers<undefined>();
    const server = await serveV2(t, { onPrompt: () => gate.promise });
    t.after(() => gate.resolve(undefined));
    const run = cli(t, server.baseUrl);
    useDataDir(t, run.dataDir);
    for (const text of ["Reply one", "Reply two"]) await run("queue", "add", "--cwd", repo, text);
    const started = await run("queue", "run", "--cwd", repo);
    assert.equal(started.exitCode, 0, started.stderr);
    const runnerId = /queue runner started in background: (\S+)/.exec(started.stdout)?.[1] ?? "";
    await waitFor("an item to run", () => items(repo).includes("running"));
    const cancelled = await run("cancel", runnerId, "--cwd", repo);
    assert.equal(cancelled.exitCode, 0, cancelled.stderr);
    assert.equal(findJob(repo, runnerId)?.status, "cancelled");
    await waitFor("the runner to release the queue", () => readQueue(repo).runner === null);
    await waitFor("no task to run", () => workspaceJobs(repo).every((job) => job.type !== "task" || job.status !== "running"));
    const [first, second] = readQueue(repo).items;
    assert.equal(second?.status, "queued", "the second item never started");
    assert.equal(findJob(repo, first?.jobId ?? "")?.status, "cancelled", "the job of the item that ran was stopped");
    const stopped = workspaceJobs(repo).filter((job) => job.type === "task");
    assert.equal(stopped.length, 1, "only the first item became a task");
    assert.equal(stopped[0]?.status, "cancelled");
  });

  for (const runnerStatus of ["running", "cancelled"]) {
    it(`cancel releases the queue of a ${runnerStatus} runner that was killed before it could`, async (t) => {
      const repo = await useRepo(t);
      const server = await serveV2(t);
      const run = cli(t, server.baseUrl);
      useDataDir(t, run.dataDir);
      for (const text of ["Reply one", "Reply two"]) await run("queue", "add", "--cwd", repo, text);
      const runner = createJobRecord(repo, "queue", { status: runnerStatus });
      const child = createJobRecord(repo, "task", { status: "running", parentJobId: runner.id });
      const [first, second] = readQueue(repo).items;
      fs.writeFileSync(queueFile(repo), JSON.stringify({ runner: runner.id, items: [{ ...first, status: "running", jobId: child.id }, second] }));
      const cancelled = await run("cancel", runner.id, "--cwd", repo);
      assert.equal(cancelled.exitCode, 0, cancelled.stderr);
      assert.equal(readQueue(repo).runner, null);
      assert.deepEqual(items(repo), ["cancelled", "queued"]);
    });
  }

  it("refuses to start a second runner while one runs, and takes tasks added meanwhile", async (t) => {
    const repo = await useRepo(t);
    const gate = Promise.withResolvers<undefined>();
    const server = await serveV2(t, { onPrompt: () => gate.promise });
    t.after(() => gate.resolve(undefined));
    const run = cli(t, server.baseUrl);
    useDataDir(t, run.dataDir);
    await run("queue", "add", "--cwd", repo, "Reply one");
    const started = await run("queue", "run", "--cwd", repo);
    const runnerId = /queue runner started in background: (\S+)/.exec(started.stdout)?.[1] ?? "";
    const second = await run("queue", "run", "--cwd", repo);
    assert.match(second.stdout, new RegExp(`queue runner ${runnerId} is already running`));
    await run("queue", "add", "--cwd", repo, "Reply later");
    gate.resolve(undefined);
    const waited = await run("wait-and-result", runnerId, "--max-wait", "120", "--cwd", repo);
    assert.equal(waited.exitCode, 0, waited.stderr);
    assert.match(waited.stdout, /Ran 2 queued task\(s\)/);
  });
});
