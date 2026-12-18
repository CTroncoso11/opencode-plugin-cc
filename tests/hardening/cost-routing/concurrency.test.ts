import "./fixtures/fast-polling.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { readAudit } from "../../../plugins/opencode/src/lib/audit.ts";
import { getScopeConfig, GLOBAL_SCOPE, MODEL_ENV } from "../../../plugins/opencode/src/lib/config.ts";
import { findJob } from "../../../plugins/opencode/src/lib/job-control.ts";
import { runRoutedTask } from "../../../plugins/opencode/src/lib/model-routing.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";
import { createGitRepo } from "../../helpers.mjs";
import { serveV2 } from "../../v2-fixture.mjs";
import { field, keysOf } from "../../support.ts";
import { dataDir, tmpWorkspace, useEnv, useFixtureServer } from "./fixtures/env.ts";

const WRITER = path.resolve(import.meta.dirname, "fixtures/writer.ts");

const WRITER_TIMEOUT_MS = 60_000;

function runWriter(data: string, workspace: string, name: string, lines: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", WRITER, workspace, name, String(lines)], {
      env: { ...process.env, OPENCODE_COMPANION_DATA: data },
      stdio: "ignore",
    });
    const guard = setTimeout(() => child.kill(), WRITER_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(guard);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(guard);
      resolve(code);
    });
  });
}

describe("concurrent processes", () => {
  it("keep every setting and every audit line written at the same time", async (t) => {
    const data = dataDir(t);
    const workspace = tmpWorkspace(t);
    const names = Array.from({ length: 6 }, (_, i) => `p${i}`);
    const codes = await Promise.all(names.map((name) => runWriter(data, workspace, name, 15)));
    assert.deepEqual(codes, names.map(() => 0));
    const global = getScopeConfig(GLOBAL_SCOPE);
    assert.deepEqual(keysOf(field(global, "profiles")).sort(), names);
    assert.deepEqual(keysOf(field(getScopeConfig(workspace), "profiles")).sort(), names);
    const entries = readAudit({ workspace });
    assert.equal(entries.length, names.length * 15);
    assert.equal(new Set(entries.map((entry) => entry["jobId"])).size, names.length * 15);
  });
});

describe("concurrent routed tasks", () => {
  it("run side by side without mixing their jobs or chains", async (t) => {
    dataDir(t);
    useEnv(t, { [MODEL_ENV]: undefined });
    const server = await serveV2(t, { outcome: "succeeded" });
    useFixtureServer(t, server.baseUrl);
    const workspace = await createGitRepo(t);
    const request = { taskText: "Do it", agentName: "build", isWrite: true, resumeSessionId: null, model: null, flags: {} };
    const ids = Array.from({ length: 4 }, () => createJobRecord(workspace, "task", { request }).id);
    const results = await Promise.all(ids.map((id) => runRoutedTask(workspace, id, request)));
    assert.deepEqual(results.map((result) => result.jobId), ids);
    assert.ok(results.every((result) => result.ok));
    for (const id of ids) assert.equal(field(findJob(workspace, id), "status"), "completed");
  });
});
