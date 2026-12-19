import "./fixtures/fast-polling.ts";
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { escalationAttempts, escalationPending, lastAttempt } from "../../../plugins/opencode/src/lib/attempts.ts";
import { escalationPrompt, remainingLimits, routeModel } from "../../../plugins/opencode/src/lib/model-routing.ts";
import { escalateJob, runRoutedTask } from "../../promise-api/jobs.ts";
import { setConfigValue, GLOBAL_SCOPE, MODEL_ENV } from "../../../plugins/opencode/src/lib/config.ts";
import { registerEscalationGate, unregisterEscalationGate } from "../../../plugins/opencode/src/lib/escalation-gates.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { isRecord, type JsonRecord } from "../../../plugins/opencode/src/lib/json.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { createGitRepo } from "../../helpers.mjs";
import { field, storedJobs, usageError } from "../../support.ts";
import { serveV2, type V2Options } from "../../v2-fixture.mjs";
import { dataDir, tmpWorkspace, useEnv, useFixtureServer } from "./fixtures/env.ts";

function profiles(t: TestContext): void {
  setConfigValue(GLOBAL_SCOPE, "profiles.cheap", "vendor/cheap");
  setConfigValue(GLOBAL_SCOPE, "profiles.smart", "vendor/smart#high");
  setConfigValue(GLOBAL_SCOPE, "profiles.best", "vendor/best");
  setConfigValue(GLOBAL_SCOPE, "escalate", ["cheap", "smart", "best"]);
  useEnv(t, { [MODEL_ENV]: undefined });
}

const REQUEST: JsonRecord = {
  taskText: "Fix the bug", agentName: "build", isWrite: true, resumeSessionId: null, model: "vendor/cheap", profile: "cheap", flags: { escalate: true },
};

function failedJob(workspace: string, fields: JsonRecord = {}): string {
  const job = createJobRecord(workspace, "task", { request: REQUEST, model: "vendor/cheap", agent: "build", ...fields });
  upsertJob(workspace, { id: job.id, status: "failed", opencodeSessionId: "ses_1", sessionId: "claude-1", errorMessage: "model overloaded", pid: 0, ...fields });
  return job.id;
}

const escalationOf = (workspace: string, id: string): unknown => field(findJob(workspace, id), "routing", "escalation");

describe("routeModel", () => {
  it("returns the model and where it came from", (t) => {
    dataDir(t);
    profiles(t);
    const workspace = tmpWorkspace(t);
    assert.deepEqual(routeModel("cheap", workspace, "task"), { model: "vendor/cheap", routing: { profile: "cheap", source: "--model" } });
    assert.deepEqual(routeModel("a/b", workspace, "task"), { model: "a/b", routing: { profile: null, source: "--model" } });
    assert.deepEqual(routeModel(undefined, workspace, "task"), { model: undefined, routing: { profile: null, source: "agent default" } });
  });

  it("names the profiles when a bare name is not one", (t) => {
    dataDir(t);
    profiles(t);
    assert.throws(() => routeModel("ghost", tmpWorkspace(t), "task"), usageError(/Unknown model or profile "ghost" \(--model\)\..*Profiles: cheap, smart, best\./));
  });

  it("says when there are no profiles at all", (t) => {
    dataDir(t);
    useEnv(t, { [MODEL_ENV]: "ghost" });
    assert.throws(() => routeModel(undefined, tmpWorkspace(t), "review"), usageError(new RegExp(`\\(${MODEL_ENV}\\)\\..*Profiles: \\(none\\)\\.`)));
  });
});

describe("escalateJob", () => {
  it("creates no retry when the job is cancelled while the next model is chosen", async (t) => {
    dataDir(t);
    profiles(t);
    const workspace = tmpWorkspace(t);
    const id = failedJob(workspace);
    registerEscalationGate({
      id: "cancel-meanwhile",
      veto: () => {
        upsertJob(workspace, { id, status: "cancelled" });
        return null;
      },
    });
    t.after(() => unregisterEscalationGate("cancel-meanwhile"));
    assert.equal(await escalateJob(workspace, id, REQUEST, []), null);
    assert.deepEqual(storedJobs(workspace).map((job) => [job.id, job["status"]]), [[id, "cancelled"]]);
    assert.equal(escalationOf(workspace, id), undefined);
  });

  it("records nothing and returns null for a job that is gone, but notes the model as tried", async (t) => {
    dataDir(t);
    profiles(t);
    const tried: Array<string | null> = [];
    assert.equal(await escalateJob(tmpWorkspace(t), "task-missing", REQUEST, tried), null);
    assert.deepEqual(tried, ["vendor/cheap"]);
  });

  it("notes a null model when neither the job nor the request has one", async (t) => {
    dataDir(t);
    const tried: Array<string | null> = [];
    await escalateJob(tmpWorkspace(t), "task-missing", { taskText: "x" }, tried);
    assert.deepEqual(tried, [null]);
  });

  it("creates the retry job for the next profile", async (t) => {
    dataDir(t);
    profiles(t);
    const workspace = tmpWorkspace(t);
    const id = failedJob(workspace, { title: "Fix it", files: ["a.ts"] });
    const tried: Array<string | null> = [];
    const next = await escalateJob(workspace, id, REQUEST, tried, { error: new Error("model overloaded"), spent: { costUSD: 0.1, steps: 2 } });
    assert.ok(next);
    assert.deepEqual(tried, ["vendor/cheap"]);
    assert.equal(field(next.request, "model"), "vendor/smart#high");
    assert.equal(field(next.request, "profile"), "smart");
    assert.equal(field(next.request, "resumeSessionId"), "ses_1");
    assert.equal(field(next.request, "originalTaskText"), "Fix the bug");
    assert.equal(field(next.request, "chainSinceMs"), 0);
    assert.deepEqual(field(next.request, "flags"), { escalate: true, model: "smart" });
    assert.match(String(field(next.request, "taskText")), /A previous attempt with vendor\/cheap did not finish this task: model overloaded\./);
    assert.match(String(field(next.request, "taskText")), /You now run as vendor\/smart#high/);

    const child = findJob(workspace, next.jobId);
    assert.equal(field(child, "parentJobId"), id);
    assert.equal(field(child, "model"), "vendor/smart#high");
    assert.equal(field(child, "title"), "Fix it");
    assert.equal(field(child, "routing", "source"), "escalation");
    assert.equal(field(child, "routing", "from"), id);
    assert.equal(field(child, "routing", "root"), id);
    assert.equal(typeof field(child, "logFile"), "string");
    assert.deepEqual(escalationOf(workspace, id), { to: next.jobId, profile: "smart", model: "vendor/smart#high" });
  });

  it("keeps the root of a chain and does not repeat a tried model", async (t) => {
    dataDir(t);
    profiles(t);
    const workspace = tmpWorkspace(t);
    const id = failedJob(workspace, { model: "vendor/smart#high", routing: { profile: "smart", source: "escalation", from: "task-root", root: "task-root" } });
    const request: JsonRecord = { ...REQUEST, model: "vendor/smart#high", profile: "smart" };
    const next = await escalateJob(workspace, id, request, ["vendor/cheap"]);
    assert.ok(next);
    assert.equal(field(next.request, "profile"), "best");
    assert.equal(field(findJob(workspace, next.jobId), "routing", "root"), "task-root");
  });

  it("starts the next attempt's usage window at the first attempt of a resumed session", async (t) => {
    dataDir(t);
    profiles(t);
    const workspace = tmpWorkspace(t);
    const createdAt = "2026-05-01T10:00:00.000Z";
    const id = failedJob(workspace, { createdAt });
    const resumed = await escalateJob(workspace, id, { ...REQUEST, resumeSessionId: "ses_old" }, []);
    assert.equal(field(resumed?.request, "chainSinceMs"), Date.parse(createdAt));

    const second = failedJob(workspace, { createdAt });
    const kept = await escalateJob(workspace, second, { ...REQUEST, resumeSessionId: "ses_old", chainSinceMs: 77 }, []);
    assert.equal(field(kept?.request, "chainSinceMs"), 77);

    const third = failedJob(workspace, { createdAt: "not a date" });
    const unknown = await escalateJob(workspace, third, { ...REQUEST, resumeSessionId: "ses_old" }, []);
    assert.equal(field(unknown?.request, "chainSinceMs"), 0);
  });

  it("records why a retry is not allowed", async (t) => {
    dataDir(t);
    profiles(t);
    const workspace = tmpWorkspace(t);
    const cancelled = failedJob(workspace, { status: "cancelled" });
    assert.equal(await escalateJob(workspace, cancelled, REQUEST, []), null);
    assert.deepEqual(escalationOf(workspace, cancelled), { to: null, reason: "the job was cancelled" });

    const unstarted = failedJob(workspace, { opencodeSessionId: null });
    await escalateJob(workspace, unstarted, REQUEST, []);
    assert.equal(field(escalationOf(workspace, unstarted), "reason"), "the run never reached OpenCode");

    const stopped = failedJob(workspace, { stopReason: "budget: too much" });
    await escalateJob(workspace, stopped, REQUEST, []);
    assert.equal(field(escalationOf(workspace, stopped), "reason"), "the job was stopped: budget: too much");

    const permission = failedJob(workspace);
    await escalateJob(workspace, permission, REQUEST, [], { error: new Error("OpenCode needs permission for edit: /x. Add a rule.") });
    assert.match(String(field(escalationOf(workspace, permission), "reason")), /needs a permission/);
  });

  it("records the reason when there is no list, an unknown profile or nothing left", async (t) => {
    dataDir(t);
    useEnv(t, { [MODEL_ENV]: undefined });
    const workspace = tmpWorkspace(t);
    const id = failedJob(workspace);
    await escalateJob(workspace, id, REQUEST, []);
    assert.match(String(field(escalationOf(workspace, id), "reason")), /--escalate needs profiles to try/);

    profiles(t);
    const named = failedJob(workspace);
    await escalateJob(workspace, named, { ...REQUEST, flags: { escalate: "ghost" } }, []);
    assert.match(String(field(escalationOf(workspace, named), "reason")), /"ghost", which is not a profile/);

    const last = failedJob(workspace, { model: "vendor/best" });
    await escalateJob(workspace, last, { ...REQUEST, model: "vendor/best", profile: "best" }, []);
    assert.equal(field(escalationOf(workspace, last), "reason"), "no untried profile after best in the escalate list (cheap, smart, best)");
  });

  it("stops when the attempts used up the cost or step limit", async (t) => {
    dataDir(t);
    profiles(t);
    const workspace = tmpWorkspace(t);
    const id = failedJob(workspace);
    const request: JsonRecord = { ...REQUEST, flags: { escalate: true, "max-cost": "1" } };
    assert.equal(await escalateJob(workspace, id, request, [], { spent: { costUSD: 1, steps: 3 } }), null);
    assert.match(String(field(escalationOf(workspace, id), "reason")), /the attempts used the whole --max-cost \(1 of 1 USD\)/);

    const withDefault = failedJob(workspace);
    setConfigValue(GLOBAL_SCOPE, "limits.maxSteps", 5);
    await escalateJob(workspace, withDefault, REQUEST, [], { spent: { costUSD: 0, steps: 5 } });
    assert.match(String(field(escalationOf(workspace, withDefault), "reason")), /the whole --max-steps \(5 of 5 steps\)/);
  });

  it("passes on what is left of the limits", async (t) => {
    dataDir(t);
    profiles(t);
    const workspace = tmpWorkspace(t);
    const id = failedJob(workspace);
    const next = await escalateJob(workspace, id, { ...REQUEST, flags: { escalate: true, "max-cost": "1", "max-steps": "10" } }, [], { spent: { costUSD: 0.25, steps: 4 } });
    assert.deepEqual(field(next?.request, "flags"), { escalate: true, "max-cost": "0.75", "max-steps": "6", model: "smart" });
  });
});

describe("remainingLimits edge cases", () => {
  it("skips limits that are not numbers and keeps unrelated flags", () => {
    assert.deepEqual(remainingLimits({ "max-cost": "lots", other: 1 }, { costUSD: 5, steps: 5 }).flags, { "max-cost": "lots", other: 1 });
  });

  it("rounds away floating point noise", () => {
    assert.equal(remainingLimits({ "max-cost": "0.3" }, { costUSD: 0.1, steps: 0 }).flags["max-cost"], "0.2");
  });

  it("does not change the flags it was given", () => {
    const flags = { "max-cost": "1" };
    remainingLimits(flags, { costUSD: 0.5, steps: 0 });
    assert.deepEqual(flags, { "max-cost": "1" });
  });
});

describe("escalationPrompt", () => {
  it("falls back to defaults for a job without details", () => {
    const prompt = escalationPrompt({}, {}, "p/m");
    assert.match(prompt, /A previous attempt with the default model did not finish this task: it failed\./);
    assert.ok(prompt.endsWith("Original task:\n\n"));
  });

  it("prefers the original task text and tails long verify output", () => {
    const output = `${"x".repeat(5000)}END`;
    const prompt = escalationPrompt(
      { model: "a/b", errorMessage: "verify failed", verify: { passed: false, cmd: "npm test", output } },
      { originalTaskText: "first", taskText: "second", model: "c/d" },
      "p/m",
    );
    assert.match(prompt, /with a\/b did not finish this task: verify failed\./);
    assert.match(prompt, /The verification command `npm test` failed:/);
    assert.ok(prompt.includes("x".repeat(3997) + "END"));
    assert.ok(!prompt.includes("x".repeat(4000)));
    assert.ok(prompt.endsWith("first"));
  });

  it("uses the request's model and ignores a passing verification", () => {
    const prompt = escalationPrompt({ verify: { passed: true, cmd: "t" } }, { model: "c/d", taskText: "go" }, "p/m");
    assert.match(prompt, /with c\/d did/);
    assert.ok(!prompt.includes("verification command"));
    assert.ok(prompt.endsWith("go"));
  });

  it("handles a failed verification without output", () => {
    assert.match(escalationPrompt({ verify: { passed: false, cmd: "t" } }, {}, "p/m"), /```\n\n```/);
  });
});

describe("escalation chains in the state", () => {
  function chain(workspace: string): { readonly root: string; readonly second: string; readonly third: string } {
    const third = createJobRecord(workspace, "task", {}).id;
    const second = createJobRecord(workspace, "task", {}).id;
    const root = createJobRecord(workspace, "task", {}).id;
    upsertJob(workspace, { id: root, routing: { escalation: { to: second } } });
    upsertJob(workspace, { id: second, routing: { escalation: { to: third } } });
    return { root, second, third };
  }

  it("follows a chain to its last attempt", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    const { root, second, third } = chain(workspace);
    const rootJob = findJob(workspace, root);
    assert.deepEqual(escalationAttempts(workspace, rootJob).map((job) => job.id), [root, second, third]);
    assert.equal(rootJob && lastAttempt(workspace, rootJob).id, third);
    const last = findJob(workspace, third);
    assert.equal(last && lastAttempt(workspace, last).id, third);
  });

  it("is empty for no job and stops at a missing attempt", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    assert.deepEqual(escalationAttempts(workspace, null), []);
    assert.deepEqual(escalationAttempts(workspace, undefined), []);
    const root = createJobRecord(workspace, "task", {}).id;
    upsertJob(workspace, { id: root, routing: { escalation: { to: "task-gone" } } });
    assert.deepEqual(escalationAttempts(workspace, findJob(workspace, root)).map((job) => job.id), [root]);
  });

  it("stops at a cycle", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    const a = createJobRecord(workspace, "task", {}).id;
    const b = createJobRecord(workspace, "task", {}).id;
    upsertJob(workspace, { id: a, routing: { escalation: { to: b } } });
    upsertJob(workspace, { id: b, routing: { escalation: { to: a } } });
    assert.deepEqual(escalationAttempts(workspace, findJob(workspace, a)).map((job) => job.id), [a, b]);
  });

  it("ignores an escalation record that does not name a job", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    const a = createJobRecord(workspace, "task", {}).id;
    upsertJob(workspace, { id: a, routing: { escalation: { to: null, reason: "no" } } });
    assert.deepEqual(escalationAttempts(workspace, findJob(workspace, a)).map((job) => job.id), [a]);
  });
});

describe("escalationPending", () => {
  const alive = process.pid;
  const flagged = { status: "failed", request: { flags: { escalate: true } }, pid: alive };

  it("is true for a failed job of a live worker that has no decision yet", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    const id = createJobRecord(workspace, "task", {}).id;
    upsertJob(workspace, { id, ...flagged });
    assert.equal(escalationPending(findJob(workspace, id)), true);
  });

  it("is false when any condition is missing", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    const check = (fields: JsonRecord): boolean => {
      const id = createJobRecord(workspace, "task", {}).id;
      upsertJob(workspace, { id, ...flagged, ...fields });
      return escalationPending(findJob(workspace, id));
    };
    assert.equal(check({ status: "running" }), false);
    assert.equal(check({ request: { flags: {} } }), false);
    assert.equal(check({ request: {} }), false);
    assert.equal(check({ routing: { escalation: { to: null } } }), false);
    assert.equal(check({ pid: 2_147_483_000 }), false);
    assert.equal(check({ pid: null }), false);
    assert.equal(escalationPending(null), false);
    assert.equal(escalationPending(undefined), false);
  });
});

async function routed(t: TestContext, fixture: V2Options) {
  dataDir(t);
  profiles(t);
  const server = await serveV2(t, fixture);
  useFixtureServer(t, server.baseUrl);
  const workspace = await createGitRepo(t);
  const request = (flags: JsonRecord): JsonRecord => ({ ...REQUEST, flags });
  const start = (flags: JsonRecord): string => createJobRecord(workspace, "task", { request: request(flags), model: "vendor/cheap", agent: "build" }).id;
  return { server, workspace, request, start };
}

describe("runRoutedTask", () => {
  it("runs once and reports success without a chain record", async (t) => {
    const { workspace, request, start } = await routed(t, { outcome: "succeeded" });
    const id = start({});
    assert.deepEqual(await runRoutedTask(workspace, id, request({})), { jobId: id, ok: true });
    assert.equal(field(findJob(workspace, id), "routing", "chain"), undefined);
  });

  it("reports the error of a failed run when escalation is off", async (t) => {
    const { workspace, request, start } = await routed(t, { outcome: "failed" });
    const id = start({});
    const result = await runRoutedTask(workspace, id, request({}));
    assert.equal(result.ok, false);
    assert.equal(result.jobId, id);
    assert.ok(result.error);
    assert.equal(field(findJob(workspace, id), "routing", "escalation"), undefined);
  });

  it("retries a failed run with the next profile and records the chain on the last attempt", async (t) => {
    const prompts: string[] = [];
    const { workspace, request, start, server } = await routed(t, { outcome: (n) => (n === 1 ? "failed" : "succeeded"), onPrompt: (text) => void prompts.push(text) });
    const id = start({ escalate: true });
    const result = await runRoutedTask(workspace, id, request({ escalate: true }));
    assert.equal(result.ok, true);
    assert.notEqual(result.jobId, id);
    assert.equal(prompts.length, 2);
    assert.equal(server.calls.filter((call) => call.path === "/api/session" && call.method === "POST").length, 1);
    const first = findJob(workspace, id);
    assert.equal(field(first, "routing", "escalation", "to"), result.jobId);
    const last = findJob(workspace, result.jobId);
    assert.equal(field(last, "routing", "chain", "attempts"), 2);
    assert.ok(isRecord(field(last, "routing", "chain", "usage")));
    assert.equal(field(last, "status"), "completed");
    assert.equal(escalationAttempts(workspace, first).length, 2);
  });

  it("walks the whole list and stops with the reason when every profile failed", async (t) => {
    const { workspace, request, start } = await routed(t, { outcome: "failed" });
    const id = start({ escalate: true });
    const result = await runRoutedTask(workspace, id, request({ escalate: true }));
    assert.equal(result.ok, false);
    const attempts = escalationAttempts(workspace, findJob(workspace, id));
    assert.equal(attempts.length, 3);
    const last = attempts.at(-1);
    assert.equal(result.jobId, last?.id);
    assert.equal(field(last, "routing", "escalation", "reason"), "no untried profile after best in the escalate list (cheap, smart, best)");
    assert.equal(field(last, "routing", "chain", "attempts"), 3);
  });

  it("stops escalating when the chain used up --max-steps", async (t) => {
    const { workspace, request, start } = await routed(t, { outcome: "failed" });
    const flags = { escalate: true, "max-steps": "1" };
    const id = start(flags);
    const result = await runRoutedTask(workspace, id, request(flags));
    assert.equal(result.ok, false);
    assert.equal(escalationAttempts(workspace, findJob(workspace, id)).length, 1);
    assert.match(String(field(findJob(workspace, id), "routing", "escalation", "reason")), /the attempts used the whole --max-steps/);
  });
});
