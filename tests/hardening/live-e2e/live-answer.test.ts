// Live E2E: a task that waits for input (exit 5), answered, rejected or finished with --no-questions.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectCode, jobId, LIVE, LIVE_TIMEOUT_MS, MODEL, readRepoFile, repoFileExists, sandbox } from "./live-support.ts";

const ASK = "You must call the question tool to ask me exactly one question: 'Which color, red or blue?' with the options red and blue. After my answer, write the chosen color into color.txt and reply done.";
const FLAGS = ["--model", MODEL];

describe("live E2E: waiting for input", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("pauses on a question and continues after the answer", async (t) => {
    const sb = await sandbox(t, "answer");
    const waiting = await sb.run(["task", "--wait", ...FLAGS, ASK]);
    assert.equal(waiting.code, 5, waiting.stdout + waiting.stderr);
    assert.match(waiting.stdout, /Waiting for Input/);
    const id = jobId(waiting.stdout);

    assert.match(expectCode(await sb.run(["status", id]), 0), /waiting/i);
    assert.equal((await sb.run(["result", id])).code, 5);
    assert.equal((await sb.run(["wait-and-result", id, "--max-wait", "5"])).code, 5);
    assert.equal((await sb.run(["answer", id])).code, 3);

    expectCode(await sb.run(["answer", id, "blue"]), 0);
    const finished = await sb.run(["wait-and-result", id, "--max-wait", "300"]);
    assert.ok(finished.code === 0 || finished.code === 5, finished.stdout + finished.stderr);
    if (finished.code === 0) assert.match(readRepoFile(sb, "color.txt"), /blue/i);
    if (finished.code === 0) assert.notEqual((await sb.run(["answer", id, "red"])).code, 0);
  });

  it("rejects a question", async (t) => {
    const sb = await sandbox(t, "answer-reject");
    const waiting = await sb.run(["task", "--wait", ...FLAGS, ASK]);
    assert.equal(waiting.code, 5, waiting.stdout + waiting.stderr);
    const id = jobId(waiting.stdout);
    expectCode(await sb.run(["answer", id, "--reject"]), 0);
    const finished = await sb.run(["wait-and-result", id, "--max-wait", "300"]);
    assert.ok([0, 1, 5].includes(finished.code), finished.stdout + finished.stderr);
    assert.equal(repoFileExists(sb, "color.txt"), false);
  });

  it("finishes without asking when questions are off", async (t) => {
    const sb = await sandbox(t, "no-questions");
    const done = await sb.run(["task", "--wait", ...FLAGS, "--no-questions", ASK]);
    assert.notEqual(done.code, 5, done.stdout + done.stderr);
    const unattended = await sb.run(["task", "--wait", ...FLAGS, "--unattended", ASK]);
    assert.notEqual(unattended.code, 5, unattended.stdout + unattended.stderr);
  });
});
