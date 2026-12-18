import { describe, it, before, after, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import type { V2Options, serveV2 as ServeV2 } from "./v2-fixture.mjs";
import type { NotifierHandle } from "../plugins/opencode/src/lib/notify.ts";

let dataDir: string;
let workspace: string;
let serveV2: typeof ServeV2;
let notifier: NotifierHandle;
const sent: Array<{ title: string; body: string }> = [];

// Read when src/lib/opencode-server.ts loads, so every module that imports it loads below.
const load = async () => ({
  ...await import("../plugins/opencode/src/lib/task-runner.ts"),
  ...await import("../plugins/opencode/src/lib/tracked-jobs.ts"),
  ...await import("../plugins/opencode/src/lib/job-control.ts"),
  ...await import("../plugins/opencode/src/lib/config.ts"),
  ...await import("../plugins/opencode/src/lib/state.ts"),
});
let lib: Awaited<ReturnType<typeof load>>;

const ENV_KEYS = [
  "OPENCODE_COMPANION_DATA", "OPENCODE_SERVER_URL", "OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME",
  "OPENCODE_COMPLETION_POLL_MS", "OPENCODE_PROMPT_TIMEOUT_MS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

before(async () => {
  dataDir = createTmpDir("opencode-ux-hooks");
  workspace = createTmpDir("ux-hooks-workspace");
  process.env["OPENCODE_COMPANION_DATA"] = dataDir;
  process.env["OPENCODE_SERVER_PASSWORD"] = "fixture";
  process.env["OPENCODE_SERVER_USERNAME"] = "opencode";
  process.env["OPENCODE_COMPLETION_POLL_MS"] = "10";
  process.env["OPENCODE_PROMPT_TIMEOUT_MS"] = "5000";
  ({ serveV2 } = await import("./v2-fixture.mjs"));
  await import("../plugins/opencode/src/lib/job-hooks/ux.ts");
  ({ notifier } = await import("../plugins/opencode/src/lib/notify.ts"));
  notifier.send = (title, body) => {
    sent.push({ title, body });
    return true;
  };
  lib = await load();
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  cleanupTmpDir(dataDir);
  cleanupTmpDir(workspace);
});

afterEach(() => {
  sent.length = 0;
});

const taskRequest = (flags: Record<string, unknown>) =>
  ({ taskText: "Do it", agentName: "build", isWrite: true, resumeSessionId: null, model: null, flags });

async function runFixtureTask(t: TestContext, flags: Record<string, unknown> = {}, fixture: V2Options = {}) {
  const server = await serveV2(t, fixture);
  process.env["OPENCODE_SERVER_URL"] = server.baseUrl;
  const request = taskRequest(flags);
  const job = lib.createJobRecord(workspace, "task", { request });
  const error: unknown = await lib.runTask(workspace, job.id, request).then(() => null, (err: unknown) => err);
  return { job: lib.findJob(workspace, job.id), error };
}

describe("ux job hook", () => {
  it("notifies with --notify, naming the job and its title", async (t) => {
    const { job, error } = await runFixtureTask(t, { notify: true, title: "Fix it" });
    assert.equal(error, null);
    assert.equal(job?.title, "Fix it");
    assert.deepEqual(sent, [{ title: "OpenCode job completed", body: `Fix it (${job?.id})` }]);
  });

  it("does not notify without --notify or the notify setting", async (t) => {
    await runFixtureTask(t);
    assert.deepEqual(sent, []);
  });

  it("the notify setting turns it on, and a failure says why", async (t) => {
    lib.setConfigValue(workspace, "notify", true);
    t.after(() => lib.setConfigValue(workspace, "notify", undefined));
    const { job, error } = await runFixtureTask(t, {}, { outcome: "failed" });
    assert.ok(error);
    assert.equal(job?.status, "failed");
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.title, "OpenCode job failed");
    assert.match(sent[0]?.body ?? "", new RegExp(`^task \\(${job?.id}\\): `));
  });

  it("notifies when the run fails before the session exists", async () => {
    const saved = process.env["OPENCODE_SERVER_URL"];
    process.env["OPENCODE_SERVER_URL"] = "http://127.0.0.1:9";
    try {
      const request = taskRequest({ notify: true });
      const created = lib.createJobRecord(workspace, "task", { request });
      await assert.rejects(lib.runTask(workspace, created.id, request));
      assert.equal(lib.findJob(workspace, created.id)?.status, "failed");
      assert.equal(sent.length, 1);
      assert.equal(sent[0]?.title, "OpenCode job failed");
      assert.match(sent[0]?.body ?? "", new RegExp(`^task \\(${created.id}\\): `));
    } finally {
      process.env["OPENCODE_SERVER_URL"] = saved;
    }
  });

  it("notifies when a review with --notify ends, and never for a cancelled job", async () => {
    const review = lib.createJobRecord(workspace, "review", { title: "Check", notify: true });
    await lib.runTrackedJob(workspace, review, () => Promise.resolve({ summary: "ok" }));
    assert.deepEqual(sent, [{ title: "OpenCode job completed", body: `Check (${review.id})` }]);
    sent.length = 0;
    const plain = lib.createJobRecord(workspace, "review", {});
    await lib.runTrackedJob(workspace, plain, () => Promise.resolve({ summary: "ok" }));
    const cancelled = lib.createJobRecord(workspace, "task", { request: { flags: { notify: true } } });
    await assert.rejects(lib.runTrackedJob(workspace, cancelled, () => {
      lib.upsertJob(workspace, { id: cancelled.id, status: "cancelled" });
      return Promise.reject(new Error("aborted"));
    }));
    assert.deepEqual(sent, []);
  });

  it("a notifier error never fails the job", async (t) => {
    const original = notifier.send;
    notifier.send = () => {
      throw new Error("no display");
    };
    t.after(() => {
      notifier.send = original;
    });
    const { job, error } = await runFixtureTask(t, { notify: true });
    assert.equal(error, null);
    assert.equal(job?.status, "completed");
  });

  it("records the parent of a resumed session", async (t) => {
    const { job: parent } = await runFixtureTask(t);
    assert.ok(parent);
    const { job } = await runFixtureTask(t, { "resume-job": parent.id });
    assert.equal(job?.parentJobId, parent.id);
  });
});
