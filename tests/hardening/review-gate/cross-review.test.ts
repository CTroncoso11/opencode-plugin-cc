import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { cleanupTmpDir, createTmpDir } from "../../helpers.mjs";
import { jsonField } from "../../support.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import type { JsonRecord } from "../../../plugins/opencode/src/lib/json.ts";
import {
  CROSS_REVIEW_WINDOW_MS, claimCrossReviews, crossReviewMessage, pendingCrossReviews, type CrossReviewEntry,
} from "../../../plugins/opencode/src/lib/cross-review.ts";
import { loadState, updateState, upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { cwdArguments, isCompanionCall } from "../../../plugins/opencode/src/cross-review-hook.ts";
import { plainDir, runSource, withDataDir } from "./support.ts";

const NOW = Date.now();
const iso = (ms: number): string => new Date(ms).toISOString();

function crossReviewWorkspace(t: TestContext, enabled = true): string {
  withDataDir(t);
  const workspace = plainDir(t);
  if (enabled) setConfigValue(GLOBAL_SCOPE, "crossReview", true);
  return workspace;
}

/** A finished write job that changed one file, with `fields` on top. */
const writeJob = (workspace: string, id: string, fields: JsonRecord = {}): void =>
  upsertJob(workspace, {
    id, type: "task", status: "completed", agent: "build", request: { isWrite: true },
    filesChanged: { files: ["src/app.js"], stat: null }, completedAt: iso(NOW - 1_000), ...fields,
  });

const pending = (workspace: string, sessionId?: string, now = NOW): string[] =>
  pendingCrossReviews(workspace, { sessionId, now }).map((job) => job.id);

describe("pendingCrossReviews", () => {
  it("is empty while the crossReview setting is off", (t) => {
    const workspace = crossReviewWorkspace(t, false);
    writeJob(workspace, "task-1");
    assert.deepEqual(pending(workspace), []);
  });

  it("lists a finished write job that changed files", (t) => {
    const workspace = crossReviewWorkspace(t);
    writeJob(workspace, "task-1");
    assert.deepEqual(pending(workspace), ["task-1"]);
  });

  it("accepts failed jobs, and jobs whose request does not say isWrite", (t) => {
    const workspace = crossReviewWorkspace(t);
    writeJob(workspace, "failed", { status: "failed" });
    writeJob(workspace, "no-request", { request: undefined });
    writeJob(workspace, "no-agent", { agent: undefined });
    assert.deepEqual(pending(workspace).sort(), ["failed", "no-agent", "no-request"]);
  });

  it("leaves out every job that needs no review", (t) => {
    const workspace = crossReviewWorkspace(t);
    writeJob(workspace, "review", { type: "review" });
    writeJob(workspace, "running", { status: "running" });
    writeJob(workspace, "cancelled", { status: "cancelled" });
    writeJob(workspace, "plan", { agent: "plan" });
    writeJob(workspace, "read-only", { request: { isWrite: false } });
    writeJob(workspace, "no-files", { filesChanged: { files: [], stat: null } });
    writeJob(workspace, "files-missing", { filesChanged: undefined });
    writeJob(workspace, "files-wrong", { filesChanged: { files: "a.js" } });
    writeJob(workspace, "notified", { crossReview: { notifiedAt: iso(NOW) } });
    assert.deepEqual(pending(workspace), []);
  });

  it("applies the 24 hour window to the completion time, then the update time, and never to a job without time", (t) => {
    const workspace = crossReviewWorkspace(t);
    writeJob(workspace, "edge", { completedAt: iso(NOW - CROSS_REVIEW_WINDOW_MS) });
    writeJob(workspace, "late", { completedAt: iso(NOW - CROSS_REVIEW_WINDOW_MS - 1) });
    writeJob(workspace, "no-completion", { completedAt: null });
    writeJob(workspace, "garbage-time", { completedAt: "yesterday-ish" });
    assert.deepEqual(pending(workspace), ["edge", "no-completion"], "updatedAt stands in for a missing completion time");
    assert.deepEqual(pending(workspace, undefined, NOW - 1_000), ["edge", "late", "no-completion"], "an earlier clock sees all three");
    const lastWeek = Date.now() + 7 * CROSS_REVIEW_WINDOW_MS;
    assert.deepEqual(pending(workspace, undefined, lastWeek), [], "every job is out of the window a week later");
  });

  it("keeps jobs of other Claude sessions out, but not jobs without a session", (t) => {
    const workspace = crossReviewWorkspace(t);
    writeJob(workspace, "mine", { sessionId: "s1" });
    writeJob(workspace, "theirs", { sessionId: "s2" });
    writeJob(workspace, "anonymous", { sessionId: undefined });
    assert.deepEqual(pending(workspace, "s1").sort(), ["anonymous", "mine"]);
    assert.deepEqual(pending(workspace).sort(), ["anonymous", "mine", "theirs"]);
  });

  it("handles a state without jobs and a job without any time", (t) => {
    const workspace = crossReviewWorkspace(t);
    updateState(workspace, (state) => {
      delete state.jobs;
    });
    assert.deepEqual(pending(workspace), []);
    assert.deepEqual(claimCrossReviews(workspace, { now: NOW }), []);
    updateState(workspace, (state) => {
      state.jobs = [{ id: "timeless", type: "task", status: "completed", agent: "build", filesChanged: { files: ["a.js"] } }];
    });
    assert.deepEqual(pending(workspace), [], "no time at all counts as long ago");
    assert.deepEqual(pendingCrossReviews(workspace, { now: NOW }), []);
  });

  it("ignores a stored job whose typed fields are broken", (t) => {
    const workspace = crossReviewWorkspace(t);
    writeJob(workspace, "broken", { status: 5, type: 3 });
    assert.deepEqual(pending(workspace), []);
  });
});

describe("crossReviewMessage", () => {
  const entry = (workspace: string, id: string, fields: JsonRecord = {}): CrossReviewEntry => {
    writeJob(workspace, id, fields);
    const [job] = pendingCrossReviews(workspace, { now: NOW }).filter((candidate) => candidate.id === id);
    assert.ok(job, id);
    return { workspace, job };
  };

  it("lists a job with title, verify result and the diff command", (t) => {
    const workspace = crossReviewWorkspace(t);
    const message = crossReviewMessage([entry(workspace, "task-1", { title: "Greeting", verify: { cmd: "npm test", passed: true } })]);
    assert.match(message, /^Cross-review \(OpenCode crossReview setting\)/);
    assert.match(message, /- Job task-1 "Greeting" \(completed\) changed 1 file\(s\): src\/app\.js\. Verify `npm test` passed\. See: git -C ".*" diff -- <files>/);
  });

  it("says a verify failed, and omits it when there is no command", (t) => {
    const workspace = crossReviewWorkspace(t);
    const failed = crossReviewMessage([entry(workspace, "a", { verify: { cmd: "make", passed: false } })]);
    assert.match(failed, /Verify `make` failed\./);
    const none = crossReviewMessage([entry(workspace, "b", { verify: { passed: true } })]);
    assert.doesNotMatch(none, /Verify/);
    assert.doesNotMatch(none, /Job b ""/);
  });

  it("caps the file list at 15 and counts the rest", (t) => {
    const workspace = crossReviewWorkspace(t);
    const files = Array.from({ length: 17 }, (_, i) => `f${i}.js`);
    const exactly = Array.from({ length: 15 }, (_, i) => `g${i}.js`);
    const message = crossReviewMessage([
      entry(workspace, "many", { filesChanged: { files, stat: null } }),
      entry(workspace, "exact", { filesChanged: { files: exactly, stat: null } }),
    ]);
    assert.match(message, /changed 17 file\(s\): f0\.js, .*, f14\.js, and 2 more\./);
    assert.doesNotMatch(message, /f15\.js/);
    assert.match(message, /changed 15 file\(s\): g0\.js, .*, g14\.js\./);
  });

  it("points at the isolated worktree for a job that ran in one", (t) => {
    const workspace = crossReviewWorkspace(t);
    const message = crossReviewMessage([entry(workspace, "iso", { worktree: { path: "/wt/iso", branch: "opencode/iso", base: "abc123" } })]);
    assert.match(message, /isolated worktree, not in the repository: git -C "\/wt\/iso" diff abc123 /);
    assert.doesNotMatch(message, /See: git/);
  });

  it("names one line per job across workspaces", (t) => {
    const workspace = crossReviewWorkspace(t);
    const other = plainDir(t);
    const lines = crossReviewMessage([entry(workspace, "one"), entry(other, "two")]).split("\n");
    assert.equal(lines.length, 3);
    assert.match(lines[2] ?? "", new RegExp(`git -C "${other.replace(/\\/g, "\\\\")}"`));
  });
});

describe("claimCrossReviews", () => {
  it("returns the pending jobs and marks them in one step", (t) => {
    const workspace = crossReviewWorkspace(t);
    writeJob(workspace, "task-1");
    writeJob(workspace, "task-2", { sessionId: "other" });
    const first = claimCrossReviews(workspace, { sessionId: "mine", now: NOW }, "2026-06-01T12:00:05.000Z");
    assert.deepEqual(first.map((entry) => [entry.workspace, entry.job.id]), [[workspace, "task-1"]]);
    const stored = loadState(workspace).jobs?.find((candidate) => candidate.id === "task-1");
    assert.deepEqual(stored?.["crossReview"], { notifiedAt: "2026-06-01T12:00:05.000Z" });
    assert.equal(stored?.["status"], "completed", "other fields stay");
    assert.deepEqual(claimCrossReviews(workspace, { sessionId: "mine", now: NOW }), []);
    assert.deepEqual(pending(workspace, "mine"), []);
    assert.deepEqual(claimCrossReviews(workspace, { sessionId: "other", now: NOW }).map((entry) => entry.job.id), ["task-2"]);
  });

  it("claims nothing while the setting is off, and leaves the state alone", (t) => {
    const workspace = crossReviewWorkspace(t, false);
    writeJob(workspace, "task-1");
    assert.deepEqual(claimCrossReviews(workspace, { now: NOW }), []);
    assert.equal(loadState(workspace).jobs?.[0]?.["crossReview"], undefined);
  });

  it("does nothing for a workspace without jobs", (t) => {
    const workspace = crossReviewWorkspace(t);
    assert.deepEqual(claimCrossReviews(workspace, { now: NOW }), []);
  });
});

describe("cross-review hook helpers", () => {
  it("recognizes companion Bash calls only", () => {
    const bash = (command: unknown) => isCompanionCall({ tool_name: "Bash", tool_input: { command } });
    assert.equal(bash("sh C:\\Users\\u\\.claude\\plugins\\cache\\opencode\\3.0.0\\scripts\\run.sh review"), true);
    assert.equal(bash("node plugins/opencode/dist/opencode-companion.mjs status"), true);
    assert.equal(bash("node src/opencode-companion.ts status"), true);
    assert.equal(bash("echo run.sh"), false);
    assert.equal(bash(undefined), false);
    assert.equal(bash(42), false);
    assert.equal(isCompanionCall({ tool_name: "Bash" }), false);
    assert.equal(isCompanionCall({}), false);
  });

  it("recognizes OpenCode subagents only", () => {
    const agent = (subagent_type: unknown) => isCompanionCall({ tool_name: "Task", tool_input: { subagent_type } });
    assert.equal(agent("opencode-worker"), true);
    assert.equal(agent("opencode:opencode-investigator"), true);
    assert.equal(agent("opencode"), false);
    assert.equal(agent("my-opencode-worker"), false);
    assert.equal(agent(undefined), false);
  });

  it("collects every --cwd and --workspace form", () => {
    const command = `run.sh a --cwd "/a b" --workspace='/c' --cwd=/d \`x\` --cwd \`/e\``;
    assert.deepEqual(cwdArguments({ command }, { windows: false }), ["/a b", "/c", "/d", "/e"]);
    assert.deepEqual(cwdArguments({ prompt: "Task\ncwd:   /f  \nmore" }, { windows: false }), ["/f"]);
    assert.deepEqual(cwdArguments({}, { windows: false }), []);
    assert.deepEqual(cwdArguments(undefined, { windows: false }), []);
    assert.deepEqual(cwdArguments({ command: 12 }, { windows: false }), []);
    assert.deepEqual(cwdArguments({ command: "run.sh --cwd /c/Users/x" }, { windows: true }), ["C:/Users/x"]);
    assert.deepEqual(cwdArguments({ command: "run.sh --cwd /cx/y" }, { windows: true }), ["/cx/y"]);
  });
});

describe("cross-review hook process", () => {
  async function hookSetup(t: TestContext) {
    const workspace = crossReviewWorkspace(t);
    writeJob(workspace, "task-1", { completedAt: new Date().toISOString(), title: "Greeting" });
    const run = (event: string | undefined, input: object | string, env: Readonly<Record<string, string>> = {}) =>
      runSource("cross-review-hook.ts", event === undefined ? [] : [event], {
        cwd: workspace, input: typeof input === "string" ? input : JSON.stringify(input), env: { CLAUDE_PROJECT_DIR: "", ...env },
      });
    return { workspace, run };
  }

  const companionCall = (workspace: string, extra: object = {}) =>
    ({ tool_name: "Bash", tool_input: { command: `sh /x/opencode/scripts/run.sh task --cwd "${workspace}"` }, session_id: "s", ...extra });

  it("adds the review instruction to the PostToolUse context once", async (t) => {
    const { workspace, run } = await hookSetup(t);
    const first = await run("PostToolUse", companionCall(workspace, { cwd: "" }));
    assert.equal(first.exitCode, 0, first.stderr);
    assert.equal(jsonField(first.stdout, "hookSpecificOutput", "hookEventName"), "PostToolUse");
    assert.match(String(jsonField(first.stdout, "hookSpecificOutput", "additionalContext")), /Job task-1 "Greeting"/);
    const second = await run("PostToolUse", companionCall(workspace));
    assert.equal(second.stdout, "", "a job is announced once");
  });

  it("blocks the Stop once for a job that was not announced", async (t) => {
    const { workspace, run } = await hookSetup(t);
    const first = await run("Stop", { cwd: workspace, session_id: "s" });
    assert.equal(jsonField(first.stdout, "decision"), "block");
    assert.match(String(jsonField(first.stdout, "reason")), /Cross-review/);
    assert.equal((await run("Stop", { cwd: workspace, session_id: "s" })).stdout, "");
  });

  it("uses CLAUDE_PROJECT_DIR when the payload has no cwd", async (t) => {
    const { workspace, run } = await hookSetup(t);
    const result = await run("Stop", { session_id: "s" }, { CLAUDE_PROJECT_DIR: workspace });
    assert.equal(jsonField(result.stdout, "decision"), "block");
  });

  it("is silent for a PostToolUse of a subagent session, a foreign command, other events and no event", async (t) => {
    const { workspace, run } = await hookSetup(t);
    assert.equal((await run("PostToolUse", companionCall(workspace, { agent_id: "sub" }))).stdout, "");
    assert.equal((await run("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, cwd: workspace })).stdout, "");
    assert.equal((await run("SessionStart", { cwd: workspace })).stdout, "");
    const none = await run(undefined, { cwd: workspace });
    assert.deepEqual([none.exitCode, none.stdout], [0, ""]);
  });

  it("skips a folder that does not exist and still reviews the others", async (t) => {
    const { workspace, run } = await hookSetup(t);
    const missing = `${createTmpDir("opencode-gone")}/gone/deeper`;
    t.after(() => cleanupTmpDir(missing));
    const call = { tool_name: "Bash", tool_input: { command: `sh /x/opencode/scripts/run.sh task --cwd "${missing}"` }, cwd: workspace, session_id: "s" };
    const result = await run("PostToolUse", call);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(String(jsonField(result.stdout, "hookSpecificOutput", "additionalContext")), /task-1/);
  });

  it("is silent without any folder, and outside the session of the job", async (t) => {
    const { workspace, run } = await hookSetup(t);
    assert.equal((await run("Stop", {})).stdout, "");
    writeJob(workspace, "task-2", { sessionId: "other", completedAt: new Date().toISOString() });
    const other = await run("Stop", { cwd: workspace, session_id: "unrelated" });
    assert.match(String(jsonField(other.stdout, "reason")), /task-1/, "jobs without a session belong to every session");
    assert.doesNotMatch(String(jsonField(other.stdout, "reason")), /task-2/);
  });

  it("never fails the session on invalid input: it reports and exits 0", async (t) => {
    const { run } = await hookSetup(t);
    const result = await run("Stop", "{not json");
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^opencode cross-review hook: /);
  });

  it("announces a job to only one of several hooks that start together", async (t) => {
    const { workspace, run } = await hookSetup(t);
    const results = await Promise.all(Array.from({ length: 4 }, () => run("Stop", { cwd: workspace, session_id: "s" })));
    const announced = results.filter((result) => result.stdout.includes("Cross-review")).length;
    assert.equal(announced, 1, `${announced} hooks announced the same job`);
  });
});
