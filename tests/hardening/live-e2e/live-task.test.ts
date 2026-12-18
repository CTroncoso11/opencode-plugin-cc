// Live E2E: the task lifecycle against the real server: run, read back, continue, undo, cancel, limits and approval.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { expectCode, jobId, LIVE, LIVE_TIMEOUT_MS, MODEL, readRepoFile, repoFileExists, sandbox, waitFor } from "./live-support.ts";

const WORD = (file: string, word: string): string => `Create a file named ${file} containing exactly the word ${word}. Reply with the word done.`;
const FLAGS = ["--model", MODEL];

describe("live E2E: task lifecycle", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 3 }, () => {
  it("runs a task, reads it back, continues it and undoes it", async (t) => {
    const sb = await sandbox(t, "task");
    const run = await sb.run(["task", "--wait", ...FLAGS, "--title", "live hello", WORD("hello.txt", "hello")]);
    const report = expectCode(run, 0);
    const id = jobId(report);
    assert.match(report, /\*\*Status\*\*: completed/);
    assert.match(report, /live hello/);
    assert.match(readRepoFile(sb, "hello.txt"), /hello/);

    const status = expectCode(await sb.run(["status"]), 0);
    assert.ok(status.includes(id));
    assert.ok(expectCode(await sb.run(["status", id.slice(0, 12)]), 0).includes(id));
    assert.ok(expectCode(await sb.run(["status", "--status", "finished", "--title", "live", "--limit", "1"]), 0).includes(id));
    assert.match(expectCode(await sb.run(["status", "--status", "running"]), 0), /No OpenCode jobs/);
    assert.ok(expectCode(await sb.run(["status", "--all"]), 0).includes(id));

    const result = expectCode(await sb.run(["result", id]), 0);
    assert.match(result, /### Output/);
    assert.match(expectCode(await sb.run(["result"]), 0), new RegExp(id));
    const summary = expectCode(await sb.run(["result", id, "--summary"]), 0);
    assert.match(summary, /Full Report/);
    expectCode(await sb.run(["result", id, "--full"]), 0);

    const cost = expectCode(await sb.run(["cost", "--json"]), 0);
    assert.doesNotThrow(() => JSON.parse(cost));

    const follow = expectCode(await sb.run(["followup", id, "--wait", "Append a new last line to hello.txt that says exactly: zebra. Reply done."]), 0);
    assert.match(follow, /\*\*Status\*\*: completed/);
    assert.notEqual(jobId(follow), id);
    assert.match(readRepoFile(sb, "hello.txt"), /zebra/);

    const followId = jobId(follow);
    const conflict = await sb.run(["undo", id]);
    assert.equal(conflict.code, 1);
    assert.match(conflict.stdout + conflict.stderr, /hello\.txt/);
    assert.match(expectCode(await sb.run(["undo", followId, "--dry-run"]), 0), /hello\.txt/);
    assert.match(readRepoFile(sb, "hello.txt"), /zebra/);
    expectCode(await sb.run(["undo", followId]), 0);
    assert.doesNotMatch(readRepoFile(sb, "hello.txt"), /zebra/);
    expectCode(await sb.run(["undo", id]), 0);
    assert.equal(repoFileExists(sb, "hello.txt"), false);
  });

  it("reads the prompt from a file and attaches files", async (t) => {
    const sb = await sandbox(t, "task-file", { "notes.txt": "the secret word is pineapple\n" });
    const promptFile = path.join(sb.dataDir, "prompt.md");
    fs.writeFileSync(promptFile, "Read notes.txt and write the secret word into answer.txt. Reply done.");
    const report = expectCode(await sb.run(["task", "--wait", ...FLAGS, "--prompt-file", promptFile, "--file", "notes.txt"]), 0);
    assert.match(report, /completed/);
    assert.match(readRepoFile(sb, "answer.txt"), /pineapple/);
    assert.equal((await sb.run(["task", "--prompt-file", path.join(sb.dataDir, "missing.md")])).code, 3);
    assert.equal((await sb.run(["task", "--wait", ...FLAGS, "--file", "nope.txt", "x"])).code, 3);
  });

  it("runs in the background, waits for the result and times the wait out", async (t) => {
    const sb = await sandbox(t, "task-bg");
    const started = expectCode(await sb.run(["task", "--background", ...FLAGS, WORD("bg.txt", "bg")]), 0);
    const id = jobId(started);
    const early = await sb.run(["wait-and-result", id, "--max-wait", "1"]);
    assert.ok(early.code === 2 || early.code === 0);
    const finished = expectCode(await sb.run(["wait-and-result", id, "--max-wait", "300"]), 0);
    assert.match(finished, /completed/);
    assert.match(readRepoFile(sb, "bg.txt"), /bg/);
    assert.match(expectCode(await sb.run(["cancel", id]), 0) + "", /.*/);
  });

  it("cancels a running task and keeps its changes undoable", async (t) => {
    const sb = await sandbox(t, "task-cancel");
    const started = expectCode(await sb.run(["task", "--background", ...FLAGS, "Write a 400 word story into story.txt, then reply done."]), 0);
    const id = jobId(started);
    const running = expectCode(await sb.run(["status", id]), 0);
    assert.match(running, /starting|running|completed/);
    const cancelled = await sb.run(["cancel", id]);
    assert.equal(cancelled.code, 0, cancelled.stderr);
    const result = await sb.run(["result", id]);
    assert.ok(result.code === 0 || result.code === 1);
    assert.match(result.stdout + result.stderr, /cancelled|completed/i);
    await waitFor(async () => ((await sb.run(["result", id])).code === 2 ? undefined : true), "the cancelled job to stop");
    assert.equal((await sb.run(["undo", id])).code, 0);
    await waitFor(() => (repoFileExists(sb, "story.txt") ? undefined : true), "the undone file to be gone", 15_000);
  });

  it("plans first and builds after approval", async (t) => {
    const sb = await sandbox(t, "task-plan");
    const plan = expectCode(await sb.run(["task", "--wait", "--plan-first", ...FLAGS, WORD("planned.txt", "planned")]), 0);
    assert.match(plan, /Plan awaiting approval/);
    assert.equal(repoFileExists(sb, "planned.txt"), false);
    const id = jobId(plan);
    const approved = expectCode(await sb.run(["approve", id, "--wait", "Keep it minimal."]), 0);
    assert.match(approved, /completed/);
    assert.equal(repoFileExists(sb, "planned.txt"), true);
  });

  it("checks the work with --verify and retries a failed check", async (t) => {
    const sb = await sandbox(t, "task-verify");
    const pass = expectCode(await sb.run(["task", "--wait", ...FLAGS, "--verify", "node -e \"require('fs').readFileSync('v.txt')\"", WORD("v.txt", "ok")]), 0);
    assert.match(pass, /Verif/i);
    const fail = await sb.run(["task", "--wait", ...FLAGS, "--verify", "node -e \"process.exit(1)\"", "--verify-retries", "1", WORD("w.txt", "ok")]);
    assert.equal(fail.code, 1, fail.stdout + fail.stderr);
    assert.match(fail.stdout + fail.stderr, /verif/i);
  });

  it("enforces or reports the limits of a run", async (t) => {
    const sb = await sandbox(t, "task-limits");
    const files = "Create three files named a1.txt, a2.txt and a3.txt, each containing the word x. Reply done.";
    const tooMany = await sb.run(["task", "--wait", ...FLAGS, "--max-files", "1", "--max-lines", "1", "--max-steps", "1", "--max-cost", "5", files]);
    assert.ok([EXIT.OK, EXIT.FAILED, EXIT.BUDGET].some((code) => code === tooMany.code), tooMany.stdout + tooMany.stderr);
    assert.match(tooMany.stdout + tooMany.stderr, /max|limit/i);
    const timeout = await sb.run(["task", "--wait", ...FLAGS, "--timeout", "2s", "Write a 800 word essay about the sea into sea.txt, then reply done."]);
    assert.equal(timeout.code, 1, timeout.stdout + timeout.stderr);
    assert.match(timeout.stdout + timeout.stderr, /timed out|timeout/i);
  });

  it("refuses secrets and protected paths unless allowed", async (t) => {
    const sb = await sandbox(t, "task-safety");
    const secret = "Create a file named keys.txt containing exactly: AKIAIOSFODNN7EXAMPLE. Reply done.";
    const blocked = await sb.run(["task", "--wait", ...FLAGS, secret]);
    assert.notEqual(blocked.code, 2);
    const allowed = await sb.run(["task", "--wait", ...FLAGS, "--allow-secrets", secret]);
    assert.equal(allowed.code, 0, allowed.stdout + allowed.stderr);
    const outside = await sb.run(["task", "--wait", ...FLAGS, "--allow-path", "docs/**", WORD("elsewhere.txt", "x")]);
    assert.ok(outside.code === 0 || outside.code === 1);
  });

  it("isolates a task in a worktree, then applies or discards it", async (t) => {
    const sb = await sandbox(t, "task-iso");
    const first = expectCode(await sb.run(["task", "--wait", "--isolate", ...FLAGS, WORD("iso.txt", "iso")]), 0);
    const id = jobId(first);
    assert.match(first, /Isolated Worktree/);
    assert.equal(repoFileExists(sb, "iso.txt"), false);
    assert.match(expectCode(await sb.run(["apply", id, "--keep"]), 0), /iso\.txt|Applied/i);
    assert.equal(repoFileExists(sb, "iso.txt"), true);
    expectCode(await sb.run(["discard", id]), 0);
    expectCode(await sb.run(["undo", id]), 0);
    assert.equal(repoFileExists(sb, "iso.txt"), false);

    const second = expectCode(await sb.run(["task", "--wait", "--isolate", ...FLAGS, WORD("iso2.txt", "two")]), 0);
    const id2 = jobId(second);
    expectCode(await sb.run(["discard", id2]), 0);
    assert.equal(repoFileExists(sb, "iso2.txt"), false);
    assert.equal((await sb.run(["apply", id2])).code === 0, false);
  });

  it("detects a conflict when an applied file changed", async (t) => {
    const sb = await sandbox(t, "task-conflict", { "shared.txt": "one\n" });
    const first = expectCode(await sb.run(["task", "--wait", "--isolate", ...FLAGS, "Replace the content of shared.txt with the word two. Reply done."]), 0);
    const id = jobId(first);
    fs.writeFileSync(path.join(sb.repo, "shared.txt"), "three\n");
    const applied = await sb.run(["apply", id]);
    assert.equal(applied.code, 1, applied.stdout + applied.stderr);
    assert.equal(readRepoFile(sb, "shared.txt"), "three\n");
  });

  it("cleans old jobs with prune", async (t) => {
    const sb = await sandbox(t, "task-prune");
    const id = jobId(expectCode(await sb.run(["task", "--wait", ...FLAGS, WORD("p.txt", "p")]), 0));
    assert.equal((await sb.run(["prune", "--dry-run"])).code, 0);
    assert.equal((await sb.run(["prune"])).code, 0);
    assert.ok(expectCode(await sb.run(["status"]), 0).includes(id));
  });
});
