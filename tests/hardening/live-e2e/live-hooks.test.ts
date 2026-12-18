// Live E2E: the hook entry points (session end, stop review gate, cross-review) against the real server.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { field, jsonField, records } from "../../support.ts";
import { expectCode, jobId, LIVE, LIVE_TIMEOUT_MS, MODEL, runLauncher, sandbox, type Sandbox } from "./live-support.ts";

const FLAGS = ["--model", MODEL];
const WORD = (file: string, word: string): string => `Create a file named ${file} containing exactly the word ${word}. Reply with the word done.`;

const hook = (sb: Sandbox, entry: string, event: string | undefined, payload: unknown) =>
  runLauncher([`${entry}.mjs`, ...(event ? [event] : [])], sb.dataDir, { cwd: sb.repo, stdin: JSON.stringify(payload) });

/** The state files of a data directory that list jobs. */
function stateFiles(dataDir: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "state.json") found.push(full);
    }
  };
  walk(dataDir);
  return found;
}

describe("live E2E: hooks", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 2 }, () => {
  it("fails a job whose worker is gone when the session ends", async (t) => {
    const sb = await sandbox(t, "hook-end");
    assert.equal((await hook(sb, "session-lifecycle-hook", "Other", { cwd: sb.repo })).code, 0);
    assert.equal((await hook(sb, "session-lifecycle-hook", undefined, { cwd: sb.repo })).code, 0);
    const id = jobId(expectCode(await sb.run(["task", "--background", ...FLAGS, "Write a 600 word essay about rivers into rivers.txt, then reply done."]), 0));
    const files = stateFiles(sb.dataDir);
    assert.ok(files.length > 0);
    const jobs = records(jsonField(fs.readFileSync(files[0] ?? "", "utf8"), "jobs"));
    const pid = field(jobs.find((job) => job["id"] === id), "pid");
    assert.equal(typeof pid, "number", "the job records its worker process");
    if (typeof pid !== "number") return;
    process.kill(pid);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const ended = await hook(sb, "session-lifecycle-hook", "SessionEnd", { cwd: sb.repo });
    assert.equal(ended.code, 0, ended.stderr);
    const after = await sb.run(["status", id]);
    assert.match(after.stdout, /failed|Session ended/);
  });

  it("lets a stop pass with the gate off and notes a running task", async (t) => {
    const sb = await sandbox(t, "hook-stop");
    const idle = await hook(sb, "stop-review-gate-hook", undefined, { cwd: sb.repo, session_id: "s1" });
    assert.equal(idle.code, 0, idle.stderr);
    assert.equal(idle.stdout, "");
    const bad = await runLauncher(["stop-review-gate-hook.mjs"], sb.dataDir, { cwd: sb.repo, stdin: "{not json" });
    assert.equal(bad.code, 1);

    const id = jobId(expectCode(await sb.run(["task", "--background", ...FLAGS, "Write a 600 word essay about lakes into lakes.txt, then reply done."]), 0));
    const busy = await hook(sb, "stop-review-gate-hook", undefined, { cwd: sb.repo });
    assert.equal(busy.code, 0, busy.stderr);
    assert.match(busy.stderr, /still running|waiting/);
    await sb.run(["cancel", id]);
  });

  it("reviews the last turn at stop when the gate is on", async (t) => {
    const sb = await sandbox(t, "hook-gate", { "a.js": "console.log(1)\n" });
    expectCode(await sb.run(["config", "--set", `gate.model=${MODEL}`]), 0);
    expectCode(await sb.run(["setup", "--enable-review-gate"]), 0);
    const clean = await hook(sb, "stop-review-gate-hook", undefined, { cwd: sb.repo, last_assistant_message: "Nothing changed." });
    assert.equal(clean.code, 0, clean.stderr);
    fs.appendFileSync(path.join(sb.repo, "a.js"), "tmp\n");
    const dirty = await hook(sb, "stop-review-gate-hook", undefined, {
      cwd: sb.repo, session_id: "s1", last_assistant_message: "I added a debug line to a.js and everything works.",
    });
    assert.equal(dirty.code, 0, dirty.stderr);
    if (dirty.stdout.trim()) assert.equal(jsonField(dirty.stdout, "decision"), "block");
    expectCode(await sb.run(["setup", "--disable-review-gate"]), 0);
    const off = await hook(sb, "stop-review-gate-hook", undefined, { cwd: sb.repo });
    assert.equal(off.stdout, "");
  });

  it("announces a finished job once with cross-review", async (t) => {
    const sb = await sandbox(t, "hook-cross");
    expectCode(await sb.run(["config", "--set", "crossReview=true"]), 0);
    const command = `sh "/x/opencode/scripts/run.sh" task --cwd "${sb.repo}" --wait x`;
    const before = await hook(sb, "cross-review-hook", "PostToolUse", { tool_name: "Bash", tool_input: { command }, cwd: sb.repo });
    assert.equal(before.code, 0);
    assert.equal(before.stdout, "");

    expectCode(await sb.run(["task", "--wait", ...FLAGS, WORD("x.txt", "x")]), 0);
    const ignored = await hook(sb, "cross-review-hook", "PostToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, cwd: sb.repo });
    assert.equal(ignored.stdout, "");
    const subagent = await hook(sb, "cross-review-hook", "PostToolUse", { tool_name: "Bash", tool_input: { command }, agent_id: "a", cwd: sb.repo });
    assert.equal(subagent.stdout, "");
    const first = await hook(sb, "cross-review-hook", "PostToolUse", { tool_name: "Bash", tool_input: { command }, cwd: sb.repo });
    assert.equal(first.code, 0, first.stderr);
    assert.match(String(jsonField(first.stdout, "hookSpecificOutput", "additionalContext")), /review/i);
    const second = await hook(sb, "cross-review-hook", "PostToolUse", { tool_name: "Bash", tool_input: { command }, cwd: sb.repo });
    assert.equal(second.stdout, "");
    const stop = await hook(sb, "cross-review-hook", "Stop", { cwd: sb.repo });
    assert.equal(stop.stdout, "");
    assert.equal((await hook(sb, "cross-review-hook", "Unknown", {})).code, 0);
  });

  it("blocks a stop once for an unreviewed job", async (t) => {
    const sb = await sandbox(t, "hook-cross-stop");
    expectCode(await sb.run(["config", "--set", "crossReview=true"]), 0);
    expectCode(await sb.run(["task", "--wait", ...FLAGS, WORD("y.txt", "y")]), 0);
    const first = await hook(sb, "cross-review-hook", "Stop", { cwd: sb.repo });
    assert.equal(jsonField(first.stdout, "decision"), "block");
    assert.equal((await hook(sb, "cross-review-hook", "Stop", { cwd: sb.repo })).stdout, "");
  });
});
