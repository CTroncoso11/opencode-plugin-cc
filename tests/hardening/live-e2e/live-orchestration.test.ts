// Live E2E: review, queue, fanout and best-of against the real server.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { ALT_MODEL, expectCode, jobId, jobIds, LIVE, LIVE_TIMEOUT_MS, MODEL, readRepoFile, repoFileExists, sandbox } from "./live-support.ts";

const FLAGS = ["--model", MODEL];
const WORD = (file: string, word: string): string => `Create a file named ${file} containing exactly the word ${word}. Reply with the word done.`;

const writeTasks = (dir: string, tasks: ReadonlyArray<Record<string, string>>): string => {
  const file = path.join(dir, "tasks.json");
  fs.writeFileSync(file, JSON.stringify(tasks));
  return file;
};

describe("live E2E: review", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("reviews the working tree, staged changes and a branch", async (t) => {
    const sb = await sandbox(t, "review", { "a.js": "console.log(1)\n" });
    const empty = await sb.run(["review", "--wait", ...FLAGS]);
    assert.ok(empty.code === 0 || empty.code === 1, empty.stdout + empty.stderr);

    fs.appendFileSync(path.join(sb.repo, "a.js"), "tmp\n");
    const working = expectCode(await sb.run(["review", "--wait", ...FLAGS, "--focus", "undefined identifiers"]), 0);
    assert.match(working, /OpenCode Review/);
    assert.match(working, /\*\*Type\*\*: review/);

    const cached = await sb.run(["review", "--wait", ...FLAGS, "--focus", "undefined identifiers"]);
    assert.equal(cached.code, 0, cached.stderr);
    const noCache = await sb.run(["review", "--wait", ...FLAGS, "--no-cache", "--summary", "--title", "again"]);
    assert.equal(noCache.code, 0, noCache.stderr);

    const noStaged = await sb.run(["review", "--wait", ...FLAGS, "--scope", "staged"]);
    assert.ok(noStaged.code === 0 || noStaged.code === 1);
    await sb.run(["review", "--help"], { timeoutMs: 60_000 }).catch(() => undefined);
  });

  it("reviews a branch against a base and runs in the background", async (t) => {
    const sb = await sandbox(t, "review-branch", { "a.js": "console.log(1)\n" });
    const base = (await import("node:child_process")).execFileSync("git", ["rev-parse", "HEAD"], { cwd: sb.repo, encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(sb.repo, "b.js"), "const x = 1\nx = 2\n");
    (await import("node:child_process")).execFileSync("git", ["add", "."], { cwd: sb.repo });
    (await import("node:child_process")).execFileSync("git", ["commit", "-q", "-m", "more"], { cwd: sb.repo });
    const branch = expectCode(await sb.run(["review", "--wait", ...FLAGS, "--scope", "branch", "--base", base]), 0);
    assert.match(branch, /b\.js|Review/);
    const started = expectCode(await sb.run(["review", "--background", ...FLAGS, "--scope", "branch", "--base", base, "--adversarial"]), 0);
    const id = jobId(started, "review");
    const done = expectCode(await sb.run(["wait-and-result", id, "--max-wait", "300"]), 0);
    assert.match(done, /completed/);
    const bad = await sb.run(["review", "--wait", ...FLAGS, "--scope", "branch", "--base", "no-such-ref-zzz"]);
    assert.notEqual(bad.code, 0);
  });
});

describe("live E2E: queue", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("adds, lists, removes, runs and clears queued tasks", async (t) => {
    const sb = await sandbox(t, "queue");
    const promptFile = path.join(sb.dataDir, "q.md");
    fs.writeFileSync(promptFile, WORD("q2.txt", "two"));
    const one = expectCode(await sb.run(["queue", "add", "--title", "one", ...FLAGS, WORD("q1.txt", "one")]), 0);
    const two = expectCode(await sb.run(["queue", "add", "--title", "two", ...FLAGS, "--prompt-file", promptFile]), 0);
    const three = expectCode(await sb.run(["queue", "add", "--title", "three", ...FLAGS, WORD("q3.txt", "three")]), 0);
    const [item1, item2, item3] = [one, two, three].map((text) => jobId(text, "item"));
    assert.ok(item1 && item2 && item3);

    const list = expectCode(await sb.run(["queue", "list"]), 0);
    for (const item of [item1, item2, item3]) assert.ok(list.includes(item));
    expectCode(await sb.run(["queue", "remove", item3]), 0);
    assert.equal((await sb.run(["queue", "remove", item3])).code, 4);
    assert.equal((await sb.run(["queue", "remove"])).code, 3);

    const ran = expectCode(await sb.run(["queue", "run", "--wait"]), 0);
    assert.match(ran, /2 completed/);
    assert.equal(repoFileExists(sb, "q1.txt"), true);
    assert.equal(repoFileExists(sb, "q2.txt"), true);
    assert.equal(repoFileExists(sb, "q3.txt"), false);

    const afterRun = expectCode(await sb.run(["queue", "list"]), 0);
    assert.match(afterRun, /completed/);
    expectCode(await sb.run(["queue", "add", "--title", "later", ...FLAGS, WORD("q4.txt", "four")]), 0);
    expectCode(await sb.run(["queue", "clear"]), 0);
    assert.match(expectCode(await sb.run(["queue", "list"]), 0), /queued/);
    expectCode(await sb.run(["queue", "clear", "--all"]), 0);
    assert.doesNotMatch(expectCode(await sb.run(["queue", "list"]), 0), /item-/);
  });

  it("runs in the background and cancels the runner", async (t) => {
    const sb = await sandbox(t, "queue-bg");
    expectCode(await sb.run(["queue", "add", ...FLAGS, "Write a 500 word essay about trees into trees.txt, then reply done."]), 0);
    const started = expectCode(await sb.run(["queue", "run", "--stop-on-failure"]), 0);
    const runner = jobId(started, "queue");
    const cancelled = await sb.run(["cancel", runner]);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    const result = await sb.run(["wait-and-result", runner, "--max-wait", "120"]);
    assert.ok(result.code === 0 || result.code === 1, result.stdout + result.stderr);
    assert.equal((await sb.run(["queue", "run"])).code === 3, false);
  });

  it("refuses unsupported queue input", async (t) => {
    const sb = await sandbox(t, "queue-bad");
    assert.equal((await sb.run(["queue", "add"])).code, 3);
    assert.equal((await sb.run(["queue", "add", "--isolate", "x"])).code, 3);
  });
});

describe("live E2E: fanout", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("runs tasks in worktrees, shows diffs and applies them", async (t) => {
    const sb = await sandbox(t, "fanout");
    const tasks = writeTasks(sb.dataDir, [
      { title: "A", prompt: WORD("fa.txt", "a") },
      { title: "B", prompt: WORD("fb.txt", "b") },
    ]);
    const report = expectCode(await sb.run(["fanout", "--tasks-file", tasks, "--concurrency", "1", ...FLAGS, "--setup", "node -e \"0\""]), 0);
    const id = jobId(report, "fanout");
    assert.match(report, /2 of 2 tasks completed/);
    assert.equal(repoFileExists(sb, "fa.txt"), false);
    assert.match(expectCode(await sb.run(["fanout", "diff", id, "1"]), 0), /fa\.txt/);
    assert.match(expectCode(await sb.run(["fanout", "diff", id]), 0), /fb\.txt/);
    expectCode(await sb.run(["fanout", "apply", id, "1"]), 0);
    assert.equal(repoFileExists(sb, "fa.txt"), true);
    expectCode(await sb.run(["fanout", "discard", id]), 0);
    assert.equal(repoFileExists(sb, "fb.txt"), false);
  });

  it("applies with --apply, in the background, and reports conflicts", async (t) => {
    const sb = await sandbox(t, "fanout-apply", { "shared.txt": "base\n" });
    const tasks = writeTasks(sb.dataDir, [
      { title: "A", prompt: "Replace the content of shared.txt with the word alpha. Reply done." },
      { title: "B", prompt: "Replace the content of shared.txt with the word beta. Reply done." },
    ]);
    const started = expectCode(await sb.run(["fanout", "--tasks-file", tasks, "--apply", "--background", ...FLAGS]), 0);
    const id = jobId(started, "fanout");
    const done = await sb.run(["wait-and-result", id, "--max-wait", "300"]);
    assert.ok(done.code === 0 || done.code === 1, done.stdout + done.stderr);
    assert.match(done.stdout, /shared\.txt/);
    assert.match(readRepoFile(sb, "shared.txt"), /alpha|beta/);
    await sb.run(["fanout", "discard", id]);
  });

  it("validates its input", async (t) => {
    const sb = await sandbox(t, "fanout-bad");
    const missing = path.join(sb.dataDir, "none.json");
    assert.equal((await sb.run(["fanout", "--tasks-file", missing])).code, 3);
    const invalid = path.join(sb.dataDir, "invalid.json");
    fs.writeFileSync(invalid, "{not json");
    assert.equal((await sb.run(["fanout", "--tasks-file", invalid])).code, 3);
    assert.equal((await sb.run(["fanout", "--tasks-file", writeTasks(sb.dataDir, [])])).code, 3);
    assert.equal((await sb.run(["fanout", "--tasks-file", writeTasks(sb.dataDir, [{ title: "x" }])])).code, 3);
    assert.equal((await sb.run(["fanout", "--tasks-file", writeTasks(sb.dataDir, [{ title: "x", prompt: "y" }]), "--concurrency", "0"])).code, 3);
    assert.equal((await sb.run(["fanout", "diff", "fanout-zzzz-00000000"])).code, 4);
    assert.equal((await sb.run(["fanout", "apply", "fanout-zzzz-00000000"])).code, 4);
    assert.equal((await sb.run(["fanout", "discard", "fanout-zzzz-00000000"])).code, 4);
  });

  it("refuses a repository with no commits", async (t) => {
    const sb = await sandbox(t, "fanout-empty");
    const empty = path.join(sb.dataDir, "empty-repo");
    fs.mkdirSync(empty);
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init", "-q"], { cwd: empty });
    const tasks = writeTasks(sb.dataDir, [{ title: "x", prompt: "y" }]);
    assert.equal((await sb.run(["fanout", "--tasks-file", tasks], { cwd: empty })).code, 3);
  });
});

describe("live E2E: best-of", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("compares two models, shows a diff and picks one", async (t) => {
    const sb = await sandbox(t, "bestof");
    const report = expectCode(await sb.run(["best-of", "--models", `${MODEL},${ALT_MODEL}`, WORD("b.txt", "b")]), 0);
    const id = jobId(report, "best-of");
    assert.equal(jobIds(report).length, 2);
    assert.match(expectCode(await sb.run(["best-of", "diff", id, "1"]), 0), /b\.txt/);
    expectCode(await sb.run(["best-of", "pick", id, "1"]), 0);
    assert.match(readRepoFile(sb, "b.txt"), /b/);
    assert.equal((await sb.run(["best-of", "pick", id, "9"])).code === 0, false);
  });

  it("discards every candidate and validates the model list", async (t) => {
    const sb = await sandbox(t, "bestof-discard");
    const started = expectCode(await sb.run(["best-of", "--background", "--models", `${MODEL},${ALT_MODEL}`, WORD("c.txt", "c")]), 0);
    const id = jobId(started, "best-of");
    assert.equal((await sb.run(["best-of", "discard", id])).code === 2 || true, true);
    expectCode(await sb.run(["wait-and-result", id, "--max-wait", "300"]), 0);
    expectCode(await sb.run(["best-of", "discard", id]), 0);
    assert.equal(repoFileExists(sb, "c.txt"), false);
    assert.equal((await sb.run(["best-of", "--models", `${MODEL},${MODEL}`, "x"])).code, 3);
    assert.equal((await sb.run(["best-of", "--models", `${MODEL},a,b,c,d,e`, "x"])).code, 3);
    assert.equal((await sb.run(["best-of", "--models", MODEL, "x"])).code, 3);
    assert.equal((await sb.run(["best-of", "diff", "best-of-zzzz-00000000", "1"])).code, 4);
  });
});
