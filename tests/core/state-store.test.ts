import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Effect } from "effect";
import { StateStore, StateStoreLive } from "../../plugins/opencode/src/core/services/StateStore.ts";
import { appendLine } from "../../plugins/opencode/scripts/lib/fs.mjs";
import { jobLogPath, loadState, upsertJob } from "../../plugins/opencode/scripts/lib/state.mjs";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-core-state-"));
const previous = process.env["OPENCODE_COMPANION_DATA"];
process.env["OPENCODE_COMPANION_DATA"] = dataDir;
after(() => {
  if (previous === undefined) delete process.env["OPENCODE_COMPANION_DATA"];
  else process.env["OPENCODE_COMPANION_DATA"] = previous;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const useStore = <A, E>(f: (store: StateStore["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.flatMap(StateStore, f).pipe(Effect.provide(StateStoreLive)));

test("the live StateStore reads what the JavaScript companion writes", async () => {
  const workspace = path.join(dataDir, "repo");
  upsertJob(workspace, { id: "task-1", type: "task", status: "running", sessionId: "s", prompt: "secret" });
  appendLine(jobLogPath(workspace, "task-1"), "one");
  appendLine(jobLogPath(workspace, "task-1"), "two");

  const state = await useStore((store) => store.load(workspace));
  assert.deepEqual(state.jobs.map((job) => [job.id, job.status, job.sessionId]), [["task-1", "running", "s"]]);
  assert.deepEqual(await useStore((store) => store.readLogTail(workspace, "task-1", 1)), ["two"]);
  const listed = await useStore((store) => store.listWorkspaces);
  assert.deepEqual(listed.map((entry) => entry.workspace), [workspace]);
});

test("setReviewGate keeps the jobs and the other settings", async () => {
  const workspace = path.join(dataDir, "gate");
  upsertJob(workspace, { id: "task-2", status: "completed" });
  await useStore((store) => store.setReviewGate(workspace, true));
  const raw = loadState(workspace);
  assert.equal(raw.jobs.length, 1);
  assert.deepEqual(raw.config, { reviewGate: true });
  assert.equal((await useStore((store) => store.load(workspace))).config.reviewGate, true);
});
