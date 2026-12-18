import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { serveV2, type V2Options } from "../../v2-fixture.mjs";
import { field, jsonField } from "../../support.ts";
import { GLOBAL_SCOPE, setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { appendAudit, readAudit } from "../../../plugins/opencode/src/lib/audit.ts";
import { loadState, updateState, upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { gitRepo, runSource, withDataDir } from "./support.ts";

const enableGate = (repo: string): void => {
  updateState(repo, (state) => {
    state.config = { reviewGate: true };
  });
};

const dirty = (repo: string, content = "export const one = 2;\n"): void => fs.writeFileSync(path.join(repo, "app.js"), content);

interface HookRun {
  readonly baseUrl?: string;
  readonly input?: object | string;
  readonly env?: Readonly<Record<string, string>>;
}

function stopHook(repo: string, { baseUrl = "http://127.0.0.1:9", input = {}, env = {} }: HookRun = {}) {
  const payload = typeof input === "string" ? input : JSON.stringify({ cwd: repo, session_id: "claude-session", last_assistant_message: "Edited app.js.", ...input });
  return runSource("stop-review-gate-hook.ts", [], {
    cwd: repo,
    input: payload,
    env: {
      OPENCODE_SERVER_URL: baseUrl, OPENCODE_SERVER_PASSWORD: "fixture", OPENCODE_SERVER_USERNAME: "opencode",
      OPENCODE_COMPLETION_POLL_MS: "10", OPENCODE_PROMPT_TIMEOUT_MS: "5000", OPENCODE_SETTLE_TIMEOUT_MS: "100", ...env,
    },
  });
}

async function armed(t: TestContext, options: V2Options = { text: "ALLOW: fine" }) {
  withDataDir(t);
  const repo = await gitRepo(t);
  enableGate(repo);
  const server = await serveV2(t, options);
  return { repo, server };
}

const prompts = (calls: ReadonlyArray<{ readonly path: string }>): number => calls.filter((call) => call.path.endsWith("/prompt")).length;

describe("stop hook without the gate", () => {
  it("is silent when the gate is off and no job runs", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const result = await stopHook(repo);
    assert.deepEqual([result.exitCode, result.stdout, result.stderr], [0, "", ""]);
  });

  it("reports running and waiting jobs of this session, and only those", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    upsertJob(repo, { id: "task-run", type: "task", status: "running", sessionId: "claude-session" });
    upsertJob(repo, { id: "task-wait", type: "task", status: "waiting-input", sessionId: "claude-session" });
    upsertJob(repo, { id: "task-other", type: "task", status: "running", sessionId: "someone-else" });
    upsertJob(repo, { id: "task-done", type: "task", status: "completed", sessionId: "claude-session" });
    const result = await stopHook(repo);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /task-wait is waiting for an answer\. Check \/opencode:status task-wait and reply with \/opencode:answer task-wait <answer>, or use \/opencode:cancel task-wait to stop it\./);
    assert.match(result.stderr, /task-run is still running\. Check \/opencode:status and use \/opencode:cancel task-run/);
    assert.doesNotMatch(result.stderr, /task-other|task-done/);
  });

  it("reports every job when the payload has no session id", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    upsertJob(repo, { id: "task-other", type: "task", status: "running", sessionId: "someone-else" });
    const result = await stopHook(repo, { input: JSON.stringify({ cwd: repo }) });
    assert.match(result.stderr, /task-other is still running/);
  });

  it("works with a state that has no job list", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    updateState(repo, (state) => {
      delete state.jobs;
    });
    const result = await stopHook(repo);
    assert.deepEqual([result.exitCode, result.stdout, result.stderr], [0, "", ""]);
  });

  it("falls back to CLAUDE_PROJECT_DIR when the payload has no cwd", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    upsertJob(repo, { id: "task-run", type: "task", status: "running" });
    const result = await stopHook(repo, { input: "{}", env: { CLAUDE_PROJECT_DIR: repo } });
    assert.match(result.stderr, /task-run is still running/);
  });

  it("leaves the gate off when its setting is false", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    updateState(repo, (state) => {
      state.config = { reviewGate: false, other: true };
    });
    const result = await stopHook(repo);
    assert.deepEqual([result.exitCode, result.stdout, result.stderr], [0, "", ""]);
  });
});

describe("stop hook skips", () => {
  it("skips a clean tree, records the baseline and appends the running-job note", async (t) => {
    const { repo, server } = await armed(t);
    upsertJob(repo, { id: "task-run", type: "task", status: "running", sessionId: "claude-session" });
    const result = await stopHook(repo, { baseUrl: server.baseUrl });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /OpenCode stop review skipped: git shows no uncommitted change\.\n/);
    assert.match(result.stderr, /task-run is still running/);
    assert.equal(field(loadState(repo)["gateLast"], "reviewed"), false);
    assert.equal(prompts(server.calls), 0);
  });

  it("skips an unchanged tree after an allowed review", async (t) => {
    const { repo, server } = await armed(t);
    dirty(repo);
    assert.equal((await stopHook(repo, { baseUrl: server.baseUrl })).stdout, "");
    assert.equal(prompts(server.calls), 1);
    const again = await stopHook(repo, { baseUrl: server.baseUrl });
    assert.match(again.stderr, /skipped: no change since the last allowed stop review/);
    assert.equal(prompts(server.calls), 1);
  });

  it("reviews again after the tree changes", async (t) => {
    const { repo, server } = await armed(t);
    dirty(repo);
    await stopHook(repo, { baseUrl: server.baseUrl });
    dirty(repo, "export const one = 3;\n");
    await stopHook(repo, { baseUrl: server.baseUrl });
    assert.equal(prompts(server.calls), 2);
  });

  it("reviews every stop when the folder is not a git repository", async (t) => {
    withDataDir(t);
    const { plainDir } = await import("./support.ts");
    const dir = plainDir(t);
    enableGate(dir);
    const server = await serveV2(t, { text: "ALLOW: fine" });
    await stopHook(dir, { baseUrl: server.baseUrl });
    await stopHook(dir, { baseUrl: server.baseUrl });
    assert.equal(prompts(server.calls), 2);
    assert.equal(loadState(dir)["gateLast"], undefined, "no fingerprint, no record");
  });
});

describe("stop hook stops before the review", () => {
  it("says so when OpenCode is not running and keeps the note", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    enableGate(repo);
    dirty(repo);
    upsertJob(repo, { id: "task-run", type: "task", status: "running", sessionId: "claude-session" });
    const result = await stopHook(repo);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /OpenCode is not set up for the review gate\. Run \/opencode:setup\./);
    assert.match(result.stderr, /task-run is still running/);
  });

  it("skips the review when today's spend reached the daily budget", async (t) => {
    const { repo, server } = await armed(t);
    dirty(repo);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 1);
    assert.equal(appendAudit(repo, { status: "completed", usage: { costUSD: 5 }, completedAt: new Date().toISOString() }), true);
    const result = await stopHook(repo, { baseUrl: server.baseUrl });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /The stop-time OpenCode review was skipped: budget: today's spend \$5\.00 already reached the daily budget of \$1\.00/);
    assert.equal(prompts(server.calls), 0);
    assert.equal(loadState(repo)["gateLast"], undefined, "a skipped review is not recorded as reviewed");
  });

  it("reviews while the daily budget has room", async (t) => {
    const { repo, server } = await armed(t);
    dirty(repo);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 10);
    appendAudit(repo, { usage: { costUSD: 1 }, completedAt: new Date().toISOString() });
    await stopHook(repo, { baseUrl: server.baseUrl });
    assert.equal(prompts(server.calls), 1);
  });
});

describe("stop hook verdicts", () => {
  it("allows on ALLOW, records the reviewed tree and audits the spend", async (t) => {
    const { repo, server } = await armed(t);
    dirty(repo);
    const result = await stopHook(repo, { baseUrl: server.baseUrl });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(field(loadState(repo)["gateLast"], "reviewed"), true);
    assert.ok(readAudit({ workspace: repo }).some((line) => line["type"] === "gate" && line["outcome"] === "completed"));
  });

  it("blocks on BLOCK, puts the running-job note first, and does not record the tree", async (t) => {
    const { repo, server } = await armed(t, { text: "BLOCK: one must stay 1" });
    dirty(repo);
    upsertJob(repo, { id: "task-run", type: "task", status: "running", sessionId: "claude-session" });
    const result = await stopHook(repo, { baseUrl: server.baseUrl });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(jsonField(result.stdout, "decision"), "block");
    const reason = String(jsonField(result.stdout, "reason"));
    assert.match(reason, /^OpenCode task task-run is still running\..* OpenCode stop-time review found issues that still need fixes before ending the session: one must stay 1$/);
    assert.equal(loadState(repo)["gateLast"], undefined);
  });

  it("blocks on an answer that is not a verdict", async (t) => {
    const { repo, server } = await armed(t, { text: "Looks fine to me" });
    dirty(repo);
    const result = await stopHook(repo, { baseUrl: server.baseUrl });
    assert.match(String(jsonField(result.stdout, "reason")), /returned an unexpected answer/);
  });

  it("blocks with the failure when OpenCode rejects the prompt, and audits it as failed", async (t) => {
    const { repo, server } = await armed(t, { text: "ALLOW: x", onPrompt: () => ({ status: 429, error: "rate limited" }) });
    dirty(repo);
    const result = await stopHook(repo, { baseUrl: server.baseUrl });
    assert.equal(jsonField(result.stdout, "decision"), "block");
    assert.match(String(jsonField(result.stdout, "reason")), /^The stop-time OpenCode review failed: /);
    assert.ok(readAudit({ workspace: repo }).some((line) => line["type"] === "gate" && line["outcome"] === "failed"));
  });

  it("enforces OPENCODE_GATE_TIMEOUT_MS: a stalled review blocks with a timeout and is audited", async (t) => {
    const { repo, server } = await armed(t, { stall: true });
    dirty(repo);
    const started = Date.now();
    const result = await stopHook(repo, { baseUrl: server.baseUrl, env: { OPENCODE_GATE_TIMEOUT_MS: "500" } });
    assert.ok(Date.now() - started < 20_000, "the watchdog ends the wait");
    assert.equal(jsonField(result.stdout, "decision"), "block");
    assert.match(String(jsonField(result.stdout, "reason")), /The stop-time OpenCode review failed: .*timeout/i);
    assert.equal(loadState(repo)["gateLast"], undefined);
    assert.ok(readAudit({ workspace: repo }).some((line) => line["type"] === "gate" && line["outcome"] === "failed"));
  });
});

describe("stop hook input errors", () => {
  it("exits 1 with the parse message on invalid JSON", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const result = await stopHook(repo, { input: "{not json" });
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /JSON/);
  });

  it("ignores payload fields of the wrong type", async (t) => {
    withDataDir(t);
    const repo = await gitRepo(t);
    const result = await stopHook(repo, { input: JSON.stringify({ cwd: 5, session_id: 7 }), env: { CLAUDE_PROJECT_DIR: repo } });
    assert.deepEqual([result.exitCode, result.stdout], [0, ""]);
  });
});
