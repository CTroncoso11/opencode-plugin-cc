// Live E2E: failure paths and concurrency against the real server, plus the ship-task command flow.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { expectCode, jobId, LIVE, LIVE_TIMEOUT_MS, MODEL, readRepoFile, repoFileExists, runLauncher, sandbox, waitFor, type Sandbox } from "./live-support.ts";

const FLAGS = ["--model", MODEL];
const MISSING_MODEL = "nonexistent/model-x";
const WORD = (file: string, word: string): string => `Create a file named ${file} containing exactly the word ${word}. Reply with the word done.`;
const FAILING_CHECK = ["--verify", "node -e \"process.exit(1)\"", "--verify-retries", "0"];

const hook = (sb: Sandbox, entry: string, stdin: string) => runLauncher([`${entry}.mjs`], sb.dataDir, { cwd: sb.repo, stdin });

describe("live E2E: unknown model", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS }, () => {
  it("is refused before any job starts, by every command that takes a model", async (t) => {
    const sb = await sandbox(t, "no-model");
    const tasks = path.join(sb.dataDir, "tasks.json");
    fs.writeFileSync(tasks, JSON.stringify([{ title: "A", prompt: "Say done.", model: MISSING_MODEL }]));
    for (const args of [
      ["task", "--wait", "--model", MISSING_MODEL, "Say done."],
      ["queue", "add", "--model", MISSING_MODEL, "Say done."],
      ["fanout", "--tasks-file", tasks, ...FLAGS],
      ["best-of", "--models", `${MODEL},${MISSING_MODEL}`, "Say done."],
      ["review", "--model", MISSING_MODEL],
    ]) {
      const result = await sb.run(args);
      assert.equal(result.code, 3, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /Unknown (model|provider)/, args.join(" "));
    }
    assert.match(expectCode(await sb.run(["status"]), 0), /No OpenCode jobs/);
    assert.match(expectCode(await sb.run(["queue", "list"]), 0), /queue is empty/);
  });
});

describe("live E2E: queue with a failing task", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("keeps going after a failure, and stops early with --stop-on-failure", async (t) => {
    const sb = await sandbox(t, "queue-fail");
    expectCode(await sb.run(["queue", "add", "--title", "bad", ...FLAGS, ...FAILING_CHECK, WORD("bad.txt", "bad")]), 0);
    expectCode(await sb.run(["queue", "add", "--title", "good", ...FLAGS, WORD("good.txt", "good")]), 0);
    const all = await sb.run(["queue", "run", "--wait"]);
    assert.equal(all.code, 1, all.stdout + all.stderr);
    assert.match(all.stdout, /1 completed, 1 did not/);
    assert.equal(repoFileExists(sb, "good.txt"), true);
    const listed = expectCode(await sb.run(["queue", "list"]), 0);
    assert.match(listed, /failed/);
    assert.match(listed, /completed/);

    expectCode(await sb.run(["queue", "clear", "--all"]), 0);
    expectCode(await sb.run(["queue", "add", "--title", "bad", ...FLAGS, ...FAILING_CHECK, WORD("bad2.txt", "bad")]), 0);
    expectCode(await sb.run(["queue", "add", "--title", "later", ...FLAGS, WORD("later.txt", "later")]), 0);
    const stopped = await sb.run(["queue", "run", "--wait", "--stop-on-failure"]);
    assert.equal(stopped.code, 1, stopped.stdout + stopped.stderr);
    assert.equal(repoFileExists(sb, "later.txt"), false, "the task after the failure never ran");
    assert.match(expectCode(await sb.run(["queue", "list"]), 0), /queued/);
  });
});

describe("live E2E: two jobs at once", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("runs two background tasks in one repository without losing either", async (t) => {
    const sb = await sandbox(t, "two-jobs");
    const [a, b] = await Promise.all([
      sb.run(["task", "--background", ...FLAGS, WORD("one.txt", "one")]),
      sb.run(["task", "--background", ...FLAGS, WORD("two.txt", "two")]),
    ]);
    const ids = [jobId(expectCode(a, 0)), jobId(expectCode(b, 0))];
    assert.notEqual(ids[0], ids[1]);
    let isolated = 0;
    for (const id of ids) {
      const done = await sb.run(["wait-and-result", id, "--max-wait", "300"]);
      assert.equal(done.code, 0, done.stdout + done.stderr);
      if (!/### Isolated Worktree/.test(done.stdout)) continue;
      isolated += 1;
      expectCode(await sb.run(["apply", id]), 0);
    }
    assert.ok(isolated <= 1, "--isolation auto keeps the first writer in place and moves only the other one");
    assert.equal(repoFileExists(sb, "one.txt"), true);
    assert.equal(repoFileExists(sb, "two.txt"), true);
    const status = expectCode(await sb.run(["status", "--status", "finished"]), 0);
    for (const id of ids) assert.ok(status.includes(id), `${id} is listed`);
  });

  it("keeps the jobs of two repositories apart", async (t) => {
    const one = await sandbox(t, "repo-one");
    const two = await sandbox(t, "repo-two");
    const [a, b] = await Promise.all([
      one.run(["task", "--wait", ...FLAGS, WORD("only-one.txt", "one")]),
      runLauncher(["task", "--wait", ...FLAGS, WORD("only-two.txt", "two"), "--cwd", two.repo], one.dataDir),
    ]);
    expectCode(a, 0);
    expectCode(b, 0);
    assert.equal(repoFileExists(one, "only-two.txt"), false);
    assert.equal(repoFileExists(two, "only-one.txt"), false);
    assert.equal(repoFileExists(two, "only-two.txt"), true);
  });
});

describe("live E2E: CRLF files", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("reviews and isolates a task in a repository that converts line endings", async (t) => {
    const sb = await sandbox(t, "crlf", { "notes.txt": "one\r\ntwo\r\n" }, { "core.autocrlf": "true" });
    fs.appendFileSync(path.join(sb.repo, "notes.txt"), "three\r\n");
    const review = await sb.run(["review", "--scope", "working-tree", ...FLAGS]);
    assert.ok(review.code === 0 || review.code === 1, review.stdout + review.stderr);
    assert.match(review.stdout, /notes\.txt|Review/);

    const first = expectCode(await sb.run(["task", "--wait", "--isolate", ...FLAGS, WORD("crlf-new.txt", "crlf")]), 0);
    expectCode(await sb.run(["apply", jobId(first)]), 0);
    assert.match(readRepoFile(sb, "crlf-new.txt"), /crlf/);
    assert.equal(readRepoFile(sb, "notes.txt"), "one\r\ntwo\r\nthree\r\n", "the user's own edit is untouched");
  });
});

describe("live E2E: ship-task flow", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 3 }, () => {
  it("builds in a worktree from a prompt file, verifies, reviews the worktree and applies", async (t) => {
    const sb = await sandbox(t, "ship");
    const promptFile = path.join(sb.dataDir, "ship-task-plan.md");
    fs.writeFileSync(promptFile, WORD("shipped.txt", "shipped"));
    const started = expectCode(await sb.run([
      "task", "--background", "--isolate", ...FLAGS, "--title", "ship", "--verify", "node -e \"require('fs').readFileSync('shipped.txt')\"", "--verify-retries", "1", "--prompt-file", promptFile,
    ]), 0);
    const id = jobId(started);
    const report = expectCode(await sb.run(["wait-and-result", id, "--max-wait", "300"]), 0);
    assert.match(report, /Isolated Worktree/);
    const worktree = /- \*\*Path\*\*: (.+)/.exec(report)?.[1]?.trim();
    assert.ok(worktree, `a worktree path is in the report:\n${report}`);
    assert.equal(repoFileExists(sb, "shipped.txt"), false);
    const status = await waitFor(async () => {
      const text = expectCode(await sb.run(["status", id]), 0);
      return /completed/.test(text) ? text : undefined;
    }, "the job to show as completed");
    assert.ok(status.includes(id));
    const review = await sb.run(["review", "--wait", "--scope", "working-tree", ...FLAGS], { cwd: worktree });
    assert.ok(review.code === 0 || review.code === 1, review.stdout + review.stderr);
    expectCode(await sb.run(["apply", id]), 0);
    assert.match(readRepoFile(sb, "shipped.txt"), /shipped/);
  });
});

describe("live E2E: hook input", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS }, () => {
  it("never blocks a stop or a session end on malformed stdin", async (t) => {
    const sb = await sandbox(t, "hook-bad");
    for (const entry of ["session-lifecycle-hook", "stop-review-gate-hook", "cross-review-hook"]) {
      for (const stdin of ["{not json", "", "[]", "null", JSON.stringify({ cwd: 7, session_id: {}, stop_hook_active: "yes" })]) {
        const result = await hook(sb, entry, stdin);
        assert.notEqual(result.code, 2, `${entry} with ${JSON.stringify(stdin)} must not block: ${result.stderr}`);
        assert.doesNotMatch(result.stdout, /"decision"\s*:\s*"block"/, `${entry} with ${JSON.stringify(stdin)}`);
      }
    }
  });

  it("survives a payload pointing at a folder that is not a repository", async (t) => {
    const sb = await sandbox(t, "hook-nogit");
    const plain = path.join(sb.dataDir, "plain");
    fs.mkdirSync(plain);
    for (const entry of ["session-lifecycle-hook", "stop-review-gate-hook"]) {
      const result = await runLauncher([`${entry}.mjs`], sb.dataDir, { cwd: plain, stdin: JSON.stringify({ cwd: plain, hook_event_name: "Stop" }) });
      assert.notEqual(result.code, 2, `${entry}: ${result.stderr}`);
    }
  });
});
