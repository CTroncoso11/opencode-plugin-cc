import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { runCommand } from "../../../plugins/opencode/src/lib/process.ts";
import { field, jsonField, records, useDataDir } from "../../support.ts";
import { cli, serveV2, type CliRunner, type V2Options } from "../../v2-fixture.mjs";
import { sleep, useRepo, writingAgent } from "./helpers.ts";

const jobIn = (text: string, pattern = /(?:Job|Job ID|started(?: in background)?): (\S+)/): string => pattern.exec(text)?.[1] ?? "";
const worktrees = async (repo: string): Promise<number> => (await runCommand("git", ["worktree", "list"], { cwd: repo })).stdout.trim().split("\n").length;

/** The CLI on a fresh repository, with its data folder also this process's. */
async function setup(t: TestContext, server: V2Options = {}, env: Record<string, string> = {}) {
  const repo = await useRepo(t);
  const fixture = await serveV2(t, server);
  const run: CliRunner = cli(t, fixture.baseUrl, env);
  useDataDir(t, run.dataDir);
  return { repo, run, fixture };
}

const childrenOf = async (run: CliRunner, id: string): Promise<Array<Record<string, unknown>>> =>
  records(field(JSON.parse((await run("status", id, "--json")).stdout), "job", "parallel", "children"));

describe("fanout through the CLI", () => {
  it("applies the tasks that completed and fails the parent when one did not", async (t) => {
    const { repo, run } = await setup(t, { onPrompt: writingAgent, outcome: (n) => (n === 2 ? "failed" : "succeeded") });
    const result = await run("fanout", "--cwd", repo, "--concurrency", "1", "--apply", "--max-wait", "120", "--task", "write a.txt=one", "--task", "write b.txt=two");
    assert.equal(result.exitCode, 1, result.stdout);
    assert.match(result.stdout, /1 of 2 tasks did not complete|did not complete/);
    assert.equal(fs.existsSync(path.join(repo, "a.txt")), true, "the completed task was applied");
    assert.equal(fs.existsSync(path.join(repo, "b.txt")), false, "the failed task was not");
    const id = jobIn(result.stdout, /(fanout-\S+)/);
    assert.equal(await worktrees(repo), 2, "the failed task keeps its worktree, with what it wrote");
    assert.equal((await run("fanout", "discard", id, "--cwd", repo)).exitCode, 0);
    assert.equal(await worktrees(repo), 1, "discarding removes it");
  });

  it("keeps the worktree of a task that conflicts with an applied one, until it is discarded", async (t) => {
    const { repo, run } = await setup(t, { onPrompt: (text, request) => {
      const directory = request.directory;
      const match = /^write (\S+)=(.*)$/.exec(text);
      if (match?.[1] && directory) fs.writeFileSync(path.join(directory, match[1]), `${match[2] ?? ""}\n`);
    } });
    const result = await run("fanout", "--cwd", repo, "--concurrency", "1", "--apply", "--max-wait", "120", "--task", "write same.txt=first", "--task", "write same.txt=second");
    assert.equal(result.exitCode, 1, result.stdout);
    assert.match(result.stdout, /could not be applied because of conflicts/);
    assert.equal(fs.readFileSync(path.join(repo, "same.txt"), "utf8"), "first\n");
    assert.equal(await worktrees(repo), 2, "the conflicting task keeps its worktree");

    const id = jobIn(result.stdout, /(fanout-\S+)/);
    assert.ok(id, result.stdout);
    const diff = await run("fanout", "diff", id, "2", "--cwd", repo);
    assert.equal(diff.exitCode, 0, diff.stderr);
    assert.match(diff.stdout, /second/);
    const again = await run("fanout", "apply", id, "--cwd", repo);
    assert.equal(again.exitCode, 1, "a conflict is still a conflict");
    const discarded = await run("fanout", "discard", id, "2", "--cwd", repo);
    assert.equal(discarded.exitCode, 0, discarded.stderr);
    assert.match(discarded.stdout, /Discarded task 2/);
    assert.equal(await worktrees(repo), 1);
    assert.equal((await run("fanout", "apply", id, "--cwd", repo)).stdout.trim(), "Nothing to apply.");
  });

  it("never runs more tasks at once than --concurrency", async (t) => {
    let inFlight = 0;
    let peak = 0;
    const { repo, run } = await setup(t, { onPrompt: async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await sleep(700);
      inFlight -= 1;
    } });
    const tasks = ["one", "two", "three", "four"].flatMap((text) => ["--task", `Reply ${text}`]);
    const result = await run("fanout", "--cwd", repo, "--concurrency", "2", "--max-wait", "180", ...tasks);
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /4 of 4 tasks completed|4 task/);
    assert.ok(peak >= 1 && peak <= 2, `peak ${peak}`);
  });

  it("stops the children when the parent is cancelled, and a follow-up on a running parent is refused with exit 2", async (t) => {
    const { repo, run } = await setup(t, { onPrompt: () => sleep(15_000).then(() => undefined) });
    const started = await run("fanout", "--background", "--cwd", repo, "--task", "Reply one", "--task", "Reply two");
    assert.equal(started.exitCode, 0, started.stderr);
    const id = jobIn(started.stdout);
    await sleep(3500);
    const early = await run("fanout", "apply", id, "--cwd", repo);
    assert.equal(early.exitCode, 2, early.stderr);
    assert.match(early.stderr, /still (running|queued|pending)/);
    const cancelled = await run("cancel", id, "--cwd", repo);
    assert.equal(cancelled.exitCode, 0, cancelled.stderr);
    await sleep(800);
    const statuses = (await childrenOf(run, id)).map((entry) => entry["status"]);
    assert.ok(statuses.every((status) => status === "cancelled" || status === "completed" || status === "failed"), statuses.join());
    assert.equal(jsonField((await run("status", id, "--json")).stdout, "job", "status"), "cancelled");
  });
});

describe("best-of through the CLI", () => {
  const models = ["--models", "vendor/requested,cfg/agent-model"];

  it("fails the parent when no candidate completed, and refuses to pick one", async (t) => {
    const { repo, run } = await setup(t, { outcome: "failed" });
    const result = await run("best-of", "--cwd", repo, ...models, "--max-wait", "120", "Reply");
    assert.equal(result.exitCode, 1, result.stdout);
    assert.match(result.stdout, /No candidate completed|0 of 2 candidates completed/);
    const id = jobIn(result.stdout, /(best-of-\S+)/);
    const pick = await run("best-of", "pick", id, "1", "--cwd", repo);
    assert.equal(pick.exitCode, 3);
    assert.match(pick.stderr, /did not complete \(failed\)/);
    const none = await run("best-of", "pick", id, "--cwd", repo);
    assert.equal(none.exitCode, 3);
    assert.match(none.stderr, /Pick one candidate/);
    const discard = await run("best-of", "discard", id, "--cwd", repo);
    assert.equal(discard.exitCode, 0, discard.stderr);
  });

  it("applies the picked candidate and removes the other worktrees", async (t) => {
    const { repo, run } = await setup(t, { onPrompt: writingAgent });
    const result = await run("best-of", "--cwd", repo, ...models, "--max-wait", "120", "write pick.txt=winner");
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    const id = jobIn(result.stdout, /(best-of-\S+)/);
    assert.equal(await worktrees(repo), 3);
    const picked = await run("best-of", "pick", id, "2", "--cwd", repo);
    assert.equal(picked.exitCode, 0, picked.stderr);
    assert.match(picked.stdout, /Applied candidate 2/);
    assert.equal(fs.readFileSync(path.join(repo, "pick.txt"), "utf8"), "winner\n");
    assert.equal(await worktrees(repo), 1);
    assert.match((await run("result", id, "--cwd", repo)).stdout, /picked/);
  });
});

describe("approvals through the CLI", () => {
  it("lets exactly one of several simultaneous approvals build the plan", async (t) => {
    const { run } = await setup(t, { onPrompt: () => sleep(400).then(() => undefined) });
    const plan = await run("task", "--plan-first", "Plan something small");
    assert.equal(plan.exitCode, 0, plan.stderr);
    const planId = jobIn(plan.stdout, /\*\*Job\*\*: (\S+)|## Job: (\S+)/) || jobIn(plan.stdout, /## Job: (\S+)/);
    assert.ok(planId, plan.stdout);
    const results = await Promise.all([1, 2, 3].map((n) => run("approve", planId, "--background", `note ${n}`)));
    const started = results.filter((result) => result.exitCode === 0);
    const refused = results.filter((result) => result.exitCode === 3);
    assert.equal(started.length, 1, results.map((r) => `${r.exitCode}:${r.stderr}`).join("\n"));
    assert.equal(refused.length, 2);
    for (const result of refused) assert.match(result.stderr, /already approved|in the plan's OpenCode session/);
    const builder = jobIn(started[0]?.stdout ?? "");
    const done = await run("wait-and-result", builder, "--max-wait", "60");
    assert.equal(done.exitCode, 0, done.stderr);
  });
});

describe("verify through the CLI", () => {
  it("fails a task whose verify command times out, and says so in the report", async (t) => {
    const { run } = await setup(t, {}, { OPENCODE_VERIFY_TIMEOUT_MS: "400" });
    const result = await run("task", "--verify", `"${process.execPath.replaceAll("\\", "/")}" -e "setTimeout(()=>{},20000)"`, "Reply once");
    assert.equal(result.exitCode, 1, result.stdout);
    assert.match(result.stdout + result.stderr, /timed out/);
  });

  it("sends the failure back once per retry, then fails with the attempts counted", async (t) => {
    const { run, fixture } = await setup(t);
    const result = await run("task", "--verify", "echo nope; exit 4", "--verify-retries", "2", "Reply once");
    assert.equal(result.exitCode, 1, result.stdout);
    assert.match(result.stdout + result.stderr, /3 attempt\(s\)|failed \(3 attempts\)/);
    const prompts = fixture.calls.filter((call) => call.path.endsWith("/prompt"));
    assert.equal(prompts.length, 3, "the task prompt and two fix-up prompts");
    assert.match(String(field(prompts[2]?.body, "text")), /retry 2 of 2/);
  });

  it("passes after a retry when the command succeeds the second time", async (t) => {
    const { repo, run } = await setup(t, { onPrompt: (text, request) => {
      if (/Verification failed/.test(text) && request.directory) fs.writeFileSync(path.join(request.directory, "fixed.txt"), "ok");
    } });
    const result = await run("task", "--cwd", repo, "--verify", "test -f fixed.txt", "--verify-retries", "2", "Reply once");
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /passed on attempt 2/);
  });
});
