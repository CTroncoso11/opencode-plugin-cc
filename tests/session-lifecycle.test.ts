import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { cleanupTmpDir, createTmpDir } from "./helpers.mjs";
import { useDataDir } from "./support.ts";
import { serveV2 } from "./v2-fixture.mjs";
import { findJob } from "../plugins/opencode/src/lib/job-control.ts";
import { upsertJob } from "../plugins/opencode/src/lib/state.ts";

const HOOK = path.resolve("plugins/opencode/src/session-lifecycle-hook.ts");
const NODE_FLAGS = process.versions.bun ? [] : ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
  assert.ok(child.pid);
  return child.pid;
}

function runHook(cwd: string, env: Readonly<Record<string, string>>): Promise<number | null> {
  const child = spawn(process.execPath, [...NODE_FLAGS, HOOK, "SessionEnd"], {
    cwd, env: { ...process.env, ...env }, stdio: "ignore",
  });
  return new Promise((resolve) => child.once("close", resolve));
}

test("SessionEnd heals finished jobs, fails orphaned ones and keeps jobs that wait for an answer", async (t) => {
  const dataDir = createTmpDir("lifecycle-data");
  useDataDir(t, dataDir);
  const workspace = createTmpDir("lifecycle-ws");
  t.after(() => cleanupTmpDir(workspace));
  const server = await serveV2(t);
  const pid = await deadPid();
  const startedAt = new Date(server.now).toISOString();
  upsertJob(workspace, { id: "task-finished", type: "task", status: "running", pid, opencodeSessionId: server.sessionID, startedAt });
  upsertJob(workspace, { id: "task-orphan", type: "task", status: "running", phase: "investigating", pid });
  upsertJob(workspace, { id: "task-waiting", type: "task", status: "waiting-input", pid, opencodeSessionId: server.sessionID, startedAt });
  upsertJob(workspace, { id: "task-alive", type: "task", status: "running", pid: process.pid });

  const code = await runHook(workspace, { OPENCODE_COMPANION_DATA: dataDir, OPENCODE_SERVER_URL: server.baseUrl, OPENCODE_SERVER_PASSWORD: "fixture" });
  assert.equal(code, 0);
  assert.equal(findJob(workspace, "task-finished")?.status, "completed");
  assert.deepEqual([findJob(workspace, "task-orphan")?.status, findJob(workspace, "task-orphan")?.phase], ["failed", "failed"]);
  assert.equal(findJob(workspace, "task-orphan")?.errorMessage, "Session ended while job was running");
  assert.equal(findJob(workspace, "task-waiting")?.status, "waiting-input");
  assert.equal(findJob(workspace, "task-alive")?.status, "running");
});
