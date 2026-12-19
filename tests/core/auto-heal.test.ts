import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { useDataDir } from "../support.ts";
import { serveV2 } from "../v2-fixture.mjs";
import { readAudit } from "../../plugins/opencode/src/lib/audit.ts";
import { findJob } from "../../plugins/opencode/src/lib/job-control.ts";
import { upsertJob } from "../../plugins/opencode/src/lib/state.ts";
import { autoHealJob, autoHealJobs } from "../../plugins/opencode/src/lib/auto-heal.ts";

const outcomes = (workspace: string) => readAudit({ workspace }).map((entry) => [entry["jobId"], entry["outcome"]]);

test("a healed job has its audit line in the same state update as its final status, once", async (t) => {
  useDataDir(t, createTmpDir("opencode-heal"));
  const workspace = createTmpDir("opencode-heal-ws");
  t.after(() => cleanupTmpDir(workspace));
  const done = await serveV2(t);
  const failing = await serveV2(t, { outcome: "failed" });
  const completed = { id: "task-done", type: "task", status: "running", opencodeSessionId: done.sessionID, startedAt: new Date(done.now).toISOString() };
  const failed = { id: "task-broken", type: "task", status: "running", opencodeSessionId: failing.sessionID, startedAt: new Date(failing.now).toISOString() };
  upsertJob(workspace, completed);
  upsertJob(workspace, failed);

  assert.equal((await autoHealJob(workspace, completed, done)).action, "healed-completed");
  assert.equal((await autoHealJob(workspace, failed, failing)).action, "healed-failed");

  assert.deepEqual(outcomes(workspace), [["task-done", "completed"], ["task-broken", "failed"]]);
  assert.ok(findJob(workspace, "task-done")?.["auditedAt"]);
  upsertJob(workspace, { id: "task-done", status: "running" });
  await autoHealJob(workspace, completed, done);
  assert.equal(readAudit({ workspace }).length, 2, "a job is audited once");
});

test("a dry run writes nothing, and a job whose service cannot be reached is skipped, not failed", async (t) => {
  useDataDir(t, createTmpDir("opencode-heal"));
  const workspace = createTmpDir("opencode-heal-ws");
  t.after(() => cleanupTmpDir(workspace));
  const done = await serveV2(t);
  const job = { id: "task-dry", type: "task", status: "running", opencodeSessionId: done.sessionID, startedAt: new Date(done.now).toISOString() };
  upsertJob(workspace, job);

  assert.equal((await autoHealJob(workspace, job, { ...done, dryRun: true })).action, "would-complete");
  assert.equal(findJob(workspace, job.id)?.status, "running");

  const lost = await autoHealJobs(workspace, [job], { baseUrl: "http://127.0.0.1:1" });
  assert.deepEqual(lost.actions, []);
  assert.equal(lost.jobs[0]?.status, "running");
  assert.deepEqual(readAudit({ workspace }), []);
});
