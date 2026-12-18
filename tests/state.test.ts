import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTmpDir, cleanupTmpDir, setupTestEnv } from "./helpers.mjs";
import { loadState, saveState, updateState, generateJobId, upsertJob, upsertJobWhen, stateRoot, listWorkspaceStates, loadPluginConfig, updatePluginConfig, retainJobsWhen } from "../plugins/opencode/src/lib/state.ts";

let tmpDir = "";
const workspace = "/test/workspace";

beforeEach(() => {
  tmpDir = createTmpDir();
  setupTestEnv(tmpDir);
});

afterEach(() => {
  cleanupTmpDir(tmpDir);
});

describe("state", () => {
  it("loadState returns default when no file exists", () => {
    const state = loadState(workspace);
    assert.deepEqual(state, { config: {}, jobs: [] });
  });

  it("saveState and loadState roundtrip", () => {
    const data = { config: { reviewGate: true }, jobs: [{ id: "test-1" }] };
    saveState(workspace, data);
    const loaded = loadState(workspace);
    assert.deepEqual(loaded, { ...data, workspace });
  });

  it("listWorkspaceStates finds every workspace that recorded its path", () => {
    upsertJob("/workspace/a", { id: "task-a" });
    upsertJob("/workspace/b", { id: "task-b" });
    const found = listWorkspaceStates().map((s) => [s.workspace, s.jobs.map((j) => j.id)]).sort();
    assert.deepEqual(found, [["/workspace/a", ["task-a"]], ["/workspace/b", ["task-b"]]]);
  });

  it("upsertJobWhen writes only when the current record passes the check", () => {
    upsertJob(workspace, { id: "task-x", status: "cancelled" });
    const notCancelled = (job: { readonly [key: string]: unknown } | undefined) => job?.["status"] !== "cancelled";
    assert.equal(upsertJobWhen(workspace, { id: "task-x", status: "running" }, notCancelled), false);
    assert.equal(loadState(workspace).jobs?.[0]?.["status"], "cancelled");
    assert.equal(upsertJobWhen(workspace, { id: "task-y", status: "running" }, notCancelled), true, "a missing record is passed as undefined");
    assert.equal(upsertJobWhen(workspace, { id: "task-z", status: "running" }, (job) => job !== undefined), false);
    assert.deepEqual(loadState(workspace).jobs?.map((job) => [job.id, job["status"]]), [["task-x", "cancelled"], ["task-y", "running"]]);
  });

  it("plugin config is shared by all workspaces", () => {
    updatePluginConfig((config) => {
      config.model = "vendor/model";
    });
    assert.deepEqual(loadPluginConfig(), { model: "vendor/model" });
  });

  it("updateState applies mutator", () => {
    const result = updateState(workspace, (state) => {
      state.config = { ...state.config, reviewGate: true };
    });
    assert.equal(result.config?.["reviewGate"], true);
  });

  it("generateJobId creates unique IDs with prefix", () => {
    const id1 = generateJobId("review");
    const id2 = generateJobId("review");
    assert.ok(id1.startsWith("review-"));
    assert.notEqual(id1, id2);
  });

  it("upsertJob inserts new job", () => {
    upsertJob(workspace, { id: "job-1", status: "running" });
    const state = loadState(workspace);
    assert.equal(state.jobs?.length, 1);
    assert.equal(state.jobs?.[0]?.id, "job-1");
    assert.ok(state.jobs?.[0]?.createdAt);
  });

  it("upsertJob updates existing job", () => {
    upsertJob(workspace, { id: "job-1", status: "running" });
    upsertJob(workspace, { id: "job-1", status: "completed" });
    const state = loadState(workspace);
    assert.equal(state.jobs?.length, 1);
    assert.equal(state.jobs?.[0]?.status, "completed");
  });

  it("pruning keeps the newest 50 jobs, plus every retained job", () => {
    retainJobsWhen((job) => job.keepForTest === true);
    upsertJob(workspace, { id: "kept", status: "completed", keepForTest: true });
    upsertJob(workspace, { id: "old", status: "completed" });
    updateState(workspace, (state) => {
      for (const job of state.jobs ?? []) job["updatedAt"] = "2000-01-01T00:00:00Z";
    });
    for (let i = 0; i < 60; i++) upsertJob(workspace, { id: `job-${i}`, status: "completed" });
    const ids = (loadState(workspace).jobs ?? []).map((job) => job.id);
    assert.equal(ids.length, 50);
    assert.ok(ids.includes("kept"));
    assert.ok(!ids.includes("old"));
    assert.ok(ids.includes("job-59"));
  });

  it("stateRoot is deterministic for same workspace", () => {
    const root1 = stateRoot(workspace);
    const root2 = stateRoot(workspace);
    assert.equal(root1, root2);
  });

  it("stateRoot differs for different workspaces", () => {
    const root1 = stateRoot("/workspace/a");
    const root2 = stateRoot("/workspace/b");
    assert.notEqual(root1, root2);
  });
});
