// Live E2E: flow, tdd, fanout-split and judge against the real server.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { pingPong } from "../../ping-pong-support.ts";
import { ALT_MODEL, expectCode, LIVE, LIVE_TIMEOUT_MS, MODEL, readRepoFile, repoFileExists, sandbox } from "./live-support.ts";

const WORD = (file: string, word: string): string => `Create a file named ${file} containing exactly the word ${word}. Reply with the word done.`;

describe("live E2E: flows", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 3 }, () => {
  it("runs a flow file with a build, a verify command and an apply", async (t) => {
    const sb = await sandbox(t, "flow");
    const file = path.join(sb.repo, "..", "flow.yml");
    fs.writeFileSync(file, [
      "name: live", "task: |", `  ${WORD("hello.txt", "world")}`, `model: ${MODEL}`, "verify: test -f hello.txt", "steps:",
      "  - step: implement", "    budget: { cost: 0.5, steps: 20 }", "  - step: verify", "  - step: apply",
    ].join("\n"));
    expectCode(await sb.run(["flow", "validate", file]), 0);
    expectCode(await sb.run(["flow", "run", file]), 0);
    assert.match(readRepoFile(sb, "hello.txt"), /world/);
  });

  it("builds test-first with tdd", async (t) => {
    const sb = await sandbox(t, "tdd", { "check.sh": "test -f impl.txt && grep -q ok impl.txt\n" });
    const task = path.join(sb.repo, "..", "tdd.md");
    fs.writeFileSync(task, "check.sh already tests for impl.txt containing ok. Create impl.txt with the word ok. Do not change check.sh.");
    const out = await sb.run(["tdd", "--model", MODEL, "--verify", "sh check.sh", "--prompt-file", task, "--apply"]);
    assert.ok(out.code === 0 || out.code === 1, out.stdout + out.stderr);
    assert.match(out.stdout, /TDD (passed|failed)/);
  });

  it("repeats a ping-pong build in one worktree until the review passes", async (t) => {
    const sb = await sandbox(t, "ping-pong");
    const result = await pingPong({
      repo: sb.repo, scratchpad: path.dirname(sb.repo), env: { ...process.env, OPENCODE_COMPANION_DATA: sb.dataDir }, model: MODEL,
      plan: WORD("pong.txt", "draft"), verify: "test -f pong.txt", rounds: 3,
      review: (worktree) => (/^final\s*$/.test(fs.readFileSync(path.join(worktree, "pong.txt"), "utf8"))
        ? [] : ["pong.txt: the review changed the requirement; the file must now contain exactly the word final. Replace its content."]),
    });
    assert.equal(result.passed, true, result.findings.join("\n"));
    assert.ok(result.jobs.length >= 2);
    assert.equal(repoFileExists(sb, "pong.txt"), false);
    await result.finish("apply");
    assert.match(readRepoFile(sb, "pong.txt"), /^final\s*$/);
  });

  it("splits a goal with fanout-split and judges a best-of", async (t) => {
    const sb = await sandbox(t, "split");
    const goal = path.join(sb.repo, "..", "goal.md");
    fs.writeFileSync(goal, `${WORD("one.txt", "1")} ${WORD("two.txt", "2")} Make two tasks, one per file.`);
    const preview = expectCode(await sb.run(["fanout-split", "--planner-model", MODEL, "--model", MODEL, "--dry-run", "--prompt-file", goal]), 0);
    assert.match(preview, /Split into \d+ tasks/);
    expectCode(await sb.run(["fanout-split", "--planner-model", MODEL, "--model", MODEL, "--apply", "--prompt-file", goal]), 0);
    assert.ok(repoFileExists(sb, "one.txt") && repoFileExists(sb, "two.txt"));

    const best = expectCode(await sb.run(["best-of", "--models", `${MODEL},${ALT_MODEL}`, "--verify", "exit 0", WORD("three.txt", "3")]), 0);
    const id = /## Job: (best-of-\S+)/.exec(best)?.[1] ?? "";
    const ranking = expectCode(await sb.run(["judge", id, "--rubric-model", MODEL]), 0);
    assert.match(ranking, /Best: candidate \d/);
  });
});
