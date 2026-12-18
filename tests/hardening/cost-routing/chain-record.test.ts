import "./fixtures/fast-polling.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { GLOBAL_SCOPE, MODEL_ENV, setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { snapshotWorktree } from "../../../plugins/opencode/src/lib/git.ts";
import { escalationAttempts } from "../../../plugins/opencode/src/lib/attempts.ts";
import { runRoutedTask } from "../../../plugins/opencode/src/lib/model-routing.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { recordAudit } from "../../../plugins/opencode/src/lib/audit.ts";
import { withRunSignal } from "../../../plugins/opencode/src/lib/run-signal.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { createGitRepo } from "../../helpers.mjs";
import { field } from "../../support.ts";
import { dataDir, useEnv } from "./fixtures/env.ts";

const REQUEST = { taskText: "Fix it", agentName: "build", isWrite: true, resumeSessionId: null, model: "vendor/cheap", profile: "cheap", flags: { escalate: true } };

function unreachableServer(t: TestContext): void {
  dataDir(t);
  useEnv(t, {
    [MODEL_ENV]: undefined,
    OPENCODE_SERVER_URL: "http://127.0.0.1:1",
    OPENCODE_SERVER_PASSWORD: "fixture",
    OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_PROMPT_TIMEOUT_MS: "2000",
    OPENCODE_COMPANION_SESSION_ID: "hardening",
  });
  setConfigValue(GLOBAL_SCOPE, "profiles.cheap", "vendor/cheap");
  setConfigValue(GLOBAL_SCOPE, "profiles.smart", "vendor/smart");
  setConfigValue(GLOBAL_SCOPE, "escalate", ["cheap", "smart"]);
}

describe("a routed task whose server cannot be reached", () => {
  it("fails without a chain record when the job is not part of a chain", async (t) => {
    unreachableServer(t);
    const workspace = await createGitRepo(t);
    const job = createJobRecord(workspace, "task", { request: REQUEST, model: "vendor/cheap" });
    const result = await runRoutedTask(workspace, job.id, REQUEST);
    assert.equal(result.ok, false);
    assert.equal(result.jobId, job.id);
    assert.equal(field(findJob(workspace, job.id), "routing", "chain"), undefined);
    assert.match(String(field(findJob(workspace, job.id), "routing", "escalation", "reason")), /never reached OpenCode/);
  });

  it("records the files changed since the first attempt and no usage on the last attempt of a chain", async (t) => {
    unreachableServer(t);
    const workspace = await createGitRepo(t);
    const before = await snapshotWorktree(workspace);
    assert.ok(before);
    fs.writeFileSync(path.join(workspace, "changed.txt"), "x\n");
    const job = createJobRecord(workspace, "task", { request: REQUEST, model: "vendor/cheap", worktreeBefore: before });
    upsertJob(workspace, { id: job.id, routing: { profile: "cheap", source: "--model", root: job.id } });
    const result = await runRoutedTask(workspace, job.id, REQUEST);
    assert.equal(result.ok, false);
    const stored = findJob(workspace, job.id);
    assert.deepEqual(field(stored, "filesChanged", "files"), ["changed.txt"]);
    assert.deepEqual(field(stored, "routing", "chain"), { attempts: 1, usage: null });
  });

  it("keeps the chain going through failed attempts with a stored session, and gives no usage when the server is down", async (t) => {
    unreachableServer(t);
    const workspace = await createGitRepo(t);
    const job = createJobRecord(workspace, "task", { request: REQUEST, model: "vendor/cheap" });
    upsertJob(workspace, { id: job.id, opencodeSessionId: "ses_1", routing: { profile: "cheap", source: "--model", root: job.id } });
    const result = await runRoutedTask(workspace, job.id, REQUEST);
    assert.equal(result.ok, false);
    const attempts = escalationAttempts(workspace, findJob(workspace, job.id));
    assert.equal(attempts.length, 2);
    assert.equal(result.jobId, attempts.at(-1)?.id);
    assert.equal(field(attempts.at(-1), "routing", "chain", "usage"), null);
    assert.equal(field(attempts.at(-1), "routing", "chain", "attempts"), 2);
  });

  it("does not escalate a run that was interrupted", async (t) => {
    unreachableServer(t);
    const workspace = await createGitRepo(t);
    const job = createJobRecord(workspace, "task", { request: REQUEST, model: "vendor/cheap" });
    upsertJob(workspace, { id: job.id, opencodeSessionId: "ses_1", routing: { profile: "cheap", source: "--model", root: job.id } });
    const interrupted = new AbortController();
    interrupted.abort();
    const result = await withRunSignal(interrupted.signal, () => runRoutedTask(workspace, job.id, REQUEST));
    assert.equal(result.ok, false);
    assert.equal(result.jobId, job.id);
    assert.equal(escalationAttempts(workspace, findJob(workspace, job.id)).length, 1);
  });
});

describe("recordAudit on an unusable state", () => {
  it("returns false instead of throwing", (t) => {
    dataDir(t);
    assert.equal(recordAudit("bad\0workspace", "task-1"), false);
  });
});
